/*
 * Cloudflare 平台适配层。
 *
 * Blog 的界面、编辑器与业务代码来自原 dns-sub Blog 模块，
 * 原来运行在 Node.js + Express + MariaDB + 本地文件系统上。这里只把
 * 运行时替换为 Cloudflare Pages Functions + D1 + R2，尽量不改原业务代码：
 * - pool.query() 兼容 mysql2 的 [rows] / [{insertId,affectedRows}] 返回；
 * - 图片仍使用 /upload/... 路径，文件存 R2，私密图继续走鉴权；
 * - 登录会话仍使用 blog_viewer HttpOnly Cookie。
 */
import bcrypt from 'bcryptjs';

let ENV = null;
let CTX = null;
let ensurePromise = null;
let imageIndex = new Map();
let imageIndexAt = 0;
let imageIndexPromise = null;

export function setRuntime(env, ctx) {
  ENV = env;
  CTX = ctx || null;
}
export function runtimeEnv() { return ENV || {}; }
export const now = () => Math.floor(Date.now() / 1000);

const DDL = [
  `CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    uid TEXT NOT NULL UNIQUE,
    username TEXT NOT NULL UNIQUE,
    password TEXT NOT NULL,
    real_name TEXT NOT NULL DEFAULT '',
    grp TEXT NOT NULL DEFAULT 'Blog用户',
    status TEXT NOT NULL DEFAULT '启用',
    color INTEGER NOT NULL DEFAULT 0,
    last_login TEXT,
    created_at TEXT,
    mail TEXT NOT NULL DEFAULT '',
    nick TEXT NOT NULL DEFAULT '',
    avatar_text TEXT NOT NULL DEFAULT '',
    avatar_color INTEGER NOT NULL DEFAULT 0,
    perm_system INTEGER NOT NULL DEFAULT 0,
    perm_pin INTEGER NOT NULL DEFAULT 0,
    perm_tag INTEGER NOT NULL DEFAULT 0,
    must_change_password INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS sys_groups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    parent_id INTEGER NOT NULL DEFAULT 0,
    sort INTEGER NOT NULL DEFAULT 0,
    code TEXT NOT NULL DEFAULT ''
  )`,
  `CREATE TABLE IF NOT EXISTS blog_posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT,
    category TEXT DEFAULT '未分类',
    content TEXT,
    status TEXT DEFAULT 'draft',
    author_id INTEGER DEFAULT 0,
    created_at INTEGER,
    updated_at INTEGER,
    public_visible INTEGER DEFAULT 0,
    pinned INTEGER DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS blog_settings (
    id INTEGER PRIMARY KEY,
    v TEXT,
    updated_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS blog_api_keys (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL,
    key_hash TEXT NOT NULL,
    created_at INTEGER,
    updated_at INTEGER,
    last_used_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS blog_image_owners (
    img_key TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    created_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS blog_viewer_sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    created_at INTEGER,
    expires_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS op_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT,
    action TEXT,
    detail TEXT,
    ip TEXT,
    created_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_blog_posts_public
     ON blog_posts(status, public_visible, pinned DESC, created_at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_blog_posts_author ON blog_posts(author_id)`,
  `CREATE INDEX IF NOT EXISTS idx_blog_viewer_user ON blog_viewer_sessions(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_blog_viewer_exp ON blog_viewer_sessions(expires_at)`,
];

// 自动补列：老用户 D1 缺新版字段时，ensure() 首次访问自动 ALTER 补齐，
// 同步代码后不用手动跑迁移。以后新增字段必须同时加进 DDL 和这里，
// 且带 DEFAULT（SQLite 加列限制：不能 UNIQUE，NOT NULL 必须有默认值）。
const COLUMNS = {
  users: {
    real_name: "TEXT NOT NULL DEFAULT ''", grp: "TEXT NOT NULL DEFAULT 'Blog用户'",
    status: "TEXT NOT NULL DEFAULT '启用'", color: 'INTEGER NOT NULL DEFAULT 0',
    last_login: 'TEXT', created_at: 'TEXT', mail: "TEXT NOT NULL DEFAULT ''",
    nick: "TEXT NOT NULL DEFAULT ''", avatar_text: "TEXT NOT NULL DEFAULT ''",
    avatar_color: 'INTEGER NOT NULL DEFAULT 0', perm_system: 'INTEGER NOT NULL DEFAULT 0',
    perm_pin: 'INTEGER NOT NULL DEFAULT 0', perm_tag: 'INTEGER NOT NULL DEFAULT 0',
    must_change_password: 'INTEGER NOT NULL DEFAULT 0',
  },
  sys_groups: {
    parent_id: 'INTEGER NOT NULL DEFAULT 0', sort: 'INTEGER NOT NULL DEFAULT 0',
    code: "TEXT NOT NULL DEFAULT ''",
  },
  blog_posts: {
    title: 'TEXT', category: "TEXT DEFAULT '未分类'", content: 'TEXT',
    status: "TEXT DEFAULT 'draft'", author_id: 'INTEGER DEFAULT 0',
    created_at: 'INTEGER', updated_at: 'INTEGER',
    public_visible: 'INTEGER DEFAULT 0', pinned: 'INTEGER DEFAULT 0',
  },
  blog_settings: { v: 'TEXT', updated_at: 'INTEGER' },
  blog_api_keys: {
    user_id: 'INTEGER NOT NULL DEFAULT 0', key_hash: "TEXT NOT NULL DEFAULT ''",
    created_at: 'INTEGER', updated_at: 'INTEGER', last_used_at: 'INTEGER',
  },
  blog_image_owners: { user_id: 'INTEGER NOT NULL DEFAULT 0', created_at: 'INTEGER' },
  blog_viewer_sessions: {
    user_id: 'INTEGER NOT NULL DEFAULT 0', created_at: 'INTEGER', expires_at: 'INTEGER',
  },
  op_logs: { username: 'TEXT', action: 'TEXT', detail: 'TEXT', ip: 'TEXT', created_at: 'TEXT' },
};

async function ensureColumns() {
  for (const [table, cols] of Object.entries(COLUMNS)) {
    const { results } = await ENV.DB.prepare(`PRAGMA table_info(${table})`).all();
    const have = new Set((results || []).map(r => r.name));
    for (const [name, def] of Object.entries(cols)) {
      if (!have.has(name)) {
        await ENV.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`).run();
      }
    }
  }
}

function translateSql(sql) {
  let s = String(sql || '');
  s = s.replace(/\s+FOR\s+UPDATE\b/gi, '');
  // 原代码三处指纹查询使用 MySQL CONCAT()，逐一换成 SQLite ||。
  s = s.replace(
    "SELECT CONCAT(COUNT(*),':',COALESCE(MAX(updated_at),0),':'," +
    "COALESCE(SUM(public_visible),0),':',COALESCE(SUM(author_id),0)) f FROM blog_posts",
    "SELECT (COUNT(*) || ':' || COALESCE(MAX(updated_at),0) || ':' || " +
    "COALESCE(SUM(public_visible),0) || ':' || COALESCE(SUM(author_id),0)) f FROM blog_posts");
  s = s.replace(
    "SELECT CONCAT(COUNT(*),':',COALESCE(MAX(updated_at),0)) f FROM blog_settings",
    "SELECT (COUNT(*) || ':' || COALESCE(MAX(updated_at),0)) f FROM blog_settings");
  s = s.replace(
    "SELECT CONCAT(COUNT(*),':',COALESCE(MAX(created_at),0)) f FROM blog_image_owners",
    "SELECT (COUNT(*) || ':' || COALESCE(MAX(created_at),0)) f FROM blog_image_owners");
  // INSERT ... ON DUPLICATE KEY UPDATE a=VALUES(a) -> SQLite upsert。
  const upsert = s.match(/^(INSERT\s+INTO\s+(\w+)[\s\S]*?)\s+ON\s+DUPLICATE\s+KEY\s+UPDATE\s+([\s\S]+)$/i);
  if (upsert) {
    const table = upsert[2].toLowerCase();
    const conflict = {
      blog_settings: 'id',
      blog_api_keys: 'id',
      blog_image_owners: 'img_key',
    }[table] || 'id';
    const sets = upsert[3].replace(/(\w+)\s*=\s*VALUES\(\1\)/gi, '$1=excluded.$1');
    s = `${upsert[1]} ON CONFLICT(${conflict}) DO UPDATE SET ${sets}`;
  }
  return s;
}

async function query(sql, params = []) {
  if (!ENV || !ENV.DB) throw new Error('D1 binding DB 未配置');
  const values = (Array.isArray(params) ? params : [params]).map(v => {
    if (v === undefined) return null;
    if (typeof v === 'boolean') return v ? 1 : 0;
    return v;
  });
  const stmt = ENV.DB.prepare(translateSql(sql)).bind(...values);
  if (/^\s*(SELECT|WITH|PRAGMA)\b/i.test(sql)) {
    const r = await stmt.all();
    return [r.results || []];
  }
  const r = await stmt.run();
  return [{
    insertId: Number(r.meta && r.meta.last_row_id || 0),
    affectedRows: Number(r.meta && r.meta.changes || 0),
  }];
}

export const pool = {
  query,
  async getConnection() {
    // D1 没有跨请求交互式事务；标签改名等操作顺序执行。
    return {
      query,
      async beginTransaction() {},
      async commit() {},
      async rollback() {},
      release() {},
    };
  },
};

export async function ensure() {
  if (!ensurePromise) {
    ensurePromise = (async () => {
      for (const sql of DDL) await ENV.DB.prepare(sql).run();
      await ensureColumns();
      await ENV.DB.prepare(
        `INSERT OR IGNORE INTO sys_groups(name,parent_id,sort,code) VALUES
         ('管理员',0,1,'admin'),('Blog用户',0,2,'blog')`).run();
      const row = await ENV.DB.prepare('SELECT COUNT(*) n FROM users').first();
      if (!row || !row.n) {
        const username = String(ENV.ADMIN_USERNAME || 'admin').trim() || 'admin';
        const password = String(ENV.ADMIN_PASSWORD || 'admin');
        const hash = await bcrypt.hash(password, 10);
        await ENV.DB.prepare(
          `INSERT INTO users(uid,username,password,real_name,grp,status,must_change_password)
           VALUES('U-001',?,?,?,'管理员','启用',?)`)
          .bind(username, hash, '管理员', 0).run();
      }
      const setting = await ENV.DB.prepare('SELECT v FROM blog_settings WHERE id=1').first();
      if (!setting) {
        const cfg = {
          siteName: String(ENV.SITE_NAME || 'Blog记事本'),
          author: String(ENV.SITE_AUTHOR || 'Blog记事本'),
          bio: String(ENV.SITE_BIO || '记录与分享'),
          avatar: '', github: '', footer: '', pageSize: 10,
          defaultPublic: 1, domain: '', domainHttps: 1,
          apiAuthor: String(ENV.BLOG_API_AUTHOR || 'admin'),
        };
        await ENV.DB.prepare('INSERT INTO blog_settings(id,v,updated_at) VALUES(1,?,?)')
          .bind(JSON.stringify(cfg), now()).run();
      }
    })().catch(e => { ensurePromise = null; throw e; });
  }
  return ensurePromise;
}

/* ---------- Express 风格 router / req / res 适配 ---------- */
export const routes = [];
function addRoute(method, pattern, handlers) {
  const names = [];
  const re = new RegExp('^' + pattern.replace(/:[^/]+/g, m => {
    names.push(m.slice(1));
    return '([^/]+)';
  }) + '$');
  routes.push({ method, pattern, re, names, handlers });
}
export const router = {
  get: (p, ...h) => addRoute('GET', p, h),
  post: (p, ...h) => addRoute('POST', p, h),
  put: (p, ...h) => addRoute('PUT', p, h),
  delete: (p, ...h) => addRoute('DELETE', p, h),
  options: (p, ...h) => addRoute('OPTIONS', p, h),
};

export const wrap = fn => async (req, res) => {
  try { await fn(req, res); }
  catch (e) {
    console.error(e);
    if (!res.headersSent) res.status(e.status || 500).json({ msg: e.message || '服务器错误' });
  }
};

export function cookieValue(req, name) {
  const raw = String((req.headers && req.headers.cookie) || '');
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return ''; }
    }
  }
  return '';
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text || '')));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export async function sessionUser(req) {
  if (req._sessionUser !== undefined) return req._sessionUser;
  req._sessionUser = null;
  const token = cookieValue(req, 'blog_viewer');
  if (!/^[A-Za-z0-9_-]{32,}$/.test(token)) return null;
  const hash = await sha256Hex(token);
  const [[row]] = await pool.query(
    `SELECT u.* FROM blog_viewer_sessions s JOIN users u ON u.id=s.user_id
      WHERE s.token_hash=? AND s.expires_at>?`, [hash, now()]);
  if (!row || row.status !== '启用') return null;
  req._sessionUser = row;
  req.user = { id: Number(row.id), uid: row.uid, username: row.username, grp: row.grp };
  return row;
}

export async function auth(req, res, next) {
  const u = await sessionUser(req);
  if (!u) return res.status(401).json({ msg: '未登录或登录已过期' });
  return next();
}

export async function me(req) {
  if (req.user && req.user.uid) {
    const [[u]] = await pool.query('SELECT * FROM users WHERE uid=?', [req.user.uid]);
    return u || null;
  }
  return sessionUser(req);
}

export async function isAdmin(req) {
  const u = await me(req);
  return !!(u && (u.grp === '管理员' || u.username === 'admin'));
}

export async function canEditBlog(req, post) {
  const u = await me(req);
  if (!u || !post) return false;
  return Number(post.author_id) === Number(u.id) || await isAdmin(req);
}

export const grpTree = {
  async loadGroups() {
    const [rows] = await pool.query('SELECT * FROM sys_groups ORDER BY parent_id,sort,id').catch(() => [[]]);
    return rows;
  },
  resolve(groups, grp) {
    return { name: grp, isAdmin: grp === '管理员' };
  },
};

export const authMod = {
  verifyToken() { throw new Error('standalone blog uses blog_viewer session'); },
};

/* ---------- R2 图片索引与存储 ---------- */
export function imageRelFromPath(p) {
  return String(p || '').replace(/^upload\/blog\//, '').replace(/^upload\//, '').replace(/^\/upload\//, '');
}

export async function loadImageIndex(force = false) {
  if (!force && Date.now() - imageIndexAt < 30000) return imageIndex;
  if (imageIndexPromise) return imageIndexPromise;
  imageIndexPromise = (async () => {
    const next = new Map();
    if (ENV && ENV.IMAGES) {
      let cursor;
      do {
        const page = await ENV.IMAGES.list({
          prefix: 'upload/', limit: 1000, cursor,
          include: ['customMetadata', 'httpMetadata'],
        });
        for (const obj of page.objects || []) {
          next.set(imageRelFromPath(obj.key), {
            key: obj.key,
            size: obj.size,
            uploaded: obj.uploaded ? Math.floor(new Date(obj.uploaded).getTime() / 1000) : 0,
            metadata: obj.customMetadata || {},
            httpMetadata: obj.httpMetadata || {},
          });
        }
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
    }
    imageIndex = next;
    imageIndexAt = Date.now();
    return imageIndex;
  })().finally(() => { imageIndexPromise = null; });
  return imageIndexPromise;
}

export function imageExists(rel) {
  return imageIndex.has(String(rel || '').replace(/^\//, ''));
}
export function imageMeta(rel) {
  const item = imageIndex.get(String(rel || '').replace(/^\//, ''));
  return item ? item.metadata || {} : {};
}
export function imageInfo(rel) {
  return imageIndex.get(String(rel || '').replace(/^\//, '')) || null;
}
export function allImages() { return imageIndex; }

export async function putImage(rel, body, contentType, metadata = {}) {
  const cleanRel = String(rel).replace(/^\//, '');
  const key = 'upload/' + cleanRel;
  const meta = {};
  for (const [k, v] of Object.entries(metadata || {})) {
    if (v !== undefined && v !== null && v !== '') meta[k] = String(v).slice(0, 200);
  }
  await ENV.IMAGES.put(key, body, {
    httpMetadata: { contentType: contentType || 'application/octet-stream' },
    customMetadata: meta,
  });
  imageIndex.set(cleanRel, {
    key,
    size: body && body.byteLength ? body.byteLength : (body && body.length) || 0,
    uploaded: now(), metadata: meta, httpMetadata: { contentType },
  });
  imageIndexAt = Date.now();
  return key;
}

export async function deleteImageRel(rel) {
  const cleanRel = String(rel).replace(/^\//, '');
  if (!imageIndex.has(cleanRel)) return false;
  await ENV.IMAGES.delete('upload/' + cleanRel);
  imageIndex.delete(cleanRel);
  imageIndexAt = Date.now();
  return true;
}

export async function getImageObject(rel) {
  return ENV.IMAGES.get('upload/' + String(rel).replace(/^\//, ''));
}

/* 原代码少量 path/fs 同步调用的最小兼容；真正的图片逻辑已改走 R2 索引。 */
export const path = {
  sep: '/',
  basename(p) { return String(p || '').split('/').filter(Boolean).pop() || ''; },
  join(...parts) {
    return parts.map(x => String(x || '')).join('/').replace(/\/+/g, '/').replace(/\/$/, '');
  },
  resolve(...parts) { return path.join(...parts); },
};
export const fs = {
  existsSync(p) {
    const s = String(p || '');
    const i = s.indexOf('upload/');
    return i >= 0 ? imageExists(s.slice(i + 'upload/'.length)) : false;
  },
  readdirSync() { return []; },
  statSync() { throw new Error('ENOENT'); },
  promises: {
    async mkdir() {},
    async readdir() { return []; },
    async stat() { throw new Error('ENOENT'); },
    async lstat() { throw new Error('ENOENT'); },
    async realpath(p) { return p; },
    async unlink() {},
    async writeFile() { throw new Error('read-only filesystem'); },
    async readFile() { throw new Error('ENOENT'); },
    async rename() { throw new Error('read-only filesystem'); },
  },
};
