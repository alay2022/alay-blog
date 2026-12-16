/*
 * Blog 主体代码：直接搬自原 dns-sub Blog 模块（界面、编辑器、
 * 文章/标签/用户/设置/转发/发布 API 逻辑保持原样），仅把 Node/Express/
 * MariaDB/本地文件适配为 Cloudflare Pages Functions/D1/R2。
 * 平台适配见 _platform.js；同源登录桥替代原跨域登录桥。
 */
import crypto from 'node:crypto';
import { Buffer } from 'node:buffer';
import sanitizeHtml from 'sanitize-html';
import bcryptBlog from 'bcryptjs';
import { parseDocument as blogForwardParseDocument } from 'htmlparser2';
import {
  setRuntime, runtimeEnv, pool, router, routes, wrap, auth, ensure, now,
  me, isAdmin, canEditBlog, grpTree, authMod, path, fs,
  loadImageIndex, imageExists, imageMeta, imageInfo, allImages,
  putImage, deleteImageRel, getImageObject, sessionUser,
} from './_platform.js';

const BLOG_UPLOAD_DIR = 'upload';
const BLOG_THUMB_DIR = 'upload/thumb';
const blogYm = ts => { const d = ts ? new Date(ts * 1000) : new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
async function blogUploadYm(postId) {
  const id = parseInt(postId, 10);
  if (id) { try { await ensure();
    const [[p]] = await pool.query('SELECT created_at,updated_at FROM blog_posts WHERE id=?', [id]);
    if (p && (p.created_at || p.updated_at)) return blogYm(p.created_at || p.updated_at);
  } catch (e) {} }
  return blogYm();
}
let _sharp = null; /* Cloudflare 版不使用 sharp：编辑器上传前在浏览器缩放/生成缩略图，迁移图片保留原缩略图。 */
/* 存图宽度上限 1080px：编辑器上传/转发下载/发布 API/封面/头像等全部入口统一过这里，
   超宽等比缩到 1080 再存。GIF/SVG/多帧动图不缩放（保动画）；
   格式不变：JPEG q88、PNG 无损压缩、WebP q88。 */
const BLOG_IMG_MAX_W = 1080;
async function blogCapImageWidth(buf) { return buf; }
const blogThumbName = name => path.basename(String(name || '')).replace(/\.[^.]+$/, '') + '.webp';
async function blogMakeThumb(input, name, thumb) {
  if (!thumb || !(thumb.byteLength || thumb.length) || !name) return false;
  try {
    await putImage('thumb/' + blogThumbName(name), thumb, 'image/webp');
    return true;
  } catch (e) { return false; }
}
const blogCoverThumb = cover => {
  const m = String(cover || '').match(/^\/upload\/(?:\d{4}-\d{2}\/)?([^/]+)$/);
  if (!m) return cover;
  const t = blogThumbName(decodeURIComponent(m[1]));
  if (imageExists('thumb/' + t)) return '/upload/thumb/' + t;
  return cover;
};
/* ---- Blog 图片同步删除 ----
   正文引用的本地图片归一化为原图相对键（如 2026-12/abc.png）：
   /upload/YYYY-MM/名、/upload/名、/upload/thumb/名 三种引用都支持，
   thumb 引用按同名原图（同 stem）映射回原图；外链图片一律忽略。 */
const BLOG_IMG_EXT = /\.(png|jpe?g|gif|webp)$/i;
const BLOG_VIDEO_EXT = /\.(mp4|webm|mov)$/i;
const BLOG_ATTACH_EXT = /\.(zip|rar|7z|pdf|doc|docx|xls|xlsx|ppt|pptx|txt|md)$/i;
const BLOG_MEDIA_EXT = /\.(png|jpe?g|gif|webp|mp4|webm|mov|zip|rar|7z|pdf|doc|docx|xls|xlsx|ppt|pptx|txt|md)$/i;
const BLOG_ATTACH_MIME = { zip:'application/zip', rar:'application/vnd.rar', '7z':'application/x-7z-compressed', pdf:'application/pdf', doc:'application/msword', docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xls:'application/vnd.ms-excel', xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ppt:'application/vnd.ms-powerpoint', pptx:'application/vnd.openxmlformats-officedocument.presentationml.presentation', txt:'text/plain', md:'text/markdown' };
const blogAttachExtOf = name => { const m = String(name || '').match(BLOG_ATTACH_EXT); return m ? '.' + m[1].toLowerCase() : ''; };
function blogFmtSize(n) {
  n = Number(n) || 0;
  if (n >= 1024 * 1024 * 1024) return (n / 1073741824).toFixed(1).replace(/\.0$/, '') + 'G';
  if (n >= 1024 * 1024) return Math.round(n / 1048576) + 'M';
  if (n >= 1024) return Math.round(n / 1024) + 'K';
  return n + 'B';
}
async function blogUploadName(ym, original, ext) {
  await loadImageIndex();
  let base = String(original || '').split(/[\\/]/).pop().trim();
  base = base.replace(/[\u0000-\u001f<>:"|?*]/g, '_').slice(0, 120);
  if (!base || base === '.' || base === '..') base = 'file' + ext;
  if (!base.toLowerCase().endsWith(ext.toLowerCase())) base += ext;
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const suf = dot > 0 ? base.slice(dot) : ext;
  let name = base, i = 0;
  while (imageExists(ym + '/' + name) || (BLOG_IMG_EXT.test(name) && imageExists('thumb/' + blogThumbName(name)))) {
    i++; name = stem + '-' + i + suf;
  }
  return name;
}
async function blogImageStemIndex() {
  const map = new Map();
  await loadImageIndex();
  for (const key of allImages().keys()) {
    if (key.startsWith('thumb/')) continue;
    const stem = path.basename(key).replace(/\.[^.]+$/, '');
    if (!map.has(stem)) map.set(stem, key);
  }
  return map;
}
async function blogImageKeyFromUrl(raw, stemIndex) {
  let u = String(raw || '').trim().split(/[?#]/)[0];
  if (!u) return null;
  try { u = decodeURIComponent(u); } catch (e) {}
  if (!u.startsWith('/upload/')) return null; /* 外链/data: 等一律不处理 */
  const rel = u.slice('/upload/'.length);
  const parts = rel.split('/').filter(Boolean);
  if (!parts.length || parts.length > 2) return null;
  if (parts.some(p => p === '..' || p === '.' || p.includes('\\'))) return null;
  if (parts[0] === 'thumb') {
    if (parts.length !== 2 || !BLOG_IMG_EXT.test(parts[1])) return null;
    const stem = parts[1].replace(/\.[^.]+$/, '');
    const idx = stemIndex || await blogImageStemIndex();
    return idx.get(stem) || ('thumb/' + parts[1]); /* 找不到原图时至少记下缩略图本身 */
  }
  if (parts.length === 2 && !/^\d{4}-\d{2}$/.test(parts[0])) return null;
  if (!BLOG_MEDIA_EXT.test(parts[parts.length - 1])) return null;
  return parts.join('/');
}
async function blogLocalImageKeys(content, stemIndex) {
  const keys = new Set();
  const s = String(content || '');
  const jobs = [];
  for (const m of s.matchAll(/!\[[^\]]*\]\(\s*([^)\s]+)(?:\s+[^)]*)?\)/g))
    jobs.push(blogImageKeyFromUrl(m[1], stemIndex).then(k => { if (k) keys.add(k); }));
  for (const m of s.matchAll(/<img[^>]+src=["']([^"']+)["']/gi))
    jobs.push(blogImageKeyFromUrl(m[1], stemIndex).then(k => { if (k) keys.add(k); }));
  for (const m of s.matchAll(/\[[^\]]*\]\(\s*([^)\s]+)(?:\s+[^)]*)?\)/g))
    jobs.push(blogImageKeyFromUrl(m[1], stemIndex).then(k => { if (k) keys.add(k); }));
  for (const m of s.matchAll(/<(?:video|source)[^>]+src=["']([^"']+)["']/gi))
    jobs.push(blogImageKeyFromUrl(m[1], stemIndex).then(k => { if (k) keys.add(k); }));
  for (const m of s.matchAll(/<a[^>]+href=["']([^"']+)["']/gi))
    jobs.push(blogImageKeyFromUrl(m[1], stemIndex).then(k => { if (k) keys.add(k); }));
  await Promise.all(jobs);
  return keys;
}
/* 安全路径：只允许 R2 upload/ 内的原图或 thumb 文件，返回相对键。 */
function blogImageAbsPath(key) {
  if (typeof key !== 'string') return null;
  if (key.startsWith('thumb/')) {
    const name = path.basename(key);
    return BLOG_IMG_EXT.test(name) ? 'thumb/' + name : null;
  }
  const parts = key.split('/').filter(Boolean);
  if (!parts.length || parts.length > 2) return null;
  if (parts.some(p => p === '..' || p === '.' || p.includes('\\'))) return null;
  if (parts.length === 2 && !/^\d{4}-\d{2}$/.test(parts[0])) return null;
  if (!BLOG_MEDIA_EXT.test(parts[parts.length - 1])) return null;
  return parts.join('/');
}
async function blogDeleteImageFile(rel) {
  try { return await deleteImageRel(rel); }
  catch (e) { console.error('[blog] 删除图片失败', rel, e.message); return false; }
}
async function blogDeleteImageKey(key) {
  const gone = [];
  if (key.startsWith('thumb/')) {
    if (await blogDeleteImageFile(key)) gone.push(key);
    return gone;
  }
  if (await blogDeleteImageFile(key)) gone.push(key);
  if (BLOG_IMG_EXT.test(key)) { const thumb = 'thumb/' + blogThumbName(path.basename(key));
  if (await blogDeleteImageFile(thumb)) gone.push(thumb); }
  return gone;
}
async function blogImageReferenced(key, excludePostId, stemIndex) {
  try {
    const [rows] = await pool.query(
      excludePostId ? 'SELECT content FROM blog_posts WHERE id<>?' : 'SELECT content FROM blog_posts',
      excludePostId ? [excludePostId] : []);
    for (const r of rows) {
      if ((await blogLocalImageKeys(r.content || '', stemIndex)).has(key)) return true;
    }
  } catch (e) { console.error('[blog] 引用检查失败（按仍被引用处理）', key, e.message); return true; }
  try {
    const cfg = await blogCfg();
    for (const u of [cfg && cfg.avatar, cfg && cfg.icon]) {
      if (!u) continue;
      const ak = await blogImageKeyFromUrl(u, stemIndex);
      if (ak && ak === key) return true;
    }
  } catch (e) {}
  return false;
}
/* 清理一批不再被引用的图片；单个失败只记日志，不影响文章保存/删除 */
async function blogCleanupImages(removedKeys, excludePostId) {
  if (!removedKeys || !removedKeys.size) return;
  const stemIndex = await blogImageStemIndex();
  for (const key of removedKeys) {
    try {
      if (await blogImageReferenced(key, excludePostId, stemIndex)) {
        console.log('[blog] 图片仍被引用，保留', key);
        continue;
      }
      const gone = await blogDeleteImageKey(key);
      if (gone.length) console.log('[blog] 已删除无引用图片', key, gone.join(','));
    } catch (e) { console.error('[blog] 清理图片失败', key, e && e.message); }
  }
}
/* 媒体管理：图片相对键 → 引用（文章 id/标题、是否被头像引用） */
async function blogImageRefMap() {
  const map = new Map();
  const mark = (key, ref) => {
    if (!map.has(key)) map.set(key, { posts: [], avatar: false, icon: false });
    const r = map.get(key);
    if (ref.post) r.posts.push(ref.post);
    if (ref.avatar) r.avatar = true;
    if (ref.icon) r.icon = true;
  };
  const stemIndex = await blogImageStemIndex();
  try {
    const [rows] = await pool.query('SELECT id,title,content FROM blog_posts');
    for (const r of rows) {
      for (const k of await blogLocalImageKeys(r.content || '', stemIndex))
        mark(k, { post: { id: r.id, title: r.title || '无标题' } });
    }
  } catch (e) { console.error('[blog] 贴图引用扫描失败', e.message); }
  try {
    const cfg = await blogCfg();
    if (cfg && cfg.avatar) {
      const ak = await blogImageKeyFromUrl(cfg.avatar, stemIndex);
      if (ak) mark(ak, { avatar: true });
    }
    if (cfg && cfg.icon) {
      const ik = await blogImageKeyFromUrl(cfg.icon, stemIndex);
      if (ik) mark(ik, { icon: true });
    }
  } catch (e) {}
  return map;
}
function blogClean(html) {
  return sanitizeHtml(String(html || ''), {
    allowedTags: ['p','br','b','strong','i','em','u','s','h1','h2','h3','h4','blockquote','ul','ol','li','a','img','video','source','pre','code','hr','span','div','table','thead','tbody','tr','td','th'],
    allowedAttributes: { a: ['href','target','rel'], img: ['src','alt','style'], video: ['src','controls','playsinline','preload','style'], source: ['src','type'], '*': ['style'] },
    allowedSchemes: ['http','https'],
    allowedStyles: { '*': { 'text-align': [/^(left|center|right)$/], 'max-width': [/^100%$/], 'color': [/^#[0-9a-fA-F]{3,8}$/, /^rgb\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*\)$/] } },
    transformTags: { a: (t, a) => ({ tagName: 'a', attribs: { href: a.href || '#', target: '_blank', rel: 'noopener' } }),
      img: (t, a) => ['封面', '隐藏'].includes(blogImgAltParse(a.alt || '').base)
        ? { tagName: 'span', attribs: {} } : { tagName: 'img', attribs: a },
      video: (t, a) => ({ tagName: 'video', attribs: { src: a.src || '', controls: '', playsinline: '', preload: 'metadata', style: 'max-width:100%;display:block;margin:18px auto;border-radius:12px' } }) }
  });
}
const blogIsHtml = c => /^\s*</.test(String(c || ''));
/* 图片 alt 标记：base 为 ''(普通)/'封面'/'隐藏'；宽度后缀为上限档 |60% |80% |100% |120%，
   对应电脑端最大显示宽 420/560/700/840px，无标记或非法标记按默认 100% 档。 */
const BLOG_IMG_CAP_PX = { 60: 420, 80: 560, 100: 700, 120: 840 };
function blogImgAltParse(alt) {
  const a = String(alt || '');
  const m = a.match(/^(.*)\|(\d{1,3})%$/);
  const base = (m ? m[1] : a).trim();
  const pct = m ? +m[2] : null;
  return { base, width: pct !== null && [60, 80, 100, 120].includes(pct) ? pct : 100 };
}
function blogMdHtml(t) {
  const escH = s => String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  let s = escH(String(t || ''));
  s = s.replace(/&lt;span style=(?:"|')color:(#[0-9a-fA-F]{3,8})(?:"|')&gt;/g, '<span style="color:$1">')
       .replace(/&lt;\/span&gt;/g, '</span>');
  const blogVideoTag = src => '<video controls playsinline preload="metadata" src="' + src + '" style="max-width:100%;display:block;margin:18px auto;border-radius:12px"></video>';
  const blogAttachCard = (name, url) => {
    const clean = x => String(x || '').replace(/"/g, '');
    const u = clean(url);
    let nm = clean(name).trim();
    if (!nm || /^https?:\/\//.test(nm)) { try { nm = decodeURIComponent(u.split(/[?#]/)[0].split('/').pop() || '附件'); } catch (e) { nm = '附件'; } }
    const ext = (nm.match(/\.([a-z0-9]+)$/i) || u.match(/\.([a-z0-9]+)(?:[?#]|$)/i) || [, 'FILE'])[1].toUpperCase();
    let size = '';
    if (u.startsWith('/upload/')) {
      try {
        const rel = decodeURIComponent(u.slice('/upload/'.length).split(/[?#]/)[0]);
        const info = imageInfo(rel);
        if (info && info.size) size = blogFmtSize(info.size);
      } catch (e) {}
    }
    return '<a class="blog-attach" href="' + u + '" download><span class="blog-attach-ext">' + ext + '</span><span class="blog-attach-main"><span class="blog-attach-name">' + nm + '</span>' + (size ? '<span class="blog-attach-size">' + size + '</span>' : '') + '</span><span class="blog-attach-dl">下载</span></a>';
  };
  s = s.replace(/&lt;video\b[^&]*?src=(?:"|')((?:https?:[^"'\s]+|\/upload\/[^"'\s]+)\.(?:mp4|webm|mov)(?:\?[^"'\s]*)?)(?:"|')[^&]*?&gt;(?:&lt;\/video&gt;)?/gi,
    (m, src) => blogVideoTag(src));
  const codeBlocks=[];
  s = s.replace(/(^|\n)(`{3,})[^\n]*\n([\s\S]*?)\n\2(?=\n|$)/g,(m,prefix,fence,c)=>{codeBlocks.push(c);return prefix+'\u0003'+(codeBlocks.length-1)+'\u0004';});
  const inline = x => { const codes=[]; x=x.replace(/`([^`]+)`/g,(m,c)=>{codes.push(c);return '\u0001'+(codes.length-1)+'\u0002';}); return x
    .replace(/\*\*([^*]+)\*\*/g,'<b>$1</b>').replace(/~~([^~]+)~~/g,'<s>$1</s>')
    .replace(/!\[([^\]]*)\]\((https?:[^)\s]+|\/upload\/[^)\s]+)\)/g,(m,alt,src)=>{if(/\.(mp4|webm|mov)(\?[^)\s]*)?$/i.test(src))return blogVideoTag(src);if(/\.(zip|rar|7z|pdf|doc|docx|xls|xlsx|ppt|pptx|txt|md)(\?[^)\s]*)?$/i.test(src))return blogAttachCard(alt,src);const p=blogImgAltParse(alt);if(p.base==='封面'||p.base==='隐藏')return '';return `<img src="${src}" alt="${p.base}" style="width:auto;max-width:min(${BLOG_IMG_CAP_PX[p.width]}px,100%);max-height:900px;height:auto;display:block;margin:18px auto">`;})
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g,'<a href="$2" target="_blank" rel="noopener">$1</a>')
    .replace(/(?<![\w"'=>\(])(https?:\/\/[^\s<]+)/g,(m,u)=>{const t=u.match(/[，。；：、）】》」』]+$/);const url=t?u.slice(0,-t[0].length):u;return (/\.(mp4|webm|mov)(\?[^\s]*)?$/i.test(url)?blogVideoTag(url):(/\.(zip|rar|7z|pdf|doc|docx|xls|xlsx|ppt|pptx|txt|md)(\?[^\s]*)?$/i.test(url)?blogAttachCard(url,url):'<a href="'+url+'" target="_blank" rel="noopener">'+url+'</a>'))+(t?t[0]:'');}).replace(/\u0001(\d+)\u0002/g,(m,i)=>'<code>'+codes[+i]+'</code>'); };
  let html='', inUl=false, inOl=false, inTable=false, pendingRow=null;
  const rowHtml=cells=>'<tr>'+cells.map(c=>'<td>'+inline(c)+'</td>').join('')+'</tr>';
  const flushPending=()=>{ if(pendingRow){ html+='<div class="table-wrap"><table>'+rowHtml(pendingRow); pendingRow=null; inTable=true; } };
  const closeTable=()=>{ flushPending(); if(inTable){html+='</table></div>';inTable=false;} };
  for (const raw of s.split('\n')) {
    if (raw.startsWith('<pre')) { closeTable(); html+=raw; continue; }
    const line=raw.trim(), h=line.match(/^(#{1,4})\s+(.*)$/),
      ul=line.match(/^[-*]\s+(.*)$/), ol=line.match(/^\d+[.、]\s+(.*)$/);
    if (!(line.startsWith('|') && line.endsWith('|'))) closeTable();
    if (!ul && inUl) { html+='</ul>'; inUl=false; }
    if (!ol && inOl) { html+='</ol>'; inOl=false; }
    const codeBlock=line.match(/^\u0003(\d+)\u0004$/);
    if (codeBlock) html+='<pre>'+codeBlocks[+codeBlock[1]]+'</pre>';
    else if (/^(---+|\*\*\*+)$/.test(line)) html+='<hr>';
    else if (line.startsWith('|') && line.endsWith('|')) {
      const cells=line.slice(1,-1).split('|').map(c=>c.trim());
      if (cells.every(c=>/^:?-+(?:\d+(?:\.\d+)?%)?-+:?$/.test(c))) {
        if (pendingRow) {
          const ws=cells.map(c=>{const m=c.match(/(\d+(?:\.\d+)?)%/);return m?parseFloat(m[1]):null;});
          if (ws.some(w=>w!==null)) {
            const known=ws.reduce((a,w)=>a+(w||0),0), miss=ws.filter(w=>w===null).length;
            const fill=miss?Math.max(0,100-known)/miss:0;
            let vals=ws.map(w=>w===null?fill:w);
            const sum=vals.reduce((a,w)=>a+w,0)||100;
            vals=vals.map(w=>Math.round(w/sum*10000)/100);
            html+='<div class="table-wrap"><table style="table-layout:fixed"><colgroup>'+vals.map(w=>`<col style="width:${w}%">`).join('')+'</colgroup>';
          } else html+='<div class="table-wrap"><table>';
          html+=rowHtml(pendingRow); pendingRow=null; inTable=true;
        }
      } else if (!inTable && !pendingRow) pendingRow=cells;
      else { flushPending(); html+=rowHtml(cells); }
    }
    else if (h) html+=`<h${h[1].length+1}>${inline(h[2])}</h${h[1].length+1}>`;
    else if (ul) { if(!inUl){html+='<ul>';inUl=true;} html+=`<li>${inline(ul[1])}</li>`; }
    else if (ol) { if(!inOl){html+='<ol>';inOl=true;} html+=`<li>${inline(ol[1])}</li>`; }
    else if (line.startsWith('&gt; ')) html+=`<blockquote>${inline(line.slice(5))}</blockquote>`;
    else if (line) html+=`<p>${inline(line)}</p>`;
  }
  if (inUl) html+='</ul>'; if (inOl) html+='</ol>'; closeTable();
  return html;
}
const blogRender = c => blogIsHtml(c) ? blogClean(c).replace(/<table\b[^>]*>[\s\S]*?<\/table>/g,m=>'<div class="table-wrap">'+m+'</div>') : blogMdHtml(c);
const blogEsc = s => String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
const blogPlain = c => String(c || '').replace(/<[^>]+>/g, ' ')
  .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  .replace(/[#>*`\-]/g, ' ').replace(/\s+/g, ' ').trim();
const blogDateCn = ts => { const d = new Date((ts || 0) * 1000);
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`; };
const blogDateMd = ts => { const d = new Date((ts || 0) * 1000);
  return `${d.getMonth() + 1}月${d.getDate()}日`; };
const BLOG_META_ICONS = {
  cal:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg>',
  pencil:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>',
  user:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 3.6-6.5 8-6.5s8 2.5 8 6.5"/></svg>' };
const blogMetaLine = p => `<span class="mi">${BLOG_META_ICONS.cal}${blogDateCn(p.created_at || p.updated_at)}</span>${p.author_name ? `<span class="mi">${BLOG_META_ICONS.user}${blogEsc(p.author_name)}</span>` : ''}`;
const blogSplitTags = v => [...new Set(String(v || '').split(/[,，、/|]/).map(x => x.trim()).filter(Boolean))];
const blogNormalizeCategory = v => blogSplitTags(v).join(', ').slice(0, 120) || '未分类';
/* 标签顺序存 blog_settings id=2（JSON 数组）；未排过的新标签排最后 */
let blogTagOrderCache = [];
/* 非热门标签存 blog_settings id=3（JSON 数组）；不在名单内即热门，默认全部热门 */
let blogTagNonHotCache = [];
async function blogLoadTagOrder(){
  await ensure();
  try{
    const [[r]] = await pool.query('SELECT v FROM blog_settings WHERE id=2');
    const arr = r && r.v ? JSON.parse(r.v) : [];
    blogTagOrderCache = Array.isArray(arr)
      ? [...new Set(arr.map(x => String(x || '').trim()).filter(Boolean))] : [];
  }catch(e){ blogTagOrderCache = []; }
  try{
    const [[r]] = await pool.query('SELECT v FROM blog_settings WHERE id=3');
    const arr = r && r.v ? JSON.parse(r.v) : [];
    blogTagNonHotCache = Array.isArray(arr)
      ? [...new Set(arr.map(x => String(x || '').trim()).filter(Boolean))] : [];
  }catch(e){ blogTagNonHotCache = []; }
  return blogTagOrderCache;
}
async function blogSaveTagOrder(list, conn){
  const clean = [...new Set((list || []).map(x => String(x || '').trim().slice(0, 60)).filter(Boolean))];
  await (conn || pool).query(
    'INSERT INTO blog_settings(id,v,updated_at) VALUES(2,?,?) ON DUPLICATE KEY UPDATE v=VALUES(v),updated_at=VALUES(updated_at)',
    [JSON.stringify(clean), now()]);
  blogTagOrderCache = clean;
  return clean;
}
async function blogSaveTagNonHot(list, conn){
  const clean = [...new Set((list || []).map(x => String(x || '').trim().slice(0, 60)).filter(Boolean))];
  await (conn || pool).query(
    'INSERT INTO blog_settings(id,v,updated_at) VALUES(3,?,?) ON DUPLICATE KEY UPDATE v=VALUES(v),updated_at=VALUES(updated_at)',
    [JSON.stringify(clean), now()]);
  blogTagNonHotCache = clean;
  return clean;
}
/* 新增加的标签默认不是热门：保存文章时不在任何现有文章中的标签自动进非热门名单 */
async function blogMarkNewTagsNonHot(category){
  const wanted = blogSplitTags(category).filter(t => t !== '未分类');
  if (!wanted.length) return;
  const [rows] = await pool.query("SELECT category FROM blog_posts WHERE category<>''");
  const exist = new Set(rows.flatMap(r => blogSplitTags(r.category)));
  const fresh = wanted.filter(t => !exist.has(t));
  if (!fresh.length) return;
  await blogLoadTagOrder();
  await blogSaveTagNonHot([...new Set(blogTagNonHotCache.concat(fresh))]);
}
function blogOrderTags(names, order){
  const idx = new Map((order || blogTagOrderCache).map((t, i) => [t, i]));
  return [...names].sort((a, b) => {
    const ia = idx.has(a) ? idx.get(a) : 1e9, ib = idx.has(b) ? idx.get(b) : 1e9;
    return ia - ib || a.localeCompare(b, 'zh-CN');
  });
}
async function blogAllTags(){
  await ensure();
  const [rows] = await pool.query("SELECT category FROM blog_posts WHERE category<>''");
  await blogLoadTagOrder();
  return blogOrderTags([...new Set(rows.flatMap(r => blogSplitTags(r.category)))]);
}
const BLOG_CFG_DFT = { siteName:'Blog记事本', author:'Blog记事本', bio:'记录与分享',
  avatar:'', github:'', footer:'', pageSize:10, defaultPublic:1, domain:'', domainHttps:1,
  apiAuthor:'admin', icon:'', legacyHosts:[] };
function blogDomainClean(v){
  let d = String(v || '').trim().toLowerCase();
  d = d.replace(/^https?:\/\//, '').split('/')[0].split(':')[0].replace(/\.$/, '');
  if (!d) return '';
  if (d.length > 253 || !/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(d)) return null;
  return d;
}
function blogCfgClean(b){
  b=b||{}; const str=(v,n)=>String(v||'').trim().slice(0,n);
  const url=v=>{const u=str(v,500); return /^(https?:\/\/|\/upload\/)/.test(u)?u:'';};
  let ps=parseInt(b.pageSize,10); if(!ps||ps<1)ps=10; if(ps>100)ps=100;
  const legacyHosts = Array.isArray(b.legacyHosts)
    ? [...new Set(b.legacyHosts.map(x => blogDomainClean(x)).filter(Boolean))].slice(0, 20) : [];
  return { siteName:str(b.siteName,60)||BLOG_CFG_DFT.siteName,
    author:str(b.author,60)||BLOG_CFG_DFT.author, bio:str(b.bio,200),
    avatar:url(b.avatar), github:url(b.github), footer:str(b.footer,200),
    pageSize:ps, defaultPublic:b.defaultPublic?1:0,
    domain:blogDomainClean(b.domain) || '', domainHttps:b.domainHttps?1:0,
    apiAuthor:str(b.apiAuthor,60)||'admin',
    icon:/^(https?:\/\/|\/)/.test(str(b.icon,500)) ? str(b.icon,500) : '',
    legacyHosts };
}
async function blogCfg(){
  await ensure();
  try{ const [[r]]=await pool.query('SELECT v FROM blog_settings WHERE id=1');
    if(r&&r.v) return blogCfgClean(JSON.parse(r.v));
  }catch(e){}
  return {...BLOG_CFG_DFT};
}
/* ---- 站点域名：Cloudflare Pages 负责绑定域名与 HTTPS，这里只保存 canonical 域名 ---- */
let blogDomainCache = { domain:'', https:1, ts:0 };
async function blogBoundInfo(){
  if (Date.now() - blogDomainCache.ts < 15000) return blogDomainCache;
  const cfg = await blogCfg();
  blogDomainCache = { domain: cfg.domain || '', https: 1, ts: Date.now() };
  return blogDomainCache;
}
async function blogBoundDomain(){ return (await blogBoundInfo()).domain; }
router.blogBoundDomain = blogBoundDomain;
router.blogBoundInfo = blogBoundInfo;
function blogOrigin(cfg){ return cfg && cfg.domain ? 'https://' + cfg.domain : ''; }
function blogUrl(cfg, path){
  let p = String(path || '/'); if (!p.startsWith('/')) p = '/' + p;
  const o = blogOrigin(cfg);
  return o ? o + p : p;
}
async function blogDomainStatus(cfg){
  const domain = cfg.domain || '';
  return { domain, bound: !!domain, https: domain ? 1 : 0,
    hasCert: !!domain, serverIp: '', url: blogOrigin(cfg) };
}
const BLOG_CSS = `*{box-sizing:border-box}html{scroll-behavior:smooth}
body{--pg:#f6f4ef;margin:0;background:#f6f4ef;color:#26282c;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;-webkit-font-smoothing:antialiased}
a{color:inherit;text-decoration:none}
.nav{max-width:1366px;margin:18px auto 0;padding:0 16px}
.nav-in{background:#fff;border:1px solid #ece7dd;border-radius:16px;padding:10px 18px;display:flex;align-items:center;gap:18px;box-shadow:0 1px 4px rgba(60,50,30,.04)}
.brand{font-weight:700;font-size:17px;white-space:nowrap}
.nav nav{display:flex;gap:4px;margin:0 auto;flex-wrap:wrap;justify-content:center}
.nav nav a{color:#555;font-size:14px;padding:6px 14px;border-radius:999px}
.nav nav a:hover{color:#111;background:#f4f1ea}
.nav nav a.on{background:#2563eb;color:#fff}
.nav-ic{color:#888;font-size:16px;white-space:nowrap}
.layout{position:relative;max-width:1366px;margin:22px auto 0;padding:0 16px 40px;display:grid;grid-template-columns:320px 1fr;gap:20px;align-items:start}
.side{display:flex;flex-direction:column;gap:16px;position:sticky;top:9px}
.card{background:#fff;border:1px solid #ece7dd;border-radius:16px;padding:20px;box-shadow:0 1px 4px rgba(60,50,30,.04)}
.profile{position:relative;text-align:center;padding:28px 20px 22px}
.profile-write{position:absolute;top:14px;right:14px;width:36px;height:36px;border:none;border-radius:50%;background:#eef3fe;color:#2563eb;cursor:pointer;display:flex;align-items:center;justify-content:center;padding:0}
.profile-write:hover{background:#dfeaff;color:#1d4ed8}
.profile-write svg{width:18px;height:18px}
html.dark .profile-write{background:#24304d;color:#8fb0f5}
html.dark .profile-write:hover{background:#2b3a5c;color:#a9c2f8}
.profile-pwd{position:absolute;top:102px;left:14px;width:36px;height:36px;border:none;border-radius:50%;background:#eef3fe;color:#2563eb;cursor:pointer;display:flex;align-items:center;justify-content:center;padding:0}.profile-pwd:hover{background:#dfeaff;color:#1d4ed8}.profile-pwd svg{width:18px;height:18px}html.dark .profile-pwd{background:#24304d;color:#8fb0f5}html.dark .profile-pwd:hover{background:#2b3a5c;color:#a9c2f8}.profile-users{position:absolute;top:58px;left:14px;width:36px;height:36px;border-radius:50%;background:#eef3fe;color:#2563eb;display:flex;align-items:center;justify-content:center}.profile-users:hover{background:#dfeaff;color:#1d4ed8}.profile-users svg{width:18px;height:18px}html.dark .profile-users{background:#24304d;color:#8fb0f5}html.dark .profile-users:hover{background:#2b3a5c;color:#a9c2f8}.profile-images{position:absolute;top:102px;left:14px;width:36px;height:36px;border-radius:50%;background:#eef3fe;color:#2563eb;display:flex;align-items:center;justify-content:center}.profile-images:hover{background:#dfeaff;color:#1d4ed8}.profile-images svg{width:18px;height:18px}html.dark .profile-images{background:#24304d;color:#8fb0f5}html.dark .profile-images:hover{background:#2b3a5c;color:#a9c2f8}.profile-settings{position:absolute;top:14px;left:14px;width:36px;height:36px;border:none;border-radius:50%;background:#eef3fe;color:#2563eb;cursor:pointer;display:flex;align-items:center;justify-content:center;padding:0}
.profile-settings:hover{background:#dfeaff;color:#1d4ed8}
.profile-settings svg{width:18px;height:18px}
html.dark .profile-settings{background:#24304d;color:#8fb0f5}
html.dark .profile-settings:hover{background:#2b3a5c;color:#a9c2f8}
.set-mask{position:fixed;inset:0;background:rgba(20,20,25,.45);display:none;z-index:103;padding:6vh 16px 16px;overflow-y:auto}
.set-mask.open{display:block}
.set-box{max-width:520px;margin:0 auto;background:#fff;border-radius:14px;box-shadow:0 18px 50px rgba(0,0,0,.25);padding:22px 24px;color:#26282c}
.set-box h3{margin:0 0 14px;font-size:18px;font-weight:600}
.set-field{margin-bottom:12px}
.set-field label{display:block;font-size:13px;color:#666;margin-bottom:5px}
.set-field input[type=text],.set-field input[type=number],.set-field textarea{width:100%;box-sizing:border-box;border:1px solid #d8dbe0;border-radius:9px;padding:9px 12px;font-size:14px;font-family:inherit;background:#fff;color:#26282c}
.set-field textarea{resize:vertical;min-height:56px}
.set-check{display:flex;align-items:center;gap:8px;font-size:14px;color:#444}
.set-err{display:none;color:#dc2626;font-size:13px;margin:8px 0}
.set-err.show{display:block}
.set-btns{display:flex;justify-content:flex-end;gap:10px;margin-top:18px}
.set-btns button{border:none;border-radius:9px;padding:9px 18px;font-size:14px;cursor:pointer;font-family:inherit}
.set-cancel{background:#f1f3f5;color:#444}.set-cancel:hover{background:#e7eaee}
.set-save{background:#2563eb;color:#fff}.set-save:hover{background:#1d4ed8}
.set-btns button:disabled{opacity:.6;cursor:default}
html.dark .set-box{background:#22262e;color:#e6e8ec}
html.dark .set-field label{color:#9aa0a8}
html.dark .set-field input[type=text],html.dark .set-field input[type=number],html.dark .set-field textarea{background:#2a2e36;border-color:#3a3f4a;color:#e6e8ec}
html.dark .set-check{color:#c9ced6}
html.dark .set-cancel{background:#2a2e36;color:#c9ced6}
.set-avatar-row{display:flex;align-items:center;gap:12px}
.set-avatar-prev{width:56px;height:56px;border-radius:50%;flex:none;background:linear-gradient(135deg,#2563eb,#7aa5f8);color:#fff;font-size:22px;font-weight:700;display:flex;align-items:center;justify-content:center;overflow:hidden}
.set-avatar-prev img{width:100%;height:100%;object-fit:cover;border-radius:50%}
.set-avatar-main{flex:1;min-width:0;display:flex;gap:8px}
.set-avatar-main input{flex:1;min-width:0}
.set-upload{flex:none;border:1px solid #d8dbe0;background:#f1f3f5;color:#444;border-radius:9px;padding:9px 14px;font-size:14px;cursor:pointer;font-family:inherit}
.set-upload:hover{background:#e7eaee}.set-upload:disabled{opacity:.6;cursor:default}
html.dark .set-upload{background:#2a2e36;border-color:#3a3f4a;color:#c9ced6}
.write-article{padding:28px 32px}
@media(max-width:640px){.write-article{padding:22px 16px}}
.avatar{transition:transform .35s ease,box-shadow .35s ease;width:108px;height:108px;border-radius:50%;margin:6px auto 16px;background:linear-gradient(135deg,#2563eb,#7aa5f8);color:#fff;font-size:42px;font-weight:700;display:flex;align-items:center;justify-content:center;box-shadow:0 0 0 3px #fff,0 0 26px 7px rgba(45,212,191,.45),0 10px 26px rgba(60,50,30,.16)}
.profile h2{margin:0 0 7px;font-size:22px;font-weight:800;letter-spacing:.2px}
.profile p{margin:0;color:#8a8f98;font-size:13px;line-height:1.7}
.stats{display:grid;grid-template-columns:repeat(3,1fr);margin-top:20px;padding-top:16px;border-top:1px solid #f0ece2}
.stats div{text-align:center}.stats span{display:block;font-size:12px;color:#999}.stats b{display:block;font-size:20px;font-weight:800;margin-top:5px}
.side h3{position:relative;margin:0 0 14px;font-size:15px;padding-left:14px;line-height:1}
.side h3::before{content:"";position:absolute;left:0;top:50%;transform:translateY(-50%);width:6px;height:1em;background:#2563eb}
.arch a,.tags a{display:flex;justify-content:space-between;padding:7px 8px;border-radius:8px;font-size:14px;color:#444}
.arch a:hover,.tags a:hover{background:#f6f3ec;color:#2563eb}
.pian-cnt,.arch em,.tags em{font-style:normal;color:#aaa;font-size:12px;font-weight:400;background:#f4f1ea;border-radius:999px;padding:1px 8px;white-space:nowrap;line-height:1.5}
.arch h3{display:flex;align-items:center}.arch h3 .pian-cnt{margin-left:auto}
.arch-list{display:grid;grid-template-columns:repeat(2,1fr);gap:8px}
.arch-list a{display:flex;align-items:center;justify-content:space-between;gap:6px;border:1px solid #d8dbe0;border-radius:4px;padding:7px 10px;font-size:12.5px;color:#444;background:#fff;white-space:nowrap;min-width:0;line-height:1.35}
.arch-list a:hover{border-color:#2563eb;color:#2563eb;background:#f5f8ff}
.tags-list{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}
.tags-list a{display:flex;align-items:center;justify-content:center;text-align:center;border:1px solid #d8dbe0;border-radius:4px;padding:7px 2px;font-size:12.5px;color:#444;background:#fff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;line-height:1.35}
.tags-list a:hover{border-color:#2563eb;color:#2563eb;background:#f5f8ff}
.side h3 .tag-manage-btn{float:right;margin-left:8px;text-decoration:none;border:none;background:#eef3fe;color:#2563eb;border-radius:999px;padding:3px 11px;font-size:12.5px;cursor:pointer;font-family:inherit;line-height:1.5}
.side h3 .tag-manage-btn:hover{background:#dfeaff}
html.dark .side h3 .tag-manage-btn{background:#24304d;color:#8fb0f5}
.tagcloud h3{display:flex;align-items:center}
.side h3 .tag-all-link{float:none;margin-left:auto;color:#aaa;background:#f4f1ea;font-size:12px;padding:1px 8px;line-height:1.5}
.side h3 .tag-all-link:hover{background:#ece7dd;color:#888}
html.dark .side h3 .tag-all-link{background:#2a2e36;color:#9aa0a8}
html.dark .side h3 .tag-all-link:hover{background:#343945;color:#c9ced6}
.tag-err{display:none;color:#dc2626;font-size:13px;margin:6px 0}
.tag-err.show{display:block}
.tag-rows{overflow-y:auto;margin-top:8px}
.tag-row{display:flex;align-items:center;gap:8px;padding:8px 0;border-bottom:1px solid #f0ece2}
.tag-row .tag-drag{cursor:grab;color:#b6b0a2;font-size:16px;line-height:1;padding:6px 2px;touch-action:none;user-select:none;-webkit-user-select:none}
.tag-row .tag-drag:active{cursor:grabbing}
.tag-row.dragging{opacity:.55;background:#f5f8ff}
.tag-row input{flex:1;min-width:0;border:1px solid #d8dbe0;border-radius:8px;padding:7px 10px;font-size:14px;background:#fff;color:#26282c;outline:none;font-family:inherit}
.tag-row input:focus{border-color:#2563eb}
.tag-row .tag-name{flex:1;min-width:0;font-size:14px;color:#26282c;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding:6px 2px}
.tag-rename-inp{width:100%;box-sizing:border-box;margin-top:14px;border:1px solid #d8dbe0;border-radius:8px;padding:9px 11px;font-size:14px;background:#fff;color:#26282c;outline:none;font-family:inherit}
.tag-rename-inp:focus{border-color:#2563eb}
.delete-confirm.tag-rename-confirm{background:#2563eb}.delete-confirm.tag-rename-confirm:hover{background:#1d4ed8}
html.dark .tag-row .tag-name{color:#e6e8ec}
html.dark .tag-rename-inp{background:#1f2229;border-color:#3a3f48;color:#e6e8ec}
.tag-row .tag-cnt{white-space:nowrap}
.tag-row button{border:none;border-radius:8px;padding:7px 13px;font-size:13.5px;cursor:pointer;font-family:inherit;white-space:nowrap}
.tag-row .tag-save{background:#eff6ff;color:#2563eb}.tag-row .tag-save:hover{background:#dbeafe}
.tag-row .tag-del{background:#fef2f2;color:#dc2626}.tag-row .tag-del:hover{background:#fee2e2}
.tag-row .tag-hot{background:#f1f3f5;color:#9aa0a8}.tag-row .tag-hot:hover{background:#e9ecef}
.tag-row .tag-hot.on{background:#f97316;color:#fff;box-shadow:0 2px 8px rgba(249,115,22,.35)}.tag-row .tag-hot.on:hover{background:#ea580c}
.tag-row button:disabled{opacity:.55;cursor:default}
.delete-mask.tag-del-mask{z-index:110}
.tag-del-rep{display:flex;align-items:center;gap:8px;margin-top:16px;font-size:14px;color:#444;flex-wrap:wrap}
.tag-del-rep input[type=text]{flex:1;min-width:140px;border:1px solid #d8dbe0;border-radius:8px;padding:8px 10px;font-size:14px;background:#fff;color:#26282c;outline:none;font-family:inherit}
.tag-del-rep input[type=text]:focus{border-color:#2563eb}
.tag-del-rep input[type=text]:disabled{background:#f6f6f6;color:#aaa}
.tag-del-rep-wrap{position:relative;flex:1;min-width:140px;display:flex}
.tag-del-rep-wrap input[type=text]{width:100%;box-sizing:border-box;padding-right:30px}
.tag-del-rep-arrow{position:absolute;right:11px;top:50%;transform:translateY(-50%);color:#666;font-size:11px;pointer-events:none}
.tag-del-list{position:absolute;left:0;right:0;top:calc(100% + 6px);background:#fff;border-radius:12px;box-shadow:0 12px 36px rgba(0,0,0,.18),0 2px 8px rgba(0,0,0,.08);padding:8px 0;max-height:224px;overflow-y:auto;z-index:20;display:none}
.tag-del-list.open{display:block}
.tag-del-opt{padding:13px 22px;font-size:15px;font-weight:600;color:#26282c;cursor:pointer;line-height:1.4;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tag-del-opt:hover{background:#f5f7fa}
html.dark .tag-del-list{background:#22262e;box-shadow:0 12px 36px rgba(0,0,0,.5)}
html.dark .tag-del-opt{color:#e6e8ec}html.dark .tag-del-opt:hover{background:#2a2e36}
html.dark .tag-del-rep{color:#c9ced6}
html.dark .tag-del-rep input[type=text]{background:#1f2229;border-color:#3a3f48;color:#e6e8ec}
html.dark .tag-row{border-color:#333945}
html.dark .tag-row input{background:#1f2229;border-color:#3a3f48;color:#e6e8ec}
html.dark .tag-row .tag-save{background:#1e2a3d;color:#93c5fd}html.dark .tag-row .tag-save:hover{background:#24344d}
html.dark .tag-row .tag-del{background:#3a2428;color:#fca5a5}
html.dark .tag-row .tag-hot{background:#2a2e36;color:#8a8f98}
html.dark .tag-row .tag-hot.on{background:#f97316;color:#fff;box-shadow:0 2px 8px rgba(249,115,22,.35)}
.posts{display:flex;flex-direction:column;gap:14px;min-width:0}
.post{background:#fff;border:1px solid #ece7dd;border-radius:16px;padding:18px 22px;box-shadow:0 1px 4px rgba(60,50,30,.04);transition:border-color .15s}
.post{position:relative;transition:transform .25s ease,box-shadow .25s ease,border-color .25s ease}
.post::before{content:'';position:absolute;left:0;top:18px;bottom:18px;width:4px;border-radius:0 4px 4px 0;background:#2563eb;opacity:0;transform:scaleY(.4);transition:opacity .25s ease,transform .25s ease}
.post:hover{border-color:#d9e2f5;transform:translateY(-4px);box-shadow:0 14px 32px rgba(37,99,235,.13),0 4px 12px rgba(60,50,30,.08)}
.post:hover::before{opacity:1;transform:scaleY(1)}
.post:hover h2 a{color:#2563eb}
.profile:hover .avatar{transform:scale(1.07);box-shadow:0 0 0 3px #fff,0 0 42px 14px rgba(45,212,191,.65),0 14px 30px rgba(60,50,30,.2)}
.meta{color:#9aa0a8;font-size:13px;margin-bottom:7px;display:flex;align-items:center;gap:7px;flex-wrap:wrap}
.meta .mi{display:inline-flex;align-items:center;gap:5px}
.meta .mi svg{width:14px;height:14px;flex:none;color:#9aa0a8}
.meta .mi-sep{color:#c4c9d1}
.post h2{font-size:16px;line-height:1.4;margin:0 0 7px;font-weight:700}
.post h2 a:hover{color:#2563eb}
.pin-badge{display:inline-block;background:#2563eb;color:#fff;font-size:12px;font-weight:600;line-height:1;padding:4px 7px;border-radius:4px;margin-right:8px;vertical-align:2px}
.private-badge{display:inline-block;background:#6b7280;color:#fff;font-size:12px;font-weight:600;line-height:1;padding:4px 7px;border-radius:4px;margin-right:8px;vertical-align:2px}
.post .sum{margin:0;color:#6b7078;line-height:1.7;font-size:14.5px;display:-webkit-box;-webkit-line-clamp:1;-webkit-box-orient:vertical;overflow:hidden}
.post-foot{display:flex;justify-content:space-between;align-items:center;margin-top:12px}
.tag{font-size:13px;color:#2563eb;background:#eef3fe;border-radius:999px;padding:4px 12px}
.read{font-size:14px;color:#555}.read:hover{color:#2563eb}
.post.has-cover{display:flex;gap:20px;align-items:stretch}
.post-cover{flex:0 0 160px;width:160px;height:120px;align-self:center;position:relative;border-radius:10px;overflow:hidden;display:block}
.post-cover img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;object-position:center;display:block}
@media(min-width:701px){.post[data-blog-wide="1"]{flex-direction:row-reverse}.post[data-blog-wide="1"] .post-cover{flex:0 1 280px;width:280px;max-width:42%;height:auto;aspect-ratio:2.35/1;align-self:center}}
.post-main{flex:1;min-width:0;display:flex;flex-direction:column}
.post.has-cover .post-foot{margin-top:auto;padding-top:12px}
@media(max-width:640px){.post.has-cover{flex-direction:column;align-items:stretch}.post-cover{flex:none;width:100%;height:150px}}
.empty{background:#fff;border:1px dashed #ddd6c8;border-radius:16px;color:#999;padding:56px 0;text-align:center}
.article{background:#fff;border:1px solid #ece7dd;border-radius:16px;padding:18px 40px 36px;box-shadow:0 1px 4px rgba(60,50,30,.04);min-width:0;max-width:100%;box-sizing:border-box}
.article h1{font-size:23px;line-height:1.4;margin:0 0 14px}
.back{font-size:14px;color:#888;display:inline-block;margin-bottom:16px}.back:hover{color:#2563eb}
.art-top{display:flex;justify-content:space-between;align-items:center;gap:16px;margin-bottom:10px}
.art-head{position:sticky;top:9px;z-index:60;background:#fff;margin:-19px -41px 22px;padding:18px 40px 16px;border:1px solid #ece7dd;border-bottom:none;border-radius:16px 16px 0 0}.art-head::after{content:"";position:absolute;left:40px;right:40px;bottom:0;height:1px;background:#e5e7eb}.art-head::before{content:"";position:absolute;left:-2px;right:-2px;top:-10px;height:25px;pointer-events:none;background:radial-gradient(circle at 17px 25px,transparent 15.5px,var(--pg) 16px) left top/17px 25px no-repeat,radial-gradient(circle at 0px 25px,transparent 15.5px,var(--pg) 16px) right top/17px 25px no-repeat,linear-gradient(var(--pg),var(--pg)) left top/100% 9px no-repeat}
.art-head .art-sub{margin-bottom:0}
html.dark .art-head{background:#1f2229;border-color:#2c3038}html.dark .art-head::after{background:#343945}
@media(max-width:820px){.art-head{margin:-14px -21px 20px;padding:13px 20px 14px}.art-head::after{left:20px;right:20px}}
@media(max-width:640px){.art-head{margin:-12px -17px 18px;padding:11px 16px 12px;border-radius:14px 14px 0 0}.art-head::before{height:23px;background:radial-gradient(circle at 15px 23px,transparent 13.5px,var(--pg) 14px) left top/15px 23px no-repeat,radial-gradient(circle at 0px 23px,transparent 13.5px,var(--pg) 14px) right top/15px 23px no-repeat,linear-gradient(var(--pg),var(--pg)) left top/100% 9px no-repeat}.art-head::after{left:16px;right:16px}.art-head .art-sub{margin-bottom:0}}
.art-top .back{margin-bottom:0}
.art-actions{display:flex;align-items:center;gap:8px;margin-left:auto}
.share-btn{font-size:13px;color:#9aa0a8;background:#eef3fe;border:none;border-radius:999px;padding:5px 14px;cursor:pointer;font-family:inherit;white-space:nowrap}.share-btn:hover{background:#dfeaff}html.dark .share-btn{background:#24304d;color:#9aa0a8}
.art-top .meta{margin-bottom:0;justify-content:flex-end}
.article h1.art-title{position:relative;padding-left:20px;margin:0 0 14px;line-height:1.15}
.article h1.art-title::before{content:"";position:absolute;left:0;top:.075em;width:6px;height:1em;background:#2563eb}
.art-sub{display:flex;align-items:center;gap:18px;flex-wrap:wrap;color:#9aa0a8;font-size:13px;margin-bottom:22px}
.art-sub .mi{display:inline-flex;align-items:center;gap:5px}
.art-sub .mi svg{width:14px;height:14px;flex:none;color:#9aa0a8}
.art-sub .tag{color:#9aa0a8}html.dark .art-sub .tag{color:#9aa0a8}
.art-sub .edit-link{display:inline-block;font-size:13px;color:#9aa0a8;background:#eef3fe;border-radius:999px;padding:4px 12px;line-height:1.4}
.art-sub .edit-link svg{width:14px;height:14px;flex:none}
.art-sub .edit-link:hover{background:#dfeaff;color:#9aa0a8}
html.dark .art-sub .edit-link{background:#24304d;color:#9aa0a8}
html.dark .art-sub .edit-link:hover{background:#2b3a5c;color:#9aa0a8}
.art-sub .edit-link{cursor:pointer;border:none;font-family:inherit}.art-sub #editLink{margin-left:auto}
.art-sub .delete-link{display:inline-block;font-size:13px;color:#9aa0a8;background:#fef2f2;border:none;border-radius:999px;padding:4px 12px;line-height:1.4;cursor:pointer;font-family:inherit}
.art-sub .delete-link:hover{background:#fee2e2;color:#9aa0a8}
html.dark .art-sub .delete-link{background:#3a2428;color:#9aa0a8}
html.dark .art-sub .delete-link:hover{background:#4a2b30;color:#9aa0a8}
.delete-mask{position:fixed;inset:0;background:rgba(20,20,25,.45);display:none;z-index:101;padding:18vh 16px 16px}
.delete-mask.open{display:block}
.delete-box{max-width:380px;margin:0 auto;background:#fff;border-radius:14px;box-shadow:0 18px 50px rgba(0,0,0,.25);padding:24px;color:#26282c}
.delete-box h3{margin:0 0 10px;font-size:18px;font-weight:600}
.delete-box p{margin:0;color:#666;font-size:14px;line-height:1.7;word-break:break-word}
.delete-err{display:none;margin-top:12px;color:#dc2626;font-size:13px;line-height:1.5}
.delete-err.show{display:block}
.delete-btns{display:flex;justify-content:flex-end;gap:10px;margin-top:22px}
.delete-btns button{border:none;border-radius:9px;padding:9px 18px;font-size:14px;cursor:pointer;font-family:inherit}
.delete-cancel{background:#f1f3f5;color:#444}.delete-cancel:hover{background:#e7eaee}
.delete-confirm{background:#dc2626;color:#fff}.delete-confirm:hover{background:#b91c1c}
.delete-btns button:disabled{opacity:.6;cursor:default}
html.dark .delete-box{background:#22262e;color:#e6e8ec}
html.dark .delete-box p{color:#9aa0a8}
html.dark .delete-cancel{background:#2a2e36;color:#c9ced6}
html.dark .delete-cancel:hover{background:#343945}
.inline-edit{display:none;margin:0 0 22px}
.inline-edit.open{display:block}
#ieVditor{min-height:300px}
@media(min-width:701px){#ieVditor{height:calc(100vh - 176px)!important;min-height:calc(100vh - 176px)!important;max-height:calc(100vh - 176px)!important;flex:0 0 auto!important;flex-shrink:0!important;overflow:hidden}#ieVditor .vditor-content{flex:0 0 auto!important;flex-shrink:0!important;height:calc(100vh - 213px)!important;max-height:calc(100vh - 213px)!important;overflow:hidden;position:relative}#ieVditor .vditor-ir,#ieVditor .vditor-wysiwyg{flex:1 1 auto;height:100%!important;min-height:0!important;overflow:hidden;position:relative}#ieVditor .vditor-ir pre.vditor-reset,#ieVditor .vditor-wysiwyg pre.vditor-reset{position:absolute!important;inset:0!important;height:auto!important;max-height:none!important;overflow-y:auto!important;overscroll-behavior:auto;box-sizing:border-box}#ieVditor .vditor-sv{height:100%;min-height:0!important;overflow:hidden}#ieVditor .vditor-sv textarea{height:100%!important;overflow-y:auto!important;overscroll-behavior:auto}#ieVditor .vditor-preview{height:100%;overflow-y:auto!important;overscroll-behavior:auto}}@media(min-width:701px){#blogWriteSection #ieVditor{height:calc(100vh - 176px)!important;min-height:calc(100vh - 176px)!important;max-height:calc(100vh - 176px)!important}#blogWriteSection #ieVditor .vditor-content{height:calc(100vh - 213px)!important;min-height:calc(100vh - 213px)!important;max-height:calc(100vh - 213px)!important;flex:0 0 auto!important;flex-shrink:0!important}#blogWriteSection,.write-article{flex:none!important;flex-shrink:0!important;align-self:flex-start!important}html.ie-editing .foot{display:none!important}html.ie-editing .layout{padding-bottom:12px!important}}
#ieVditor .vditor-toolbar.ie-toolbar-fixed{position:fixed;z-index:55;box-sizing:border-box;background:#f6f8fa;box-shadow:0 4px 14px rgba(0,0,0,.12)}html.dark #ieVditor .vditor-toolbar.ie-toolbar-fixed{background:#262a31}
@media(max-width:700px){#ieVditor{min-height:600px}#ieVditor.vditor,#ieVditor .vditor{height:auto!important}#ieVditor .vditor-content,#ieVditor .vditor-ir,#ieVditor .vditor-wysiwyg,#ieVditor .vditor-sv,#ieVditor .vditor-preview{height:auto!important;overflow:visible!important}#ieVditor .vditor-resize{display:none!important}#ieVditor .vditor-toolbar.ie-toolbar-fixed{position:fixed;z-index:55;box-sizing:border-box;background:#f6f8fa;box-shadow:0 4px 14px rgba(0,0,0,.12)}html.dark #ieVditor .vditor-toolbar.ie-toolbar-fixed{background:#262a31}}
#ieVditor:empty{border:1px dashed #d8dbe0;border-radius:10px;display:flex;align-items:center;justify-content:center;color:#8a8f98;font-size:14px}
#ieVditor:empty::before{content:'编辑器加载中…'}
.inline-edit .ie-row{display:flex;gap:10px;margin-bottom:10px;flex-wrap:wrap}
.inline-edit .ie-forward-row{display:flex;gap:10px;margin-bottom:10px}
.inline-edit .ie-forward-row input{flex:1;min-width:0}
.inline-edit .ie-forward-btn{border:1px solid #2563eb;background:#2563eb;color:#fff;border-radius:9px;padding:8px 18px;font-size:14px;cursor:pointer;white-space:nowrap;font-family:inherit}
.inline-edit .ie-forward-btn:disabled{opacity:.55;cursor:default}
.inline-edit input{flex:1;min-width:160px;border:1px solid #d8dbe0;border-radius:9px;padding:9px 12px;font-size:15px;background:#fff;color:#26282c;outline:none}
.inline-edit input:focus{border-color:#2563eb}
.inline-edit .ie-tag-wrap{position:relative;flex:0 1 280px;min-width:180px}
.inline-edit .ie-tag{width:100%;box-sizing:border-box}
.ie-tag-panel{position:absolute;top:calc(100% + 6px);left:0;width:min(380px,82vw);z-index:1000;display:none;flex-wrap:wrap;gap:6px;max-height:220px;overflow-y:auto;padding:10px;background:#fff;border:1px solid #d8dbe0;border-radius:10px;box-shadow:0 10px 28px rgba(0,0,0,.16)}
.ie-tag-panel.open{display:flex}
.ie-tag-chip{border:1px solid #d8dbe0;background:transparent;color:#26282c;border-radius:999px;padding:4px 11px;font-size:13px;line-height:1.5;cursor:pointer}
.ie-tag-chip:hover{border-color:#2563eb;color:#2563eb}
.ie-tag-chip.on{background:#2563eb;border-color:#2563eb;color:#fff}
.ie-tag-empty{color:#8a8f98;font-size:13px}
html.dark .ie-tag-panel{background:#262a31;border-color:#3a3f48}
html.dark .ie-tag-chip{border-color:#3a3f48;color:#e6e8ec}
html.dark .ie-tag-chip.on{background:#2563eb;border-color:#2563eb;color:#fff}
.post-tags{display:flex;gap:6px;flex-wrap:wrap}
.inline-edit .ie-btns{display:flex;gap:10px;justify-content:flex-end;align-items:center;margin-top:12px}
.inline-edit .ie-msg{margin-right:auto;color:#c0392b;font-size:13px}
.ie-btn{border:1px solid #d8dbe0;background:#fff;border-radius:9px;padding:8px 22px;font-size:14px;cursor:pointer;color:#26282c}
.ie-btn.primary{background:#2563eb;border-color:#2563eb;color:#fff}
.ie-btn:disabled{opacity:.55;cursor:default}
html.dark .inline-edit input,html.dark .ie-btn{background:#262a31;border-color:#3a3f48;color:#e6e8ec}
html.dark .ie-btn.primary{background:#2563eb;color:#fff}
html.dark .art-sub{color:#9aa0a8}
@media(max-width:640px){.art-top{align-items:flex-start}.art-top .meta{justify-content:flex-end}}
.body{line-height:1.95;font-size:16px;word-break:normal;overflow-wrap:break-word;color:#2e3238;min-width:0;max-width:100%}
.body h2{font-size:22px;margin:34px 0 12px}.body h3{font-size:18px;margin:28px 0 10px}
.body p{margin:14px 0}.body img{width:auto;max-width:min(700px,100%);max-height:900px;height:auto;border-radius:12px;display:block;margin:18px auto}
.body img{cursor:zoom-in}.body video{max-width:100%;display:block;margin:18px auto;border-radius:12px;background:#000}
.body .blog-attach{display:flex;align-items:center;gap:12px;max-width:560px;margin:18px auto;padding:12px 16px;border:1px solid #e3e0d8;border-radius:12px;background:#faf8f3;color:inherit;text-decoration:none}
.body .blog-attach:hover{border-color:#2563eb}
.body .blog-attach-ext{flex:none;font-size:12px;font-weight:700;color:#fff;background:#2563eb;border-radius:8px;padding:8px 10px;letter-spacing:.5px}
.body .blog-attach-main{flex:1;min-width:0;display:flex;flex-direction:column}
.body .blog-attach-name{font-weight:600;word-break:break-all}
.body .blog-attach-size{font-size:12px;color:#888}
.body .blog-attach-dl{flex:none;color:#2563eb;font-size:14px}
html.dark .body .blog-attach{background:#20242e;border-color:#333945}
.lb-mask{position:fixed;inset:0;background:rgba(10,12,16,.93);z-index:9999;display:none;align-items:center;justify-content:center;overflow:hidden;touch-action:none}
.lb-mask.on{display:flex}
.lb-img{max-width:96vw;max-height:96vh;border-radius:6px;user-select:none;-webkit-user-drag:none;cursor:grab;will-change:transform}
.lb-img.drag{cursor:grabbing}
.lb-bar{position:absolute;top:14px;right:16px;display:flex;gap:8px;z-index:2}
.lb-btn{width:40px;height:40px;border:0;border-radius:50%;background:rgba(255,255,255,.14);color:#fff;font-size:19px;line-height:1;cursor:pointer;display:flex;align-items:center;justify-content:center}
.lb-btn:hover{background:rgba(255,255,255,.28)}
.lb-nav{position:absolute;top:50%;transform:translateY(-50%);z-index:2}
.lb-prev{left:14px}.lb-next{right:14px}
.lb-count{position:absolute;bottom:16px;left:50%;transform:translateX(-50%);color:rgba(255,255,255,.85);font-size:13px;z-index:2}
@media(max-width:700px){.lb-nav{display:none}}
.body pre{background:#f6f8fa;padding:16px;border-radius:10px;overflow:auto;font-size:13px;line-height:1.65;max-width:100%;box-sizing:border-box;white-space:pre}
.body blockquote{border-left:3px solid #e6e0d2;margin:16px 0;padding:2px 16px;color:#777}
.body code{background:#f2efe8;padding:1px 6px;border-radius:5px;font-size:.92em;font-family:ui-monospace,Consolas,monospace;overflow-wrap:anywhere;word-break:break-word}
.body pre code{background:none;padding:0}
.body a{color:#2563eb;overflow-wrap:anywhere;word-break:break-word}.body a:hover{text-decoration:underline}.body a[href^="http"]:not(:has(img))::after{content:" ↗";font-size:1em;vertical-align:baseline}
.table-wrap{max-width:100%;overflow-x:auto;margin:16px 0;-webkit-overflow-scrolling:touch}
.body table{border-collapse:collapse;width:100%;min-width:640px;max-width:none;table-layout:auto;margin:0;font-size:14px}
.body th,.body td{border:1px solid #e8e2d4;padding:8px 10px;text-align:left;white-space:normal;word-break:normal;overflow-wrap:break-word;vertical-align:top}
.body th a,.body td a,.body th code,.body td code{overflow-wrap:anywhere;word-break:break-word}.body th{background:#faf8f2}
.body hr{border:none;border-top:1px solid #eee7d8;margin:5px 0}
.body ul,.body ol{padding-left:24px}
.foot{max-width:1366px;margin:0 auto;padding:8px 16px 36px;color:#26282c;font-size:16px;font-weight:400;display:flex;justify-content:space-between}
@media(max-width:820px){.layout{grid-template-columns:1fr}.side{position:static}.article{padding:13px 20px 26px}.post{padding:20px}.nav nav a{padding:6px 10px}}
.nav-btns{display:flex;gap:2px;align-items:center}
.nav-btn{border:none;background:none;cursor:pointer;color:#666;width:36px;height:36px;border-radius:50%;display:flex;align-items:center;justify-content:center;padding:0}
.nav-btn:hover{background:#f4f1ea;color:#111}
.nav-btn svg{width:19px;height:19px}
.login-mask{position:fixed;inset:0;background:rgba(20,20,25,.45);display:none;z-index:100;padding:16vh 16px 16px}
.login-mask.open{display:block}
.login-box{max-width:360px;margin:0 auto;background:#fff;border-radius:14px;box-shadow:0 18px 50px rgba(0,0,0,.25);padding:24px 24px 22px;position:relative;color:#26282c}
.login-box h3{margin:0 0 18px;font-size:18px;font-weight:600}
.login-x{position:absolute;top:12px;right:12px;border:none;background:none;cursor:pointer;color:#999;width:32px;height:32px;border-radius:50%;font-size:18px;line-height:1}
.login-x:hover{background:#f4f1ea;color:#111}
.login-box label{display:block;font-size:13px;color:#666;margin:0 0 6px}
.login-box input{width:100%;box-sizing:border-box;border:1px solid #d8dbe0;border-radius:9px;padding:10px 12px;font-size:15px;margin-bottom:14px;outline:none;background:#fff;color:#26282c}
.login-box input:focus{border-color:#2563eb;box-shadow:0 0 0 3px rgba(37,99,235,.15)}
.login-err{display:none;color:#c0392b;font-size:13px;margin:-4px 0 12px;line-height:1.5}
.login-err.show{display:block}
.login-submit{width:100%;border:none;background:#2563eb;color:#fff;border-radius:9px;padding:11px;font-size:15px;cursor:pointer}
.login-submit:hover{background:#1d4ed8}
.login-submit:disabled{opacity:.6;cursor:default}
html.dark .login-box{background:#22262e;color:#e6e8ec}
html.dark .login-box label{color:#9aa0a8}
html.dark .login-box input{background:#262a31;border-color:#3a3f48;color:#e6e8ec}
html.dark .login-x:hover{background:#2a2e36;color:#fff}
.ic-sun{display:none}
html.dark .ic-sun{display:block}
html.dark .ic-moon{display:none}
.srch-mask{position:fixed;inset:0;background:rgba(20,20,25,.45);display:none;z-index:99;padding:12vh 16px 16px}
.srch-mask.open{display:block}
.srch-box{max-width:560px;margin:0 auto;background:#fff;border-radius:14px;overflow:hidden;box-shadow:0 18px 50px rgba(0,0,0,.25)}
.srch-box input{width:100%;border:none;outline:none;font-size:16px;padding:16px 18px;border-bottom:1px solid #eee;background:transparent;color:inherit}
.srch-res{max-height:52vh;overflow:auto}
.srch-res a{display:block;padding:12px 18px;border-bottom:1px solid #f3f1ea}
.srch-res a:hover{background:#f7f9ff}
.srch-res b{display:block;font-size:15px;margin-bottom:3px}
.srch-res span{font-size:13px;color:#8a8f98;line-height:1.6;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.srch-none{padding:26px;text-align:center;color:#aaa;font-size:14px}
html.dark body{--pg:#16181d;background:#16181d;color:#e6e8ec}
html.dark .nav-in,html.dark .card,html.dark .post,html.dark .article{background:#1f2229;border-color:#2c3038;box-shadow:none}
html.dark .empty{background:#1f2229;border-color:#33373f;color:#777}
html.dark .nav nav a{color:#b9bec7}
html.dark .nav nav a:hover{background:#2a2e36;color:#fff}
html.dark .nav nav a.on{background:#2563eb;color:#fff}
html.dark .nav-btn{color:#b9bec7}
html.dark .nav-btn:hover{background:#2a2e36;color:#fff}
html.dark .profile p,html.dark .meta,html.dark .post .sum{color:#9aa0a8}
html.dark .stats{border-top-color:#2c3038}
html.dark .stats span{color:#8a8f98}
html.dark .arch a,html.dark .tags a{color:#c9ced6}
html.dark .arch a:hover,html.dark .tags a:hover{background:#2a2e36;color:#7aa5f8}
html.dark .pian-cnt,html.dark .arch em,html.dark .tags em{background:#2a2e36;color:#9aa0a8}
html.dark .arch-list a{background:#1f2229;border-color:#3a3f48;color:#c9ced6}
html.dark .arch-list a:hover{border-color:#2563eb;color:#7aa5f8;background:#232a3a}
html.dark .tags-list a{background:#1f2229;border-color:#3a3f48;color:#c9ced6}
html.dark .tags-list a:hover{border-color:#2563eb;color:#7aa5f8;background:#232a3a}
html.dark .post:hover{border-color:#3a4a6b}
html.dark .post h2 a:hover{color:#7aa5f8}
html.dark .tag{background:#24304d;color:#8fb0f5}
html.dark .read{color:#b9bec7}
html.dark .read:hover{color:#7aa5f8}
html.dark .back{color:#9aa0a8}
html.dark .body{color:#d8dce2}
html.dark .body pre{background:#14161a}
html.dark .body code{background:#2a2e36}
html.dark .body pre code{background:none}
html.dark .body blockquote{border-left-color:#3a3f48;color:#9aa0a8}
html.dark .body th,html.dark .body td{border-color:#33373f}
html.dark .body th{background:#262a31}
html.dark .body hr{border-top-color:#2c3038}
html.dark .body a{color:#7aa5f8}
html.dark .foot{color:#e6e8ec}
html.dark .srch-box{background:#22262e;color:#e6e8ec}
html.dark .srch-box input{border-bottom-color:#33373f}
html.dark .srch-res a{border-bottom-color:#2c3038}
html.dark .srch-res a:hover{background:#2a2e36}
html.dark .srch-res span{color:#9aa0a8}
.toc{max-height:46vh;overflow:auto}
.toc a{display:block;padding:6px 8px;border-radius:8px;font-size:13px;color:#666;line-height:1.5}
.toc a:hover{background:#f6f3ec;color:#2563eb}
.toc a.on{color:#2563eb;background:#eef3fe;font-weight:600}
.toc a.lv3{padding-left:22px}.toc a.lv4{padding-left:36px}.toc a.lv5{padding-left:48px}
.toc h3{position:relative;margin:0 0 14px;font-size:15px;padding-left:14px;line-height:1}
.toc h3::before{content:"";position:absolute;left:0;top:50%;transform:translateY(-50%);width:6px;height:1em;background:#2563eb}
.toc-rail{display:none}
@media(min-width:1800px){.toc-rail{display:block;position:absolute;top:0;bottom:0;left:calc(100% + 4px);width:200px;z-index:50}.toc-rail .toc{position:sticky;top:9px;max-height:calc(100vh - 36px);overflow:auto}}
@media(max-width:1799px){.toc-rail{display:none!important}}
.ie-toc{position:fixed;z-index:55;width:200px;display:none;background:#fff;border:1px solid #ece7dd;border-radius:12px;padding:16px 14px;box-sizing:border-box;max-height:calc(100vh - 36px);overflow:auto}html.dark .ie-toc{background:#1f2229;border-color:#33373f}.ie-toc a{cursor:pointer}html.ie-editing .toc-rail{display:none!important}
.body h2,.body h3,.body h4,.body h5{scroll-margin-top:24px}
.code-wrap{position:relative}
.code-wrap pre{margin:16px 0}
.copy-btn{position:absolute;top:8px;right:8px;border:1px solid #e3ded2;background:#fff;color:#666;border-radius:7px;padding:3px 10px;font-size:12px;cursor:pointer;opacity:0;transition:opacity .15s}
.code-wrap:hover .copy-btn{opacity:1}
.copy-btn:hover{color:#2563eb;border-color:#2563eb}
.pager{display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-top:20px}
.pager a,.pager span{display:block;border:1px solid #ece7dd;border-radius:12px;padding:16px 18px;background:#fff}
.pager small{display:block;color:#9aa0a8;font-size:12px;margin-bottom:6px}
.pager b{font-size:15px;line-height:1.5}
.pager a:hover{border-color:#2563eb;color:#2563eb}
.pager .next{text-align:right}
.page-title{position:relative;font-size:24px;margin:0 0 18px;padding-left:14px;line-height:1}
.page-title::before{content:"";position:absolute;left:0;top:50%;transform:translateY(-50%);width:6px;height:1em;background:#2563eb}
.page-head{display:flex;align-items:center;justify-content:space-between;gap:16px}.page-head .page-title{margin:0}
.user-admin{margin-top:4px}.user-toolbar{display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:12px}.user-tabs{display:flex;gap:8px}.user-tab{border:none;background:#eef3fe;color:#2563eb;border-radius:999px;padding:5px 16px;font-size:13.5px;cursor:pointer;font-family:inherit}.user-tab.on{background:#2563eb;color:#fff}.user-add{border:none;background:#2563eb;color:#fff;border-radius:999px;padding:6px 18px;font-size:13.5px;cursor:pointer;font-family:inherit}.user-table{width:100%;border-collapse:collapse;font-size:14px}.user-table th,.user-table td{padding:10px 8px;border-bottom:1px solid #f0ece2;text-align:left;vertical-align:middle}.user-table th{color:#9aa0a8;font-weight:600;font-size:13px}.user-table .ops{white-space:nowrap}.user-table .ops button{border:1px solid #e3e6ea;background:#f4f5f7;color:#4b5563;cursor:pointer;font-family:inherit;font-size:13px;padding:5px 14px;border-radius:6px;margin-right:8px}.user-table .ops button:hover{background:#e9ebef}.user-table .ops button.dgr{background:#fdf0f0;border-color:#f3c2c2;color:#e05252}.user-table .ops button.dgr:hover{background:#fbe3e3}html.dark .user-table .ops button{background:#262b33;border-color:#333945;color:#cbd5e1}html.dark .user-table .ops button.dgr{background:#3a2326;border-color:#5b3238;color:#f08a8a}.perm-switch{position:relative;display:inline-block;width:40px;height:22px;vertical-align:middle}.perm-switch input{opacity:0;width:0;height:0}.perm-switch i{position:absolute;inset:0;background:#d1d5db;border-radius:999px;transition:.2s;cursor:pointer}.perm-switch i:before{content:'';position:absolute;width:18px;height:18px;left:2px;top:2px;background:#fff;border-radius:50%;transition:.2s}.perm-switch input:checked+i{background:#2563eb}.perm-switch input:checked+i:before{transform:translateX(18px)}.perm-switch input:disabled+i{opacity:.45;cursor:default}html.dark .user-table th,html.dark .user-table td{border-bottom-color:#2c3038}@media(max-width:760px){.user-table{font-size:13px}.user-table th,.user-table td{padding:8px 4px}}
.ua-mask{display:none;position:fixed;inset:0;background:rgba(15,23,42,.45);z-index:120;align-items:flex-start;justify-content:center;padding:48px 16px;box-sizing:border-box}.ua-mask.open{display:flex}.ua-box{background:#fff;border-radius:14px;width:680px;max-width:100%;padding:22px 26px 20px;box-shadow:0 18px 50px rgba(0,0,0,.22);box-sizing:border-box}.ua-head{display:flex;justify-content:space-between;align-items:center;margin-bottom:8px}.ua-head h3{margin:0;font-size:17px}.ua-close{border:none;background:none;font-size:20px;color:#9aa0a8;cursor:pointer;line-height:1}.ua-row{display:flex;align-items:center;gap:16px;padding:13px 0;border-bottom:1px solid #eef0f3}.ua-row label{width:110px;flex:none;font-size:14px;color:#374151}.ua-row label i{color:#dc2626;font-style:normal}.ua-row input{flex:1;min-width:0;border:1px solid #d7dce3;border-radius:8px;padding:9px 12px;font-size:14px;font-family:inherit;box-sizing:border-box;background:#fff;color:inherit}.ua-err{display:none;color:#dc2626;font-size:13px;padding-top:10px}.ua-err.show{display:block}.ua-btns{display:flex;justify-content:flex-end;gap:10px;padding-top:16px}.ua-cancel{border:1px solid #d7dce3;background:#fff;border-radius:8px;padding:8px 20px;cursor:pointer;font-family:inherit;font-size:14px}.ua-save{border:none;background:#2563eb;color:#fff;border-radius:8px;padding:8px 20px;cursor:pointer;font-family:inherit;font-size:14px}.ua-save:disabled{opacity:.6}html.dark .ua-box{background:#1f2229}html.dark .ua-row{border-bottom-color:#2c3038}html.dark .ua-row label{color:#cbd5e1}html.dark .ua-row input{background:#171a20;border-color:#333945}html.dark .ua-cancel{background:#1f2229;color:#e5e7eb;border-color:#333945}@media(max-width:640px){.ua-row{flex-direction:column;align-items:stretch;gap:6px}.ua-row label{width:auto}}
.tag-page-head{display:flex;align-items:center;justify-content:space-between;gap:16px}.tag-page-manage{flex:none;border:none;background:#2563eb;color:#fff;border-radius:999px;padding:6px 18px;font-size:13.5px;cursor:pointer;font-family:inherit;line-height:1.5}.tag-page-manage:hover{background:#1d4ed8}html.dark .tag-page-manage{background:#2563eb;color:#fff}.tag-admin .tag-rows{overflow:visible;margin-top:0;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}.tag-admin .tag-row{border:1px solid #e6e0d2;border-radius:12px;padding:8px;background:#fff;gap:5px;min-width:0}.tag-admin .tag-row input{padding:6px 7px}.tag-admin .tag-row button{padding:6px;font-size:13px;display:inline-flex;align-items:center;justify-content:center;flex:none}.tag-admin .tag-row button svg{width:16px;height:16px;display:block}.tag-admin .tag-row .tag-drag{padding:6px 0}.tag-admin .tag-row .pian-cnt{padding:1px 6px}html.dark .tag-admin .tag-row{background:#1f2229;border-color:#333945}@media(max-width:1250px){.tag-admin .tag-rows{grid-template-columns:repeat(2,minmax(0,1fr))}}@media(max-width:760px){.tag-admin .tag-rows{grid-template-columns:1fr}}
.tag-head{position:sticky;top:9px;z-index:60;padding:18px 26px 16px}.tag-head::after{content:"";position:absolute;left:26px;right:26px;bottom:0;height:1px;background:#e5e7eb}.tag-head::before{content:"";position:absolute;left:-2px;right:-2px;top:-10px;height:25px;pointer-events:none;background:radial-gradient(circle at 17px 25px,transparent 15.5px,var(--pg) 16px) left top/17px 25px no-repeat,radial-gradient(circle at 0px 25px,transparent 15.5px,var(--pg) 16px) right top/17px 25px no-repeat,linear-gradient(var(--pg),var(--pg)) left top/100% 9px no-repeat}html.dark .tag-head::after{background:#343945}
@media(max-width:640px){.tag-head{padding:11px 16px 12px}.tag-head::after{left:16px;right:16px}.tag-head::before{height:23px;background:radial-gradient(circle at 15px 23px,transparent 13.5px,var(--pg) 14px) left top/15px 23px no-repeat,radial-gradient(circle at 0px 23px,transparent 13.5px,var(--pg) 14px) right top/15px 23px no-repeat,linear-gradient(var(--pg),var(--pg)) left top/100% 9px no-repeat}}
.arch-year{margin-bottom:26px;scroll-margin-top:96px}
.arch-year h2{display:flex;align-items:center;gap:8px;font-size:19px;margin:0 0 10px}
.arch-item{display:flex;gap:16px;align-items:baseline;padding:10px 8px;border-bottom:1px solid #f0ece2;font-size:15px}
.arch-item time{color:#9aa0a8;font-size:13px;white-space:nowrap}
.arch-item a:hover{color:#2563eb}
.all-tags{display:flex;flex-wrap:wrap;gap:10px}
.all-tags a{border:1px solid #d8dbe0;border-radius:999px;padding:8px 16px;font-size:14px;background:#fff}
.all-tags a:hover{border-color:#2563eb;color:#2563eb}
.all-tags em{font-style:normal;color:#aaa;font-size:12px;margin-left:6px}
html.dark .toc a{color:#b9bec7}html.dark .toc a:hover{background:#2a2e36;color:#7aa5f8}
html.dark .toc a.on{background:#24304d;color:#8fb0f5}
html.dark .copy-btn{background:#22262e;border-color:#3a3f48;color:#b9bec7}
html.dark .pager a,html.dark .pager span{background:#1f2229;border-color:#2c3038}
html.dark .arch-item{border-bottom-color:#2c3038}
html.dark .all-tags a{background:#1f2229;border-color:#3a3f48;color:#c9ced6}
.avatar img{width:100%;height:100%;object-fit:cover;border-radius:50%}
.socials{display:flex;justify-content:center;gap:12px;margin-top:20px}
.socials a{width:42px;height:42px;border-radius:12px;background:#f3f1ec;display:flex;align-items:center;justify-content:center;color:#444;transition:background .15s,color .15s}
.socials a:hover{color:#2563eb;background:#e9f0fe}
.socials svg{width:20px;height:20px}
html.dark .avatar{box-shadow:0 0 0 3px #1f2229,0 0 26px 7px rgba(45,212,191,.35),0 10px 26px rgba(0,0,0,.4)}
.pages{display:flex;justify-content:center;gap:8px;flex-wrap:wrap}
.pages a,.pages span{border:1px solid #e3ded2;background:#fff;border-radius:9px;padding:7px 13px;font-size:14px}
.pages a:hover{border-color:#2563eb;color:#2563eb}
.pages .on{background:#2563eb;border-color:#2563eb;color:#fff}
html.dark .socials a{background:#2a2e36;color:#b9bec7}
html.dark .pages a,html.dark .pages span{background:#1f2229;border-color:#33373f}
html.dark .pages .on{background:#2563eb;border-color:#2563eb;color:#fff}
@media(max-width:640px){.pager{grid-template-columns:1fr}.pager .next{text-align:left}}
/* ===== 手机端适配 ===== */
html,body{max-width:100%;overflow-x:clip}
img,video,iframe{max-width:100%}
.layout>*{min-width:0}
.body{overflow-wrap:break-word}
.body a,.body code{overflow-wrap:anywhere;word-break:break-word}
.body pre{max-width:100%;-webkit-overflow-scrolling:touch}
.body table{width:100%;min-width:640px;max-width:none}
.body th,.body td{white-space:normal;word-break:normal;overflow-wrap:break-word}
@media(max-width:700px){.body img{width:100%!important;max-width:100%!important;max-height:none!important;height:auto!important}.post .sum{display:none}}
@media(max-width:900px){
  .layout{grid-template-columns:minmax(0,1fr);gap:14px}
  .layout>section,.layout>.posts{order:1;min-width:0}
  .side{order:2;position:static;width:100%}
  .layout-home .side{display:contents}
  .layout-home .side .profile{order:0}
  .layout-home #blogWriteSection{order:1}
  .layout-home .posts{order:2}
  .layout-home .side .arch{order:3}
  .layout-home .side .tagcloud{order:4}
  .toc{max-height:none}
}
@media(max-width:640px){
  .nav{margin-top:10px;padding:0 10px}
  .nav-in{gap:8px;padding:8px 10px;border-radius:14px}
  .brand-name{display:none}
  .brand img{margin-right:0!important}
  .brand{font-size:15px}
  .nav nav{gap:2px;flex-wrap:nowrap}
  .nav nav a{font-size:13px;padding:6px 8px;white-space:nowrap}
  .nav-btn{width:34px;height:34px;flex:none}
  .layout{margin-top:12px;padding:0 10px 28px;gap:12px}
  .card{padding:16px;border-radius:14px}
  .profile{padding:20px 16px 18px}
  .avatar{width:82px;height:82px;font-size:32px;margin-bottom:12px}
  .profile h2{font-size:20px}
  .stats{margin-top:16px;padding-top:13px}
  .stats b{font-size:18px}
  .socials{margin-top:16px}
  .posts{gap:12px}
  .post{padding:16px;border-radius:14px}
  .post:hover{transform:none}
  .post h2{font-size:15px;line-height:1.45}
  .post .sum{font-size:14px;line-height:1.65}
  .meta{font-size:12.5px;gap:5px}
  .post.has-cover{display:block}
  .post-cover{display:none}
  .post-foot{gap:10px}
  .article{padding:11px 16px 22px;border-radius:14px}
  .article h1{font-size:20px;line-height:1.45}
  .art-top{gap:10px;margin-bottom:10px}
  .art-top .meta{font-size:12.5px}
  .art-sub{gap:10px 14px;margin-bottom:18px}
  .body{font-size:15.5px;line-height:1.85}
  .body h2{font-size:20px;margin:28px 0 10px}
  .body h3{font-size:17px;margin:24px 0 9px}
  .body p{margin:12px 0}
  .body pre{padding:13px;font-size:12.5px}
  .body ul,.body ol{padding-left:21px}
  .body table{min-width:600px;font-size:13.5px}
  .body th,.body td{padding:7px 8px}
  .copy-btn{opacity:1}
  .page-title{font-size:21px}
  .arch-item{gap:10px;padding:10px 2px;font-size:14.5px}
  .arch-item a{min-width:0;overflow-wrap:anywhere}
  .all-tags{gap:8px}
  .all-tags a{padding:7px 12px;font-size:13.5px}
  .tags-list{gap:7px}
  .tags-list a{font-size:12.5px;padding:7px 3px}
  .foot{padding:4px 12px 28px;flex-direction:column;gap:7px;text-align:center;line-height:1.7}
  .srch-mask{padding:8vh 10px 10px}
  .srch-box input{font-size:16px;padding:14px}
  .srch-res{max-height:62vh}
  .pager{gap:10px}
  .pager a,.pager span{padding:14px}
}
@media(max-width:420px){
  .nav nav a{padding:6px 6px}
  .post-cover{height:160px}
  .art-top{align-items:flex-start}
  .art-top .back{white-space:nowrap}
  .art-top .meta{justify-content:flex-end;text-align:right}
  .tags-list{grid-template-columns:repeat(2,minmax(0,1fr))}
}
.post-imgs{display:none}
/* 手机版列表卡片：按图片数分右小图/大图/三图，去阅读全文 */
@media(max-width:700px){
  .post.has-cover{display:flex;flex-direction:row-reverse;gap:14px;align-items:flex-start}
  .post-cover{display:block;flex:0 0 80px;width:80px;height:80px;align-self:flex-start;border-radius:4px}
  .post .read{display:none}
  .post .post-foot{display:none}
  .post.post-big,.post.post-tri{display:flex;flex-direction:column;gap:0;align-items:stretch}
  .post.post-big .post-main,.post.post-tri .post-main{display:contents}
  .post.post-big h2,.post.post-tri h2{order:1}
  .post.post-big .post-cover{order:2;display:block;flex:none;width:100%;height:auto;aspect-ratio:2.35/1;align-self:stretch;border-radius:4px;margin:3px 0 12px}
  .post[data-blog-wide="1"] .post-cover{background:#0b1c26}
  .post[data-blog-wide="1"] .post-cover img{object-fit:contain}
  .post.post-big[data-blog-wide="1"] .post-cover{background:transparent}
  .post.post-big[data-blog-wide="1"] .post-cover img{object-fit:cover}
  .post.post-tri .post-cover{display:none}
  .post.post-tri .post-imgs{order:2;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:5px;margin:3px 0 12px}
  .post.post-tri .post-imgs a{display:block;aspect-ratio:4/3;border-radius:4px;overflow:hidden;position:relative}
  .post.post-tri .post-imgs img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;object-position:center;display:block}
  .post.post-big .meta,.post.post-tri .meta{order:3}
  .post.post-big .sum,.post.post-tri .sum{order:4}
  .post.post-big .post-foot,.post.post-tri .post-foot{order:5;margin-top:0;padding-top:0}
}
`;
const blogNav = (on,cfg) => `<header class="nav"><div class="nav-in"><a class="brand" href="${blogUrl(cfg,'/')}"><img src="${blogEsc(cfg.icon||'/blog-icon.png')}" alt="" style="height:30px;width:30px;object-fit:contain;vertical-align:-8px;margin-right:8px;border-radius:6px"><span class="brand-name">${blogEsc((cfg&&cfg.siteName)||'Blog记事本')}</span></a><nav>
<a href="${blogUrl(cfg,'/')}" class="${on==='blog'?'on':''}">文章</a><a href="${blogUrl(cfg,'/archives')}" class="${on==='archive'?'on':''}">归档</a><a href="${blogUrl(cfg,'/tags')}" class="${on==='tags'?'on':''}">标签</a></nav><span class="nav-btns"><button class="nav-btn" id="blogLoginBtn" type="button" title="登录" aria-label="登录" style="display:none"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 3.6-6.5 8-6.5s8 2.5 8 6.5"/></svg></button><button class="nav-btn" id="blogLogoutBtn" type="button" title="退出登录" aria-label="退出登录" style="display:none"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/></svg></button><button class="nav-btn" id="blogSearchBtn" title="搜索" aria-label="搜索"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg></button><button class="nav-btn" id="blogThemeBtn" title="日/夜模式" aria-label="日/夜模式"><svg class="ic-moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8Z"/></svg><svg class="ic-sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg></button></span></div></header>`;
const blogFoot = cfg => `<footer class="foot"><span>${blogEsc((cfg&&cfg.footer)||((cfg&&cfg.siteName)||'Blog记事本'))}</span><span><a href="${blogUrl(cfg,'/')}">文章</a> · <a href="${blogUrl(cfg,'/archives')}">归档</a> · <a href="${blogUrl(cfg,'/tags')}">标签</a> · <a href="${blogUrl(cfg,'/rss.xml')}">RSS</a></span></footer>`;
const BLOG_THEME_INIT = `<script>(function(){var p=null;try{p=localStorage.getItem('blog-theme')}catch(e){}var dark=p==='dark'||(p!=='light'&&window.matchMedia&&matchMedia('(prefers-color-scheme: dark)').matches);document.documentElement.classList.toggle('dark',dark)})();</script>`;
const BLOG_CARD_LAYOUT_SCRIPT = `<script>(function(){function apply(){var cards=document.querySelectorAll('.post[data-blog-wide="1"]');if(!cards.length)return;var narrow=!!(window.matchMedia&&matchMedia('(max-width:540px)').matches);for(var i=0;i<cards.length;i++){cards[i].classList.toggle('post-big',narrow);}}apply();var t;window.addEventListener('resize',function(){clearTimeout(t);t=setTimeout(apply,120);});})();</script>`;
const blogViewerSyncScript = viewer => `<script>(function(){
var serverViewerId=${viewer ? Number(viewer.id) || 0 : 0};
var syncing=false;
var fr=document.createElement('iframe');
fr.style.display='none';fr.setAttribute('aria-hidden','true');
function ping(){try{fr.contentWindow.postMessage({type:'blog-auth-check-request'},location.origin)}catch(e){}}
function editorOpen(){var e=document.querySelector('.inline-edit.open');return !!(e&&e.offsetParent!==null);}
function establish(userId){
 userId=Number(userId)||0;
 if(!userId||userId===serverViewerId||syncing)return;
 var key='blog-viewer-sync:'+location.pathname+':'+serverViewerId+'->'+userId;
 try{if(sessionStorage.getItem(key))return;sessionStorage.setItem(key,'1');}catch(e){}
 syncing=true;
 var reqId='viewer-'+Date.now()+'-'+Math.random().toString(36).slice(2);
 function done(){window.removeEventListener('message',onMsg);syncing=false;}
 function onMsg(e){
  if(e.origin!==location.origin||!e.data||e.data.type!=='blog-bridge-result'||e.data.reqId!==reqId)return;
  if(!e.data.ok||!e.data.data||!e.data.data.code){done();return;}
  fetch('/api/blog/viewer-session',{method:'POST',credentials:'same-origin',
   headers:{'Content-Type':'application/json','X-Blog-Viewer':'1'},
   body:JSON.stringify({code:e.data.data.code})})
   .then(function(r){if(!r.ok)throw new Error('viewer session');done();if(!editorOpen())location.reload();})
   .catch(function(){done();});
 }
 window.addEventListener('message',onMsg);
 try{fr.contentWindow.postMessage({type:'blog-bridge',reqId:reqId,action:'viewerCode',payload:{}},location.origin);}
 catch(e){done();}
 setTimeout(function(){if(syncing)done();},15000);
}
window.addEventListener('message',function(e){
 if(e.origin!==location.origin||!e.data||e.data.type!=='blog-auth')return;
 if(e.data.ok)establish(e.data.userId);
 else{
  try{
   var prefix='blog-viewer-sync:'+location.pathname+':';
   for(var i=sessionStorage.length-1;i>=0;i--){var k=sessionStorage.key(i);if(k&&k.indexOf(prefix)===0)sessionStorage.removeItem(k);}
  }catch(err){}
 }
});
fr.addEventListener('load',ping);
fr.src='/blog-auth-check?v=cf1';
document.body.appendChild(fr);
[300,1000,2500].forEach(function(ms){setTimeout(ping,ms)});
})();</script>`;
const blogSearchData = posts => JSON.stringify(posts.map(p=>({id:p.id,t:p.title||'无标题',x:blogPlain(p.content).slice(0,6000)}))).replace(/</g,'\\u003c');
const blogWidgets = (posts,cfg) => `<div class="login-mask" id="blogLoginMask"><div class="login-box" role="dialog" aria-modal="true" aria-label="登录"><button class="login-x" id="blogLoginClose" type="button" aria-label="关闭">×</button><h3>登录</h3><form id="blogLoginForm"><label for="blogLoginUser">账号</label><input id="blogLoginUser" name="username" type="text" autocomplete="username" autocapitalize="none" spellcheck="false" placeholder="请输入账号"><label for="blogLoginPass">密码</label><input id="blogLoginPass" name="password" type="password" autocomplete="current-password" placeholder="请输入密码"><div class="login-err" id="blogLoginErr"></div><button class="login-submit" id="blogLoginSubmit" type="submit">登录</button></form></div></div><div class="srch-mask" id="blogSearchMask"><div class="srch-box"><input id="blogSearchInput" type="text" placeholder="搜索文章标题 / 正文…" autocomplete="off"><div class="srch-res" id="blogSearchRes"></div></div></div>
<script>
var BLOG_POSTS=${blogSearchData(posts)};
var BLOG_BASE=${JSON.stringify(blogUrl(cfg,'/').replace(/\/$/,''))};
(function(){
var mask=document.getElementById('blogSearchMask'),inp=document.getElementById('blogSearchInput'),res=document.getElementById('blogSearchRes');
function esc(s){return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')}
function render(q){
 q=(q||'').trim().toLowerCase();
 var list=q?BLOG_POSTS.filter(function(p){return (p.t+' '+p.x).toLowerCase().indexOf(q)>-1}):BLOG_POSTS;
 if(!list.length){res.innerHTML='<div class="srch-none">没有找到相关文章</div>';return}
 res.innerHTML=list.map(function(p){
  var sn=p.x; if(q){var i=p.x.toLowerCase().indexOf(q); if(i>40)sn='…'+p.x.slice(i-40,i+120); else sn=p.x.slice(0,160)}
  else sn=p.x.slice(0,160);
  return '<a href="'+BLOG_BASE+'/'+p.id+'.html"><b>'+esc(p.t)+'</b><span>'+esc(sn)+'</span></a>'}).join('');
}
function open(){mask.classList.add('open');render(inp.value);setTimeout(function(){inp.focus()},30)}
function close(){mask.classList.remove('open')}
document.getElementById('blogSearchBtn').addEventListener('click',open);
mask.addEventListener('click',function(e){if(e.target===mask)close()});
document.addEventListener('keydown',function(e){if(e.key==='Escape')close()});
inp.addEventListener('input',function(){render(inp.value)});
var themeMq=window.matchMedia?matchMedia('(prefers-color-scheme: dark)'):null;
function savedTheme(){try{var p=localStorage.getItem('blog-theme');return p==='dark'||p==='light'?p:null}catch(e){return null}}
function applyTheme(){var p=savedTheme();document.documentElement.classList.toggle('dark',p?p==='dark':!!(themeMq&&themeMq.matches))}
applyTheme();
if(themeMq){if(themeMq.addEventListener)themeMq.addEventListener('change',applyTheme);else if(themeMq.addListener)themeMq.addListener(applyTheme)}
document.getElementById('blogThemeBtn').addEventListener('click',function(){
 var d=!document.documentElement.classList.contains('dark');
 document.documentElement.classList.toggle('dark',d);
 try{localStorage.setItem('blog-theme',d?'dark':'light')}catch(e){}
});
var loginBtn=document.getElementById('blogLoginBtn');
var logoutBtn=document.getElementById('blogLogoutBtn');
if(loginBtn){
 var authKnown=false,bridgeReady=false,loginSeq=0,loginPending=null,logoutPending=null;
 var loginMask=document.getElementById('blogLoginMask'),
  loginForm=document.getElementById('blogLoginForm'),
  loginUser=document.getElementById('blogLoginUser'),
  loginPass=document.getElementById('blogLoginPass'),
  loginErr=document.getElementById('blogLoginErr'),
  loginSubmit=document.getElementById('blogLoginSubmit');
 function showLoginErr(t){loginErr.textContent=t||'';loginErr.classList.toggle('show',!!t)}
 function renderAuth(ok){authKnown=true;loginBtn.style.display=ok?'none':'';if(logoutBtn)logoutBtn.style.display=ok?'':'none'}
 function flushBridgeQueue(){
  if(!bridgeReady)return;
  [loginPending,logoutPending].forEach(function(pend){
   if(pend&&!pend.sent){pend.sent=true;
    try{fr.contentWindow.postMessage(pend.msg,location.origin)}
    catch(e){pend.sent=false}
   }
  });
 }
 function openLogin(){showLoginErr('');loginMask.classList.add('open');
  setTimeout(function(){(loginUser.value?loginPass:loginUser).focus()},30)}
 function closeLogin(){loginMask.classList.remove('open');loginPass.value='';showLoginErr('')}
 loginBtn.addEventListener('click',openLogin);
 if(logoutBtn)logoutBtn.addEventListener('click',function(){
  if(logoutPending)return;
  logoutBtn.disabled=true;
  var reqId='logout-'+(++loginSeq);
  var timer=setTimeout(function(){
   if(logoutPending&&logoutPending.reqId===reqId){
    logoutPending=null;logoutBtn.disabled=false;
    alert('退出登录超时：登录桥无响应，请检查网络后重试');
   }
  },10000);
  logoutPending={reqId:reqId,timer:timer,sent:false,
   msg:{type:'blog-bridge',reqId:reqId,action:'logout',payload:{}}};
  pingBridge();flushBridgeQueue();
  [500,1500,3000].forEach(function(ms){setTimeout(function(){
   if(logoutPending&&logoutPending.reqId===reqId){pingBridge();flushBridgeQueue()}
  },ms)});
 });
 document.getElementById('blogLoginClose').addEventListener('click',closeLogin);
 /* 登录弹窗固定：点遮罩不关闭，只能点 × 或按 Esc */
 document.addEventListener('keydown',function(e){if(e.key==='Escape')closeLogin()});
 window.addEventListener('message',function(e){
  if(e.origin!==location.origin||!e.data)return;
  if(typeof fr!=='undefined'&&fr&&e.source!==fr.contentWindow)return;
  if(e.data.type==='blog-bridge-ready'){
   bridgeReady=true;flushBridgeQueue();
   return;
  }
  if(e.data.type==='blog-auth'){
   bridgeReady=true;flushBridgeQueue();
   renderAuth(!!e.data.ok);
   return;
  }
  if(e.data.type==='blog-bridge-result'&&logoutPending&&e.data.reqId===logoutPending.reqId){
   var lpend=logoutPending;logoutPending=null;clearTimeout(lpend.timer);
   logoutBtn.disabled=false;
   if(e.data.ok){
    var reloaded=false;
    function reloadOnce(){if(!reloaded){reloaded=true;location.reload()}}
    fetch('/api/blog/viewer-logout',{method:'POST',credentials:'same-origin',headers:{'X-Blog-Viewer':'1'}})
     .then(reloadOnce).catch(reloadOnce);
    setTimeout(reloadOnce,1500);
   }
   else{alert(e.data.msg||'退出登录失败，请重试')}
   return;
  }
  if(e.data.type==='blog-bridge-result'&&loginPending&&e.data.reqId===loginPending.reqId){
   var pend=loginPending;loginPending=null;clearTimeout(pend.timer);
   loginSubmit.disabled=false;loginSubmit.textContent='登录';
   if(e.data.ok){
    closeLogin();
    renderAuth(true);
    pingBridge();
   }else{
    showLoginErr(e.data.msg||'登录失败');
    loginPass.select();
   }
  }
 });
 var fr=document.createElement('iframe');
 fr.src='/blog-auth-check?v=cf1';
 fr.style.display='none';fr.setAttribute('aria-hidden','true');
 document.body.appendChild(fr);
 function pingBridge(){try{fr.contentWindow.postMessage({type:'blog-auth-check-request'},location.origin)}catch(e){}}
 fr.addEventListener('load',pingBridge);
 [300,1000,2500].forEach(function(ms){setTimeout(pingBridge,ms)});
 setTimeout(function(){if(!authKnown)renderAuth(false)},5000);
 loginForm.addEventListener('submit',function(e){
  e.preventDefault();
  if(loginPending)return;
  var u=loginUser.value.trim(),pw=loginPass.value;
  if(!u){showLoginErr('请输入账号');loginUser.focus();return}
  if(!pw){showLoginErr('请输入密码');loginPass.focus();return}
  showLoginErr('');
  loginSubmit.disabled=true;loginSubmit.textContent='登录中…';
  var reqId='login-'+(++loginSeq);
  var timer=setTimeout(function(){
   if(loginPending&&loginPending.reqId===reqId){
    loginPending=null;loginSubmit.disabled=false;loginSubmit.textContent='登录';
    showLoginErr('登录超时：登录桥无响应，请检查网络后重试');
   }
  },10000);
  loginPending={reqId:reqId,timer:timer,sent:false,
   msg:{type:'blog-bridge',reqId:reqId,action:'login',
    payload:{username:u,password:pw}}};
  pingBridge();flushBridgeQueue();
  [500,1500,3000].forEach(function(ms){setTimeout(function(){
   if(loginPending&&loginPending.reqId===reqId){pingBridge();flushBridgeQueue()}
  },ms)});
  loginPass.value='';
 });
}
})();
</script>`;
function blogSide(posts, tocHtml, cfg){ cfg=cfg||BLOG_CFG_DFT;
  const years={},cats={};
  posts.forEach(p=>{const y=new Date((p.created_at||p.updated_at||0)*1000).getFullYear();years[y]=(years[y]||0)+1;
    blogSplitTags(p.category).forEach(c=>{cats[c]=(cats[c]||0)+1;});});
  const arch=Object.keys(years).sort().reverse().map(y=>`<a href="${blogUrl(cfg,'/archives')}#y${y}"><span>${y} 年</span><em class="pian-cnt">${years[y]} 篇</em></a>`).join('')||'<div style="color:#aaa;font-size:13px">暂无</div>';
  const tags=blogOrderTags(Object.keys(cats).filter(c=>c!=='未分类'&&!blogTagNonHotCache.includes(c))).map(c=>`<a href="${blogUrl(cfg,'/tags/' + encodeURIComponent(c))}">${blogEsc(c)}</a>`).join('')||'<span style="color:#aaa;font-size:13px">暂无标签</span>';
  return `<aside class="side">
<div class="card profile"><button type="button" class="profile-settings" id="blogSettingsBtn" title="Blog 设置" aria-label="Blog 设置" style="display:none"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg></button><a class="profile-users" id="blogUsersNav" href="${blogUrl(cfg,'/users')}" title="用户管理" aria-label="用户管理" style="display:none"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg></a><a class="profile-images" id="blogImagesNav" href="${blogUrl(cfg,'/images')}" title="媒体管理" aria-label="媒体管理" style="display:none"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/></svg></a><button type="button" class="profile-pwd" id="blogChangePwdBtn" title="修改密码" aria-label="修改密码" style="display:none"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg></button><button type="button" class="profile-write" id="blogWriteBtn" title="写文章" aria-label="写文章" style="display:none"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg></button><div class="avatar">${cfg.avatar?`<img src="${blogEsc(cfg.avatar)}" alt="">`:blogEsc((cfg.author||'B').slice(0,1))}</div><h2>${blogEsc(cfg.author)}</h2>${cfg.bio?`<p>${blogEsc(cfg.bio)}</p>`:''}
<div class="stats"><div><span>文章</span><b>${posts.length}</b></div><div><span>年份</span><b>${Object.keys(years).length}</b></div><div><span>标签</span><b>${Object.keys(cats).length}</b></div></div><div class="socials">${cfg.github?`<a href="${blogEsc(cfg.github)}" target="_blank" rel="noopener" title="GitHub" aria-label="GitHub"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 .5A11.5 11.5 0 0 0 .5 12a11.5 11.5 0 0 0 7.86 10.93c.58.1.79-.25.79-.55v-2.15c-3.2.7-3.87-1.54-3.87-1.54-.53-1.33-1.28-1.68-1.28-1.68-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.23-1.28-5.23-5.68 0-1.26.45-2.28 1.19-3.09-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.18 1.18a11 11 0 0 1 5.8 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.24 2.76.12 3.05.74.81 1.18 1.83 1.18 3.09 0 4.41-2.69 5.38-5.25 1.67.41.36.78 1.06 0 2.14v3.17c0 .31.2.66.8.55A11.5 11.5 0 0 0 23.5 12 11.5 11.5 0 0 0 12 .5Z"/></svg></a>`:`<a href="#" title="GitHub" aria-label="GitHub"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 .5A11.5 11.5 0 0 0 .5 12a11.5 11.5 0 0 0 7.86 10.93c.58.1.79-.25.79-.55v-2.15c-3.2.7-3.87-1.54-3.87-1.54-.53-1.33-1.28-1.68-1.28-1.68-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.23-1.28-5.23-5.68 0-1.26.45-2.28 1.19-3.09-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.18 1.18a11 11 0 0 1 5.8 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.24 2.76.12 3.05.74.81 1.18 1.83 1.18 3.09 0 4.41-2.69 5.38-5.25 1.67.41.36.78 1.06 0 2.14v3.17c0 .31.2.66.8.55A11.5 11.5 0 0 0 23.5 12 11.5 11.5 0 0 0 12 .5Z"/></svg></a>`}<a href="${blogUrl(cfg,'/rss.xml')}" title="RSS" aria-label="RSS"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 11a9 9 0 0 1 9 9"/><path d="M4 4a16 16 0 0 1 16 16"/><circle cx="5" cy="19" r="1" fill="currentColor" stroke="none"/></svg></a><a href="${blogUrl(cfg,'/')}" title="主页" aria-label="主页"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1Z"/></svg></a></div></div>
<div class="card arch" id="archive"><h3>时间归档<span class="pian-cnt">${posts.length} 篇</span></h3><div class="arch-list">${arch}</div></div>
<div class="card tagcloud"><h3>热门标签<a class="tag-manage-btn tag-all-link pian-cnt" href="${blogUrl(cfg,'/tags')}">More</a></h3><div class="tags-list">${tags}</div></div></aside>`;
}
async function blogPublicPosts(){await ensure();await blogLoadTagOrder();const [posts]=await pool.query(
  "SELECT p.*, u.username author_name FROM blog_posts p LEFT JOIN users u ON u.id=p.author_id WHERE p.status='published' AND p.public_visible=1 ORDER BY p.pinned DESC, p.created_at DESC, p.id DESC");return posts;}

/* 前台私密文章可见性：公开文章所有人可见；已发布但 public_visible=0 的私密文章
   仅作者本人和 admin 可见。登录后换取本站 HttpOnly 查看会话（见下方接口）。 */
const BLOG_VIEWER_COOKIE = 'blog_viewer';
const blogViewerCodes = new Map();
function blogCookieValue(req, name) {
  const raw = String((req.headers && req.headers.cookie) || '');
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch (e) { return ''; }
    }
  }
  return '';
}
async function blogViewer(req) {
  if (req._blogViewer !== undefined) return req._blogViewer;
  req._blogViewer = null;
  await ensure();
  const token = blogCookieValue(req, BLOG_VIEWER_COOKIE);
  if (!/^[A-Za-z0-9_-]{32,}$/.test(token)) return null;
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  const [[row]] = await pool.query(
    `SELECT s.user_id,u.uid,u.username,u.grp,u.status,u.perm_system
       FROM blog_viewer_sessions s JOIN users u ON u.id=s.user_id
      WHERE s.token_hash=? AND s.expires_at>?`, [hash, now()]);
  if (!row || row.status !== '启用') {
    if (row) await pool.query('DELETE FROM blog_viewer_sessions WHERE token_hash=?', [hash]).catch(() => {});
    return null;
  }
  const groups = await grpTree.loadGroups(pool);
  const info = grpTree.resolve(groups, row.grp);
  req._blogViewer = { id: Number(row.user_id), uid: row.uid, username: row.username,
    permSystem: !!row.perm_system,
    isAdmin: !!(info && info.isAdmin) || row.username === 'admin' };
  return req._blogViewer;
}
async function blogVisiblePosts(req) {
  await ensure(); await blogLoadTagOrder();
  const viewer = await blogViewer(req);
  const [posts] = await pool.query(
    `SELECT p.*, u.username author_name FROM blog_posts p
       LEFT JOIN users u ON u.id=p.author_id
      WHERE p.status='published'
        AND (p.public_visible=1 OR ?=1 OR p.author_id=?)
      ORDER BY p.pinned DESC, p.created_at DESC, p.id DESC`,
    [viewer && viewer.isAdmin ? 1 : 0, viewer ? viewer.id : 0]);
  return posts;
}
const blogIsPrivatePost = p => !!p && p.status === 'published' && !p.public_visible;
const blogPrivateBadge = p => blogIsPrivatePost(p) ? '<span class="private-badge">私密</span>' : '';
function blogViewerOriginOk(req) {
  if (req.headers['x-blog-viewer'] !== '1') return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === String(req.headers.host || '').toLowerCase(); }
  catch (e) { return false; }
}
router.post('/dns/blog/viewer-code', auth, wrap(async (req, res) => {
  const u = await me(req);
  if (!u || u.status !== '启用') return res.status(401).json({ msg: '未登录或登录已过期' });
  const code = crypto.randomBytes(32).toString('base64url');
  const hash = crypto.createHash('sha256').update(code).digest('hex');
  await pool.query('DELETE FROM blog_viewer_sessions WHERE expires_at<=?', [now()]);
  await pool.query(
    'INSERT INTO blog_viewer_sessions(token_hash,user_id,created_at,expires_at) VALUES(?,?,?,?)',
    [hash, u.id, now(), now() + 43200]);
  res.json({ ok: 1, code });
}));
router.post('/blog/viewer-session', wrap(async (req, res) => {
  if (!blogViewerOriginOk(req)) return res.status(403).json({ ok: false, error: 'Forbidden' });
  const code = String((req.body || {}).code || '');
  if (!/^[A-Za-z0-9_-]{32,}$/.test(code))
    return res.status(401).json({ ok: false, error: '登录码已过期' });
  const hash = crypto.createHash('sha256').update(code).digest('hex');
  const [[row]] = await pool.query(
    `SELECT s.user_id,u.status FROM blog_viewer_sessions s JOIN users u ON u.id=s.user_id
      WHERE s.token_hash=? AND s.expires_at>?`, [hash, now()]);
  if (!row || row.status !== '启用')
    return res.status(401).json({ ok: false, error: '登录码已过期' });
  res.append('Set-Cookie', BLOG_VIEWER_COOKIE + '=' + encodeURIComponent(code) +
    '; Path=/; Max-Age=43200; HttpOnly; Secure; SameSite=Lax');
  res.json({ ok: true, userId: Number(row.user_id) });
}));
router.post('/blog/viewer-logout', wrap(async (req, res) => {
  if (!blogViewerOriginOk(req)) return res.status(403).json({ ok: false, error: 'Forbidden' });
  const token = blogCookieValue(req, BLOG_VIEWER_COOKIE);
  if (token) {
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    await pool.query('DELETE FROM blog_viewer_sessions WHERE token_hash=?', [hash]);
  }
  res.append('Set-Cookie', BLOG_VIEWER_COOKIE +
    '=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax');
  res.json({ ok: true });
}));

/* ---- Blog 私密图片鉴权 ----
   静态图由 Node express.static 直出（nginx 全量反代），在此前置守卫：
   被任一公开文章或 Blog 头像引用的图保持公开直出、缓存不变；
   只被私密/草稿引用、或未被任何文章引用的图，要求有效查看会话
   （blog_viewer），且为作者/
   上传者本人、admin 或系统设置权限（媒体管理），否则 404。
   原图与 thumb 同规则（thumb 按同 stem 映射回原图键）。
   引用索引内存缓存：2 秒内直接复用，之后以文章/设置/归属指纹
   判断是否重建，文章与贴图变更后最迟 2 秒失效。 */
let _blogImgIdx = null, _blogImgIdxAt = 0, _blogImgIdxBuilding = null;
async function blogRecordImageOwner(key, userId) {
  if (!key || !userId) return;
  try {
    await ensure();
    await pool.query(
      'INSERT INTO blog_image_owners(img_key,user_id,created_at) VALUES(?,?,?) ' +
      'ON DUPLICATE KEY UPDATE user_id=VALUES(user_id),created_at=VALUES(created_at)',
      [String(key), Number(userId), now()]);
    _blogImgIdxAt = 0;
  } catch (e) { console.error('[blog] 记录图片归属失败', key, e.message); }
}
async function blogImageAccessIndex() {
  const t = Date.now();
  if (_blogImgIdx && t - _blogImgIdxAt < 2000) return _blogImgIdx;
  if (_blogImgIdxBuilding) return _blogImgIdxBuilding;
  _blogImgIdxBuilding = (async () => {
    await ensure();
    const [[fp]] = await pool.query(
      "SELECT CONCAT(COUNT(*),':',COALESCE(MAX(updated_at),0),':'," +
      "COALESCE(SUM(public_visible),0),':',COALESCE(SUM(author_id),0)) f FROM blog_posts");
    const [[sf]] = await pool.query('SELECT COALESCE(MAX(updated_at),0) f FROM blog_settings');
    const [[of]] = await pool.query(
      "SELECT CONCAT(COUNT(*),':',COALESCE(MAX(created_at),0)) f FROM blog_image_owners");
    const fingerprint = fp.f + '|' + sf.f + '|' + of.f;
    if (_blogImgIdx && _blogImgIdx.fingerprint === fingerprint) {
      _blogImgIdxAt = Date.now(); return _blogImgIdx;
    }
    const stemIndex = await blogImageStemIndex();
    const map = new Map();
    const entry = k => {
      if (!map.has(k)) map.set(k, { public: false, owners: new Set() });
      return map.get(k);
    };
    const [rows] = await pool.query('SELECT content,status,public_visible,author_id FROM blog_posts');
    for (const r of rows) {
      const content = String(r.content || '').replace(
        /https?:\/\/[^/]+(\/upload\/)/gi, '$1');
      const keys = await blogLocalImageKeys(content, stemIndex);
      const isPublic = r.status === 'published' && !!r.public_visible;
      for (const k of keys) {
        const e = entry(k);
        if (isPublic) e.public = true;
        else if (r.author_id) e.owners.add(Number(r.author_id));
      }
    }
    try {
      const cfg = await blogCfg();
      for (const u of [cfg && cfg.avatar, cfg && cfg.icon]) {
        if (!u) continue;
        const ak = await blogImageKeyFromUrl(
          String(u).replace(/^https?:\/\/[^/]+/i, ''), stemIndex);
        if (ak) entry(ak).public = true;
      }
    } catch (e) {}
    try {
      const [owners] = await pool.query('SELECT img_key,user_id FROM blog_image_owners');
      for (const o of owners) entry(String(o.img_key)).owners.add(Number(o.user_id));
    } catch (e) {}
    _blogImgIdx = { fingerprint, map, stemIndex };
    _blogImgIdxAt = Date.now();
    return _blogImgIdx;
  })();
  try { return await _blogImgIdxBuilding; }
  finally { _blogImgIdxBuilding = null; }
}
async function blogImageViewer(req) {
  return blogViewer(req);
}
router.blogImageGuard = async (req, res, next) => {
  try {
    if (req.method !== 'GET' && req.method !== 'HEAD')
      return res.status(404).type('text').send('Not Found');
    const idx = await blogImageAccessIndex();
    let p;
    try { p = decodeURIComponent(req.path || ''); }
    catch (e) { return res.status(404).type('text').send('Not Found'); }
    const key = await blogImageKeyFromUrl('/upload' + p, idx.stemIndex);
    if (!key) return res.status(404).type('text').send('Not Found');
    const e = idx.map.get(key);
    if (e && e.public) return next();
    res.set('Cache-Control', 'private, no-store');
    res.set('Vary', 'Cookie');
    const viewer = await blogImageViewer(req);
    if (viewer && (viewer.isAdmin || viewer.permSystem ||
        (e && e.owners.has(Number(viewer.id))))) return next();
    return res.status(404).type('text').send('Not Found');
  } catch (err) {
    console.error('[blog] 图片鉴权失败', err && err.message);
    return res.status(404).type('text').send('Not Found');
  }
};

function blogToc(html){
  const items=[]; let i=0;
  const out=String(html).replace(/<h([2-5])>([\s\S]*?)<\/h\1>/g,(m,lv,inner)=>{
    const text=inner.replace(/<[^>]+>/g,'').trim(); if(!text) return m;
    const id='h-'+(++i); items.push({id,lv:+lv,text});
    return `<h${lv} id="${id}">${inner}</h${lv}>`;
  });
  const minLv=items.length?Math.min(...items.map(x=>x.lv)):2;
  const toc=items.length?`<div class="card toc"><h3>目录</h3>${items.map(x=>`<a class="lv${x.lv-minLv+2}" href="#${x.id}">${blogEsc(x.text)}</a>`).join('')}</div>`:'';
  return {html:out,toc};
}
/* 文章图片灯箱：点击正文图片弹出查看，滚轮/双击/双指缩放，拖动平移，左右切换 */
const blogLightboxScript = `<script>
(function(){
 var imgs=[];
 function collect(){imgs=Array.prototype.slice.call(document.querySelectorAll('article.body img,.img-grid img[data-url]'));}
 var mask=document.createElement('div');mask.className='lb-mask';
 mask.innerHTML='<img class="lb-img" alt="">'
  +'<div class="lb-bar"><button type="button" class="lb-btn" data-act="out" title="缩小">−</button>'
  +'<button type="button" class="lb-btn" data-act="in" title="放大">+</button>'
  +'<button type="button" class="lb-btn" data-act="reset" title="还原">⟲</button>'
  +'<button type="button" class="lb-btn" data-act="close" title="关闭">✕</button></div>'
  +'<button type="button" class="lb-btn lb-nav lb-prev" data-act="prev" title="上一张">‹</button>'
  +'<button type="button" class="lb-btn lb-nav lb-next" data-act="next" title="下一张">›</button>'
  +'<div class="lb-count"></div>';
 document.body.appendChild(mask);
 var pic=mask.querySelector('.lb-img'),count=mask.querySelector('.lb-count');
 var idx=0,scale=1,tx=0,ty=0;
 function apply(){pic.style.transform='translate('+tx+'px,'+ty+'px) scale('+scale+')';}
 function reset(){scale=1;tx=0;ty=0;apply();}
 function show(i){
  if(!imgs.length)return;
  idx=(i+imgs.length)%imgs.length;
  pic.src=imgs[idx].getAttribute('data-url')||imgs[idx].currentSrc||imgs[idx].src;
  count.textContent=(idx+1)+' / '+imgs.length;
  mask.querySelector('.lb-prev').style.display=imgs.length>1?'':'none';
  mask.querySelector('.lb-next').style.display=imgs.length>1?'':'none';
  reset();
 }
 function open(i){collect();mask.classList.add('on');document.documentElement.style.overflow='hidden';show(i);}
 function close(){mask.classList.remove('on');document.documentElement.style.overflow='';pic.removeAttribute('src');}
 function zoom(f,cx,cy){
  var ns=Math.min(8,Math.max(0.2,scale*f));
  if(cx!==undefined){var r=pic.getBoundingClientRect();var px=cx-(r.left+r.width/2),py=cy-(r.top+r.height/2);tx-=px*(ns/scale-1);ty-=py*(ns/scale-1);}
  scale=ns;apply();
 }
 document.addEventListener('click',function(e){
  if(mask.classList.contains('on'))return;
  var t=e.target;
  if(t&&t.tagName==='IMG'&&t.closest&&t.closest('article.body')){
   collect();var i=imgs.indexOf(t);if(i<0)return;
   e.preventDefault();open(i);
  }
 });
 mask.addEventListener('click',function(e){
  var b=e.target.closest?e.target.closest('[data-act]'):null;
  if(b){
   var act=b.getAttribute('data-act');
   if(act==='close')close();
   else if(act==='in')zoom(1.4);
   else if(act==='out')zoom(1/1.4);
   else if(act==='reset')reset();
   else if(act==='prev')show(idx-1);
   else if(act==='next')show(idx+1);
   return;
  }
  if(e.target===mask)close();
 });
 mask.addEventListener('wheel',function(e){e.preventDefault();zoom(e.deltaY<0?1.15:1/1.15,e.clientX,e.clientY);},{passive:false});
 pic.addEventListener('dblclick',function(e){e.preventDefault();if(scale>1.05)reset();else zoom(2.5,e.clientX,e.clientY);});
 document.addEventListener('keydown',function(e){
  if(!mask.classList.contains('on'))return;
  if(e.key==='Escape')close();
  else if(e.key==='ArrowLeft')show(idx-1);
  else if(e.key==='ArrowRight')show(idx+1);
  else if(e.key==='+'||e.key==='=')zoom(1.4);
  else if(e.key==='-')zoom(1/1.4);
 });
 var pointers={},pinchD=0,dragX=0,dragY=0,moved=false;
 mask.addEventListener('pointerdown',function(e){
  if(e.target.closest&&e.target.closest('[data-act]'))return;
  pointers[e.pointerId]={x:e.clientX,y:e.clientY};
  var ps=Object.values(pointers);
  if(ps.length===2)pinchD=Math.hypot(ps[0].x-ps[1].x,ps[0].y-ps[1].y);
  dragX=e.clientX;dragY=e.clientY;moved=false;
  pic.classList.add('drag');
  try{mask.setPointerCapture(e.pointerId);}catch(err){}
 });
 mask.addEventListener('pointermove',function(e){
  if(!pointers[e.pointerId])return;
  pointers[e.pointerId]={x:e.clientX,y:e.clientY};
  var ps=Object.values(pointers);
  if(ps.length===2){
   var d=Math.hypot(ps[0].x-ps[1].x,ps[0].y-ps[1].y);
   if(pinchD>0)zoom(d/pinchD,(ps[0].x+ps[1].x)/2,(ps[0].y+ps[1].y)/2);
   pinchD=d;moved=true;return;
  }
  var dx=e.clientX-dragX,dy=e.clientY-dragY;
  if(Math.abs(dx)+Math.abs(dy)>3)moved=true;
  if(moved){tx+=dx;ty+=dy;apply();}
  dragX=e.clientX;dragY=e.clientY;
 });
 function up(e){
  delete pointers[e.pointerId];
  if(!Object.keys(pointers).length){pic.classList.remove('drag');pinchD=0;}
 }
 mask.addEventListener('pointerup',up);
 mask.addEventListener('pointercancel',up);
})();
</script>`;
const blogArticleScript = `<script>
(function(){
 var shareBtn=document.getElementById('shareBtn');
 if(shareBtn)shareBtn.addEventListener('click',function(){
  var url=location.href,title=document.title;
  if(navigator.share){navigator.share({title:title,url:url}).catch(function(){});return;}
  function done(){shareBtn.textContent='链接已复制';setTimeout(function(){shareBtn.textContent='分享'},1500)}
  if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(url).then(done).catch(function(){fallback()})}
  else fallback();
  function fallback(){var ta=document.createElement('textarea');ta.value=url;document.body.appendChild(ta);ta.select();try{document.execCommand('copy');done()}catch(e){prompt('复制链接',url)}ta.remove()}
 });
 document.querySelectorAll('.body pre').forEach(function(pre){
  var wrap=document.createElement('div');wrap.className='code-wrap';
  pre.parentNode.insertBefore(wrap,pre);wrap.appendChild(pre);
  var btn=document.createElement('button');btn.className='copy-btn';btn.type='button';btn.textContent='复制';
  btn.addEventListener('click',function(){
   var txt=pre.innerText;
   function done(){btn.textContent='已复制';setTimeout(function(){btn.textContent='复制'},1500)}
   if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(txt).then(done).catch(function(){fallback()})}
   else fallback();
   function fallback(){var ta=document.createElement('textarea');ta.value=txt;document.body.appendChild(ta);ta.select();
    try{document.execCommand('copy');done()}catch(e){}ta.remove()}
  });
  wrap.appendChild(btn);
 });
 var el=document.getElementById('editLink');
 var delBtn=document.getElementById('deleteLink');
 var pinBtn=document.getElementById('pinLink');
 var writeBtn=document.getElementById('blogWriteBtn');
 var tagBtn=document.getElementById('blogTagManageBtn');
 var setBtn=document.getElementById('blogSettingsBtn');
 var usersNav=document.getElementById('blogUsersNav');
 var imagesNav=document.getElementById('blogImagesNav');
 var pwdBtn=document.getElementById('blogChangePwdBtn');
 var isNew=!!writeBtn&&!el;
 var bridgeWin=null,reqSeq=0,pending={},vditor=null,editing=false,curPost=null;
 var POST_ID=el?parseInt(el.getAttribute('data-id'),10):0;
 function bridgeCall(action,payload,transfer,timeoutMs){
  return new Promise(function(resolve,reject){
   if(!bridgeWin)return reject(new Error('登录桥未就绪，请刷新重试'));
   var reqId=++reqSeq;
   var timer=setTimeout(function(){delete pending[reqId];reject(new Error('请求超时'))},timeoutMs||60000);
   pending[reqId]={resolve:function(v){clearTimeout(timer);resolve(v)},
    reject:function(e){clearTimeout(timer);reject(e)}};
   try{bridgeWin.postMessage({type:'blog-bridge',reqId:reqId,action:action,payload:payload},
    location.origin,transfer||[])}
   catch(e){clearTimeout(timer);delete pending[reqId];reject(e)}
  });
 }
 if(el||writeBtn||tagBtn||setBtn||usersNav||imagesNav){
  window.addEventListener('message',function(e){
   if(e.origin!==location.origin)return;
   if(!e.data)return;
   if(e.data.type==='blog-auth'){if(e.data.ok)preloadVditor();var canEdit=!!e.data.ok&&(e.data.isAdmin||!el||String(e.data.userId||'')===String(el.getAttribute('data-author')||''));if(el)el.style.display=canEdit?'':'none';if(delBtn)delBtn.style.display=canEdit?'':'none';if(pinBtn)pinBtn.style.display=(e.data.isAdmin||(e.data.perms&&e.data.perms.pin))?'':'none';if(writeBtn)writeBtn.style.display=e.data.ok?'':'none';if(tagBtn){tagBtn.style.display=(e.data.isAdmin||(e.data.perms&&e.data.perms.tag))?'':'none';tagBtn.dataset.admin=e.data.isAdmin?'1':'';}if(setBtn)setBtn.style.display=(e.data.isAdmin||(e.data.perms&&e.data.perms.system))?'':'none';if(usersNav)usersNav.style.display=e.data.isAdmin?'':'none';if(imagesNav)imagesNav.style.display=(e.data.isAdmin||(e.data.perms&&e.data.perms.system))?'':'none';if(pwdBtn){pwdBtn.style.display=e.data.ok?'':'none';pwdBtn.style.top=(e.data.isAdmin?'146px':((e.data.perms&&e.data.perms.system)?'102px':'58px'));}window.__blogIsAdmin=!!e.data.isAdmin;if(window.__loadUserAdmin)window.__loadUserAdmin();}
   if(e.data.type==='blog-bridge-result'&&pending[e.data.reqId]){
    var p=pending[e.data.reqId];delete pending[e.data.reqId];
    if(e.data.ok)p.resolve(e.data.data);else p.reject(new Error(e.data.msg||'操作失败'));
   }
  });
  var fr=document.createElement('iframe');
  fr.src='/blog-auth-check?v=cf1';
  fr.style.display='none';fr.setAttribute('aria-hidden','true');
  document.body.appendChild(fr);
  bridgeWin=fr.contentWindow;
  function pingBridge(){try{bridgeWin.postMessage({type:'blog-auth-check-request'},location.origin)}catch(e){}}
  fr.addEventListener('load',pingBridge);
  [300,1000,2500,5000].forEach(function(ms){setTimeout(pingBridge,ms)});
  if(el)el.addEventListener('click',function(){if(editing)return;isNew=false;var sb=document.getElementById('ieSave');if(sb)sb.textContent='保存';startEdit()});
  if(delBtn){
   var delMask=document.getElementById('blogDeleteMask'),
    delTitle=document.getElementById('blogDeleteTitle'),
    delErr=document.getElementById('blogDeleteErr'),
    delCancel=document.getElementById('blogDeleteCancel'),
    delConfirm=document.getElementById('blogDeleteConfirm'),deleting=false;
   function closeDelete(){if(!deleting&&delMask)delMask.classList.remove('open')}
   delBtn.addEventListener('click',function(){
    if(!delMask)return;
    var title=document.querySelector('.art-title');
    if(delTitle)delTitle.textContent=title?title.textContent:'无标题';
    if(delErr){delErr.textContent='';delErr.classList.remove('show')}
    delMask.classList.add('open');
    if(delCancel)delCancel.focus();
   });
   if(delCancel)delCancel.addEventListener('click',closeDelete);
   if(delMask)delMask.addEventListener('click',function(e){if(e.target===delMask)closeDelete()});
   document.addEventListener('keydown',function(e){
    if(e.key==='Escape'&&delMask&&delMask.classList.contains('open'))closeDelete();
   });
   if(delConfirm)delConfirm.addEventListener('click',function(){
    if(deleting)return;
    deleting=true;delConfirm.disabled=true;delConfirm.textContent='删除中…';
    if(delCancel)delCancel.disabled=true;
    if(delErr){delErr.textContent='';delErr.classList.remove('show')}
    bridgeCall('delete',{id:POST_ID}).then(function(){
     location.href=(typeof BLOG_BASE!=='undefined'&&BLOG_BASE)?BLOG_BASE+'/':'/';
    }).catch(function(e){
     deleting=false;delConfirm.disabled=false;delConfirm.textContent='删除';
     if(delCancel)delCancel.disabled=false;
     if(delErr){delErr.textContent='删除失败：'+e.message;delErr.classList.add('show')}
    });
   });
  }
  if(pinBtn)pinBtn.addEventListener('click',function(){
   if(pinBtn.disabled)return;
   var cur=pinBtn.getAttribute('data-pinned')==='1';
   pinBtn.disabled=true;pinBtn.textContent=cur?'取消中…':'置顶中…';
   bridgeCall('pin',{id:POST_ID,pinned:cur?0:1}).then(function(){location.reload()})
   .catch(function(e){pinBtn.disabled=false;pinBtn.textContent=cur?'取消置顶':'置顶';alert('操作失败：'+e.message)});
  });
  if(writeBtn)writeBtn.addEventListener('click',function(){if(editing)return;isNew=true;var sb=document.getElementById('ieSave');if(sb)sb.textContent='发布';startEdit()});
 }
 function ieMsg(t){var m=document.getElementById('ieMsg');if(m)m.textContent=t||''}
 var allTags=[];
 function splitTags(v){
  var seen={},out=[];
  String(v||'').split(/[,，、\/|]/).forEach(function(x){
   x=x.trim();if(x&&!seen[x]){seen[x]=1;out.push(x)}
  });
  return out;
 }
 function renderTagPanel(){
  var input=document.getElementById('ieTag'),panel=document.getElementById('ieTagPanel');
  if(!input||!panel)return;
  var selected={};
  splitTags(input.value).forEach(function(t){selected[t]=1});
  panel.innerHTML='';
  if(!allTags.length){
   var empty=document.createElement('span');
   empty.className='ie-tag-empty';
   empty.textContent='暂无既有标签，可直接输入新标签';
   panel.appendChild(empty);
   return;
  }
  allTags.forEach(function(tag){
   var btn=document.createElement('button');
   btn.type='button';
   btn.className='ie-tag-chip'+(selected[tag]?' on':'');
   btn.textContent=tag;
   btn.setAttribute('aria-pressed',selected[tag]?'true':'false');
   btn.addEventListener('mousedown',function(e){e.preventDefault()});
   btn.addEventListener('click',function(e){
    e.preventDefault();e.stopPropagation();
    var cur=splitTags(input.value);
    cur=cur.indexOf(tag)>-1?cur.filter(function(x){return x!==tag}):cur.concat([tag]);
    input.value=cur.join(', ');
    renderTagPanel();
    input.focus();
   });
   panel.appendChild(btn);
  });
 }
 function bindTagPicker(){
  var input=document.getElementById('ieTag'),panel=document.getElementById('ieTagPanel');
  if(!input||!panel||input.dataset.tagPickerBound)return;
  input.dataset.tagPickerBound='1';
  function open(){renderTagPanel();panel.classList.add('open')}
  function close(){panel.classList.remove('open')}
  input.addEventListener('focus',open);
  input.addEventListener('click',open);
  input.addEventListener('input',function(){if(panel.classList.contains('open'))renderTagPanel()});
  input.addEventListener('keydown',function(e){if(e.key==='Escape')close()});
  document.addEventListener('pointerdown',function(e){
   if(!panel.contains(e.target)&&e.target!==input)close();
  },true);
 }
 bindTagPicker();
 function htmlToMd(html){
  var t=String(html||'');
  t=t.replace(/<img[^>]*src=["']([^"']+)["'][^>]*>/gi,'\\n\\n![]($1)\\n\\n')
   .replace(/<a[^>]*href=["']([^"']+)["'][^>]*>([\\s\\S]*?)<\\/a>/gi,'[$2]($1)')
   .replace(/<h([1-4])[^>]*>([\\s\\S]*?)<\\/h\\1>/gi,function(m,n,c){return '\\n\\n'+'#'.repeat(+n)+' '+c.replace(/<[^>]+>/g,'')+'\\n\\n'})
   .replace(/<(b|strong)[^>]*>([\\s\\S]*?)<\\/\\1>/gi,'**$2**')
   .replace(/<(i|em)[^>]*>([\\s\\S]*?)<\\/\\1>/gi,'*$2*')
   .replace(/<li[^>]*>([\\s\\S]*?)<\\/li>/gi,'\\n- $1')
   .replace(/<blockquote[^>]*>([\\s\\S]*?)<\\/blockquote>/gi,'\\n> $1\\n')
   .replace(/<pre[^>]*>([\\s\\S]*?)<\\/pre>/gi,'\\n\`\`\`\\n$1\\n\`\`\`\\n')
   .replace(/<hr[^>]*>/gi,'\\n\\n---\\n\\n')
   .replace(/<br\\s*\\/?>/gi,'\\n').replace(/<\\/p>/gi,'\\n\\n').replace(/<[^>]+>/g,'');
  var ta=document.createElement('textarea');ta.innerHTML=t;
  return ta.value.replace(/\\n{3,}/g,'\\n\\n').trim();
 }
 function preloadVditor(){
  if(window.__vdPre)return;window.__vdPre=1;
  ['/js/vendor/vditor/dist/js/lute/lute.min.js','/js/vendor/vditor/dist/js/i18n/zh_CN.js','/js/vendor/vditor/dist/js/icons/ant.js','/js/vendor/vditor/dist/js/highlight.js/highlight.pack.js'].forEach(function(u){
   var l=document.createElement('link');l.rel='preload';l.as='script';l.href=u;document.head.appendChild(l);});
  loadVditor(function(){});
 }
 function loadVditor(cb){
  if(window.Vditor)return cb(null);
  var css=document.createElement('link');css.rel='stylesheet';
  css.href='/js/vendor/vditor/dist/index.css';document.head.appendChild(css);
  var sc=document.createElement('script');sc.src='/js/vendor/vditor/dist/index.min.js';
  sc.onload=function(){cb(window.Vditor?null:new Error('编辑器加载失败'))};
  sc.onerror=function(){cb(new Error('编辑器加载失败'))};
  document.head.appendChild(sc);
 }
 document.addEventListener('paste',function(e){
  if(!editing||!vditor||!e.target.closest||!e.target.closest('#ieVditor'))return;
  var t=String(e.clipboardData&&e.clipboardData.getData?e.clipboardData.getData('text/plain'):'').replace(/^\\s+|\\s+$/g,'');
  if(/^https?:\\/\\/[^\\s]+\\.(mp4|webm|mov)(\\?[^\\s]*)?$/i.test(t)){
   e.preventDefault();e.stopPropagation();
   vditor.insertValue('\\n\\n<video controls playsinline preload="metadata" src="'+t+'" style="max-width:100%"></video>\\n\\n');
  }
 },true);
 function uploadFile(file){
  if(!file)return;
  var type=String(file.type||'');
  var isImg=type.indexOf('image/')===0, isVid=type.indexOf('video/')===0;
  var attachExt=/\\.(zip|rar|7z|pdf|doc|docx|xls|xlsx|ppt|pptx|txt|md)$/i.test(file.name||'');
  if(!isImg&&!isVid&&!attachExt)return ieMsg('仅支持图片、视频和小文件附件');
  if(isImg&&file.size>10*1024*1024)return ieMsg('图片不能超过10MB');
  if(isVid&&file.size>200*1024*1024)return ieMsg('视频不能超过200MB');
  if(!isImg&&!isVid&&file.size>50*1024*1024)return ieMsg('附件不能超过50MB');
  ieMsg((isImg?'图片':isVid?'视频':'附件')+'上传中…');
  file.arrayBuffer().then(function(buf){
   return bridgeCall('upload',{name:file.name||'paste.png',type:type,data:buf,post_id:isNew?0:POST_ID},[buf]);
  }).then(function(r){
   ieMsg('');
   if(!vditor)return;
   if(isVid)vditor.insertValue('\\n\\n<video controls playsinline preload="metadata" src="'+r.url+'" style="max-width:100%"></video>\\n\\n');
   else if(!isImg)vditor.insertValue('\\n\\n['+(r.name||file.name||'附件')+']('+r.url+')\\n\\n');
   else vditor.insertValue('\\n\\n![]('+r.url+')\\n\\n');
  }).catch(function(e){ieMsg('上传失败：'+e.message)});
 }
 /* 图片菜单（同后台：设为封面/内容页隐藏/宽度上限60%·80%·100%·120%，写入 alt 标记） */
 var imgSel=null,imgOverlay=null,imgForce=null,imgObserver=null,imgCommitToken=0;
 /* 图片 alt 标记：base 为 ''(普通)/'封面'/'隐藏'；宽度上限档 |60% |80% |100% |120%，默认 100% */
 function imgAltParse(alt){
  var a=String(alt||'');
  var m=a.match(/^(.*)\\|(\\d{1,3})%$/);
  var base=(m?m[1]:a).replace(/^\\s+|\\s+$/g,'');
  var pct=m?+m[2]:null;
  return {base:base,width:(pct!==null&&[60,80,100,120].indexOf(pct)>-1)?pct:100};
 }
 function imgAltOf(img){return imgAltParse(img?img.getAttribute('alt')||'':'')}
 function setAltMd(md,index,newAlt){
  var i=-1;
  return String(md||'').replace(/!\\[([^\\]]*)\\]\\(([^)\\s]+)((?:\\s+\"[^\"]*\")?)\\)/g,function(m,alt,src,title){
   i++;if(i!==index)return m;
   return '!['+newAlt+']('+src+(title||'')+')';
  });
 }
 function imgRoot(){return document.getElementById('ieVditor')}
 function imgPane(){
  var root=imgRoot();if(!root)return null;
  var mode=vditor&&vditor.getCurrentMode?vditor.getCurrentMode():'ir';
  var preview=root.querySelector('.vditor-preview');
  var pv=preview&&preview.getClientRects().length&&getComputedStyle(preview).display!=='none';
  if(pv&&(mode==='sv'||preview.classList.contains('vditor-preview--action')))return preview;
  return root.querySelector(mode==='wysiwyg'?'.vditor-wysiwyg':mode==='sv'?'.vditor-preview':'.vditor-ir')||root;
 }
 function imgList(){
  var pane=imgPane();if(!pane)return[];
  return[].slice.call(pane.querySelectorAll('img')).filter(function(img){
   var src=img.getAttribute('src')||'';
   return src&&!/img-loading/.test(src)&&!img.classList.contains('emoji')&&!img.closest('.vditor-toolbar');
  });
 }
 function imgPctOf(img){
  var m=String(img.getAttribute('alt')||'').match(/\\|(\\d{1,3})%$/);
  if(!m)return 100;
  var pct=+m[1];
  return [60,80,100,120].indexOf(pct)>-1?pct:100;
 }
 function applyImgWidths(){
  imgList().forEach(function(img,i){
   var pct=imgPctOf(img);
   if(imgForce&&imgForce.index===i&&imgForce.src===img.getAttribute('src'))pct=imgForce.pct;
   if(pct){var cap={60:420,80:560,100:700,120:840}[pct]||700;img.style.width='auto';img.style.maxWidth='min('+cap+'px,100%)';img.style.maxHeight='900px';img.style.height='auto';
    img.style.display='block';img.style.marginLeft='auto';img.style.marginRight='auto';
    img.dataset.ieSized='1';}
   else if(img.dataset.ieSized){img.style.width='';img.style.height='';img.style.display='';
    img.style.marginLeft='';img.style.marginRight='';delete img.dataset.ieSized;}
   img.style.cursor='pointer';
  });
  overlayUpdate();
 }
 function ensureOverlay(){
  if(imgOverlay)return imgOverlay;
  var style=document.createElement('style');
  style.textContent='#ieImgOverlay{position:fixed;z-index:10000;border:2px solid #2563eb;box-sizing:border-box;pointer-events:none;display:none}'
   +'#ieImgOverlay .ie-img-bar{position:absolute;left:50%;top:-38px;transform:translateX(-50%);display:flex;gap:2px;align-items:center;background:rgba(17,24,39,.92);border-radius:8px;padding:3px;pointer-events:auto;white-space:nowrap;box-shadow:0 4px 16px rgba(0,0,0,.25)}'
   +'#ieImgOverlay .ie-img-bar button{border:none;background:transparent;color:#fff;font-size:12px;line-height:1;padding:5px 7px;border-radius:5px;cursor:pointer}'
   +'#ieImgOverlay .ie-img-bar button:hover,#ieImgOverlay .ie-img-bar button.on{background:#2563eb}'
   +'#ieImgOverlay .ie-img-pct{color:#bfdbfe;font-size:12px;min-width:38px;text-align:center}'
   +'#ieImgOverlay .ie-img-sep{width:1px;height:18px;background:rgba(255,255,255,.25);margin:0 3px}';
  document.head.appendChild(style);
  var ov=document.createElement('div');ov.id='ieImgOverlay';
  ov.innerHTML='<div class="ie-img-bar">'
   +'<button type="button" data-act="cover">设为封面</button>'
   +'<button type="button" data-act="hide">内容页隐藏</button>'
   +'<span class="ie-img-sep"></span>'
   +[60,80,100,120].map(function(n){return '<button type="button" data-pct="'+n+'">'+n+'%</button>'}).join('')
   +'<span class="ie-img-pct"></span></div>';
  document.body.appendChild(ov);imgOverlay=ov;
  ov.querySelectorAll('.ie-img-bar button').forEach(function(btn){
   btn.addEventListener('pointerdown',function(e){e.preventDefault();e.stopPropagation()});
   btn.addEventListener('click',function(e){e.preventDefault();e.stopPropagation();imgMenuAct(btn)});
  });
  document.addEventListener('pointerdown',function(e){
   if(!imgSel||ov.contains(e.target))return;
   var img=e.target.closest&&e.target.closest('#ieVditor img');
   if(!img)imgHide();
  },true);
  document.addEventListener('keydown',function(e){if(e.key==='Escape')imgHide()});
  window.addEventListener('resize',overlayUpdate);
  window.addEventListener('scroll',overlayUpdate,true);
  return ov;
 }
 function imgMenuAct(btn){
  if(!imgSel)return;
  var st=imgAltOf(imgSel.img);
  var act=btn.dataset.act,pct=btn.dataset.pct?+btn.dataset.pct:null;
  if(act==='cover')return imgApplyAlt(st.base==='封面'?'':'封面');
  if(act==='hide')return imgApplyAlt(st.base==='隐藏'?'':'隐藏');
  if(pct){
   var base=(st.base==='封面'||st.base==='隐藏')?'':st.base;
   return imgApplyAlt(base?base+'|'+pct+'%':'|'+pct+'%');
  }
 }
 function overlayUpdate(){
  var ov=imgOverlay;if(!ov||!imgSel)return;
  var img=imgSel.img;
  if(!img||!img.isConnected)return imgHide();
  var r=img.getBoundingClientRect();
  if(!r.width||!r.height){ov.style.display='none';return}
  ov.style.display='block';ov.style.left=r.left+'px';ov.style.top=r.top+'px';
  ov.style.width=r.width+'px';ov.style.height=r.height+'px';
  var st=imgAltOf(img);
  var label=ov.querySelector('.ie-img-pct');
  if(label)label.textContent=st.width+'%';
  ov.querySelectorAll('button[data-pct]').forEach(function(b){b.classList.toggle('on',+b.dataset.pct===st.width)});
  var coverBtn=ov.querySelector('button[data-act="cover"]');
  if(coverBtn){coverBtn.textContent=st.base==='封面'?'取消封面':'设为封面';coverBtn.classList.toggle('on',st.base==='封面')}
  var hideBtn=ov.querySelector('button[data-act="hide"]');
  if(hideBtn){hideBtn.textContent=st.base==='隐藏'?'取消隐藏':'内容页隐藏';hideBtn.classList.toggle('on',st.base==='隐藏')}
 }
 function imgHide(){imgSel=null;if(imgOverlay)imgOverlay.style.display='none'}
 function imgSelect(img){
  var list=imgList(),index=list.indexOf(img);if(index<0)return;
  imgSel={img:img,index:index,src:img.getAttribute('src')};
  ensureOverlay();applyImgWidths();requestAnimationFrame(overlayUpdate);
 }
 function imgApplyAlt(newAlt){
  if(!imgSel||!vditor)return;
  var list=imgList(),index=list.indexOf(imgSel.img);
  if(index<0)index=imgSel.index;
  var src=imgSel.src;
  imgForce={index:index,src:src,pct:imgAltParse(newAlt).width};
  var md=vditor.getValue(),next=setAltMd(md,index,newAlt);
  overlayUpdate();
  if(next===md)return;
  var root=imgRoot();
  var scrollers=root?[].slice.call(root.querySelectorAll('.vditor-ir,.vditor-wysiwyg,.vditor-sv,.vditor-preview')):[];
  var saved=scrollers.map(function(el){return[el,el.scrollTop,el.scrollLeft]});
  var winX=window.scrollX,winY=window.scrollY;
  var token=++imgCommitToken;
  vditor.setValue(next);
  var restore=function(){
   if(token!==imgCommitToken)return;
   saved.forEach(function(x){x[0].scrollTop=x[1];x[0].scrollLeft=x[2]});
   window.scrollTo(winX,winY);
   applyImgWidths();
   var img=imgList()[index];
   if(img){imgSel={img:img,index:index,src:img.getAttribute('src')};ensureOverlay();applyImgWidths()}
  };
  requestAnimationFrame(restore);setTimeout(restore,90);setTimeout(restore,320);
 }
 function imgBind(){
  var root=imgRoot();if(!root)return;
  ensureOverlay();
  if(!root.dataset.ieImgBound){
   root.dataset.ieImgBound='1';
   root.addEventListener('click',function(e){
    var img=e.target.closest&&e.target.closest('img');
    if(img&&imgList().indexOf(img)>-1)setTimeout(function(){imgSelect(img)},0);
    else if(!e.target.closest('.vditor-toolbar'))imgHide();
   });
   root.addEventListener('load',function(e){if(e.target.tagName==='IMG')applyImgWidths()},true);
  }
  if(imgObserver)imgObserver.disconnect();
  var timer=null;
  imgObserver=new MutationObserver(function(){
   clearTimeout(timer);timer=setTimeout(applyImgWidths,120);
  });
  imgObserver.observe(root,{childList:true,subtree:true});
  setTimeout(applyImgWidths,300);setTimeout(applyImgWidths,1000);
 }
 var TEXT_COLORS=[['红','#e53935'],['橙','#fb8c00'],['黄','#f9a825'],['绿','#43a047'],['蓝','#1e88e5'],['紫','#8e24aa'],['粉','#ec407a'],['灰','#757575'],['黑','#212121']];
 var colorSel={text:'',ratio:0},colorPanel=null;
 function colorTrack(){
  var root=imgRoot();if(!root||!vditor)return;
  var sel=window.getSelection();
  if(!sel||!sel.rangeCount||sel.isCollapsed)return;
  var range=sel.getRangeAt(0);
  if(!root.contains(range.commonAncestorContainer))return;
  var text=sel.toString();if(!text.trim())return;
  var ratio=0;
  try{var pre=range.cloneRange();pre.selectNodeContents(root);
   pre.setEnd(range.startContainer,range.startOffset);
   var total=(root.innerText||root.textContent||'').length||1;
   ratio=Math.min(1,pre.toString().length/total);}catch(e){}
  colorSel={text:text,ratio:ratio};
 }
 document.addEventListener('selectionchange',function(){if(vditor)colorTrack()});
 function colorApply(color){
  if(!vditor||!/^#[0-9a-fA-F]{6}$/.test(color))return;
  colorTrack();
  var selText=(colorSel.text||'').trim();
  var md=vditor.getValue();
  function wrap(t){return '<span style="color:'+color+'">'+t+'</span>'}
  var next;
  if(selText&&md.indexOf(selText)>-1){
   var est=colorSel.ratio*md.length,best=-1,bestDist=1e18,i=md.indexOf(selText);
   while(i>-1){var d=Math.abs(i-est);if(d<bestDist){bestDist=d;best=i}i=md.indexOf(selText,i+1)}
   next=md.slice(0,best)+wrap(selText)+md.slice(best+selText.length);
  }else{
   next=md+(md&&md.slice(-1)!=='\\n'?'\\n\\n':'')+wrap('彩色文字')+'\\n';
  }
  colorSel={text:'',ratio:0};
  var root=imgRoot();
  var scrollers=root?[].slice.call(root.querySelectorAll('.vditor-ir,.vditor-wysiwyg,.vditor-sv,.vditor-preview')):[];
  var saved=scrollers.map(function(el){return[el,el.scrollTop,el.scrollLeft]});
  vditor.setValue(next);
  function restore(){saved.forEach(function(x){x[0].scrollTop=x[1];x[0].scrollLeft=x[2]});applyImgWidths();colorDisplay()}
  requestAnimationFrame(restore);setTimeout(restore,120);
  if(colorPanel)colorPanel.style.display='none';
 }
 function colorDisplay(){
  var root=imgRoot();if(!root)return;
  var sel=window.getSelection();
  root.querySelectorAll('.vditor-ir [data-type="html-inline"]').forEach(function(marker){
   var m=(marker.textContent||'').match(/^<span style="color:(#[0-9a-fA-F]{3,8})">$/);
   if(!m)return;
   var nodes=[],n=marker.nextSibling;
   while(n&&!(n.nodeType===1&&n.dataset&&n.dataset.type==='html-inline'&&(n.textContent||'')==='</span>')){nodes.push(n);n=n.nextSibling}
   if(!n||!nodes.length)return;
   if(nodes.length===1&&nodes[0].nodeType===1&&nodes[0].classList&&nodes[0].classList.contains('blog-color-text'))return;
   if(sel&&sel.rangeCount&&nodes.some(function(x){return x.contains&&x.contains(sel.anchorNode)}))return;
   var span=document.createElement('span');
   span.className='blog-color-text';span.style.color=m[1];
   marker.parentNode.insertBefore(span,nodes[0]);
   nodes.forEach(function(x){span.appendChild(x)});
  });
 }
 function colorToggle(event){
  colorTrack();
  if(!colorPanel){
   var panel=document.createElement('div');
   panel.id='ieColorPanel';
   var dark=document.documentElement.classList.contains('dark');
   panel.style.cssText='position:fixed;z-index:10001;display:none;border-radius:10px;box-shadow:0 10px 28px rgba(0,0,0,.25);padding:10px;width:196px;'+(dark?'background:#1f2430;border:1px solid #3a4152;color:#ddd':'background:#fff;border:1px solid #d8dbe0;color:#555');
   var html='<div style="display:grid;grid-template-columns:repeat(5,1fr);gap:6px">';
   TEXT_COLORS.forEach(function(c){html+='<button type="button" title="'+c[0]+'" data-color="'+c[1]+'" style="width:30px;height:30px;border:1px solid rgba(128,128,128,.4);border-radius:6px;background:'+c[1]+';cursor:pointer;padding:0"></button>'});
   html+='</div><div style="display:flex;align-items:center;gap:8px;margin-top:10px;font-size:13px"><span>自定义</span><input type="color" id="ieColorCustom" value="#e53935" style="width:44px;height:28px;border:none;padding:0;background:none;cursor:pointer"></div>';
   panel.innerHTML=html;
   panel.addEventListener('mousedown',function(e){if(e.target.tagName!=='INPUT')e.preventDefault()});
   panel.querySelectorAll('button[data-color]').forEach(function(b){b.addEventListener('click',function(){colorApply(b.getAttribute('data-color'))})});
   panel.querySelector('#ieColorCustom').addEventListener('change',function(e){colorApply(e.target.value)});
   document.body.appendChild(panel);
   colorPanel=panel;
   document.addEventListener('pointerdown',function(e){
    if(colorPanel.style.display!=='none'&&!colorPanel.contains(e.target)&&
       !(e.target.closest&&e.target.closest('[data-type="blog-color"]')))colorPanel.style.display='none';
   },true);
  }
  if(colorPanel.style.display!=='none'){colorPanel.style.display='none';return}
  var btn=event&&event.currentTarget?event.currentTarget:document.querySelector('#ieVditor [data-type="blog-color"]');
  var r=btn?btn.getBoundingClientRect():{left:100,bottom:100};
  colorPanel.style.left=Math.max(8,Math.min(r.left,window.innerWidth-212))+'px';
  colorPanel.style.top=(r.bottom+6)+'px';
  colorPanel.style.display='block';
 }
 function colorToolbarItem(){
  return{name:'blog-color',tip:'文字颜色',tipPosition:'s',
   icon:'<svg viewBox="0 0 24 24" width="16" height="16"><text x="12" y="16" text-anchor="middle" font-size="21" font-weight="700" fill="currentColor">A</text><rect x="3" y="18.5" width="18" height="3" rx="1" fill="#e53935"/></svg>',
   click:function(event){colorToggle(event)}};
 }
 function articleChrome(hide){['.article .body','.art-title','.art-sub','.pager'].forEach(function(sel){var n=document.querySelector(sel);if(n)n.style.display=hide?'none':''})}
 function ieEditorHeight(){var head=document.querySelector('.art-head');var title=document.querySelector('.art-head .art-title');var headH=head?head.offsetHeight+9-(title&&title.style.display!=='none'?title.offsetHeight+14:0):9;var btns=document.querySelector('#inlineEdit .ie-btns');var btnH=btns?btns.offsetHeight+12:62;return Math.max(560,window.innerHeight-headH-btnH-22)}
 function ieRoots(){return Array.prototype.slice.call(document.querySelectorAll('#ieVditor'))}
 function ieVisibleRoot(){var rs=ieRoots(),best=null,bestH=-1;for(var i=0;i<rs.length;i++){var r=rs[i].getBoundingClientRect();var vis=rs[i].offsetParent!==null||r.height>0;var h=vis?r.height:0;if(h>bestH){bestH=h;best=rs[i]}}return best||rs[0]||null}
 var ieLockedH=0,ieLockedInnerH=0;function ieHeightTarget(){if(ieLockedH)return ieLockedH;return Math.max(400,window.innerHeight-176)}function ieLockHeight(){ieLockedInnerH=window.innerHeight;ieLockedH=Math.max(400,window.innerHeight-176);return ieLockedH}
 function ieFitHeight(){try{if(window.innerWidth<=700)return;var t=ieHeightTarget();var roots=ieRoots();roots.forEach(function(root){root.style.setProperty("height",t+"px","important");root.style.setProperty("min-height",t+"px","important");root.style.setProperty("max-height",t+"px","important");root.style.setProperty("flex","0 0 auto","important");root.style.setProperty("flex-shrink","0","important");root.style.setProperty("box-sizing","border-box","important");var par=root.parentElement;while(par&&par!==document.body){par.style.setProperty("max-height","none","important");par.style.setProperty("flex","none","important");par.style.setProperty("flex-shrink","0","important");par.style.setProperty("min-height","0","important");par.style.setProperty("align-self","flex-start","important");if(par.tagName==="SECTION"||(par.classList&&(par.classList.contains("inline-edit")||par.classList.contains("article")||par.classList.contains("layout")))){par.style.setProperty("height","auto","important");par.style.setProperty("overflow","visible","important")}par=par.parentElement}});roots.forEach(function(root){var tb=root.querySelector('.vditor-toolbar');var th=tb?tb.offsetHeight:37;var ch=Math.max(200,t-th);root.querySelectorAll('.vditor-content').forEach(function(el){el.style.setProperty('height',ch+'px','important');el.style.setProperty('max-height',ch+'px','important');el.style.setProperty('min-height',ch+'px','important');el.style.setProperty('flex','0 0 auto','important');el.style.setProperty('flex-shrink','0','important')});root.querySelectorAll('.vditor-ir pre.vditor-reset,.vditor-wysiwyg pre.vditor-reset,.vditor-sv textarea,.vditor-preview').forEach(function(el){el.style.setProperty('overflow-y','auto','important')})});}catch(e){}}
 var ieFitTimer=null,ieFitObs=null,ieFitGuard=false;
 function ieFitWatchStop(){if(ieFitTimer){clearInterval(ieFitTimer);ieFitTimer=null}if(ieFitObs){ieFitObs.disconnect();ieFitObs=null}}
 var ieResizeBound=false;
 function ieFitWatch(){try{ieFitWatchStop();ieWheelBind();ieFitTimer=setInterval(function(){if(!editing)return;if(window.innerWidth>700&&ieLockedH){var rr0=ieVisibleRoot();if(rr0){var gp0=Math.round(rr0.getBoundingClientRect().top-ieLineTop());if(gp0<-2)window.scrollBy(0,gp0)}}var r=ieVisibleRoot();if(r&&window.innerWidth>700){var t=ieHeightTarget(),bad=Math.abs(r.getBoundingClientRect().height-t)>1;if(!bad){var c=r.querySelector('.vditor-content');var tb=r.querySelector('.vditor-toolbar');if(c&&Math.abs(c.getBoundingClientRect().height-Math.max(200,t-(tb?tb.offsetHeight:37)))>1)bad=true}if(bad)ieFitHeight()}ieTocUpdate()},300);if(!ieResizeBound){ieResizeBound=true;var ieRzT=null;window.addEventListener('resize',function(){if(!editing)return;clearTimeout(ieRzT);ieRzT=setTimeout(function(){if(Math.abs(window.innerHeight-ieLockedInnerH)>40)ieLockHeight();ieFitHeight();ieTocUpdate()},200)})}}catch(e){}}

 var ieTocEl=null,ieTocSig='';
 function ieTocEnsure(){var all=document.querySelectorAll('#ieToc');for(var i=1;i<all.length;i++)all[i].parentNode.removeChild(all[i]);if(all.length){ieTocEl=all[0];return ieTocEl}if(ieTocEl&&ieTocEl.parentNode)return ieTocEl;var d=document.createElement('div');d.className='card toc ie-toc';d.id='ieToc';document.body.appendChild(d);ieTocEl=d;return d}
 function ieTocHide(){if(ieTocEl)ieTocEl.style.display='none';ieTocSig=''}
 var ieTocRaf=0,ieTocScrollBound=false;
 function ieTocAlign(){try{if(!ieTocEl||ieTocEl.style.display==='none'||!editing)return;var root=ieVisibleRoot();if(!root)return;var tb=root.querySelector('.vditor-toolbar');var top=tb?tb.getBoundingClientRect().top:root.getBoundingClientRect().top;ieTocEl.style.top=Math.round(top)+'px'}catch(e){}}
 function ieTocScrollBind(){if(ieTocScrollBound)return;ieTocScrollBound=true;window.addEventListener('scroll',function(){if(ieTocRaf)return;ieTocRaf=requestAnimationFrame(function(){ieTocRaf=0;ieTocAlign()})},{passive:true})}
 function ieTocUpdate(){try{
  if(!editing||!vditor||window.innerWidth<=700){ieTocHide();return}
  var root=ieVisibleRoot();if(!root){ieTocHide();return}
  var rect=root.getBoundingClientRect();
  if(window.innerWidth-rect.right<216){ieTocHide();return}
  var md='';try{md=vditor.getValue()||''}catch(e){ieTocHide();return}
  var lines=md.split('\\n'),items=[],inFence=false;
  for(var i=0;i<lines.length;i++){var ln=lines[i];
   if(new RegExp('^\\s*('+String.fromCharCode(96)+'{3}|~{3})').test(ln)){inFence=!inFence;continue}
   if(inFence)continue;
   var m=ln.match(/^(#{1,6})\\s+(.+?)\\s*#*\\s*$/);
   if(m){var txt=m[2].replace(/[*_~]/g,'').split(String.fromCharCode(96)).join('').replace(/\\[([^\\]]*)\\]\\([^)]*\\)/g,'$1').trim();if(txt)items.push({lv:m[1].length,text:txt})}
  }
  if(!items.length){ieTocHide();return}
  var sig=items.map(function(x){return x.lv+':'+x.text}).join('|');
  var el=ieTocEnsure();
  if(sig!==ieTocSig){ieTocSig=sig;var minLv=Math.min.apply(null,items.map(function(x){return x.lv}));
   el.innerHTML='<h3>目录</h3>'+items.map(function(x,idx){return '<a class="lv'+(x.lv-minLv+2)+'" data-ie-toc="'+idx+'"></a>'}).join('');
   el.querySelectorAll('a[data-ie-toc]').forEach(function(a,idx){a.textContent=items[idx].text;a.addEventListener('click',function(ev){ev.preventDefault();ieTocJump(idx)})});
  }
  var nl=Math.round(rect.right+16);if(Math.abs((parseFloat(el.style.left)||0)-nl)>1)el.style.left=nl+'px';if(el.style.display!=='block')el.style.display='block';ieTocAlign();ieTocScrollBind();
 }catch(e){}}
 function ieTocJump(idx){try{var root=ieVisibleRoot();if(!root)return;var sc=ieInnerScroller(root)||root.querySelector('.vditor-ir pre.vditor-reset,.vditor-wysiwyg pre.vditor-reset');if(!sc)return;var hs=sc.querySelectorAll('h1,h2,h3,h4,h5,h6');var h=hs[idx];if(!h)return;var sr=sc.getBoundingClientRect(),hr=h.getBoundingClientRect();sc.scrollTop=Math.max(0,sc.scrollTop+(hr.top-sr.top)-12)}catch(e){}}
 function ieAlignEditor(){try{if(window.innerWidth<=700)return;var root=ieVisibleRoot();if(!root)return;var top=ieStickTop()||102;var r=root.getBoundingClientRect();window.scrollBy(0,Math.round(r.top-top))}catch(e){}}
 function ieInnerScroller(root){var els=root.querySelectorAll('.vditor-ir pre.vditor-reset,.vditor-wysiwyg pre.vditor-reset,.vditor-sv textarea,.vditor-preview');var best=null,bestOver=0;for(var i=0;i<els.length;i++){var el=els[i];if(el.clientHeight<=0)continue;var over=el.scrollHeight-el.clientHeight;if(over>bestOver){bestOver=over;best=el}}return best}
 var ieWheelBound=false;
 function ieWheelBind(){if(ieWheelBound)return;ieWheelBound=true;document.addEventListener('wheel',function(e){try{if(window.innerWidth<=700||!editing||e.ctrlKey||e.metaKey)return;var root=ieVisibleRoot();if(!root||root.classList.contains('vditor--fullscreen'))return;var box=document.getElementById('inlineEdit');if(!box||!box.classList.contains('open'))return;var sc=ieInnerScroller(root)||root.querySelector('.vditor-ir pre.vditor-reset,.vditor-wysiwyg pre.vditor-reset,.vditor-sv textarea,.vditor-preview');if(!sc)return;var dy=e.deltaY*(e.deltaMode===1?33:e.deltaMode===2?(sc.clientHeight||600):1);if(!dy)return;var max=sc.scrollHeight-sc.clientHeight;var gap=Math.round(root.getBoundingClientRect().top-ieLineTop());if(dy>0&&gap>2){e.preventDefault();e.stopPropagation();window.scrollBy(0,Math.min(dy,gap));if(dy>gap){if(max>0)sc.scrollTop=Math.max(0,Math.min(max,sc.scrollTop+dy-gap));else window.scrollBy(0,dy-gap)}return}if(dy<0&&gap<-2){e.preventDefault();e.stopPropagation();var pd=Math.max(dy,gap);window.scrollBy(0,pd);var rem=dy-pd;if(rem<0){if(max>0&&sc.scrollTop>0){var iu=Math.min(-rem,sc.scrollTop);sc.scrollTop-=iu;rem+=iu}if(rem<0)window.scrollBy(0,rem)}return}if(max>0&&dy>0&&sc.scrollTop>=max-1){e.preventDefault();e.stopPropagation();return}if(dy<0&&sc.scrollTop<=0){return}if(dy>0&&max<=0){e.preventDefault();e.stopPropagation();return}e.preventDefault();e.stopPropagation();sc.scrollTop=max>0?Math.max(0,Math.min(max,sc.scrollTop+dy)):sc.scrollTop+dy;}catch(err){}},{capture:true,passive:false})}
 var ieStickyState=null;
 function ieStickTop(){var h=document.querySelector('.art-head');if(h){var r=h.getBoundingClientRect();if(r.top<=10&&r.bottom>0)return Math.round(r.bottom)}return 0}
 function ieLineTop(){var h=document.querySelector('.art-head');if(h&&h.offsetHeight)return 9+h.offsetHeight;return ieStickTop()||102}
 function ieStickyUnfix(){var st=ieStickyState;if(!st||!st.fixed)return;st.fixed=false;var tb=st.toolbar;tb.classList.remove('ie-toolbar-fixed');tb.style.top='';tb.style.left='';tb.style.width='';if(st.holder&&st.holder.parentNode)st.holder.parentNode.removeChild(st.holder);st.holder=null}
 function ieStickyCleanup(){if(ieStickyState){window.removeEventListener('scroll',ieStickyState.onScroll);window.removeEventListener('resize',ieStickyState.onResize);if(ieStickyState.onWheel)document.removeEventListener('wheel',ieStickyState.onWheel,true);ieStickyUnfix();ieStickyState=null}}
 function ieStickyBind(){
  ieStickyCleanup();
  var root=ieVisibleRoot();if(!root)return;
  var tb=root.querySelector('.vditor-toolbar');if(!tb)return;
  var st={toolbar:tb,root:root,fixed:false,holder:null,onScroll:null,onWheel:null,onResize:null};
  st.onScroll=function(){
   if(!editing||root.classList.contains('vditor--fullscreen')){ieStickyUnfix();return}
   var top=ieStickTop(),rootRect=root.getBoundingClientRect();if(window.innerWidth>700){var th2=ieHeightTarget();if(Math.abs(rootRect.height-th2)>1)ieFitHeight()}
   if(st.fixed){
    var holdRect=st.holder?st.holder.getBoundingClientRect():null;
    if(!holdRect||holdRect.top>top||rootRect.bottom<=top+tb.offsetHeight){ieStickyUnfix();return}
    tb.style.top=top+'px';tb.style.left=rootRect.left+'px';tb.style.width=rootRect.width+'px';return;
   }
   var tbRect=tb.getBoundingClientRect();
   if(window.scrollY>0&&tbRect.top<=top&&rootRect.bottom>top+tb.offsetHeight){
    var holder=document.createElement('div');holder.style.height=tb.offsetHeight+'px';
    tb.parentNode.insertBefore(holder,tb);st.holder=holder;st.fixed=true;
    tb.classList.add('ie-toolbar-fixed');tb.style.top=top+'px';tb.style.left=rootRect.left+'px';tb.style.width=rootRect.width+'px';
   }
  };
  st.onWheel=function(e){
   if(window.innerWidth<=700||!editing||root.classList.contains('vditor--fullscreen')||e.ctrlKey||e.metaKey)return;
   var rr=root.getBoundingClientRect();
   if(e.clientX<rr.left||e.clientX>rr.right||e.clientY<rr.top||e.clientY>rr.bottom)return;
   var tbr=tb.getBoundingClientRect();
   if(e.clientX>=tbr.left&&e.clientX<=tbr.right&&e.clientY>=tbr.top&&e.clientY<=tbr.bottom)return;
   var sc=ieInnerScroller(root);if(!sc)return;
   var dy=e.deltaY*(e.deltaMode===1?33:e.deltaMode===2?sc.clientHeight:1);
   if(!dy)return;
   var max=sc.scrollHeight-sc.clientHeight;
   if((dy>0&&sc.scrollTop>=max-1)||(dy<0&&sc.scrollTop<=0))return;
   e.preventDefault();sc.scrollTop=Math.max(0,Math.min(max,sc.scrollTop+dy));
  };
  st.onResize=function(){ieFitHeight();st.onScroll()};
  ieStickyState=st;
  window.addEventListener('scroll',st.onScroll,{passive:true});
  window.addEventListener('resize',st.onResize);
  ieWheelBind();
  st.onScroll();
 }
 function startEdit(){
  if(editing)return;
  var box=document.getElementById('inlineEdit');if(!box)return;
  ieMsg('加载中…');box.classList.add('open');document.documentElement.classList.add('ie-editing');ieLockHeight();ieWheelBind();ieFitHeight();ieFitWatch();
  (isNew?bridgeCall('meta',{}):bridgeCall('get',{id:POST_ID})).then(function(r){
   curPost=isNew?{title:'',category:'',content:''}:r.post;
   allTags=Array.isArray(r.categories)?r.categories:splitTags(curPost.category);
   document.getElementById('ieTitle').value=curPost.title||'';
   document.getElementById('ieTag').value=curPost.category||'';
   renderTagPanel();
   return new Promise(function(resolve,reject){
    loadVditor(function(err){err?reject(err):resolve()});
   });
  }).then(function(){
   var initMd=/^\\s*</.test(String(curPost.content||''))?htmlToMd(curPost.content):(curPost.content||'');
   imgHide();imgForce=null;
   ieStickyCleanup();if(vditor){try{vditor.destroy()}catch(e){}vditor=null}
   vditor=new Vditor('ieVditor',{
    cdn:'/js/vendor/vditor',lang:'zh_CN',mode:'ir',height:window.innerWidth<=700?'auto':ieLockHeight(),minHeight:window.innerWidth<=700?600:undefined,
    placeholder:'想说点什么？支持 Markdown',value:initMd,
    cache:{enable:false},counter:{enable:true,type:'text'},
    resize:{enable:false},
    theme:document.documentElement.classList.contains('dark')?'dark':'classic',icon:'ant',
    preview:{hljs:{style:'github'},markdown:{toc:true}},
    toolbar:['emoji','headings','bold','italic','strike',colorToolbarItem(),'link','|',
     'list','ordered-list','check','outdent','indent','|',
     'quote','line','code','inline-code','insert-before','insert-after','|',
     'upload','table','|','undo','redo','|',
     'edit-mode','both','preview','outline','fullscreen'],
    upload:{accept:'image/png,image/jpeg,image/gif,image/webp,video/mp4,video/webm,video/quicktime,.mp4,.webm,.mov,.zip,.rar,.7z,.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.md',multiple:true,
     handler:function(files){[].slice.call(files).forEach(uploadFile);return null}},
    input:function(){setTimeout(function(){applyImgWidths();colorDisplay();ieTocUpdate()},150)},
    after:function(){ieFitHeight();ieFitWatch();try{ieMsg('')}catch(e){}try{imgBind()}catch(e){}try{applyImgWidths()}catch(e){}try{colorDisplay()}catch(e){}try{ieStickyBind()}catch(e){}ieFitHeight();ieFitWatch();requestAnimationFrame(ieFitHeight);setTimeout(ieFitHeight,300);setTimeout(ieFitWatch,1000);try{if(vditor&&window.innerWidth>700)vditor.focus()}catch(e){}ieTocUpdate();setTimeout(ieTocUpdate,600)}
   });
   imgBind();
   editing=true;ieMsg('编辑器加载中…');
   setTimeout(function(){if(editing&&!document.querySelector('#ieVditor .vditor-toolbar'))ieMsg('编辑器加载较慢，请稍候或刷新重试')},20000);
   if(isNew){
    var list=document.getElementById('blogPostList'),write=document.getElementById('blogWriteSection');
    if(list)list.style.display='none';
    if(write)write.style.display='';else articleChrome(true);
   }else{
    var body=document.querySelector('.article .body'),title=document.querySelector('.art-title');
    if(body)body.style.display='none';
    if(title)title.style.display='none';
   }
   ieLockHeight();ieFitHeight();ieFitWatch();requestAnimationFrame(function(){ieLockHeight();ieFitHeight()});setTimeout(function(){ieLockHeight();ieFitHeight()},350);
  }).catch(function(e){
   if(isNew){
    var list=document.getElementById('blogPostList'),write=document.getElementById('blogWriteSection');
    if(list)list.style.display='none';
    if(write)write.style.display='';else articleChrome(true);
   }
   ieMsg('打开编辑失败：'+e.message);
  });
 }
 function endEdit(){
  ieFitWatchStop();ieTocHide();ieLockedH=0;ieLockedInnerH=0;document.documentElement.classList.remove('ie-editing');
  imgHide();imgForce=null;
  if(imgObserver){imgObserver.disconnect();imgObserver=null}
  ieStickyCleanup();if(vditor){try{vditor.destroy()}catch(e){}vditor=null}
  var box=document.getElementById('inlineEdit');
  if(box)box.classList.remove('open');
  var tagPanel=document.getElementById('ieTagPanel');
  if(tagPanel)tagPanel.classList.remove('open');
  if(isNew){
   var list=document.getElementById('blogPostList'),write=document.getElementById('blogWriteSection');
   if(write)write.style.display='none';else articleChrome(false);
   if(list)list.style.display='';
  }else{
   var body=document.querySelector('.article .body'),title=document.querySelector('.art-title');
   if(body)body.style.display='';
   if(title)title.style.display='';
  }
  editing=false;ieMsg('');
 }
 var forwardBtn=document.getElementById('ieForwardBtn'),forwardInput=document.getElementById('ieForwardUrl');
 function forwardGenerate(){
  if(!forwardBtn||forwardBtn.disabled)return;
  var url=forwardInput?forwardInput.value.trim():'';
  if(!url)return ieMsg('请先贴上原文链接');
  if(!/^https?:\\/\\//i.test(url))return ieMsg('链接需以 http:// 或 https:// 开头');
  if(!editing||!vditor)return ieMsg('编辑器加载中，请稍候再生成');
  var titleEl=document.getElementById('ieTitle');
  var hasContent=!!((titleEl&&titleEl.value.trim())||vditor.getValue().trim());
  if(hasContent&&!confirm('生成后将覆盖当前标题和正文，继续吗？'))return;
  forwardBtn.disabled=true;forwardBtn.textContent='生成中…';ieMsg('正在抓取原文并下载图片…');
  bridgeCall('forwardFetch',{url:url},null,180000).then(function(r){
   if(titleEl)titleEl.value=r.title||'';
   vditor.setValue(r.content||'');
   var tagEl=document.getElementById('ieTag');
   if(tagEl&&(!tagEl.value.trim()||tagEl.value.trim()==='未分类')){
    var sug=[];[r.suggestedCategory].concat(r.suggestedTags||[]).forEach(function(x){x=String(x||'').trim();if(x&&sug.indexOf(x)<0)sug.push(x)});
    if(sug.length)tagEl.value=sug.join(', ');
   }
   imgHide();imgForce=null;
   setTimeout(function(){applyImgWidths();colorDisplay()},150);
   var warnings=Array.isArray(r.warnings)?r.warnings:[];
   ieMsg(warnings.length?'已生成，请检查后发布（有提示）':'已生成，请检查后发布');
   if(warnings.length)alert('已生成文章，但有以下提示：\\n'+warnings.join('\\n'));
  }).catch(function(e){
   ieMsg('生成失败：'+e.message);
   alert('生成失败：'+e.message);
  }).then(function(){
   forwardBtn.disabled=false;forwardBtn.textContent='生成文章';
  });
 }
 if(forwardBtn)forwardBtn.addEventListener('click',forwardGenerate);
 if(forwardInput)forwardInput.addEventListener('keydown',function(e){if(e.key==='Enter'){e.preventDefault();forwardGenerate()}});
 var cancelBtn=document.getElementById('ieCancel'),saveBtn=document.getElementById('ieSave');
 if(cancelBtn)cancelBtn.addEventListener('click',endEdit);
 if(saveBtn)saveBtn.addEventListener('click',function(){
  if(!editing||!vditor)return;
  var title=document.getElementById('ieTitle').value.trim();
  if(!title)return ieMsg('标题必填');
  saveBtn.disabled=true;saveBtn.textContent=isNew?'发布中…':'保存中…';ieMsg('');
  var payload={title:title,
   category:splitTags(document.getElementById('ieTag').value).join(', '),
   content:vditor.getValue()};
  (isNew?bridgeCall('create',payload):bridgeCall('save',Object.assign({id:POST_ID},payload))).then(function(r){
   if(isNew&&r&&r.id){
    var base=location.pathname.indexOf('/blog')===0?'/blog':'';
    location.href=base+'/'+r.id+'.html';
   }else location.reload();
  }).catch(function(e){
   saveBtn.disabled=false;saveBtn.textContent=isNew?'发布':'保存';
   ieMsg((isNew?'发布':'保存')+'失败：'+e.message);
  });
 });
 var links=[].slice.call(document.querySelectorAll('.toc a'));
 if(links.length&&'IntersectionObserver' in window){
  var map={};links.forEach(function(a){map[a.getAttribute('href').slice(1)]=a});
  var obs=new IntersectionObserver(function(es){
   es.forEach(function(e){if(e.isIntersecting){
    links.forEach(function(a){a.classList.remove('on')});
    var a=map[e.target.id];if(a)a.classList.add('on');
   }});
  },{rootMargin:'-10% 0px -75% 0px'});
  links.forEach(function(a){var el=document.getElementById(a.getAttribute('href').slice(1));if(el)obs.observe(el)});
 }

 var tagAdmin=document.getElementById('blogTagAdmin');
 if(tagBtn&&tagAdmin){
  var tagRows=tagAdmin.querySelector('#blogTagRows'),tagErr=tagAdmin.querySelector('#blogTagErr');
  var tagAll=document.getElementById('blogAllTags'),tagTitle=document.getElementById('blogTagsTitle');
  function tagMsg(t){tagErr.textContent=t||'';tagErr.classList.toggle('show',!!t)}
  function loadTagAdmin(){
   tagMsg('');tagRows.innerHTML='<div style="color:#999;padding:14px 0">加载中…</div>';
   bridgeCall('tags',{}).then(function(r){renderTags((r&&r.tags)||[])})
    .catch(function(e){tagRows.innerHTML='';tagMsg('加载失败：'+e.message)});
  }
  var tagDelMask=document.createElement('div');tagDelMask.className='delete-mask tag-del-mask';tagDelMask.id='blogTagDeleteMask';
  tagDelMask.innerHTML='<div class="delete-box" role="dialog" aria-modal="true" aria-label="删除标签"><h3>删除标签</h3><p id="blogTagDelText"></p>'
   +'<label class="tag-del-rep"><input type="checkbox" id="blogTagDelRepOn">是否替换为<span class="tag-del-rep-wrap"><input type="text" id="blogTagDelRep" maxlength="60" placeholder="选择或输入标签" autocomplete="off" disabled><span class="tag-del-rep-arrow">\u25bc</span><span class="tag-del-list" id="blogTagDelList"></span></span>标签</label>'
   +'<div class="delete-err" id="blogTagDelErr"></div>'
   +'<div class="delete-btns"><button type="button" class="delete-cancel" id="blogTagDelCancel">取消</button><button type="button" class="delete-confirm" id="blogTagDelConfirm">确认</button></div></div>';
  document.body.appendChild(tagDelMask);
  var tagDelCur=null;
  var tagDelRepOn=tagDelMask.querySelector('#blogTagDelRepOn'),tagDelRep=tagDelMask.querySelector('#blogTagDelRep'),
      tagDelList=tagDelMask.querySelector('#blogTagDelList'),
      tagDelErr=tagDelMask.querySelector('#blogTagDelErr'),tagDelConfirm=tagDelMask.querySelector('#blogTagDelConfirm');
  function tagDelListShow(){
   if(tagDelRep.disabled)return;
   var q=tagDelRep.value.trim(),any=false;
   [].slice.call(tagDelList.children).forEach(function(o){
    var show=!q||o.textContent.indexOf(q)>=0||o.textContent===q;
    o.style.display=show?'':'none';if(show)any=true;
   });
   tagDelList.classList.toggle('open',any);
  }
  function tagDelListHide(){tagDelList.classList.remove('open')}
  tagDelRep.addEventListener('focus',tagDelListShow);
  tagDelRep.addEventListener('click',tagDelListShow);
  tagDelRep.addEventListener('input',tagDelListShow);
  tagDelRep.addEventListener('blur',function(){setTimeout(tagDelListHide,120)});
  function tagDelMsg(t){tagDelErr.textContent=t||'';tagDelErr.classList.toggle('show',!!t)}
  function openTagDelete(t,tags){
   tagDelCur=t;tagDelMsg('');
   tagDelMask.querySelector('#blogTagDelText').textContent='删除标签「'+t.name+'」？将从 '+t.count+' 篇文章中移除该标签，不删除文章。';
   tagDelList.innerHTML='';tagDelListHide();
   tags.forEach(function(x){if(x.name===t.name)return;var o=document.createElement('div');o.className='tag-del-opt';o.textContent=x.name;
    o.addEventListener('mousedown',function(e){e.preventDefault();e.stopPropagation();tagDelRep.value=x.name});o.addEventListener('click',function(e){e.preventDefault();e.stopPropagation();tagDelRep.value=x.name;tagDelListHide();tagDelRep.focus()});
    tagDelList.appendChild(o)});
   tagDelRepOn.checked=false;tagDelRep.value='';tagDelRep.disabled=true;tagDelConfirm.disabled=false;
   tagDelMask.classList.add('open');
  }
  tagDelRepOn.addEventListener('change',function(){tagDelRep.disabled=!tagDelRepOn.checked;if(tagDelRepOn.checked)tagDelRep.focus();else tagDelListHide()});
  tagDelMask.querySelector('#blogTagDelCancel').addEventListener('click',function(){tagDelListHide();tagDelMask.classList.remove('open')});
  var tagDelMaskDown=false;tagDelMask.addEventListener('mousedown',function(e){tagDelMaskDown=e.target===tagDelMask});tagDelMask.addEventListener('click',function(e){if(e.target===tagDelMask&&tagDelMaskDown){tagDelListHide();tagDelMask.classList.remove('open')}tagDelMaskDown=false});
  tagDelConfirm.addEventListener('click',function(){
   if(!tagDelCur)return;
   var rep=tagDelRepOn.checked?tagDelRep.value.trim():'';
   if(tagDelRepOn.checked&&!rep)return tagDelMsg('请填写替换标签，或取消勾选');
   if(rep===tagDelCur.name)return tagDelMsg('替换标签不能与被删标签相同');
   if(/[,，、/|]/.test(rep))return tagDelMsg('标签名不能含逗号等分隔符');
   tagDelConfirm.disabled=true;tagDelMsg('');
   bridgeCall('tagDelete',{tag:tagDelCur.name,replace:rep}).then(function(){tagDelListHide();tagDelMask.classList.remove('open');loadTagAdmin()})
    .catch(function(e){tagDelConfirm.disabled=false;tagDelMsg('删除失败：'+e.message)});
  });
  var tagRenMask=document.createElement('div');tagRenMask.className='delete-mask tag-del-mask';tagRenMask.id='blogTagRenameMask';
  tagRenMask.innerHTML='<div class="delete-box" role="dialog" aria-modal="true" aria-label="改名"><h3>改名</h3><p id="blogTagRenText"></p>'
   +'<input type="text" id="blogTagRenInp" class="tag-rename-inp" maxlength="60" autocomplete="off" placeholder="新标签名">'
   +'<div class="delete-err" id="blogTagRenErr"></div>'
   +'<div class="delete-btns"><button type="button" class="delete-cancel" id="blogTagRenCancel">取消</button><button type="button" class="delete-confirm tag-rename-confirm" id="blogTagRenConfirm">确认</button></div></div>';
  document.body.appendChild(tagRenMask);
  var tagRenCur=null;
  var tagRenInp=tagRenMask.querySelector('#blogTagRenInp'),tagRenErr=tagRenMask.querySelector('#blogTagRenErr'),tagRenConfirm=tagRenMask.querySelector('#blogTagRenConfirm');
  function tagRenMsg(t){tagRenErr.textContent=t||'';tagRenErr.classList.toggle('show',!!t)}
  function openTagRename(t){
   tagRenCur=t;tagRenMsg('');
   tagRenMask.querySelector('#blogTagRenText').textContent='将标签「'+t.name+'」改名为：';
   tagRenInp.value=t.name;tagRenConfirm.disabled=false;
   tagRenMask.classList.add('open');
   setTimeout(function(){tagRenInp.focus();tagRenInp.select()},30);
  }
  tagRenMask.querySelector('#blogTagRenCancel').addEventListener('click',function(){tagRenMask.classList.remove('open')});
  var tagRenMaskDown=false;tagRenMask.addEventListener('mousedown',function(e){tagRenMaskDown=e.target===tagRenMask});tagRenMask.addEventListener('click',function(e){if(e.target===tagRenMask&&tagRenMaskDown)tagRenMask.classList.remove('open');tagRenMaskDown=false});
  tagRenInp.addEventListener('keydown',function(e){if(e.key==='Enter'){e.preventDefault();tagRenConfirm.click()}});
  tagRenConfirm.addEventListener('click',function(){
   if(!tagRenCur)return;
   var nv=tagRenInp.value.trim();
   if(!nv)return tagRenMsg('标签名不能为空');
   if(nv===tagRenCur.name)return tagRenMsg('名称未修改');
   if(/[,，、/|]/.test(nv))return tagRenMsg('标签名不能含逗号等分隔符');
   tagRenConfirm.disabled=true;tagRenMsg('');
   bridgeCall('tagRename',{from:tagRenCur.name,to:nv}).then(function(){tagRenMask.classList.remove('open');loadTagAdmin()})
    .catch(function(e){tagRenConfirm.disabled=false;tagRenMsg('改名失败：'+e.message)});
  });
  var TAG_ICONS={hot:'<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.07-2.14-.22-4.05 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.15.43-2.29 1-3a2.5 2.5 0 0 0 2.5 2.5z"/></svg>',save:'<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>',del:'<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2m3 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m5 5v6m4-6v6"/></svg>'};
  function renderTags(tags){
   tagRows.innerHTML='';
   if(!tags.length){tagRows.innerHTML='<div style="color:#999;padding:14px 0">暂无标签</div>';return}
   tags.forEach(function(t){
    var row=document.createElement('div');row.className='tag-row';row.dataset.name=t.name;
    var drag=document.createElement('span');drag.className='tag-drag';drag.textContent='\u283f';drag.title='拖动排序';
    var inp=document.createElement('span');inp.className='tag-name';inp.textContent=t.name;inp.title=t.name;
    var cnt=document.createElement('span');cnt.className='tag-cnt pian-cnt';cnt.textContent=t.count+' 篇';
    var hot=document.createElement('button');hot.className='tag-hot'+(t.hot?' on':'');hot.innerHTML=TAG_ICONS.hot;hot.setAttribute('aria-label','热门');hot.title=t.hot?'已在热门标签显示，点击取消':'未在热门标签显示，点击设为热门';
    hot.addEventListener('click',function(){
     var nv=!hot.classList.contains('on');hot.disabled=true;tagMsg('');
     bridgeCall('tagHot',{tag:t.name,hot:nv?1:0}).then(function(){
      hot.disabled=false;hot.classList.toggle('on',nv);
      hot.title=nv?'已在热门标签显示，点击取消':'未在热门标签显示，点击设为热门';
     }).catch(function(e){hot.disabled=false;tagMsg('热门设置失败：'+e.message)});
    });
    var save=document.createElement('button');save.className='tag-save';save.innerHTML=TAG_ICONS.save;save.title='改名';save.setAttribute('aria-label','改名');
    var del=document.createElement('button');del.className='tag-del';del.innerHTML=TAG_ICONS.del;del.title='删除';del.setAttribute('aria-label','删除');
    save.addEventListener('click',function(){openTagRename(t)});
    del.addEventListener('click',function(){openTagDelete(t,tags)});
    if(t.name==='未分类'){[hot,save,del].forEach(function(b){b.disabled=true;b.style.background='#f1f3f5';b.style.color='#9aa0a8';b.title='未分类不能操作'})}
    row.appendChild(drag);row.appendChild(inp);row.appendChild(cnt);row.appendChild(hot);row.appendChild(save);row.appendChild(del);
    tagRows.appendChild(row);
   });
  }
  var dragRow=null,dragOrder0='';
  function currentOrder(){return [].slice.call(tagRows.querySelectorAll('.tag-row')).map(function(r){return r.dataset.name})}
  tagRows.addEventListener('pointerdown',function(e){
   var h=e.target.closest?e.target.closest('.tag-drag'):null;if(!h)return;
   dragRow=h.parentNode;dragOrder0=currentOrder().join('\u0001');
   dragRow.classList.add('dragging');e.preventDefault();
   try{h.setPointerCapture(e.pointerId)}catch(err){}
  });
  tagRows.addEventListener('pointermove',function(e){
   if(!dragRow)return;e.preventDefault();
   var rows=[].slice.call(tagRows.querySelectorAll('.tag-row:not(.dragging)'));
   for(var i=0;i<rows.length;i++){
    var r=rows[i].getBoundingClientRect();
    if(e.clientY<r.top||(e.clientY<=r.bottom&&e.clientX<r.left+r.width/2)){tagRows.insertBefore(dragRow,rows[i]);return}
   }
   tagRows.appendChild(dragRow);
  });
  function endDrag(){
   if(!dragRow)return;dragRow.classList.remove('dragging');dragRow=null;
   var order=currentOrder();
   if(order.join('\u0001')===dragOrder0)return;
   tagMsg('');
   bridgeCall('tagReorder',{order:order}).catch(function(e){
    tagMsg('排序保存失败：'+e.message);
    bridgeCall('tags',{}).then(function(r){renderTags((r&&r.tags)||[])});
   });
  }
  tagRows.addEventListener('pointerup',endDrag);
  tagRows.addEventListener('pointercancel',endDrag);
  tagBtn.addEventListener('click',function(){
   if(tagAdmin.style.display==='none'){
    tagAdmin.style.display='';if(tagAll)tagAll.style.display='none';
    if(tagTitle)tagTitle.textContent='标签管理';tagBtn.textContent='返回';
    loadTagAdmin();
   }else{location.reload()}
  });
 }

 var userAdmin=document.getElementById('blogUserAdmin');
 if(userAdmin){
  var userAdmin=document.getElementById('blogUserAdmin');
  function escU(v){return String(v==null?'':v).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')}
  var userErr=document.getElementById('blogUserErr');
  function userMsg(t){if(userErr){userErr.textContent=t||'';userErr.classList.toggle('show',!!t)}}
  var userLoaded=false;
  function loadUserAdmin(){
   if(userLoaded)return;
   if(window.__blogIsAdmin===undefined)return;
   if(!window.__blogIsAdmin){userAdmin.innerHTML='<div style="color:#999;padding:14px 0">仅管理员可访问</div>';return}
   userLoaded=true;
   var addBtn=document.getElementById('blogUserAddBtn');if(addBtn)addBtn.style.display='';
   
   userAdmin.innerHTML='<div style="color:#999;padding:14px 0">加载中…</div>';
   bridgeCall('users',{}).then(function(r){renderUsers(r.users||[],r.groups||[])})
    .catch(function(e){userAdmin.innerHTML='';userMsg('加载失败：'+e.message)});
  }
  function renderUsers(users,groups){
   var h='<table class="user-table"><thead><tr><th>用户名</th><th>系统设置</th><th>置顶权限</th><th>标签管理</th><th>操作</th></tr></thead><tbody>';
   users.forEach(function(u){
    var adm=u.username==='admin';
    function sw(k){return '<label class="perm-switch"><input type="checkbox" data-uid="'+escU(u.uid)+'" data-k="'+k+'"'+((adm||u[k])?' checked':'')+(adm?' disabled':'')+'><i></i></label>'}
    h+='<tr><td>'+escU(u.username)+'</td><td>'+sw('perm_system')+'</td><td>'+sw('perm_pin')+'</td><td>'+sw('perm_tag')+'</td>'
     +'<td class="ops"><button type="button" data-act="edit" data-uid="'+escU(u.uid)+'">编辑</button>'
     +'<button type="button" data-act="pwd" data-uid="'+escU(u.uid)+'">修改密码</button>'
     +(adm?'':'<button type="button" class="dgr" data-act="del" data-uid="'+escU(u.uid)+'">删除</button>')+'</td></tr>';
   });
   h+='</tbody></table>';
   userAdmin.innerHTML=h;
   var uaMask=document.getElementById('blogUserAddMask');
   if(!uaMask){
    uaMask=document.createElement('div');uaMask.className='ua-mask';uaMask.id='blogUserAddMask';
    uaMask.innerHTML='<div class="ua-box" role="dialog" aria-modal="true" aria-label="新增用户">'
     +'<div class="ua-head"><h3>新增用户</h3><button type="button" class="ua-close" id="uaClose" aria-label="关闭">\u00d7</button></div>'
     +'<div class="ua-row"><label>用户名 <i>*</i></label><input type="text" id="uaUsername" placeholder="登录账号，如 zhangsan" autocomplete="off"></div>'
     +'<div class="ua-row"><label>姓名</label><input type="text" id="uaRealName" autocomplete="off"></div>'
     +'<div class="ua-row"><label>邮件地址</label><input type="email" id="uaEmail" placeholder="用于邮件通知，如 zhangsan@x.com" autocomplete="off"></div>'
     +'<div class="ua-row"><label>初始密码 <i>*</i></label><input type="password" id="uaPassword" autocomplete="new-password"></div>'
     +'<div class="ua-err" id="uaErr"></div>'
     +'<div class="ua-btns"><button type="button" class="ua-cancel" id="uaCancel">取消</button><button type="button" class="ua-save" id="uaSave">创建账号</button></div></div>';
    document.body.appendChild(uaMask);
    var uaErr=uaMask.querySelector('#uaErr'),uaSave=uaMask.querySelector('#uaSave');
    function uaMsg(t){uaErr.textContent=t||'';uaErr.classList.toggle('show',!!t)}
    function uaCloseFn(){uaMask.classList.remove('open')}
    uaMask.querySelector('#uaClose').addEventListener('click',uaCloseFn);
    uaMask.querySelector('#uaCancel').addEventListener('click',uaCloseFn);
    uaMask.addEventListener('click',function(e){if(e.target===uaMask)uaCloseFn()});
    uaSave.addEventListener('click',function(){
     var name=uaMask.querySelector('#uaUsername').value.trim();
     var pwd=uaMask.querySelector('#uaPassword').value;
     if(!name)return uaMsg('用户名必填');
     if(pwd.length<6)return uaMsg('初始密码至少 6 位');
     uaSave.disabled=true;uaMsg('');
     bridgeCall('userCreate',{username:name,realName:uaMask.querySelector('#uaRealName').value.trim(),
      email:uaMask.querySelector('#uaEmail').value.trim(),password:pwd})
      .then(function(){uaSave.disabled=false;uaCloseFn();userLoaded=false;loadUserAdmin()})
      .catch(function(e){uaSave.disabled=false;uaMsg('新增失败：'+e.message)});
    });
   }
   document.getElementById('blogUserAddBtn').addEventListener('click',function(){
    ['uaUsername','uaRealName','uaEmail','uaPassword'].forEach(function(id){uaMask.querySelector('#'+id).value=''});
    var e=uaMask.querySelector('#uaErr');e.textContent='';e.classList.remove('show');
    uaMask.classList.add('open');
    setTimeout(function(){uaMask.querySelector('#uaUsername').focus()},30);
   });
   [].slice.call(userAdmin.querySelectorAll('.perm-switch input')).forEach(function(cb){
    cb.addEventListener('change',function(){
     var body={};body[cb.dataset.k]=cb.checked?1:0;cb.disabled=true;userMsg('');
     bridgeCall('userUpdate',{uid:cb.dataset.uid,body:body}).then(function(){cb.disabled=false})
      .catch(function(e){cb.checked=!cb.checked;cb.disabled=false;userMsg('保存失败：'+e.message)});
    });
   });
   [].slice.call(userAdmin.querySelectorAll('.ops button')).forEach(function(btn){
    btn.addEventListener('click',function(){
     var u=users.filter(function(x){return x.uid===btn.dataset.uid})[0];if(!u)return;
     if(btn.dataset.act==='edit'){
      var name=prompt('用户名',u.username);if(!name)return;
      var grp=prompt('分组（'+groups.join(' / ')+'）',u.grp||'');if(grp===null)return;
      bridgeCall('userUpdate',{uid:u.uid,body:{username:name,group:grp}}).then(function(){userLoaded=false;loadUserAdmin()})
       .catch(function(e){userMsg('编辑失败：'+e.message)});
     }else if(btn.dataset.act==='pwd'){
      var pwd=prompt('新密码（至少6位）');if(!pwd)return;
      bridgeCall('userReset',{uid:u.uid,password:pwd}).then(function(){userMsg('密码已修改')})
       .catch(function(e){userMsg('修改失败：'+e.message)});
     }else if(btn.dataset.act==='del'){
      if(!confirm('删除用户「'+u.username+'」？'))return;
      bridgeCall('userDelete',{uid:u.uid}).then(function(){userLoaded=false;loadUserAdmin()})
       .catch(function(e){userMsg('删除失败：'+e.message)});
     }
    });
   });
  }
  window.__loadUserAdmin=loadUserAdmin;loadUserAdmin();
 }

 if(pwdBtn){
  var pwdMask=document.createElement('div');pwdMask.className='ua-mask';pwdMask.id='blogChangePwdMask';
  pwdMask.innerHTML='<div class="ua-box" role="dialog" aria-modal="true" aria-label="修改密码">'
   +'<div class="ua-head"><h3>修改密码</h3><button type="button" class="ua-close" id="cpClose" aria-label="关闭">\u00d7</button></div>'
   +'<div class="ua-row"><label>当前密码 <i>*</i></label><input type="password" id="cpOld" autocomplete="current-password"></div>'
   +'<div class="ua-row"><label>新密码 <i>*</i></label><input type="password" id="cpNew" autocomplete="new-password"></div>'
   +'<div class="ua-row"><label>确认新密码 <i>*</i></label><input type="password" id="cpNew2" autocomplete="new-password"></div>'
   +'<div class="ua-err" id="cpErr"></div>'
   +'<div class="ua-btns"><button type="button" class="ua-cancel" id="cpCancel">取消</button><button type="button" class="ua-save" id="cpSave">确认修改</button></div></div>';
  document.body.appendChild(pwdMask);
  var cpErr=pwdMask.querySelector('#cpErr'),cpSave=pwdMask.querySelector('#cpSave');
  function cpMsg(t,ok){cpErr.textContent=t||'';cpErr.style.color=ok?'#16a34a':'';cpErr.classList.toggle('show',!!t)}
  function cpCloseFn(){pwdMask.classList.remove('open')}
  pwdMask.querySelector('#cpClose').addEventListener('click',cpCloseFn);
  pwdMask.querySelector('#cpCancel').addEventListener('click',cpCloseFn);
  pwdMask.addEventListener('click',function(e){if(e.target===pwdMask)cpCloseFn()});
  pwdBtn.addEventListener('click',function(){
   ['cpOld','cpNew','cpNew2'].forEach(function(id){pwdMask.querySelector('#'+id).value=''});
   cpMsg('');pwdMask.classList.add('open');
   setTimeout(function(){pwdMask.querySelector('#cpOld').focus()},30);
  });
  cpSave.addEventListener('click',function(){
   var oldPwd=pwdMask.querySelector('#cpOld').value;
   var newPwd=pwdMask.querySelector('#cpNew').value;
   if(!oldPwd)return cpMsg('请输入当前密码');
   if(newPwd.length<6)return cpMsg('新密码至少 6 位');
   if(newPwd!==pwdMask.querySelector('#cpNew2').value)return cpMsg('两次输入的新密码不一致');
   cpSave.disabled=true;cpMsg('');
   bridgeCall('changePwd',{oldPwd:oldPwd,newPwd:newPwd})
    .then(function(){cpSave.disabled=false;cpMsg('密码已修改',true);setTimeout(cpCloseFn,800)})
    .catch(function(e){cpSave.disabled=false;cpMsg('修改失败：'+e.message)});
  });
 }
 if(setBtn){
  var setMask=document.createElement('div');setMask.className='set-mask';setMask.id='blogSettingsMask';
  setMask.innerHTML='<div class="set-box" role="dialog" aria-modal="true" aria-label="Blog 设置"><h3>Blog 设置</h3>'
   +'<div class="set-err" id="blogSetErr"></div>'
   +'<div class="set-field"><label>站名</label><input type="text" id="bsSiteName" maxlength="60"></div>'
   +'<div class="set-field"><label>作者</label><input type="text" id="bsAuthor" maxlength="60"></div>'
   +'<div class="set-field"><label>简介</label><textarea id="bsBio" maxlength="200"></textarea></div>'
   +'<div class="set-field"><label>头像</label><div class="set-avatar-row"><div class="set-avatar-prev" id="bsAvatarPrev">?</div><div class="set-avatar-main"><input type="text" id="bsAvatar" placeholder="https:// 或 /upload/"><button type="button" class="set-upload" id="bsAvatarUpload">上传</button><input type="file" id="bsAvatarFile" accept="image/png,image/jpeg,image/gif,image/webp" style="display:none"></div></div></div>'
   +'<div class="set-field"><label>GitHub 链接</label><input type="text" id="bsGithub" placeholder="https://github.com/"></div>'
   +'<div class="set-field"><label>页脚</label><input type="text" id="bsFooter" maxlength="200"></div>'
   +'<div class="set-field"><label>每页篇数</label><input type="number" id="bsPageSize" min="1" max="100"></div>'
   +'<div class="set-field"><label class="set-check"><input type="checkbox" id="bsDefaultPublic">新文章默认外网可见</label></div>'
   +'<div class="set-field"><label>站点图标</label><div class="set-avatar-row"><div class="set-avatar-prev" id="bsIconPrev" style="border-radius:8px">?</div><div class="set-avatar-main"><input type="text" id="bsIcon" placeholder="留空用默认图标，或填 https:// 地址"><button type="button" class="set-upload" id="bsIconUpload">上传</button><input type="file" id="bsIconFile" accept="image/png,image/jpeg,image/gif,image/webp" style="display:none"></div></div></div>'
   +'<div class="set-btns"><button type="button" class="set-cancel" id="blogSetCancel">取消</button><button type="button" class="set-save" id="blogSetSave">保存</button></div></div>';
  document.body.appendChild(setMask);
  var setErr=setMask.querySelector('#blogSetErr'),setSave=setMask.querySelector('#blogSetSave'),savingSet=false;
  function setMsg(t){setErr.textContent=t||'';setErr.classList.toggle('show',!!t)}
  function bs(id){return setMask.querySelector('#'+id)}
  function bsAvatarPreview(){
   var v=bs('bsAvatar').value.trim(),prev=bs('bsAvatarPrev');
   if(v){prev.innerHTML='';var im=document.createElement('img');im.alt='';im.onerror=function(){prev.textContent='?'};im.src=v;prev.appendChild(im)}
   else prev.textContent=(bs('bsAuthor').value.trim()||'?').slice(0,1);
  }
  bs('bsAvatar').addEventListener('input',bsAvatarPreview);
  bs('bsAuthor').addEventListener('input',bsAvatarPreview);
  function bsIconPreview(){
   var v=bs('bsIcon').value.trim()||'/blog-icon.png',prev=bs('bsIconPrev');
   prev.innerHTML='';var im=document.createElement('img');im.alt='';
   im.onerror=function(){prev.textContent='?'};im.src=v;prev.appendChild(im);
  }
  bs('bsIcon').addEventListener('input',bsIconPreview);
  var bsIconBtn=bs('bsIconUpload'),bsIconFile=bs('bsIconFile');
  bsIconBtn.addEventListener('click',function(){bsIconFile.click()});
  bsIconFile.addEventListener('change',function(){
   var file=bsIconFile.files&&bsIconFile.files[0];bsIconFile.value='';
   if(!file)return;
   if(['image/png','image/jpeg','image/gif','image/webp'].indexOf(file.type)<0){setMsg('仅支持 png/jpg/gif/webp 图片');return}
   if(file.size>10*1024*1024){setMsg('图片不能超过10MB');return}
   bsIconBtn.disabled=true;bsIconBtn.textContent='上传中…';setMsg('');
   file.arrayBuffer().then(function(buf){
    return bridgeCall('avatarUpload',{name:file.name||'icon.png',type:file.type,data:buf},[buf]);
   }).then(function(r){
    bs('bsIcon').value=(r&&r.url)||'';bsIconPreview();
   }).catch(function(e){setMsg('图标上传失败：'+e.message)})
   .then(function(){bsIconBtn.disabled=false;bsIconBtn.textContent='上传'});
  });
  var bsUpBtn=bs('bsAvatarUpload'),bsFile=bs('bsAvatarFile');
  bsUpBtn.addEventListener('click',function(){bsFile.click()});
  bsFile.addEventListener('change',function(){
   var file=bsFile.files&&bsFile.files[0];bsFile.value='';
   if(!file)return;
   if(['image/png','image/jpeg','image/gif','image/webp'].indexOf(file.type)<0){setMsg('仅支持 png/jpg/gif/webp 图片');return}
   if(file.size>10*1024*1024){setMsg('图片不能超过10MB');return}
   bsUpBtn.disabled=true;bsUpBtn.textContent='上传中…';setMsg('');
   file.arrayBuffer().then(function(buf){
    return bridgeCall('avatarUpload',{name:file.name||'avatar.png',type:file.type,data:buf},[buf]);
   }).then(function(r){
    bs('bsAvatar').value=(r&&r.url)||'';bsAvatarPreview();
   }).catch(function(e){setMsg('头像上传失败：'+e.message)})
   .then(function(){bsUpBtn.disabled=false;bsUpBtn.textContent='上传'});
  });
  setBtn.addEventListener('click',function(){
   setMask.classList.add('open');setMsg('');setSave.disabled=true;setSave.textContent='加载中…';
   bridgeCall('settingsGet',{}).then(function(r){
    var c=(r&&r.settings)||{};
    bs('bsSiteName').value=c.siteName||'';bs('bsAuthor').value=c.author||'';
    bs('bsBio').value=c.bio||'';bs('bsAvatar').value=c.avatar||'';
    bs('bsGithub').value=c.github||'';bs('bsFooter').value=c.footer||'';
    bs('bsPageSize').value=c.pageSize||10;bs('bsDefaultPublic').checked=!!c.defaultPublic;
    bs('bsIcon').value=c.icon||'';bsAvatarPreview();bsIconPreview();
    setSave.disabled=false;setSave.textContent='保存';
   }).catch(function(e){setSave.textContent='保存';setMsg('加载失败：'+e.message)});
  });
  setSave.addEventListener('click',function(){
   if(savingSet)return;
   savingSet=true;setSave.disabled=true;setSave.textContent='保存中…';setMsg('');
   bridgeCall('settingsSave',{
    siteName:bs('bsSiteName').value,author:bs('bsAuthor').value,bio:bs('bsBio').value,
    avatar:bs('bsAvatar').value,github:bs('bsGithub').value,footer:bs('bsFooter').value,
    pageSize:parseInt(bs('bsPageSize').value,10)||10,
    defaultPublic:bs('bsDefaultPublic').checked?1:0,
    icon:bs('bsIcon').value
   }).then(function(r){
    location.reload();
   }).catch(function(e){
    savingSet=false;setSave.disabled=false;setSave.textContent='保存';
    setMsg('保存失败：'+e.message);
   });
  });
  setMask.querySelector('#blogSetCancel').addEventListener('click',function(){if(!savingSet)setMask.classList.remove('open')});
  setMask.addEventListener('click',function(e){if(e.target===setMask&&!savingSet)setMask.classList.remove('open')});
  document.addEventListener('keydown',function(e){if(e.key==='Escape'&&!savingSet)setMask.classList.remove('open')});
 }

})();
</script>`;
const BLOG_WRITE_SECTION=`<section id="blogWriteSection" style="display:none"><div class="article write-article"><h1 class="art-title">写文章</h1><div class="inline-edit open" id="inlineEdit"><div class="ie-forward-row"><input id="ieForwardUrl" placeholder="贴上原文链接，点生成文章" autocomplete="off"><button type="button" class="ie-forward-btn" id="ieForwardBtn">生成文章</button></div><div class="ie-row"><input id="ieTitle" placeholder="文章标题"><span class="ie-tag-wrap"><input id="ieTag" class="ie-tag" placeholder="点选已有标签，或输入新标签" autocomplete="off"><span class="ie-tag-panel" id="ieTagPanel"></span></span></div><div id="ieVditor"></div><div class="ie-btns"><span class="ie-msg" id="ieMsg"></span><button type="button" class="ie-btn" id="ieCancel">取消</button><button type="button" class="ie-btn primary" id="ieSave">发布</button></div></div></div></section>`;
function blogPage(req,res,all,on,title,mainHtml,extra,cfg){ cfg=cfg||BLOG_CFG_DFT; extra=extra||{};
  const origin=blogOrigin(cfg);
  let seoPath=String(req.url||'/').split('?')[0].replace(/^\/blog(?=\/|$)/,'')||'/';
  const pageQ=parseInt((req.query||{}).page,10);
  if(pageQ>1)seoPath+='?page='+pageQ;
  const canonical=origin?origin+seoPath:(req.protocol||'https')+'://'+req.get('host')+seoPath;
  const seoDesc=String(extra.seoDesc||cfg.bio||cfg.siteName||'').replace(/\s+/g,' ').trim().slice(0,160);
  let seoImg=extra.seoImage||cfg.icon||'/blog-icon.png';
  if(seoImg.startsWith('/'))seoImg=(origin||((req.protocol||'https')+'://'+req.get('host')))+seoImg;
  const seoType=extra.seoType||'website';
  const fullTitle=title+' · '+cfg.siteName;
  let jsonLd='';
  if(extra.post){const p=extra.post;jsonLd='<script type="application/ld+json">'+JSON.stringify({'@context':'https://schema.org','@type':'BlogPosting',headline:p.title||'无标题',description:seoDesc,datePublished:new Date((p.created_at||p.updated_at||0)*1000).toISOString(),dateModified:new Date((p.updated_at||p.created_at||0)*1000).toISOString(),author:{'@type':'Person',name:cfg.author||cfg.siteName},image:seoImg,url:canonical,mainEntityOfPage:canonical}).replace(/</g,'\\u003c')+'</script>';}
  const seoHead=`${extra.noindex?'<meta name="robots" content="noindex,nofollow">\n':''}<meta name="description" content="${blogEsc(seoDesc)}">
<link rel="canonical" href="${blogEsc(canonical)}">
<meta property="og:title" content="${blogEsc(fullTitle)}">
<meta property="og:description" content="${blogEsc(seoDesc)}">
<meta property="og:type" content="${seoType}">
<meta property="og:url" content="${blogEsc(canonical)}">
<meta property="og:image" content="${blogEsc(seoImg)}">
<meta property="og:site_name" content="${blogEsc(cfg.siteName)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${blogEsc(fullTitle)}">
<meta name="twitter:description" content="${blogEsc(seoDesc)}">
<meta name="twitter:image" content="${blogEsc(seoImg)}">${jsonLd}`;
  let main=mainHtml;
  if(!main.includes('id="inlineEdit"'))main=BLOG_WRITE_SECTION+main.replace(/<section(?=[ >])/,'<section id="blogPostList"');
  if(main.includes('data-blog-wide='))main+=BLOG_CARD_LAYOUT_SCRIPT;
  res.set('Vary','Cookie');
  res.set('Cache-Control',(extra.viewer||all.some(blogIsPrivatePost))?'private, no-store':'no-cache');
  res.type('html').send(`<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="icon" href="${blogEsc(cfg.icon||'/blog-icon.png')}">
<link rel="alternate" type="application/rss+xml" title="${blogEsc(cfg.siteName)} RSS" href="${blogUrl(cfg,'/rss.xml')}">
<title>${blogEsc(title)} · ${blogEsc(cfg.siteName)}</title>
${seoHead}${BLOG_THEME_INIT}<style>${BLOG_CSS}</style></head>
<body>${blogNav(on,cfg)}<main class="layout${extra&&extra.home?' layout-home':''}">${blogSide(all,null,cfg)}
${main}
${extra&&extra.toc?`<aside class="toc-rail">${extra.toc}</aside>`:''}</main>${blogFoot(cfg)}${blogViewerSyncScript(extra.viewer)}${blogWidgets(all,cfg)}${blogArticleScript}${blogLightboxScript}</body></html>`);
}
function blogNotFound(req,res,cfg,viewer){
  res.set('Cache-Control','private, no-store');
  res.set('Vary','Cookie');
  res.status(404).type('html').send(`<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>Not Found</title></head>
<body>Not Found${blogViewerSyncScript(viewer)}</body></html>`);
}
const blogCover = c => { const s = String(c || '');
  const md = [...s.matchAll(/!\[([^\]]*)\]\((https?:[^)\s]+|\/upload\/[^)\s]+)\)/g)];
  for (const m of md) { if (blogImgAltParse(m[1]).base === '封面') return m[2]; }
  for (const m of md) { if (blogImgAltParse(m[1]).base !== '隐藏') return m[2]; }
  const tags = [...s.matchAll(/<img[^>]*>/gi)];
  const tagSrc = t => { const u = t[0].match(/src=["'](https?:[^"']+|\/upload\/[^"']+)["']/i); return u ? u[1] : ''; };
  const tagAlt = t => { const a = t[0].match(/alt=["']([^"']*)["']/i); return a ? a[1] : ''; };
  for (const t of tags) { if (blogImgAltParse(tagAlt(t)).base === '封面' && tagSrc(t)) return tagSrc(t); }
  for (const t of tags) { if (blogImgAltParse(tagAlt(t)).base !== '隐藏' && tagSrc(t)) return tagSrc(t); }
  return ''; };
/* 列表卡片图片：按文档顺序提取 Markdown/HTML 图片，隐藏图不算，封面图算一张；同一张图去重（缩略图与原图归一化为同一张，外链的 WordPress 尺寸变体 -150x150 等也归一化）。
   加载不出来的图不算数（只管列表卡片数图/取图，正文渲染不动）：本地图（/upload/...，含旧域名下的同路径）须文件真实存在
   （原图或其缩略图在即可，与 blogCoverThumb 实际渲染口径一致）；本站域名下非 /upload/ 的路径（如旧 WordPress 的 /wp-content/...）
   本站不提供、必 404，不算；真外链图渲染时不逐个探活（同步 HTTP 会拖慢列表），按有效计，失效外链仍可能占位——取舍如此。 */
const blogCardOwnHosts = cfg => { const set = new Set((cfg && cfg.legacyHosts) || []);
  const d = String((cfg && cfg.domain) || '').toLowerCase().replace(/^www\./, ''); if (d) set.add(d); return set; };
const blogCardImgInfo = (src, cfg) => { const s = String(src || '').trim(); if (!s) return null;
  let rel = null;
  if (s.startsWith('/upload/')) rel = s.slice('/upload/'.length);
  else if (/^https?:\/\//i.test(s)) { let u; try { u = new URL(s); } catch (e) { return null; }
    if (blogCardOwnHosts(cfg).has(u.hostname.toLowerCase().replace(/^www\./, ''))) {
      if (!u.pathname.startsWith('/upload/')) return null;
      rel = u.pathname.slice('/upload/'.length);
    } else return { src: s, key: 'ext:' + (u.origin + u.pathname).replace(/-\d+x\d+(?=\.[a-z0-9]+$)/i, '') };
  } else return null;
  let dec; try { dec = decodeURIComponent(rel); } catch (e) { dec = rel; }
  if (!dec || dec.includes('..') || dec.startsWith('/')) return null;
  if (dec.includes('\\') || dec.startsWith('/')) return null;
  let ok = imageExists(dec);
  if (!ok && !dec.startsWith('thumb/')) ok = imageExists('thumb/' + blogThumbName(path.basename(dec)));
  if (!ok) return null;
  return { src: '/upload/' + rel, key: 'local:' + path.basename(dec).replace(/\.[^.]+$/, '') }; };
/* 封面宽图判定：本地封面图宽高比 >=2.0 算宽图，手机列表优先一张大图（见 blogPostCard）。
   blogPostCard 是同步渲染，用读文件头量尺寸（PNG/JPEG/GIF/WebP/BMP/SVG），结果按 路径+mtime+size 内存缓存；
   外链图量不到尺寸，按非宽图处理；缩略图引用先映射回原图再量（缩略图是 4:3 裁切，不能代表原图比例）。 */
const blogImgSizeCache = new Map();
let blogThumbStemCache = { at: 0, map: null };
function blogImageSizeFromHeader(buf) {
  if (!buf || buf.length < 10) return null;
  try {
    if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    const head6 = buf.toString('ascii', 0, 6);
    if (head6 === 'GIF87a' || head6 === 'GIF89a')
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    if (buf.length >= 26 && buf.toString('ascii', 0, 2) === 'BM')
      return { width: buf.readInt32LE(18), height: Math.abs(buf.readInt32LE(22)) };
    if (buf.length >= 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
      const chunk = buf.toString('ascii', 12, 16);
      if (chunk === 'VP8X')
        return { width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 };
      if (chunk === 'VP8L' && buf[20] === 0x2f) {
        const b = buf.readUInt32LE(21);
        return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 };
      }
      if (chunk === 'VP8 ' && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a)
        return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
      return null;
    }
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) { i++; continue; }
        let marker = buf[i + 1];
        while (marker === 0xff && i + 2 < buf.length) { i++; marker = buf[i + 1]; }
        if (marker === 0xd9 || marker === 0xda) break;
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { i += 2; continue; }
        const len = buf.readUInt16BE(i + 2);
        if (len < 2) break;
        if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker))
          return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
        i += 2 + len;
      }
      return null;
    }
    const text = buf.toString('utf8', 0, Math.min(buf.length, 4096));
    if (/<svg[\s>]/i.test(text)) {
      const vb = text.match(/viewBox\s*=\s*["']\s*[\d.]+\s+[\d.]+\s+([\d.]+)\s+([\d.]+)["']/i);
      if (vb) return { width: parseFloat(vb[1]), height: parseFloat(vb[2]) };
      const wm = text.match(/<svg[^>]*\swidth\s*=\s*["']([\d.]+)/i);
      const hm = text.match(/<svg[^>]*\sheight\s*=\s*["']([\d.]+)/i);
      if (wm && hm) return { width: parseFloat(wm[1]), height: parseFloat(hm[1]) };
    }
  } catch (e) {}
  return null;
}
function blogCoverLocalRel(src) {
  const s = String(src || '').trim();
  if (!s.startsWith('/upload/')) return '';
  let rel = s.slice('/upload/'.length).split(/[?#]/)[0];
  try { rel = decodeURIComponent(rel); } catch (e) {}
  if (!rel || rel.includes('..') || rel.startsWith('/') || rel.includes('\\')) return '';
  if (rel.startsWith('thumb/')) {
    const stem = path.basename(rel).replace(/\.[^.]+$/, '');
    for (const key of allImages().keys()) {
      if (!key.startsWith('thumb/') && path.basename(key).replace(/\.[^.]+$/, '') === stem) return key;
    }
    return '';
  }
  return rel;
}
function blogCoverIsWide(src) {
  const rel = blogCoverLocalRel(src);
  if (!rel) return false;
  const m = imageMeta(rel);
  const w = Number(m.w || m.width || 0), h = Number(m.h || m.height || 0);
  return w > 0 && h > 0 && w / h >= 2;
}
const blogCardImages = (c, cfg) => { const s = String(c || ''); const out = []; const seen = new Set();
  const re = /!\[([^\]]*)\]\((https?:[^)\s]+|\/upload\/[^)\s]+)\)|<img\b[^>]*>/gi;
  let m;
  while ((m = re.exec(s))) {
    let alt = '', src = '';
    if (m[2]) { alt = m[1]; src = m[2]; }
    else {
      const sm = m[0].match(/src=["'](https?:[^"']+|\/upload\/[^"']+)["']/i);
      if (!sm) continue;
      const am = m[0].match(/alt=["']([^"']*)["']/i);
      src = sm[1]; alt = am ? am[1] : '';
    }
    if (blogImgAltParse(alt).base === '隐藏') continue;
    const info = blogCardImgInfo(src, cfg);
    if (info && !seen.has(info.key)) { seen.add(info.key); out.push(info.src); }
  }
  return out; };
/* 三图版选图优先深色图：本地图亮度用 sharp 异步量测后内存缓存（路径+mtime+size），
   同步渲染只读缓存；还没量到/量不到（外链、无 sharp、文件缺失）按原顺序取前 3 张。
   量测优先用缩略图（400x300，亮度有代表性且快），没有缩略图用原图。 */
function blogImgLuminance(src) {
  const rel = blogCoverLocalRel(src);
  if (!rel) return null;
  const lum = Number(imageMeta(rel).lum);
  return Number.isFinite(lum) && imageMeta(rel).lum !== undefined ? lum : null;
}
const blogTriImages = imgs => {
  if (imgs.length <= 3) return imgs.slice(0, 3);
  const cand = imgs.slice(0, 24).map((src, i) => ({ src, i, lum: blogImgLuminance(src) }));
  const measured = cand.filter(x => x.lum != null);
  if (measured.length < 3) return imgs.slice(0, 3);
  return measured.slice().sort((a, b) => a.lum - b.lum).slice(0, 3)
    .sort((a, b) => a.i - b.i).map(x => x.src);
};
const blogPostCard = (p,cfg) => { const imgs = blogCardImages(p.content, cfg);
  const coverInfo = blogCardImgInfo(blogCover(p.content), cfg);
  const coverSrc = coverInfo ? coverInfo.src : (imgs[0] || '');
  const wideCover = !!coverSrc && blogCoverIsWide(coverSrc);
  const cover = coverSrc ? (wideCover ? coverSrc : blogCoverThumb(coverSrc)) : '';
  /* 手机版式：宽封面一张大图；3 张及以上三图；1-2 张非宽图封面右小图（只显示封面一张）；0 张纯文字 */
  const layout = wideCover ? ' post-big' : imgs.length >= 3 ? ' post-tri' : '';
  const measure = wideCover ? ' data-blog-wide="1"' : '';
  const tri = !wideCover && imgs.length >= 3
    ? `<div class="post-imgs">${blogTriImages(imgs).map(src => `<a href="${blogUrl(cfg,'/' + p.id + '.html')}"><img src="${blogEsc(blogCoverThumb(src))}" alt="" loading="lazy"></a>`).join('')}</div>`
    : '';
  const main = `<h2>${p.pinned?'<span class="pin-badge">置顶</span>':''}${blogPrivateBadge(p)}<a href="${blogUrl(cfg,'/' + p.id + '.html')}">${blogEsc(p.title || '无标题')}</a></h2>
<div class="meta">${blogMetaLine(p)}</div>
<p class="sum">${blogEsc(blogPlain(p.content).slice(0, 200))}</p>
<div class="post-foot">${blogSplitTags(p.category).length?`<span class="post-tags">${blogSplitTags(p.category).map(t=>`<a class="tag" href="${blogUrl(cfg,'/tags/' + encodeURIComponent(t))}"># ${blogEsc(t)}</a>`).join('')}</span>`:'<span></span>'}<a class="read" href="${blogUrl(cfg,'/' + p.id + '.html')}">阅读全文 ›</a></div>`;
  return cover
    ? `<article class="post has-cover${layout}"${measure}><a class="post-cover" href="${blogUrl(cfg,'/' + p.id + '.html')}"><img src="${blogEsc(cover)}" alt="" loading="lazy"></a>${tri}<div class="post-main">${main}</div></article>`
    : `<article class="post">${main}</article>`; };
async function handlePublicBlogArchives(req,res){
  const viewer=await blogViewer(req); const all=await blogVisiblePosts(req); const cfg=await blogCfg(); const byYear={};
  all.forEach(p=>{const d=new Date((p.created_at||p.updated_at||0)*1000);
    (byYear[d.getFullYear()]=byYear[d.getFullYear()]||[]).push(p);});
  const body=Object.keys(byYear).sort().reverse().map(y=>`<div class="arch-year" id="y${y}"><h2>${y} 年<span class="pian-cnt">${byYear[y].length} 篇</span></h2>${
    byYear[y].map(p=>`<div class="arch-item"><time>${blogDateMd(p.created_at||p.updated_at)}</time><a href="${blogUrl(cfg,'/' + p.id + '.html')}">${p.pinned?'<span class="pin-badge">置顶</span>':''}${blogPrivateBadge(p)}${blogEsc(p.title||'无标题')}</a></div>`).join('')}</div>`).join('');
  blogPage(req,res,all,'archive','归档',
    `<section class="article"><div class="art-head page-head"><h1 class="page-title">归档</h1><span class="pian-cnt">${all.length} 篇</span></div>${body||'<div class="empty">暂无文章</div>'}</section>`,{viewer},cfg);
}
router.handlePublicBlogArchives=handlePublicBlogArchives;
async function handlePublicBlogTags(req,res){
  const viewer=await blogViewer(req); const all=await blogVisiblePosts(req); const cfg=await blogCfg(); const cats={};
  all.forEach(p=>{blogSplitTags(p.category).forEach(c=>{cats[c]=(cats[c]||0)+1;});});
  const body=blogOrderTags(Object.keys(cats)).map(c=>`<a href="${blogUrl(cfg,'/tags/' + encodeURIComponent(c))}"># ${blogEsc(c)}<em>${cats[c]}</em></a>`).join('');
  blogPage(req,res,all,'tags','标签',
    `<section class="article"><div class="art-head page-head tag-page-head"><h1 class="page-title" id="blogTagsTitle">标签</h1><button type="button" class="tag-page-manage" id="blogTagManageBtn" style="display:none">管理</button></div><div class="all-tags" id="blogAllTags">${body||'<span style="color:#aaa">暂无标签</span>'}</div><div class="tag-admin" id="blogTagAdmin" style="display:none"><div class="tag-err" id="blogTagErr"></div><div class="tag-rows" id="blogTagRows"></div></div></section>`,{viewer},cfg);
}
router.handlePublicBlogTags=handlePublicBlogTags;
async function handlePublicBlogUsers(req,res){
  const viewer=await blogViewer(req); const all=await blogVisiblePosts(req); const cfg=await blogCfg();
  blogPage(req,res,all,'users','用户管理',
    `<section class="article"><div class="art-head page-head tag-page-head"><h1 class="page-title">用户管理</h1><button type="button" class="user-add" id="blogUserAddBtn" style="display:none">新增用户</button></div><div class="tag-err" id="blogUserErr"></div><div class="user-admin" id="blogUserAdmin"><div style="color:#999;padding:14px 0">加载中…</div></div></section>`,{viewer},cfg);
}
router.handlePublicBlogUsers=handlePublicBlogUsers;
function blogPagesHtml(req,total,pageSize,page,cfg){
  const pages=Math.max(1,Math.ceil(total/pageSize));
  if(pages<=1) return '';
  const q=new URLSearchParams(req.query);
  let pth=req.path||'/'; if(pth==='/blog'||pth==='/blog/')pth='/'; else if(pth.startsWith('/blog/'))pth=pth.slice(5);
  const base=blogUrl(cfg,pth);
  const link=n=>{q.set('page',n); return base+'?'+q.toString();};
  let h='<nav class="pages">';
  if(page>1)h+=`<a href="${link(page-1)}">‹ 上一页</a>`;
  for(let n=1;n<=pages;n++)h+=n===page?`<span class="on">${n}</span>`:`<a href="${link(n)}">${n}</a>`;
  if(page<pages)h+=`<a href="${link(page+1)}">下一页 ›</a>`;
  return h+'</nav>';
}
async function handlePublicBlogTag(req,res){
  const viewer=await blogViewer(req); const all=await blogVisiblePosts(req); const cfg=await blogCfg(); const tag=req.params.tag;
  const posts=all.filter(p=>blogSplitTags(p.category).includes(tag));
  const page=Math.max(1,parseInt(req.query.page,10)||1);
  const slice=posts.slice((page-1)*cfg.pageSize,page*cfg.pageSize);
  blogPage(req,res,all,'tags','# '+tag,
    `<section class="posts"><div class="article tag-head"><h1 class="page-title" style="margin:0"># ${blogEsc(tag)}</h1></div>${slice.map(p=>blogPostCard(p,cfg)).join('')||'<div class="empty">该标签下暂无文章</div>'}${blogPagesHtml(req,posts.length,cfg.pageSize,page,cfg)}</section>`,{viewer},cfg);
}
router.handlePublicBlogTag=handlePublicBlogTag;
async function handlePublicBlogRss(req,res){
  const all=await blogPublicPosts(); const cfg=await blogCfg();
  const origin=blogOrigin(cfg);
  const root=origin ? origin + '/' : (req.protocol||'https')+'://'+req.get('host')+'/';
  const feedUrl=origin ? origin + '/rss.xml' : root + '/rss.xml';
  const itemUrl=p=>origin ? origin + '/' + p.id + '.html' : root + '/' + p.id + '.html';
  res.set('Vary','Accept');
  const accept=String(req.get('accept')||'');
  const qOf=type=>{const m=accept.split(',').map(s=>s.trim()).find(s=>s.split(';')[0].trim().toLowerCase()===type);
    if(!m)return -1; const q=m.match(/;\s*q=([0-9.]+)/); return q?parseFloat(q[1]):1;};
  const htmlQ=qOf('text/html');
  const xmlQ=Math.max(qOf('application/rss+xml'),qOf('application/atom+xml'),qOf('application/xml'),qOf('text/xml'));
  if(htmlQ>0 && htmlQ>xmlQ){
    const itemsHtml=all.map(p=>`<article class="item"><h2><a href="${blogEsc(itemUrl(p))}">${blogEsc(p.title||'无标题')}</a></h2><div class="meta">${blogDateCn(p.created_at||p.updated_at)}${blogSplitTags(p.category).map(t=>`<span class="cat"># ${blogEsc(t)}</span>`).join('')}</div><p class="excerpt">${blogEsc(blogPlain(p.content).slice(0,500))}</p></article>`).join('');
    return res.type('html').send(`<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${blogEsc(cfg.siteName)} · RSS 订阅</title><link rel="alternate" type="application/rss+xml" title="${blogEsc(cfg.siteName)} RSS" href="${blogEsc(feedUrl)}">${BLOG_THEME_INIT}<style>
*{box-sizing:border-box}body{margin:0;background:#f3efe7;color:#2b2b2b;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;line-height:1.6}
.wrap{max-width:860px;margin:0 auto;padding:36px 20px 56px}.head{background:#fff;border-radius:16px;padding:30px 34px;box-shadow:0 2px 14px rgba(60,50,30,.07)}
.badge{display:inline-block;background:#f26522;color:#fff;font-size:12px;font-weight:700;letter-spacing:.08em;padding:3px 10px;border-radius:999px}
h1{margin:14px 0 6px;font-size:28px;line-height:1.3}h1 a{color:inherit;text-decoration:none}h1 a:hover{color:#2563eb}
.desc{margin:0;color:#777;font-size:15px}.tip{margin-top:20px;background:#eef3fe;border:1px solid #d6e2fc;border-radius:12px;padding:14px 16px;font-size:14px;color:#33507e}
.tip code{display:block;margin-top:8px;background:#fff;border:1px solid #d6e2fc;border-radius:8px;padding:8px 12px;color:#2563eb;word-break:break-all;font-size:13px}
.tip button{margin-top:10px;background:#2563eb;color:#fff;border:0;border-radius:8px;padding:7px 16px;font-size:14px;cursor:pointer}.tip button:hover{background:#1d4ed8}
.count{margin:26px 4px 12px;color:#999;font-size:13px}.item{background:#fff;border-radius:14px;padding:20px 24px;margin-bottom:14px;box-shadow:0 2px 10px rgba(60,50,30,.05)}
.item h2{margin:0 0 6px;font-size:18px;line-height:1.45}.item h2 a{color:#222;text-decoration:none}.item h2 a:hover{color:#2563eb}
.meta{color:#999;font-size:13px;margin-bottom:8px}.cat{display:inline-block;background:#eef3fe;color:#2563eb;border-radius:999px;padding:1px 10px;margin-left:8px;font-size:12px}
.excerpt{margin:0;color:#666;font-size:14px;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.foot{text-align:center;color:#aaa;font-size:13px;margin-top:30px}.foot a{color:#2563eb;text-decoration:none}
@media (max-width:640px){.wrap{padding:20px 12px 40px}.head{padding:22px 20px}h1{font-size:23px}.item{padding:16px 18px}}
html.dark body{background:#171a21;color:#e5e7eb}html.dark .head,html.dark .item{background:#20242e;box-shadow:0 2px 14px rgba(0,0,0,.25)}html.dark .desc,html.dark .excerpt{color:#aeb6c2}html.dark .item h2 a{color:#f1f5f9}html.dark .tip{background:#1d2a44;border-color:#334a73;color:#bfd2f5}html.dark .tip code{background:#171a21;border-color:#334a73;color:#8fb0f5}html.dark .cat{background:#24304d;color:#8fb0f5}html.dark .meta,html.dark .count,html.dark .foot{color:#8b94a3}
</style></head><body><div class="wrap"><header class="head"><span class="badge">RSS</span><h1><a href="${blogEsc(root)}">${blogEsc(cfg.siteName)}</a></h1><p class="desc">${blogEsc(cfg.bio||cfg.siteName)}</p><div class="tip">这是 RSS 订阅源，浏览器里看到的是文章列表预览。把下面的地址复制到 RSS 阅读器里，即可订阅本站更新。<code id="feedUrl">${blogEsc(feedUrl)}</code><button id="copyBtn" type="button">复制订阅地址</button></div></header><p class="count">共 ${all.length} 篇文章</p>${itemsHtml}<p class="foot"><a href="${blogEsc(root)}">返回博客首页</a></p></div><script>document.getElementById('copyBtn').addEventListener('click',function(){var btn=this;navigator.clipboard.writeText(document.getElementById('feedUrl').textContent).then(function(){btn.textContent='已复制';setTimeout(function(){btn.textContent='复制订阅地址';},2000);});});(function(){var mq=window.matchMedia?matchMedia('(prefers-color-scheme: dark)'):null;function apply(){var p=null;try{p=localStorage.getItem('blog-theme')}catch(e){}document.documentElement.classList.toggle('dark',p==='dark'||(p!=='light'&&!!(mq&&mq.matches)))}apply();if(mq){if(mq.addEventListener)mq.addEventListener('change',apply);else if(mq.addListener)mq.addListener(apply)}})();</script></body></html>`);
  }
  const items=all.map(p=>`<item><title>${blogEsc(p.title||'无标题')}</title><link>${itemUrl(p)}</link><guid isPermaLink="true">${itemUrl(p)}</guid><pubDate>${new Date((p.created_at||p.updated_at||0)*1000).toUTCString()}</pubDate>${blogSplitTags(p.category).map(t=>`<category>${blogEsc(t)}</category>`).join('')}<description>${blogEsc(blogPlain(p.content).slice(0,500))}</description></item>`).join('');
  res.type('application/rss+xml; charset=utf-8').send(`<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>${blogEsc(cfg.siteName)}</title><link>${root}</link><description>${blogEsc(cfg.bio||cfg.siteName)}</description><language>zh-CN</language>${items}</channel></rss>`);
}
router.handlePublicBlogRss=handlePublicBlogRss;
async function handlePublicBlogSitemap(req,res){
  const all=await blogPublicPosts(); const cfg=await blogCfg();
  const origin=blogOrigin(cfg);
  const root=origin||((req.protocol||'https')+'://'+req.get('host'));
  const u=path=>origin?origin+path:root+path;
  const iso=ts=>new Date((ts||0)*1000).toISOString().slice(0,10);
  const tags=[...new Set(all.flatMap(p=>blogSplitTags(p.category)))];
  const urls=[{loc:u('/'),lm:all.length?iso(Math.max(...all.map(p=>p.updated_at||p.created_at||0))):null},
    {loc:u('/archives')},{loc:u('/tags')},
    ...tags.map(t=>({loc:u('/tags/'+encodeURIComponent(t))})),
    ...all.map(p=>({loc:u('/'+p.id+'.html'),lm:iso(p.updated_at||p.created_at)}))];
  const body=urls.map(x=>'<url><loc>'+blogEsc(x.loc)+'</loc>'+(x.lm?'<lastmod>'+x.lm+'</lastmod>':'')+'</url>').join('');
  res.type('application/xml; charset=utf-8').send('<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'+body+'</urlset>');
}
router.handlePublicBlogSitemap=handlePublicBlogSitemap;
async function handlePublicBlogRobots(req,res){
  const cfg=await blogCfg(); const origin=blogOrigin(cfg);
  const sm=origin?origin+'/sitemap.xml':(req.protocol||'https')+'://'+req.get('host')+'/sitemap.xml';
  res.type('text/plain; charset=utf-8').send('User-agent: *\nAllow: /\nSitemap: '+sm+'\n');
}
router.handlePublicBlogRobots=handlePublicBlogRobots;
async function handlePublicBlogList(req, res) {
  const viewer = await blogViewer(req); const all = await blogVisiblePosts(req); const cfg = await blogCfg();
  let posts=all;
  if(req.query.cat)posts=posts.filter(p=>blogSplitTags(p.category).includes(req.query.cat));
  if(req.query.year)posts=posts.filter(p=>String(new Date((p.created_at||p.updated_at||0)*1000).getFullYear())===String(req.query.year));
  const page=Math.max(1,parseInt(req.query.page,10)||1);
  const slice=posts.slice((page-1)*cfg.pageSize,page*cfg.pageSize);
  blogPage(req,res,all,req.query.year?'archive':'blog','博客',
    `<section id="blogWriteSection" style="display:none"><div class="article write-article"><h1 class="art-title">写文章</h1><div class="inline-edit open" id="inlineEdit"><div class="ie-forward-row"><input id="ieForwardUrl" placeholder="贴上原文链接，点生成文章" autocomplete="off"><button type="button" class="ie-forward-btn" id="ieForwardBtn">生成文章</button></div><div class="ie-row"><input id="ieTitle" placeholder="文章标题"><span class="ie-tag-wrap"><input id="ieTag" class="ie-tag" placeholder="点选已有标签，或输入新标签" autocomplete="off"><span class="ie-tag-panel" id="ieTagPanel"></span></span></div><div id="ieVditor"></div><div class="ie-btns"><span class="ie-msg" id="ieMsg"></span><button type="button" class="ie-btn" id="ieCancel">取消</button><button type="button" class="ie-btn primary" id="ieSave">发布</button></div></div></div></section><section class="posts" id="blogPostList">${slice.map(p=>blogPostCard(p,cfg)).join('')||'<div class="empty">暂无文章</div>'}${blogPagesHtml(req,posts.length,cfg.pageSize,page,cfg)}</section>`,{write:true,script:true,home:true,viewer},cfg);
}
router.handlePublicBlogList = handlePublicBlogList;
async function handlePublicBlog(req, res) {
  const viewer = await blogViewer(req); const all = await blogVisiblePosts(req); const cfg = await blogCfg();
  const id = parseInt(req.params.id, 10);
  const p = all.find(x=>x.id===id);
  if (!p) return blogNotFound(req,res,cfg,viewer);
  const byTime=[...all].sort((a,b)=>((b.created_at||b.updated_at||0)-(a.created_at||a.updated_at||0))||(b.id-a.id));
  const idx = byTime.findIndex(x=>x.id===id);
  const newer = idx>0 ? byTime[idx-1] : null;
  const older = idx<byTime.length-1 ? byTime[idx+1] : null;
  const rendered = blogToc(blogRender(p.content));
  let articleHtml = rendered.html;
  {
    const origin = blogOrigin(cfg) || ((req.protocol || 'https') + '://' + req.get('host'));
    const normRest = rest => { const m = String(rest || '').match(/^\/(\d+)(?:\.html)?\/?([?#].*)?$/); return m ? '/' + m[1] + '.html' + (m[2] || '') : (rest && rest !== '/' ? rest : '/'); };
    articleHtml = articleHtml.replace(/href=(["'])(?:https?:\/\/[^"'\/]+)?\/blog(\/[^"']*)?\1/g,
      (m,q,rest)=>'href='+q+origin+normRest(rest)+q);
    articleHtml = articleHtml.replace(/href=(["'])\/(\d+)(?:\.html)?\/?([?#][^"']*)?\1/g,
      (m,q,id,suf)=>'href='+q+origin+'/'+id+'.html'+(suf||'')+q);
  }
  const pager = `<nav class="pager">${older?`<a href="${blogUrl(cfg,'/' + older.id + '.html')}"><small>‹ 上一篇</small><b>${blogEsc(older.title||'无标题')}</b></a>`:'<span><small>‹ 上一篇</small><b style="color:#bbb">没有了</b></span>'}${newer?`<a class="next" href="${blogUrl(cfg,'/' + newer.id + '.html')}"><small>下一篇 ›</small><b>${blogEsc(newer.title||'无标题')}</b></a>`:'<span class="next"><small>下一篇 ›</small><b style="color:#bbb">没有了</b></span>'}</nav>`;
  blogPage(req,res,all,'blog',p.title||'无标题',
`<section><div class="article"><div class="art-head"><div class="art-top"><a class="back" href="${blogUrl(cfg,'/')}">← 返回文章列表</a><div class="art-actions"><button type="button" class="share-btn" id="pinLink" data-id="${p.id}" data-pinned="${p.pinned?1:0}" style="display:none">${p.pinned?'取消置顶':'置顶'}</button><button type="button" class="share-btn" id="shareBtn">分享</button></div></div>
<h1 class="art-title">${blogPrivateBadge(p)}${blogEsc(p.title || '无标题')}</h1>
<div class="art-sub">${blogMetaLine(p)}${blogSplitTags(p.category).map(t=>'<a class="tag" href="'+blogUrl(cfg,'/tags/'+encodeURIComponent(t))+'"># '+blogEsc(t)+'</a>').join('')}<button type="button" class="edit-link" id="editLink" data-id="${p.id}" data-author="${p.author_id || 0}" style="display:none">编辑</button><button type="button" class="delete-link" id="deleteLink" data-id="${p.id}" style="display:none">删除</button></div></div><div class="delete-mask" id="blogDeleteMask"><div class="delete-box" role="dialog" aria-modal="true" aria-label="删除文章"><h3>删除文章</h3><p>确定删除《<span id="blogDeleteTitle"></span>》吗？删除后无法恢复。</p><div class="delete-err" id="blogDeleteErr"></div><div class="delete-btns"><button type="button" class="delete-cancel" id="blogDeleteCancel">取消</button><button type="button" class="delete-confirm" id="blogDeleteConfirm">删除</button></div></div></div>
<div class="inline-edit" id="inlineEdit"><div class="ie-forward-row"><input id="ieForwardUrl" placeholder="贴上原文链接，点生成文章" autocomplete="off"><button type="button" class="ie-forward-btn" id="ieForwardBtn">生成文章</button></div><div class="ie-row"><input id="ieTitle" placeholder="文章标题"><span class="ie-tag-wrap"><input id="ieTag" class="ie-tag" placeholder="点选已有标签，或输入新标签" autocomplete="off"><span class="ie-tag-panel" id="ieTagPanel"></span></span></div><div id="ieVditor"></div><div class="ie-btns"><span class="ie-msg" id="ieMsg"></span><button type="button" class="ie-btn" id="ieCancel">取消</button><button type="button" class="ie-btn primary" id="ieSave">保存</button></div></div>
<article class="body">${articleHtml}</article></div>${pager}</section>`,
{toc:rendered.toc,script:true,write:true,viewer,noindex:blogIsPrivatePost(p),seoType:'article',seoDesc:blogPlain(p.content).slice(0,120),seoImage:blogCover(p.content)||cfg.icon||'/blog-icon.png',post:p},cfg);
}
router.handlePublicBlog = handlePublicBlog;
async function handleBlogAuthCheck(req,res){
  const cfg=await blogCfg(); const parent=blogOrigin(cfg)||((req.protocol||'https')+'://'+req.get('host'));
  res.set('Cache-Control','no-store');
  res.type('html').send(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>auth</title></head><body><script>
(function(){
 var allowed=${JSON.stringify([parent])};
 function token(){try{return localStorage.getItem('pm_token')||''}catch(e){return ''}}
 function sendAuth(ok,target,me){(target?[target]:allowed).forEach(function(o){
  try{parent.postMessage({type:'blog-auth',ok:!!ok,userId:me?me.id:null,isAdmin:!!(me&&(me.group==='管理员'||me.username==='admin')),perms:(me&&me.perms)||{},mustChangePassword:!!(me&&me.must_change_password)},o)}catch(e){}})}
 function sendReady(target){(target?[target]:allowed).forEach(function(o){
  try{parent.postMessage({type:'blog-bridge-ready'},o)}catch(e){}})}
 function checkAuth(target){
  var t=token(),headers={'X-Blog-Bridge':'1'};
  if(t)headers.Authorization='Bearer '+t;
  /* 无 localStorage token 时靠跨站登录 Cookie（iframe 存储分区隔离场景）。 */
  return fetch('/api/auth/me',{headers:headers,credentials:'include'})
   .then(function(r){return r.json().catch(function(){return{}}).then(function(j){sendAuth(r.ok,target,j);return r.ok})})
   .catch(function(){sendAuth(false,target);return false});
 }
 function api(method,path,body){
  var t=token();
  var opt={method:method,credentials:'include',
   headers:{'X-Blog-Bridge':'1'}};
  if(t)opt.headers.Authorization='Bearer '+t;
  if(body!==undefined){opt.headers['Content-Type']='application/json';opt.body=JSON.stringify(body)}
  return fetch(path,opt).then(function(r){
   return r.json().catch(function(){return{}}).then(function(j){
    if(!r.ok)throw new Error(j.msg||('HTTP '+r.status));
    return j;
   });
  });
 }
 function doAction(action,p){
  p=p||{};
  if(action==='login'){
   var username=String(p.username||'').trim().slice(0,100);
   var password=String(p.password||'');
   if(!username)return Promise.reject(new Error('请输入账号'));
   if(!password)return Promise.reject(new Error('请输入密码'));
   if(password.length>200)return Promise.reject(new Error('密码过长'));
   return fetch('/api/auth/login',{method:'POST',credentials:'include',
    headers:{'X-Blog-Bridge':'1','Content-Type':'application/json'},
    body:JSON.stringify({username:username,password:password})})
    .then(function(r){
     return r.json().catch(function(){return{}}).then(function(j){
      if(!r.ok)throw new Error(j.msg||('HTTP '+r.status));
      if(j.token){try{localStorage.setItem('pm_token',j.token)}catch(e){}}
      return{ok:1,user:j.user||null};
     });
    });
  }
  if(action==='ssoCode'){
   return api('POST','/api/auth/sso-code',{});
  }
  if(action==='logout'){
   var lt=token(),lheaders={'X-Blog-Bridge':'1'};
   if(lt)lheaders.Authorization='Bearer '+lt;
   return fetch('/api/auth/logout',{method:'POST',credentials:'include',headers:lheaders})
    .then(function(r){
     return r.json().catch(function(){return{}}).then(function(j){
      if(!r.ok)throw new Error(j.msg||('HTTP '+r.status));
      try{localStorage.removeItem('pm_token');localStorage.removeItem('pm_me')}catch(e){}
      return{ok:1};
     });
    });
  }
  if(action==='viewerCode'){
   return api('POST','/api/dns/blog/viewer-code',{});
  }
  if(action==='tags'){
   return api('GET','/api/dns/blog/tags');
  }
  if(action==='users')return api('GET','/api/dns/blog-users');
  if(action==='changePwd')return api('POST','/api/auth/changepwd',{oldPwd:String(p.oldPwd||''),newPwd:String(p.newPwd||'')});
  if(action==='userCreate')return api('POST','/api/dns/blog-users',{
   username:String(p.username||'').trim().slice(0,60),password:String(p.password||''),
   realName:String(p.realName||'').trim().slice(0,60),email:String(p.email||'').trim().slice(0,120)});
  if(action==='userUpdate')return api('PUT','/api/dns/blog-users/'+encodeURIComponent(String(p.uid||'')),p.body||{});
  if(action==='userReset')return api('POST','/api/dns/blog-users/'+encodeURIComponent(String(p.uid||''))+'/resetpwd',{password:String(p.password||'')});
  if(action==='userDelete')return api('DELETE','/api/dns/blog-users/'+encodeURIComponent(String(p.uid||'')));
  if(action==='tagReorder'){
   var ord=Array.isArray(p.order)?p.order:[];
   return api('PUT','/api/dns/blog/tags',{action:'reorder',
    order:ord.slice(0,500).map(function(x){return String(x||'').trim().slice(0,60)}).filter(Boolean)});
  }
  if(action==='tagHot'){
   return api('PUT','/api/dns/blog/tags',{action:'hot',tag:String(p.tag||'').trim().slice(0,60),hot:p.hot?1:0});
  }
  if(action==='tagRename'||action==='tagDelete'){
   return api('PUT','/api/dns/blog/tags',action==='tagRename'
    ?{action:'rename',from:String(p.from||'').trim().slice(0,60),to:String(p.to||'').trim().slice(0,60)}
    :{action:'delete',tag:String(p.tag||'').trim().slice(0,60),replace:String(p.replace||'').trim().slice(0,60)});
  }
  if(action==='settingsGet'){
   return api('GET','/api/dns/blog-settings');
  }
  if(action==='settingsSave'){
   return api('PUT','/api/dns/blog-settings',{
    siteName:String(p.siteName||'').slice(0,60),author:String(p.author||'').slice(0,60),
    bio:String(p.bio||'').slice(0,200),avatar:String(p.avatar||'').slice(0,500),
    github:String(p.github||'').slice(0,500),footer:String(p.footer||'').slice(0,200),
    pageSize:parseInt(p.pageSize,10)||10,defaultPublic:p.defaultPublic?1:0,
    icon:String(p.icon||'').trim().slice(0,500)});
  }
  if(action==='meta'){
   return api('GET','/api/dns/blog').then(function(r){
    return{categories:Array.isArray(r.categories)?r.categories:[],defaultPublic:r.defaultPublic?1:0};
   });
  }
  if(action==='forwardFetch'){
   var furl=String(p.url||'').trim();
   if(!furl)return Promise.reject(new Error('请先贴上原文链接'));
   if(furl.length>2000)return Promise.reject(new Error('链接过长'));
   return api('POST','/api/dns/blog/forward-fetch',{url:furl});
  }
  if(action==='create'){
   var ntitle=String(p.title||'').trim();
   if(!ntitle)return Promise.reject(new Error('标题必填'));
   var ncontent=String(p.content||'');
   if(ncontent.length>2000000)return Promise.reject(new Error('内容过长'));
   return api('POST','/api/dns/blog',{title:ntitle.slice(0,255),
    category:String(p.category||'').trim().slice(0,120)||'未分类',
    content:ncontent,status:'published',public_visible:1});
  }
  var id=parseInt(p.id,10);
  if(action==='get'){
   if(!id)return Promise.reject(new Error('文章不存在'));
   return api('GET','/api/dns/blog/'+id);
  }
  if(action==='delete'){
   if(!id)return Promise.reject(new Error('文章不存在'));
   return api('DELETE','/api/dns/blog/'+id);
  }
  if(action==='pin'){
   if(!id)return Promise.reject(new Error('文章不存在'));
   return api('PUT','/api/dns/blog/'+id+'/pin',{pinned:p.pinned?1:0});
  }
  if(action==='save'){
   if(!id)return Promise.reject(new Error('文章不存在'));
   var title=String(p.title||'').trim();
   if(!title)return Promise.reject(new Error('标题必填'));
   var content=String(p.content||'');
   if(content.length>2000000)return Promise.reject(new Error('内容过长'));
   return api('GET','/api/dns/blog/'+id).then(function(r){
    var cur=r.post||{};
    return api('PUT','/api/dns/blog/'+id,{title:title.slice(0,255),
     category:String(p.category||'').trim().slice(0,120)||'未分类',
     content:content,status:cur.status,public_visible:cur.public_visible?1:0});
   });
  }
  function processImage(p,makeThumb){
   return new Promise(function(resolve){
    var blob=new Blob([p.data],{type:p.type});
    if(p.type==='image/gif'||!window.createImageBitmap){resolve({blob:blob,thumb:null,meta:{}});return}
    createImageBitmap(blob).then(function(bmp){
     var scale=Math.min(1,1080/bmp.width);
     var w=Math.max(1,Math.round(bmp.width*scale)),h=Math.max(1,Math.round(bmp.height*scale));
     var cv=document.createElement('canvas');cv.width=w;cv.height=h;
     var cx=cv.getContext('2d');cx.drawImage(bmp,0,0,w,h);
     var meta={width:w,height:h};
     try{
      var sw=Math.min(40,w),sh=Math.min(40,h);
      var d=cx.getImageData(0,0,sw,sh).data,r=0,g=0,b=0,n=0;
      for(var i=0;i<d.length;i+=4){r+=d[i];g+=d[i+1];b+=d[i+2];n++}
      if(n){r/=n;g/=n;b/=n;meta.r=Math.round(r);meta.g=Math.round(g);meta.b=Math.round(b);
       meta.lum=Math.round(r*0.2126+g*0.7152+b*0.0722)}
     }catch(e){}
     var thumbP=Promise.resolve(null);
     if(makeThumb){
      thumbP=new Promise(function(done){
       var tc=document.createElement('canvas');tc.width=400;tc.height=300;
       var tx=tc.getContext('2d');
       var s=Math.max(400/bmp.width,300/bmp.height);
       var dw=bmp.width*s,dh=bmp.height*s;
       tx.drawImage(bmp,(400-dw)/2,(300-dh)/2,dw,dh);
       tc.toBlob(function(tb){done(tb)},'image/webp',0.78);
      });
     }
     cv.toBlob(function(out){
      thumbP.then(function(tb){resolve({blob:out||blob,thumb:tb,meta:meta})});
     },p.type,p.type==='image/png'?undefined:0.88);
    }).catch(function(){resolve({blob:blob,thumb:null,meta:{}})});
   });
  }
  if(action==='upload'){
   var itypes=['image/png','image/jpeg','image/gif','image/webp'];
   var vtypes=['video/mp4','video/webm','video/quicktime'];
   var isImg=itypes.indexOf(p.type)>=0, isVid=vtypes.indexOf(p.type)>=0;
   var attachExt=/\.(zip|rar|7z|pdf|doc|docx|xls|xlsx|ppt|pptx|txt|md)$/i.test(p.name||'');
   if(!isImg&&!isVid&&!attachExt)return Promise.reject(new Error('仅支持图片、视频和小文件附件'));
   var lim=isImg?10*1024*1024:isVid?200*1024*1024:50*1024*1024;
   if(!p.data||p.data.byteLength>lim)return Promise.reject(new Error(isImg?'图片不能超过10MB':isVid?'视频不能超过200MB':'附件不能超过50MB'));
   var prep=isImg?processImage(p,true):Promise.resolve({blob:new Blob([p.data],{type:p.type||'application/octet-stream'}),thumb:null,meta:{}});
   return prep.then(function(pr){
    var fd=new FormData();
    fd.append('post_id',String(p.post_id||0));
    fd.append('file',pr.blob,String(p.name||'paste.png').slice(0,120));
    if(pr.thumb)fd.append('thumb',pr.thumb,'thumb.webp');
    Object.keys(pr.meta).forEach(function(k){fd.append(k,String(pr.meta[k]))});
    return fetch('/api/dns/blog/upload',{method:'POST',credentials:'include',body:fd})
     .then(function(r){return r.json().catch(function(){return{}}).then(function(j){
      if(!r.ok||!j.url)throw new Error(j.msg||('HTTP '+r.status));
      return{url:j.url,name:j.name,type:j.type};
     })});
   });
  }
  if(action==='avatarUpload'){
   var atypes=['image/png','image/jpeg','image/gif','image/webp'];
   if(atypes.indexOf(p.type)<0)return Promise.reject(new Error('仅支持 png/jpg/gif/webp 图片'));
   if(!p.data||p.data.byteLength>10*1024*1024)return Promise.reject(new Error('图片不能超过10MB'));
   return processImage(p,false).then(function(pr){
    var afd=new FormData();
    afd.append('file',pr.blob,String(p.name||'avatar.png').slice(0,120));
    Object.keys(pr.meta).forEach(function(k){afd.append(k,String(pr.meta[k]))});
    return fetch('/api/dns/blog-settings/avatar',{method:'POST',credentials:'include',body:afd})
     .then(function(r){return r.json().catch(function(){return{}}).then(function(j){
      if(!r.ok||!j.url)throw new Error(j.msg||('HTTP '+r.status));
      return{url:j.url};
     })});
   });
  }
  return Promise.reject(new Error('未知操作'));
 }
 window.addEventListener('message',function(e){
  if(allowed.indexOf(e.origin)<0)return;
  if(e.source!==parent)return;
  if(e.data&&e.data.type==='blog-auth-check-request'){sendReady(e.origin);checkAuth(e.origin);return}
  if(!e.data||e.data.type!=='blog-bridge')return;
  var reqId=e.data.reqId;
  doAction(e.data.action,e.data.payload).then(function(data){
   parent.postMessage({type:'blog-bridge-result',reqId:reqId,ok:true,data:data},e.origin);
   if(e.data.action==='login')sendAuth(true,e.origin,data&&data.user);
   if(e.data.action==='logout')sendAuth(false,e.origin);
  }).catch(function(err){
   parent.postMessage({type:'blog-bridge-result',reqId:reqId,ok:false,
    msg:String(err&&err.message||err)},e.origin);
  });
 });
 sendReady();
 checkAuth();
})();
<\/script></body></html>`);
}
router.handleBlogAuthCheck=handleBlogAuthCheck;

const blogUpload = { single: () => (req, res, cb) => cb(req.uploadError || null) };
/* Blog 用户权限管理（仅 admin） */

async function requireBlogAdmin(req, res) {
  if (await isAdmin(req)) return true;
  res.status(403).json({ msg: '仅管理员可管理用户' }); return false;
}
router.get('/dns/blog-users', auth, wrap(async (req, res) => {
  if (!await requireBlogAdmin(req, res)) return;
  const [users] = await pool.query(
    'SELECT id,uid,username,grp,status,perm_system,perm_pin,perm_tag FROM users ORDER BY id');
  const [groups] = await pool.query('SELECT name FROM sys_groups ORDER BY parent_id,sort,id');
  res.json({ users, groups: groups.map(g => g.name) });
}));
router.post('/dns/blog-users', auth, wrap(async (req, res) => {
  if (!await requireBlogAdmin(req, res)) return;
  const b = req.body || {};
  const username = String(b.username || '').trim().slice(0, 60);
  if (!username) return res.status(400).json({ msg: '用户名必填' });
  if (!b.password || String(b.password).length < 6) return res.status(400).json({ msg: '初始密码至少 6 位' });
  const [[dup]] = await pool.query('SELECT id FROM users WHERE username=?', [username]);
  if (dup) return res.status(400).json({ msg: '该用户名已存在' });
  const [all] = await pool.query('SELECT uid FROM users');
  const nums = all.map(x => parseInt(String(x.uid).slice(-3), 10)).filter(n => !isNaN(n));
  const uid = 'U-' + String(Math.max(0, ...nums) + 1).padStart(3, '0');
  const hash = await bcryptBlog.hash(String(b.password), 10);
  await pool.query(
    "INSERT INTO users(uid,username,password,real_name,grp,status,mail,perm_system,perm_pin,perm_tag) VALUES(?,?,?,?,?,'启用',?,?,?,?)",
    [uid, username, hash, String(b.realName || '').slice(0, 60), 'Blog用户',
     String(b.email || '').slice(0, 120),
     b.perm_system ? 1 : 0, b.perm_pin ? 1 : 0, b.perm_tag ? 1 : 0]);
  res.json({ ok: 1, uid });
}));
router.put('/dns/blog-users/:uid', auth, wrap(async (req, res) => {
  if (!await requireBlogAdmin(req, res)) return;
  const b = req.body || {};
  const [[u]] = await pool.query('SELECT * FROM users WHERE uid=?', [req.params.uid]);
  if (!u) return res.status(404).json({ msg: '用户不存在' });
  const username = b.username != null ? String(b.username).trim().slice(0, 60) : u.username;
  if (!username) return res.status(400).json({ msg: '用户名必填' });
  if (u.username === 'admin' && username !== 'admin') return res.status(400).json({ msg: '系统内置管理员不可改名' });
  if (username !== u.username) {
    const [[dup]] = await pool.query('SELECT id FROM users WHERE username=? AND uid<>?', [username, req.params.uid]);
    if (dup) return res.status(400).json({ msg: '该用户名已存在' });
  }
  await pool.query(
    'UPDATE users SET username=?,grp=?,status=?,perm_system=?,perm_pin=?,perm_tag=? WHERE uid=?',
    [username, b.group != null ? String(b.group).slice(0, 60) : u.grp,
     b.status != null ? String(b.status).slice(0, 20) : u.status,
     b.perm_system != null ? (b.perm_system ? 1 : 0) : u.perm_system,
     b.perm_pin != null ? (b.perm_pin ? 1 : 0) : u.perm_pin,
     b.perm_tag != null ? (b.perm_tag ? 1 : 0) : u.perm_tag, req.params.uid]);
  res.json({ ok: 1 });
}));
router.post('/dns/blog-users/:uid/resetpwd', auth, wrap(async (req, res) => {
  if (!await requireBlogAdmin(req, res)) return;
  const pwd = String((req.body || {}).password || '');
  if (pwd.length < 6) return res.status(400).json({ msg: '新密码至少 6 位' });
  const hash = await bcryptBlog.hash(pwd, 10);
  const [r] = await pool.query('UPDATE users SET password=? WHERE uid=?', [hash, req.params.uid]);
  if (!r.affectedRows) return res.status(404).json({ msg: '用户不存在' });
  res.json({ ok: 1 });
}));
router.delete('/dns/blog-users/:uid', auth, wrap(async (req, res) => {
  if (!await requireBlogAdmin(req, res)) return;
  const [[u]] = await pool.query('SELECT username FROM users WHERE uid=?', [req.params.uid]);
  if (!u) return res.status(404).json({ msg: '用户不存在' });
  if (u.username === 'admin') return res.status(400).json({ msg: '系统内置管理员不可删除' });
  await pool.query('DELETE FROM users WHERE uid=?', [req.params.uid]);
  res.json({ ok: 1 });
}));
router.post('/dns/blog/upload', auth, async (req, res) => {
  await new Promise(resolve => blogUpload.single('file')(req, res, async err => {
    if (err) { res.status(400).json({ msg: err.code === 'LIMIT_FILE_SIZE' ? '文件过大' : err.message }); resolve(); return; }
    if (!req.file) { res.status(400).json({ msg: '仅支持图片、视频和小文件附件' }); resolve(); return; }
    try {
    const postId = parseInt((req.body && req.body.post_id) || req.query.post_id, 10) || 0;
    if (postId) {
      const [[post]] = await pool.query('SELECT * FROM blog_posts WHERE id=?', [postId]);
      if (!post || !await canEditBlog(req, post)) { res.status(403).json({ msg: '只能编辑自己的文章' }); resolve(); return; }
    }
    const mime = String(req.file.mimetype || '');
    const isVideo = mime.startsWith('video/');
    const isImage = mime.startsWith('image/');
    const attachExt = !isVideo && !isImage ? blogAttachExtOf(req.file.originalname) : '';
    const isAttach = !!attachExt;
    const extMap = { 'image/png':'.png','image/jpeg':'.jpg','image/gif':'.gif','image/webp':'.webp','video/mp4':'.mp4','video/webm':'.webm','video/quicktime':'.mov' };
    const ext = isAttach ? attachExt : extMap[mime];
    if (!ext) { res.status(400).json({ msg: '仅支持图片、视频和小文件附件' }); resolve(); return; }
    const size = req.file.buffer ? req.file.buffer.byteLength : 0;
    const lim = isImage ? 10 * 1024 * 1024 : isVideo ? 200 * 1024 * 1024 : 50 * 1024 * 1024;
    if (size > lim) { res.status(400).json({ msg: isImage ? '图片不能超过10MB' : isVideo ? '视频不能超过200MB' : '附件不能超过50MB' }); resolve(); return; }
    const ym = await blogUploadYm(postId);
    const name = await blogUploadName(ym, req.file.originalname, ext);
    const buf = isImage ? await blogCapImageWidth(req.file.buffer) : req.file.buffer;
    const dim = isImage ? (blogImageSizeFromHeader(Buffer.from(buf)) || {}) : {};
    const ctype = isAttach ? (BLOG_ATTACH_MIME[ext.slice(1)] || 'application/octet-stream') : mime;
    await putImage(ym + '/' + name, buf, ctype, isImage ? {
      w: req.body.width || dim.width, h: req.body.height || dim.height,
      lum: req.body.lum, r: req.body.r, g: req.body.g, b: req.body.b,
    } : {});
    if (isImage) await blogMakeThumb(buf, name, req.thumbFile && req.thumbFile.buffer);
    const _up = await me(req).catch(() => null);
    await blogRecordImageOwner(ym + '/' + name, _up && _up.id);
    res.json({ ok: 1, url: '/upload/' + ym + '/' + encodeURIComponent(name), name,
      type: isVideo ? 'video' : (isAttach ? 'file' : 'image'), size });
    } catch (e) { res.status(500).json({ msg: e.message }); }
    resolve();
  }));
});


/* ---- Blog 对外发布 API：API Key 绑定设置中的作者，仅供外部 AI 发文 ---- */
const blogApiNowStr = () => new Date().toISOString();
async function blogApiAuthorName() {
  const cfg = await blogCfg().catch(() => null);
  return String((cfg && cfg.apiAuthor) || runtimeEnv().BLOG_API_AUTHOR || 'admin').trim() || 'admin';
}
const BLOG_API_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const BLOG_API_MAX_IMAGES = 30;
const blogApiRate = new Map(); /* keyHash -> {all:[], publish:[]}，进程内滚动窗口 */
const blogApiHash = key => crypto.createHash('sha256').update(String(key || '')).digest('hex');
const blogApiErr = (status, msg) => { const e = new Error(msg); e.status = status; return e; };
async function blogApiAuthor() {
  const [[u]] = await pool.query(
    "SELECT id,uid,username,status FROM users WHERE username=? ORDER BY id LIMIT 1", [await blogApiAuthorName()]);
  return u || null;
}
async function blogApiKeyRow() {
  const [[r]] = await pool.query(
    `SELECT k.id,k.user_id,k.key_hash,k.created_at,k.updated_at,k.last_used_at,
            u.uid,u.username,u.status
       FROM blog_api_keys k JOIN users u ON u.id=k.user_id
      WHERE k.id=1 LIMIT 1`);
  return r || null;
}
function blogApiCors(req, res) {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type,X-API-Key');
  res.set('Access-Control-Max-Age', '86400');
}
async function blogApiAuth(req, res) {
  blogApiCors(req, res);
  const key = String(req.headers['x-api-key'] || '').trim();
  const row = key ? await blogApiKeyRow() : null;
  let ok = false;
  if (row && row.username === await blogApiAuthorName() && row.status === '启用') {
    const a = Buffer.from(blogApiHash(key), 'hex');
    const b = Buffer.from(String(row.key_hash || ''), 'hex');
    ok = a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  if (!ok) {
    res.status(401).json({ ok: false, error: 'API Key 无效' });
    return null;
  }
  const hash = row.key_hash;
  const t = Date.now();
  let bucket = blogApiRate.get(hash);
  if (!bucket) { bucket = { all: [], publish: [] }; blogApiRate.set(hash, bucket); }
  bucket.all = bucket.all.filter(x => t - x < 60000);
  bucket.publish = bucket.publish.filter(x => t - x < 86400000);
  const isPublish = req.method === 'POST' && req.path === '/blog/publish';
  const publishMinute = bucket.publish.filter(x => t - x < 60000).length;
  if (bucket.all.length >= 60 || (isPublish && (publishMinute >= 10 || bucket.publish.length >= 50))) {
    res.status(429).json({ ok: false, error: '请求过于频繁，请稍后再试' });
    return null;
  }
  bucket.all.push(t);
  if (isPublish) bucket.publish.push(t);
  pool.query('UPDATE blog_api_keys SET last_used_at=? WHERE id=1', [now()]).catch(() => {});
  return row;
}
const blogApiWrap = fn => async (req, res) => {
  try {
    await ensure();
    const author = await blogApiAuth(req, res);
    if (!author) return;
    await fn(req, res, author);
  } catch (e) {
    if (!res.headersSent)
      res.status(e.status || 500).json({ ok: false, error: e.message || '服务器错误' });
  }
};
router.options('/blog/ping', (req, res) => { blogApiCors(req, res); res.status(204).end(); });
router.options('/blog/meta', (req, res) => { blogApiCors(req, res); res.status(204).end(); });
router.options('/blog/publish', (req, res) => { blogApiCors(req, res); res.status(204).end(); });
router.get('/blog/ping', blogApiWrap(async (req, res, author) => {
  res.json({ ok: true, author: author.username, username: author.username });
}));
router.get('/blog/meta', blogApiWrap(async (req, res) => {
  const tags = await blogAllTags();
  res.json({ ok: true, tags, categories: tags });
}));

/* Key 管理：仅管理员；明文只在生成响应里出现一次，库里只存 SHA-256。 */
router.get('/dns/blog-api-key', auth, wrap(async (req, res) => {
  if (!await requireBlogAdmin(req, res)) return;
  const row = await blogApiKeyRow();
  res.json({ ok: true, exists: !!row, author: await blogApiAuthorName(),
    created_at: row ? row.created_at : null, updated_at: row ? row.updated_at : null,
    last_used_at: row ? row.last_used_at : null });
}));
router.post('/dns/blog-api-key', auth, wrap(async (req, res) => {
  if (!await requireBlogAdmin(req, res)) return;
  const author = await blogApiAuthor();
  if (!author) return res.status(400).json({ msg: '发布 API 作者用户不存在，无法生成 API Key' });
  const key = 'blog_' + crypto.randomBytes(32).toString('base64url');
  const ts = now();
  await pool.query(
    `INSERT INTO blog_api_keys(id,user_id,key_hash,created_at,updated_at,last_used_at)
     VALUES(1,?,?,?,?,NULL)
     ON DUPLICATE KEY UPDATE user_id=VALUES(user_id),key_hash=VALUES(key_hash),
       created_at=VALUES(created_at),updated_at=VALUES(updated_at),last_used_at=NULL`,
    [author.id, blogApiHash(key), ts, ts]);
  blogApiRate.clear();
  res.json({ ok: true, key, author: author.username, created_at: ts });
}));
router.delete('/dns/blog-api-key', auth, wrap(async (req, res) => {
  if (!await requireBlogAdmin(req, res)) return;
  await pool.query('DELETE FROM blog_api_keys WHERE id=1');
  blogApiRate.clear();
  res.json({ ok: true, exists: false, author: await blogApiAuthorName() });
}));

function blogApiIpPrivate(ip) {
  const s = String(ip || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(s)) {
    const p = s.split('.').map(Number);
    const [a, b, c] = p;
    return a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && ((b === 0 && (c === 0 || c === 2)) || b === 88 || b === 168))
      || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
      || (a === 203 && b === 0 && c === 113);
  }
  if (s.includes(':')) {
    if (s === '::' || s === '::1') return true;
    const mapped = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return blogApiIpPrivate(mapped[1]);
    const first = parseInt(s.split(':')[0] || '0', 16);
    return (first & 0xfe00) === 0xfc00       /* fc00::/7 */
      || (first & 0xffc0) === 0xfe80          /* fe80::/10 */
      || (first & 0xff00) === 0xff00          /* ff00::/8 */
      || s.startsWith('2001:db8:') || s === '2001:db8::'
      || s.startsWith('64:ff9b:') || s.startsWith('100:');
  }
  return true;
}
async function blogApiResolvePublic(hostname, label = '图片') {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local'))
    throw blogApiErr(400, label + '地址不允许访问内网');
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':')) {
    if (blogApiIpPrivate(host)) throw blogApiErr(400, label + '地址不允许访问内网');
    return [{ address: host, family: host.includes(':') ? 6 : 4 }];
  }
  // Workers 不能固定解析结果连接；先用 DoH 检查 A/AAAA 是否指向内网，再由 fetch 连接。
  const rows = [];
  for (const type of ['A', 'AAAA']) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 5000);
      const r = await fetch('https://cloudflare-dns.com/dns-query?name=' +
        encodeURIComponent(host) + '&type=' + type,
        { headers: { Accept: 'application/dns-json' }, signal: ctrl.signal })
        .finally(() => clearTimeout(timer));
      const j = await r.json().catch(() => ({}));
      for (const a of j.Answer || []) {
        if ((type === 'A' && a.type === 1) || (type === 'AAAA' && a.type === 28))
          rows.push({ address: String(a.data), family: type === 'AAAA' ? 6 : 4 });
      }
    } catch (e) {}
  }
  if (rows.some(r => blogApiIpPrivate(r.address)))
    throw blogApiErr(400, label + '地址不允许访问内网');
  return rows;
}
async function blogApiFetchOnce(url, addresses, opts = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeout || 10000);
  let r;
  try {
    r = await fetch(url.toString(), {
      method: 'GET', redirect: 'manual', signal: ctrl.signal,
      headers: {
        'User-Agent': opts.userAgent || 'Mozilla/5.0 (compatible; blog-api/1.0)',
        Accept: opts.accept || 'image/png,image/jpeg,image/gif,image/webp,*/*;q=0.1',
        'Accept-Language': opts.acceptLanguage || 'zh-CN,zh;q=0.9,en;q=0.6',
        ...(opts.referer ? { Referer: opts.referer } : {}),
      },
    });
  } catch (e) {
    clearTimeout(timer);
    if (e && e.name === 'AbortError') throw blogApiErr(400, (opts.label || '图片') + '下载超时');
    throw e;
  }
  clearTimeout(timer);
  const headers = {};
  r.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
  return {
    statusCode: r.status, headers,
    resume() { try { r.body && r.body.cancel(); } catch (e) {} },
    destroy() { try { r.body && r.body.cancel(); } catch (e) {} },
    async *[Symbol.asyncIterator]() {
      if (!r.body) return;
      const reader = r.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        yield Buffer.from(value);
      }
    },
  };
}
async function blogApiDownloadImage(rawUrl, referer = '', ownerId = 0) {
  let url;
  try { url = new URL(String(rawUrl || '').trim()); }
  catch (e) { throw blogApiErr(400, '图片 URL 不合法'); }
  for (let hop = 0; hop <= 3; hop++) {
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
      throw blogApiErr(400, '图片 URL 只允许 http/https 且不能带账号密码');
    const addresses = await blogApiResolvePublic(url.hostname);
    const res = await blogApiFetchOnce(url, addresses, { referer });
    if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
      const loc = res.headers.location;
      res.resume();
      if (!loc || hop === 3) throw blogApiErr(400, '图片重定向次数过多');
      url = new URL(loc, url);
      continue;
    }
    if (res.statusCode !== 200) {
      res.resume();
      throw blogApiErr(400, '图片下载失败（HTTP ' + res.statusCode + '）');
    }
    const type = String(res.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (type && !['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/octet-stream'].includes(type)) {
      res.resume();
      throw blogApiErr(400, '图片类型不支持：' + type);
    }
    const declared = Number(res.headers['content-length'] || 0);
    if (declared > BLOG_API_MAX_IMAGE_BYTES) {
      res.resume();
      throw blogApiErr(400, '图片超过 10MB');
    }
    const chunks = [];
    let total = 0;
    for await (const chunk of res) {
      total += chunk.length;
      if (total > BLOG_API_MAX_IMAGE_BYTES) {
        res.destroy();
        throw blogApiErr(400, '图片超过 10MB');
      }
      chunks.push(chunk);
    }
    const buf = Buffer.concat(chunks);
    let format = '';
    if (buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) format = 'png';
    else if (buf[0] === 0xff && buf[1] === 0xd8) format = 'jpeg';
    else if (buf.subarray(0, 6).toString() === 'GIF87a' || buf.subarray(0, 6).toString() === 'GIF89a') format = 'gif';
    else if (buf.subarray(0, 4).toString() === 'RIFF' && buf.subarray(8, 12).toString() === 'WEBP') format = 'webp';
    const ext = { png: '.png', jpeg: '.jpg', gif: '.gif', webp: '.webp' }[format];
    if (!ext) throw blogApiErr(400, '图片类型不支持');
    const ym = blogYm();
    const name = Date.now().toString(36) + crypto.randomBytes(6).toString('hex') + ext;
    const imgBuf = await blogCapImageWidth(buf);
    const dim = blogImageSizeFromHeader(Buffer.from(imgBuf)) || {};
    await putImage(ym + '/' + name, imgBuf,
      { png:'image/png', jpeg:'image/jpeg', gif:'image/gif', webp:'image/webp' }[format],
      { w: dim.width, h: dim.height });
    await blogRecordImageOwner(ym + '/' + name, ownerId);
    return '/upload/' + ym + '/' + name;
  }
  throw blogApiErr(400, '图片下载失败');
}
function blogApiImageRefs(content) {
  const s = String(content || '');
  const refs = [];
  const re = /!\[([^\]]*)\]\(\s*([^)\s]+)(?:\s+[^)]*)?\)|<img\b[^>]*>/gi;
  let m;
  while ((m = re.exec(s))) {
    if (m[2]) refs.push({ alt: m[1] || '', src: m[2] });
    else {
      const sm = m[0].match(/src=["']([^"']+)["']/i);
      if (!sm) continue;
      const am = m[0].match(/alt=["']([^"']*)["']/i);
      refs.push({ alt: am ? am[1] : '', src: sm[1] });
    }
  }
  return refs;
}
const blogApiAlt80 = alt => {
  const p = blogImgAltParse(alt);
  if (p.base === '封面' || p.base === '隐藏') return p.base;
  return (p.base ? p.base : '') + '|' + p.width + '%';
};
async function blogApiLocalizeContent(content, coverUrl, cfg, warnings, referer = '', ownerId = 0) {
  let out = String(content || '');
  const refs = blogApiImageRefs(out);
  const ownHosts = blogCardOwnHosts(cfg);
  const urls = [];
  const seen = new Set();
  const addUrl = u => {
    const s = String(u || '').trim();
    if (!s || seen.has(s)) return;
    seen.add(s); urls.push(s);
  };
  refs.forEach(r => addUrl(r.src));
  if (coverUrl) addUrl(coverUrl);
  const localByUrl = new Map();
  let externalCount = 0;
  for (const src of urls) {
    if (src.startsWith('/upload/')) { localByUrl.set(src, src); continue; }
    let u = null;
    try { u = new URL(src); } catch (e) {}
    if (u && ownHosts.has(u.hostname.toLowerCase().replace(/^www\./, ''))
        && u.pathname.startsWith('/upload/')) {
      localByUrl.set(src, u.pathname);
      continue;
    }
    if (!u || !['http:', 'https:'].includes(u.protocol)) continue;
    externalCount++;
    if (externalCount > BLOG_API_MAX_IMAGES) {
      warnings.push('外链图片超过 ' + BLOG_API_MAX_IMAGES + ' 张，超出部分未本地化：' + src.slice(0, 200));
      continue;
    }
    try { localByUrl.set(src, await blogApiDownloadImage(src, referer, ownerId)); }
    catch (e) { warnings.push('图片本地化失败，已保留原引用：' + src.slice(0, 200) + '（' + e.message + '）'); }
  }
  const isHtml = blogIsHtml(out);
  out = out.replace(/!\[([^\]]*)\]\(\s*([^)\s]+)(?:\s+[^)]*)?\)/g, (m, alt, src) => {
    const local = localByUrl.get(src);
    return local ? `![${blogApiAlt80(alt)}](${local})` : m;
  });
  out = out.replace(/<img\b[^>]*>/gi, tag => {
    const sm = tag.match(/src=["']([^"']+)["']/i);
    if (!sm) return tag;
    const local = localByUrl.get(sm[1]);
    if (!local) return tag;
    const am = tag.match(/alt=["']([^"']*)["']/i);
    const alt = blogApiAlt80(am ? am[1] : '');
    if (!isHtml) return `![${alt}](${local})`;
    let next = tag.replace(/src=["'][^"']*["']/i, 'src="' + local + '"');
    if (am) next = next.replace(/alt=["'][^"']*["']/i, 'alt="' + blogEsc(alt) + '"');
    else next = next.replace(/<img\b/i, '<img alt="' + blogEsc(alt) + '"');
    if (!/style=["'][^"']*width\s*:/i.test(next)) {
      if (/style=["']/i.test(next)) next = next.replace(/style=(["'])/i, 'style=$1width:auto;max-width:min(700px,100%);max-height:900px;height:auto;display:block;margin:18px auto;');
      else next = next.replace(/<img\b/i, '<img style="width:auto;max-width:min(700px,100%);max-height:900px;height:auto;display:block;margin:18px auto"');
    }
    return next;
  });
  const hasCover = blogApiImageRefs(out).some(r => blogImgAltParse(r.alt).base === '封面');
  if (coverUrl && !hasCover) {
    const local = localByUrl.get(String(coverUrl).trim());
    if (local) out = (isHtml ? `<img src="${local}" alt="封面">\n` : `![封面](${local})\n\n`) + out;
    else warnings.push('封面图下载失败，未添加封面：' + String(coverUrl).slice(0, 200));
  }
  return out;
}
router.post('/blog/publish', blogApiWrap(async (req, res, author) => {
  const b = req.body || {};
  const title = String(b.title || '').trim();
  let content = String(b.content || '');
  if (!title) throw blogApiErr(400, 'title 必填');
  if (title.length > 255) throw blogApiErr(400, 'title 不能超过 255 字');
  if (!content.trim()) throw blogApiErr(400, 'content 必填');
  if (content.length > 200000) throw blogApiErr(400, 'content 不能超过 200000 字');
  const coverUrl = b.cover_url == null ? '' : String(b.cover_url).trim();
  if (coverUrl.length > 2000) throw blogApiErr(400, 'cover_url 过长');
  if (b.tags != null && !Array.isArray(b.tags)) throw blogApiErr(400, 'tags 必须是数组');
  const warnings = [];
  const cleanTag = v => String(v || '').trim().replace(/[,，、/|]/g, ' ').replace(/\s+/g, ' ').slice(0, 60).trim();
  let tags = [...new Set((Array.isArray(b.tags) ? b.tags : []).map(cleanTag).filter(Boolean))];
  if (tags.length > 10) { warnings.push('tags 最多保留 10 个，超出部分已忽略'); tags = tags.slice(0, 10); }
  const existing = await blogAllTags();
  const category = cleanTag(b.category);
  const names = [];
  if (category) {
    if (existing.includes(category)) names.push(category);
    else { names.push('未分类'); warnings.push('分类「' + category + '」不存在，已使用默认分类「未分类」'); }
  }
  for (const t of tags) if (!names.includes(t)) names.push(t);
  if (!names.length) names.push('未分类');
  const kept = [];
  for (const n of names) {
    if (kept.concat(n).join(', ').length > 120) { warnings.push('标签总长度超限，部分标签已忽略'); break; }
    kept.push(n);
  }
  const finalCategory = kept.join(', ') || '未分类';
  const cfg = await blogCfg();
  content = await blogApiLocalizeContent(content, coverUrl, cfg, warnings, '', author.user_id);
  content = blogIsHtml(content) ? blogClean(content) : content;
  await blogMarkNewTagsNonHot(finalCategory);
  const draft = b.draft === true || b.draft === 1 || b.draft === '1';
  const ts = now();
  const [r] = await pool.query(
    'INSERT INTO blog_posts(title,category,content,status,author_id,public_visible,pinned,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
    [title, finalCategory, content, draft ? 'draft' : 'published', author.user_id,
     draft ? 0 : 1, 0, ts, ts]);
  const id = r.insertId;
  const origin = blogOrigin(cfg) || ((req.protocol || 'https') + '://' + req.get('host'));
  const url = origin + '/' + id + '.html';
  try {
    await pool.query(
      'INSERT INTO op_logs(username,action,detail,ip,created_at) VALUES(?,?,?,?,?)',
      [author.uid, 'op:POST /blog/publish',
       '通过发布 API ' + (draft ? '保存了草稿' : '发表了文章') + '《' + title.slice(0, 120) + '》',
       String(req.ip || '').replace(/^::ffff:/, ''), blogApiNowStr()]);
  } catch (e) { console.error('[blog-api] 操作日志写入失败', e.message); }
  res.json({ ok: true, id, url, warnings });
}));



/* ---- Blog 转发链接生成：登录用户贴链接，服务端抓正文并填回编辑器（不直接发布） ---- */

const BLOG_FORWARD_MAX_HTML_BYTES = 5 * 1024 * 1024;
const blogForwardRate = new Map(); /* userId -> timestamps，进程内滚动窗口 */
const blogForwardClean = s => String(s || '').replace(/\u00a0/g, ' ').replace(/[ \t\r\n]+/g, ' ').trim();
const blogForwardAttr = (node, name) => node && node.attribs ? String(node.attribs[name] || '') : '';
function blogForwardWalk(node, fn) {
  if (!node) return;
  fn(node);
  for (const child of node.children || []) blogForwardWalk(child, fn);
}
function blogForwardFindAll(root, pred) {
  const out = [];
  blogForwardWalk(root, n => { if (n.type === 'tag' && pred(n)) out.push(n); });
  return out;
}
function blogForwardById(root, id) {
  return blogForwardFindAll(root, n => blogForwardAttr(n, 'id') === id)[0] || null;
}
function blogForwardText(node) {
  if (!node) return '';
  if (node.type === 'text') return node.data || '';
  if (node.type !== 'tag' && node.type !== 'root') return '';
  if (['script', 'style', 'noscript', 'svg'].includes(node.name)) return '';
  return (node.children || []).map(blogForwardText).join(' ');
}
function blogForwardMeta(doc, keys) {
  const wanted = new Set(keys.map(x => x.toLowerCase()));
  for (const m of blogForwardFindAll(doc, n => n.name === 'meta')) {
    const key = (blogForwardAttr(m, 'property') || blogForwardAttr(m, 'name') || blogForwardAttr(m, 'itemprop')).toLowerCase();
    if (wanted.has(key)) {
      const v = blogForwardClean(blogForwardAttr(m, 'content'));
      if (v) return v;
    }
  }
  return '';
}
function blogForwardScriptValue(html, names) {
  for (const name of names) {
    const re = new RegExp('(?:^|[^\\w$.])(?:var|let|const)?\\s*' + name + '\\s*=\\s*(["\\\'])(.*?)\\1', 'i');
    const m = String(html || '').match(re);
    if (m && blogForwardClean(m[2])) return blogForwardClean(m[2]);
    const reNum = new RegExp('(?:^|[^\\w$.])(?:var|let|const)?\\s*' + name + '\\s*=\\s*["\\\']?(\\d{9,13})["\\\']?', 'i');
    const n = String(html || '').match(reNum);
    if (n) return n[1];
  }
  return '';
}
function blogForwardDateText(v) {
  const s = blogForwardClean(v);
  if (!s) return '';
  let d = null;
  if (/^\d{9,13}$/.test(s)) d = new Date(Number(s) * (s.length <= 10 ? 1000 : 1));
  else {
    const m = s.match(/(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})(?:日)?(?:\s+(\d{1,2}):(\d{2}))?/);
    if (m) return `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}` +
      (m[4] ? ` ${String(m[4]).padStart(2, '0')}:${m[5]}` : '');
    const t = Date.parse(s);
    if (!Number.isNaN(t)) d = new Date(t);
  }
  if (!d || Number.isNaN(d.getTime())) return '';
  try {
    return new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit',
      day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(d).replace(/\//g, '-');
  } catch (e) { return ''; }
}
async function blogForwardFetchHtml(rawUrl) {
  let url;
  try { url = new URL(String(rawUrl || '').trim()); }
  catch (e) { throw blogApiErr(400, '链接不合法，请贴完整的 http/https 链接'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw blogApiErr(400, '链接只允许 http/https 且不能带账号密码');
  const userAgent = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 ' +
    '(KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.49(0x18003137) NetType/WIFI Language/zh_CN';
  for (let hop = 0; hop <= 5; hop++) {
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
      throw blogApiErr(400, '链接重定向到了不允许的地址');
    const addresses = await blogApiResolvePublic(url.hostname, '链接');
    let res;
    try {
      res = await blogApiFetchOnce(url, addresses, { userAgent, label: '链接', timeout: 15000,
        accept: 'text/html,application/xhtml+xml,text/plain;q=0.8,*/*;q=0.1',
        referer: url.hostname === 'mp.weixin.qq.com' ? 'https://mp.weixin.qq.com/' : '' });
    } catch (e) {
      if (e && e.status) throw e;
      throw blogApiErr(400, '链接抓取失败：' + (e.message || '网络错误'));
    }
    if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
      const loc = res.headers.location;
      res.resume();
      if (!loc || hop === 5) throw blogApiErr(400, '链接重定向次数过多');
      url = new URL(loc, url);
      continue;
    }
    if (res.statusCode !== 200) {
      res.resume();
      throw blogApiErr(400, '链接抓取失败（HTTP ' + res.statusCode + '）');
    }
    const type = String(res.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (type && !['text/html', 'application/xhtml+xml', 'text/plain'].includes(type)) {
      res.resume();
      throw blogApiErr(400, '链接内容不是网页（' + type + '），无法生成文章');
    }
    const declared = Number(res.headers['content-length'] || 0);
    if (declared > BLOG_FORWARD_MAX_HTML_BYTES) {
      res.resume();
      throw blogApiErr(400, '链接页面过大，无法生成文章');
    }
    const chunks = [];
    let total = 0;
    try {
      for await (const chunk of res) {
        total += chunk.length;
        if (total > BLOG_FORWARD_MAX_HTML_BYTES) {
          res.destroy();
          throw blogApiErr(400, '链接页面过大，无法生成文章');
        }
        chunks.push(chunk);
      }
    } catch (e) {
      if (e && e.status) throw e;
      throw blogApiErr(400, '链接抓取失败：' + (e.message || '网络错误'));
    }
    const buf = Buffer.concat(chunks);
    const head = buf.subarray(0, Math.min(buf.length, 4096)).toString('latin1');
    const charset = (String(res.headers['content-type'] || '').match(/charset=([\w-]+)/i) ||
      head.match(/<meta[^>]+charset=["']?([\w-]+)/i) || [])[1] || 'utf-8';
    let html;
    try { html = new TextDecoder(charset).decode(buf); }
    catch (e) { html = buf.toString('utf8'); }
    return { html, finalUrl: url.toString() };
  }
  throw blogApiErr(400, '链接抓取失败');
}
function blogForwardRemoveNoise(root) {
  const badTags = new Set(['script', 'style', 'noscript', 'iframe', 'svg', 'form', 'button', 'input',
    'select', 'textarea', 'nav', 'aside', 'footer', 'header', 'video', 'audio', 'canvas']);
  const badClass = /(^|[-_\s])(qr|qrcode|follow|subscribe|share|related|recommend|advert|banner|comment|toolbar|sidebar|copyright|pagination|breadcrumb)([-_\s]|$)/i;
  const clean = node => {
    if (!node || !node.children) return;
    node.children = node.children.filter(child => {
      if (child.type !== 'tag') return true;
      if (badTags.has(child.name)) return false;
      const marker = blogForwardAttr(child, 'id') + ' ' + blogForwardAttr(child, 'class');
      if (badClass.test(marker)) return false;
      if (/display\s*:\s*none/i.test(blogForwardAttr(child, 'style'))) return false;
      if (blogForwardAttr(child, 'aria-hidden') === 'true') return false;
      return true;
    });
    node.children.forEach(clean);
  };
  clean(root);
}
function blogForwardAbs(raw, base) {
  const s = String(raw || '').trim();
  if (!s || /^(javascript|data|blob|about|mailto|tel):/i.test(s) || s.startsWith('#')) return '';
  try {
    const u = new URL(s, base);
    return ['http:', 'https:'].includes(u.protocol) ? u.toString() : '';
  } catch (e) { return ''; }
}
function blogForwardImageSrc(node, base) {
  let src = blogForwardAttr(node, 'data-src') || blogForwardAttr(node, 'data-original') ||
    blogForwardAttr(node, 'data-lazy-src') || blogForwardAttr(node, 'src');
  const srcset = blogForwardAttr(node, 'data-srcset') || blogForwardAttr(node, 'srcset');
  if ((!src || /^data:/i.test(src)) && srcset) {
    const parts = srcset.split(',').map(x => x.trim()).filter(Boolean);
    let best = '', bestW = -1;
    for (const part of parts) {
      const bits = part.split(/\s+/);
      const w = bits[1] && /^\d+w$/.test(bits[1]) ? parseInt(bits[1], 10) : 0;
      if (w >= bestW) { bestW = w; best = bits[0]; }
    }
    src = best || src;
  }
  if (!src || /^(data|blob):/i.test(src)) return '';
  if (/(^|\/)(spacer|blank|transparent|1x1|pixel)\.(gif|png|jpe?g|webp)(\?|$)/i.test(src)) return '';
  return blogForwardAbs(src, base);
}
function blogForwardMdText(s) {
  return String(s || '').replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ')
    .replace(/([\\`*_[\]])/g, '\\$1');
}
function blogForwardInline(node, base) {
  if (!node) return '';
  if (node.type === 'text') return blogForwardMdText(node.data || '');
  if (node.type !== 'tag') return (node.children || []).map(n => blogForwardInline(n, base)).join('');
  const inner = () => (node.children || []).map(n => blogForwardInline(n, base)).join('');
  const trimmed = inner().trim();
  switch (node.name) {
    case 'br': return '\n';
    case 'strong': case 'b': return trimmed ? '**' + trimmed + '**' : '';
    case 'em': case 'i': return trimmed ? '*' + trimmed + '*' : '';
    case 'del': case 's': case 'strike': return trimmed ? '~~' + trimmed + '~~' : '';
    case 'code': return trimmed ? '`' + trimmed.replace(/`/g, '') + '`' : '';
    case 'a': {
      const href = blogForwardAbs(blogForwardAttr(node, 'href'), base);
      if (!href) return inner();
      if (!trimmed || trimmed === href) return href;
      return '[' + trimmed.replace(/]/g, '\\]') + '](' + href.replace(/\)/g, '%29').replace(/\s/g, '%20') + ')';
    }
    case 'img': {
      const src = blogForwardImageSrc(node, base);
      if (!src) return '';
      const alt = blogForwardClean(blogForwardAttr(node, 'alt')).replace(/[\[\]|]/g, ' ').slice(0, 80);
      return '![' + (alt ? alt + '|100%' : '|100%') + '](' + src.replace(/\)/g, '%29') + ')';
    }
    default: return inner();
  }
}
function blogForwardBlocks(node, base) {
  if (!node) return [];
  if (node.type === 'text') {
    const t = blogForwardInline(node, base).trim();
    return t ? [t] : [];
  }
  if (node.type !== 'tag' && node.type !== 'root') return [];
  const name = node.name || '';
  if (/^h[1-6]$/.test(name)) {
    const t = blogForwardInline(node, base).trim();
    return t ? ['#'.repeat(Number(name[1])) + ' ' + t] : [];
  }
  if (name === 'p' || name === 'figcaption' || name === 'summary') {
    const t = blogForwardInline(node, base).replace(/[ \t]+\n/g, '\n').trim();
    return t ? [t] : [];
  }
  if (name === 'pre') {
    const t = blogForwardText(node).replace(/\n{3,}/g, '\n\n').trim();
    return t ? ['```\n' + t + '\n```'] : [];
  }
  if (name === 'blockquote') {
    const inner = blogForwardBlocks({ type: 'root', children: node.children || [] }, base).join('\n\n');
    return inner ? [inner.split('\n').map(x => x ? '> ' + x : '>').join('\n')] : [];
  }
  if (name === 'hr') return ['---'];
  if (name === 'img') {
    const t = blogForwardInline(node, base).trim();
    return t ? [t] : [];
  }
  if (name === 'ul' || name === 'ol') {
    const items = (node.children || []).filter(n => n.type === 'tag' && n.name === 'li');
    const lines = [];
    items.forEach((li, idx) => {
      const nested = (li.children || []).filter(n => n.type === 'tag' && ['ul', 'ol'].includes(n.name));
      const own = { type: 'root', children: (li.children || []).filter(n => !nested.includes(n)) };
      const text = blogForwardBlocks(own, base).join('\n').trim() ||
        blogForwardInline(own, base).trim();
      if (text) lines.push((name === 'ol' ? (idx + 1) + '. ' : '- ') + text.replace(/\n/g, '\n  '));
      nested.forEach(n => blogForwardBlocks(n, base).forEach(block =>
        lines.push(block.split('\n').map(x => '  ' + x).join('\n'))));
    });
    return lines.length ? [lines.join('\n')] : [];
  }
  if (name === 'table') {
    const rows = blogForwardFindAll(node, n => n.name === 'tr').map(tr =>
      (tr.children || []).filter(n => n.type === 'tag' && ['td', 'th'].includes(n.name))
        .map(td => blogForwardInline(td, base).replace(/\|/g, '\\|').replace(/\n/g, ' ').trim()));
    const good = rows.filter(r => r.length);
    if (!good.length) return [];
    const width = Math.max(...good.map(r => r.length));
    const norm = good.map(r => [...r, ...Array(width - r.length).fill('')]);
    const lines = ['| ' + norm[0].join(' | ') + ' |',
      '| ' + Array(width).fill('---').join(' | ') + ' |',
      ...norm.slice(1).map(r => '| ' + r.join(' | ') + ' |')];
    return [lines.join('\n')];
  }
  const blockTags = new Set(['div', 'section', 'article', 'main', 'figure', 'li', 'header', 'footer',
    'aside', 'nav', 'address', 'details', 'fieldset']);
  if (node.type === 'root' || blockTags.has(name)) {
    const blocks = [];
    let inlineRun = [];
    const flush = () => {
      const t = inlineRun.join('').replace(/[ \t]+\n/g, '\n').trim();
      if (t) blocks.push(t);
      inlineRun = [];
    };
    for (const child of node.children || []) {
      const childName = child.type === 'tag' ? child.name : '';
      const isBlock = child.type === 'tag' && (blockTags.has(childName) || /^h[1-6]$/.test(childName) ||
        ['p', 'pre', 'blockquote', 'hr', 'ul', 'ol', 'table', 'figcaption'].includes(childName) ||
        (childName === 'img'));
      if (isBlock) {
        flush();
        blocks.push(...blogForwardBlocks(child, base));
      } else {
        inlineRun.push(blogForwardInline(child, base));
      }
    }
    flush();
    return blocks;
  }
  const t = blogForwardInline(node, base).trim();
  return t ? [t] : [];
}

const BLOG_FORWARD_NOISE_RE = /二维码|扫码|关注公众号|关注我们|请关注|欢迎关注|阅读原文|长按[^。\n]{0,20}识别|点击蓝字|分享给朋友|感谢阅读/;
const BLOG_FORWARD_SOFT_NOISE_RE = /点赞|转发|在看/;
function blogForwardBlockPlain(b) {
  return String(b || '').replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/<[^>]+>/g, '')
    .replace(/[#>*`\-_~]/g, '').replace(/\s+/g, ' ').trim();
}
/* 只清尾部连续噪声：文末作者介绍块、点赞/转发/阅读原文引导、二维码图 */
function blogForwardCleanTail(blocks) {
  let out = blocks.slice();
  for (let i = Math.max(0, out.length - 15); i < out.length; i++) {
    const plain = blogForwardBlockPlain(out[i]);
    if (/^(关于作者|作者介绍|作者简介|作者\s*[|｜:：])/.test(plain)) {
      const restLen = out.slice(i).reduce((sum, b) => sum + blogForwardBlockPlain(b).length, 0);
      if (restLen <= 800) { out = out.slice(0, i); break; }
    }
  }
  while (out.length > 1) {
    const last = out[out.length - 1].trim();
    const plain = blogForwardBlockPlain(last);
    const imgOnly = /^!\[[^\]]*\]\([^)]*\)$/.test(last) || /^<img\b[^>]*>$/i.test(last);
    const prevPlain = out.length > 1 ? blogForwardBlockPlain(out[out.length - 2]) : '';
    const isNoise =
      /^(-{3,}|\*{3,}|_{3,})$/.test(last) ||
      (imgOnly && BLOG_FORWARD_NOISE_RE.test(last)) ||
      (imgOnly && prevPlain.length <= 200 &&
        (BLOG_FORWARD_NOISE_RE.test(prevPlain) || BLOG_FORWARD_SOFT_NOISE_RE.test(prevPlain))) ||
      (plain && plain.length <= 200 && BLOG_FORWARD_NOISE_RE.test(plain)) ||
      (plain && plain.length <= 120 && BLOG_FORWARD_SOFT_NOISE_RE.test(plain)) ||
      /^(—+\s*)?(END|全文完|完)(\s*—+)?$/i.test(plain);
    if (!isNoise) break;
    out.pop();
  }
  while (out.length > 1 && /^(-{3,}|\*{3,}|_{3,})$/.test(out[out.length - 1].trim())) out.pop();
  return out;
}
function blogForwardExtract(html, finalUrl) {
  const doc = blogForwardParseDocument(String(html || ''));
  const pageText = blogForwardClean(blogForwardText(doc));
  const isWechat = /(^|\.)mp\.weixin\.qq\.com$/i.test(new URL(finalUrl).hostname);
  const jsContent = blogForwardById(doc, 'js_content');
  if ((/环境异常/.test(pageText) && /完成验证|去验证/.test(pageText)) ||
      (/访问过于频繁|操作频繁|验证码/.test(pageText) && !jsContent)) {
    throw blogApiErr(400, isWechat
      ? '微信文章抓取被验证码拦截，请稍后再试或换个链接'
      : '链接抓取被对方网站拦截（验证码/访问限制），无法生成文章');
  }
  const titleNode = blogForwardById(doc, 'activity-name') ||
    blogForwardFindAll(doc, n => n.name === 'h1')[0] ||
    blogForwardFindAll(doc, n => n.name === 'title')[0];
  let title = blogForwardMeta(doc, ['og:title', 'twitter:title']) ||
    blogForwardClean(titleNode ? blogForwardText(titleNode) : '');
  title = title.replace(/\s+/g, ' ').trim().slice(0, 255);
  const sourceNode = blogForwardById(doc, 'js_name');
  const source = blogForwardClean(sourceNode ? blogForwardText(sourceNode) : '') ||
    blogForwardMeta(doc, ['og:site_name', 'application-name']) ||
    new URL(finalUrl).hostname.replace(/^www\./, '');
  const authorNode = blogForwardById(doc, 'js_author_name') ||
    blogForwardFindAll(doc, n => blogForwardAttr(n, 'rel') === 'author')[0];
  let author = blogForwardClean(authorNode ? blogForwardText(authorNode) : '') ||
    blogForwardMeta(doc, ['author', 'article:author']) ||
    blogForwardScriptValue(html, ['author', 'nickname']);
  const timeNode = blogForwardById(doc, 'publish_time') ||
    blogForwardFindAll(doc, n => n.name === 'time' && blogForwardAttr(n, 'datetime'))[0];
  const published = blogForwardDateText(
    blogForwardClean(timeNode ? (blogForwardAttr(timeNode, 'datetime') || blogForwardText(timeNode)) : '') ||
    blogForwardMeta(doc, ['article:published_time', 'datePublished', 'publishdate']) ||
    blogForwardScriptValue(html, ['ct', 'create_time', 'publish_time']));

  if (/^\d+$/.test(author)) author = '';
  for (const sep of [' · ', ' - ', ' | ', ' — ', ' – ']) {
    if (source && title.endsWith(sep + source)) { title = title.slice(0, -sep.length - source.length).trim(); break; }
  }
  let contentNode = jsContent;
  if (!contentNode) {
    const body = blogForwardFindAll(doc, n => n.name === 'body')[0] || doc;
    const candidates = blogForwardFindAll(body, n =>
      ['article', 'main'].includes(n.name) ||
      (['div', 'section'].includes(n.name) &&
        /(article|post|content|entry|rich_media|text)/i.test(
          blogForwardAttr(n, 'id') + ' ' + blogForwardAttr(n, 'class'))));
    let best = null, bestScore = 0;
    for (const c of candidates) {
      const text = blogForwardClean(blogForwardText(c));
      const pCount = blogForwardFindAll(c, n => n.name === 'p').length;
      const linkText = blogForwardFindAll(c, n => n.name === 'a')
        .reduce((sum, a) => sum + blogForwardClean(blogForwardText(a)).length, 0);
      const score = text.length + pCount * 180 - linkText * 0.7;
      if (text.length >= 80 && score > bestScore) { best = c; bestScore = score; }
    }
    contentNode = best || body;
  }
  blogForwardRemoveNoise(contentNode);
  let blocks = blogForwardBlocks(contentNode, finalUrl)
    .map(x => x.trim()).filter(Boolean);
  const promptRe = /^(长按.*识别.*二维码|扫描二维码|扫码关注|点击蓝字.*关注|关注公众号|关注我们|微信扫一扫|识别二维码.*关注).*$/;
  blocks = blocks.filter(b => {
    const plain = b.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/[#>*`\-\s]/g, '');
    return !promptRe.test(plain);
  });
  blocks = blogForwardCleanTail(blocks);
  /* 标题若作为正文首个一级标题重复出现，去掉，避免编辑器里重复 */
  if (blocks.length && title) {
    const first = blocks[0].replace(/^#{1,6}\s+/, '').replace(/[*_`]/g, '').trim();
    if (first === title) blocks.shift();
  }
  const content = blocks.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
  const plainLen = content.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/[#>*`\-\s]/g, '').length;
  if (!title && plainLen < 20)
    throw blogApiErr(400, '未能从链接提取到文章标题和正文，请确认链接可公开访问');
  if (plainLen < 20 && !blogApiImageRefs(content).length)
    throw blogApiErr(400, '未能从链接提取到足够正文，请确认链接可公开访问');
  return { title: title || source || '无标题', content, source, author, published, isWechat };
}
async function blogForwardChooseCover(content) {
  const s = String(content || '');
  const refs = [];
  const seen = new Set();
  const coverNoiseRe = /二维码|扫码|关注|点赞|转发|阅读原文/;
  for (const r of blogApiImageRefs(s)) {
    if (!r.src.startsWith('/upload/') || seen.has(r.src)) continue;
    if (blogImgAltParse(r.alt).base === '隐藏') continue;
    seen.add(r.src);
    const idx = s.indexOf(r.src);
    if (idx > s.length * 0.85) continue; /* 正文最后约 15% 位置之后的图片不作封面 */
    const ctx = (r.alt || '') + ' ' + s.slice(Math.max(0, idx - 80), idx) +
      ' ' + s.slice(idx, idx + 160);
    if (coverNoiseRe.test(ctx)) continue; /* 二维码/引导图不作封面 */
    refs.push(r.src);
  }
  if (!refs.length) return '';
  const inspected = [];
  for (const src of refs) {
    const rel = blogCoverLocalRel(src);
    const m = rel ? imageMeta(rel) : {};
    inspected.push({ src, width: Number(m.w || 0), height: Number(m.h || 0),
      luminance: m.lum === undefined ? 135 : Number(m.lum),
      rgb: [Number(m.r || 135), Number(m.g || 140), Number(m.b || 150)] });
  }
  if (!inspected.length) return refs[0];
  const large = inspected.filter(x => x.width >= 500 && x.height >= 180);
  const wide = inspected.filter(x => x.height > 0 && x.width / x.height >= 2);
  const wideLarge = wide.filter(x => x.width >= 500 && x.height >= 180);
  const pool = wide.length ? (wideLarge.length ? wideLarge : wide)
    : (large.length ? large : inspected);
  /* 封面色系：偏浅蓝灰、明亮不压抑，避开近黑（尤其近黑深蓝）；
     宽图优先及二维码/文末图排除规则不变。亮度以约 135 为理想值，
     近黑重罚、过白截图轻罚；蓝灰色相（B>=G、蓝红差适中、低至中饱和）加分。 */
  const coverScore = x => {
    const [r, g, b] = x.rgb;
    const spread = Math.max(r, g, b) - Math.min(r, g, b);
    let score = Math.abs(x.luminance - 135);
    if (x.luminance < 70) score += (70 - x.luminance) * 3;
    if (x.luminance > 215) score += (x.luminance - 215) * 0.8;
    const blueGrey = b >= g - 4 && b - r >= 4 && b - r <= 55 && spread <= 65;
    if (blueGrey) score -= 22;
    else if (spread > 95) score += 12;
    return score;
  };
  const byCoverScore = (a, b) => (coverScore(a) - coverScore(b)) ||
    ((b.width * b.height) - (a.width * a.height));
  return pool.slice().sort(byCoverScore)[0].src;
}
async function blogForwardSuggest(title, content) {
  let existing = [];
  try { existing = (await blogAllTags()).filter(t => t !== '未分类'); } catch (e) {}
  if (!existing.length) return { suggestedCategory: '', suggestedTags: [] };
  const synonyms = {
    '技术分享': ['教程', '技巧', '工具', '软件', '网站', '品牌', '设计', '配色', '字体', 'logo', '开发', '编程', '部署', '配置', '指南', '怎么做'],
    '免费资源': ['免费', '开源', '资源', '下载'],
    'AI资讯': ['ai', '人工智能', '大模型'],
    '服务器': ['服务器', 'vps', '云服务器', '主机'],
    'GitHub': ['github', '开源项目'],
    'Linux': ['linux', 'ubuntu', 'debian', 'centos'],
    'WordPress': ['wordpress'],
    'Cloudflare': ['cloudflare'],
    '群晖': ['群晖', 'synology', 'nas'],
    '装修': ['装修', '家装'],
    '新能源': ['新能源', '光伏', '储能'],
    '节能': ['节能', '能耗'],
    '智能驾驶': ['智能驾驶', '自动驾驶'],
    '特斯拉': ['特斯拉', 'tesla'],
    '公积金': ['公积金'],
    '武汉': ['武汉'],
  };
  const titleText = String(title || '').toLowerCase();
  const bodyText = String(content || '').replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').toLowerCase();
  const count = (text, kw) => {
    if (!kw) return 0;
    if (/^[a-z0-9]+$/.test(kw)) {
      const m = text.match(new RegExp('(^|[^a-z0-9])' + kw + '(?![a-z0-9])', 'g'));
      return m ? Math.min(m.length, 20) : 0;
    }
    let n = 0, i = 0;
    while ((i = text.indexOf(kw, i)) >= 0) { n++; i += kw.length; if (n >= 20) break; }
    return n;
  };
  const scored = existing.map(tag => {
    let score = count(titleText, tag.toLowerCase()) * 30 +
      Math.min(count(bodyText, tag.toLowerCase()), 10) * 3;
    for (const kw of [...new Set((synonyms[tag] || []).map(x => x.toLowerCase()))]) {
      if (kw === tag.toLowerCase()) continue;
      score += count(titleText, kw) * 10 + Math.min(count(bodyText, kw), 10);
    }
    return { tag, score };
  }).filter(x => x.score > 0).sort((a, b) => b.score - a.score);
  const tags = scored.slice(0, 3).map(x => x.tag);
  return { suggestedCategory: tags[0] || '', suggestedTags: tags };
}
router.post('/dns/blog/forward-fetch', auth, wrap(async (req, res) => {
  const u = await me(req);
  if (!u) return res.status(401).json({ ok: false, msg: '未登录或登录已过期', error: '未登录或登录已过期' });
  if (u.status && u.status !== '启用')
    return res.status(403).json({ ok: false, msg: '账号已停用，无法生成文章', error: '账号已停用，无法生成文章' });
  const t = Date.now();
  const bucket = (blogForwardRate.get(u.id) || []).filter(x => t - x < 60000);
  if (bucket.length >= 10)
    return res.status(429).json({ ok: false, msg: '生成过于频繁，请稍后再试', error: '生成过于频繁，请稍后再试' });
  bucket.push(t);
  blogForwardRate.set(u.id, bucket);
  const rawUrl = String((req.body || {}).url || '').trim();
  if (!rawUrl) return res.status(400).json({ ok: false, msg: '请先贴上原文链接', error: '请先贴上原文链接' });
  if (rawUrl.length > 2000)
    return res.status(400).json({ ok: false, msg: '链接过长', error: '链接过长' });
  try {
    const { html, finalUrl } = await blogForwardFetchHtml(rawUrl);
    const article = blogForwardExtract(html, finalUrl);
    const warnings = [];
    const cfg = await blogCfg();
    let content = await blogApiLocalizeContent(article.content, '', cfg, warnings, finalUrl, u.id);
    const hasCover = blogApiImageRefs(content).some(r => blogImgAltParse(r.alt).base === '封面');
    const cover = hasCover ? '' : await blogForwardChooseCover(content);
    if (cover) content = '![封面](' + cover + ')\n\n' + content;
    const attribution = '转载自' + (article.isWechat
      ? '微信公众号「' + article.source + '」'
      : article.source) + '，[阅读原文](' + rawUrl + ')。';
    content = content.trim() + '\n\n---\n\n' + attribution + '\n';
    if (content.length > 200000) {
      content = content.slice(0, 200000);
      warnings.push('正文过长，已截断到 200000 字');
    }
    const suggest = await blogForwardSuggest(article.title, content);
    res.json({ ok: true, title: article.title, content, warnings,
      source: article.source, author: article.author,
      suggestedCategory: suggest.suggestedCategory, suggestedTags: suggest.suggestedTags });
  } catch (e) {
    const status = e.status || 400;
    const msg = e.message || '生成文章失败';
    res.status(status).json({ ok: false, msg, error: msg });
  }
}));


router.get('/dns/blog-settings', auth, wrap(async (req, res) => {
  const cfg = await blogCfg();
  res.json({ settings: cfg, domainStatus: await blogDomainStatus(cfg) });
}));
router.put('/dns/blog-settings', auth, wrap(async (req, res) => {
  const _su = await me(req); if (!await isAdmin(req) && !(_su && _su.perm_system)) return res.status(403).json({ msg: '无系统设置权限' });
  const body = req.body || {};
  if (body.domain !== undefined && String(body.domain).trim() && !blogDomainClean(body.domain))
    return res.status(400).json({ msg: '域名格式不正确（填独立域名，如 blog.example.com，不能填后台域名）' });
  const prev = await blogCfg();
  const cfg = blogCfgClean(body);
  if (body.apiAuthor === undefined) cfg.apiAuthor = prev.apiAuthor || cfg.apiAuthor;
  if (body.legacyHosts === undefined) cfg.legacyHosts = prev.legacyHosts || [];
  cfg.domain = ''; cfg.domainHttps = 0; /* 域名在 Cloudflare Pages 绑定，canonical 自动识别访问域名 */
  const domainMsg = cfg.domain ? '站点域名已保存（Pages 绑定请在 Cloudflare 控制台完成）'
    : (prev.domain ? '站点域名已清空，将自动识别访问域名' : '');
  await pool.query('INSERT INTO blog_settings(id,v,updated_at) VALUES(1,?,?) ON DUPLICATE KEY UPDATE v=VALUES(v),updated_at=VALUES(updated_at)',
    [JSON.stringify(cfg), now()]);
  blogDomainCache = { domain: cfg.domain || '', https: 1, ts: Date.now() };
  res.json({ ok: 1, settings: cfg, domainStatus: await blogDomainStatus(cfg), domainMsg });
}));
router.post('/dns/blog-settings/avatar', auth, async (req, res) => {
  const _su = await me(req); if (!await isAdmin(req) && !(_su && _su.perm_system)) return res.status(403).json({ msg: '无系统设置权限' });
  await new Promise(resolve => blogUpload.single('file')(req, res, async err => {
    if (err) { res.status(400).json({ msg: err.code === 'LIMIT_FILE_SIZE' ? '图片不能超过10MB' : err.message }); resolve(); return; }
    if (!req.file) { res.status(400).json({ msg: '仅支持 png/jpg/gif/webp 图片' }); resolve(); return; }
    try {
      await ensure();
      const ext = { 'image/png':'.png','image/jpeg':'.jpg','image/gif':'.gif','image/webp':'.webp' }[req.file.mimetype];
      const name = 'avatar-' + Date.now().toString(36) + crypto.randomBytes(6).toString('hex') + ext;
      const ym = blogYm();
      const avatarBuf = await blogCapImageWidth(req.file.buffer);
      const dim = blogImageSizeFromHeader(Buffer.from(avatarBuf)) || {};
      await putImage(ym + '/' + name, avatarBuf, req.file.mimetype, {
        w: req.body.width || dim.width, h: req.body.height || dim.height,
        lum: req.body.lum, r: req.body.r, g: req.body.g, b: req.body.b,
      });
      await blogRecordImageOwner(ym + '/' + name, _su && _su.id);
      res.json({ ok: 1, url: '/upload/' + ym + '/' + name });
    } catch (e) { res.status(500).json({ msg: e.message }); }
    resolve();
  }));
});
router.get('/dns/blog', auth, wrap(async (req, res) => {
  const [posts] = await pool.query('SELECT p.*, u.username author_name FROM blog_posts p LEFT JOIN users u ON u.id=p.author_id ORDER BY p.pinned DESC, p.created_at DESC, p.id DESC');
  const _bc = await blogCfg();
  const u = await me(req); const admin = await isAdmin(req);
  res.json({ posts: posts.map(x => { const _cov = blogCover(x.content); const _wide = !!_cov && blogCoverIsWide(_cov); return { ...x, can_edit: admin || Number(x.author_id) === Number(u && u.id), cover: _wide ? _cov : blogCoverThumb(_cov), cover_wide: _wide ? 1 : 0 }; }), categories: await blogAllTags(), defaultPublic: _bc.defaultPublic,
    blogDomain: blogOrigin(_bc) });
}));

async function blogTagCounts(){
  await ensure();
  const [rows] = await pool.query("SELECT category FROM blog_posts WHERE category<>''");
  const m = new Map();
  for (const r of rows) for (const t of blogSplitTags(r.category)) m.set(t, (m.get(t) || 0) + 1);
  await blogLoadTagOrder();
  const byName = new Map([...m.entries()].map(([name, count]) => [name, { name, count, hot: name!=='未分类' && !blogTagNonHotCache.includes(name) }]));
  return blogOrderTags([...byName.keys()]).map(n => byName.get(n));
}
router.get('/dns/blog/tags', auth, wrap(async (req, res) => {
  res.json({ tags: await blogTagCounts() });
}));
router.put('/dns/blog/tags', auth, wrap(async (req, res) => {
  const _u = await me(req);
  if (!await isAdmin(req) && !(_u && _u.perm_tag)) return res.status(403).json({ msg: '无标签管理权限' });
  const b = req.body || {};
  if (b.action === 'reorder') {
    const counts = await blogTagCounts();
    const exist = new Set(counts.map(t => t.name));
    const wanted = [...new Set((Array.isArray(b.order) ? b.order : [])
      .map(x => String(x || '').trim()).filter(x => exist.has(x)))];
    const rest = counts.map(t => t.name).filter(n => !wanted.includes(n));
    await blogSaveTagOrder(wanted.concat(rest));
    return res.json({ ok: 1, tags: await blogTagCounts() });
  }
  if (b.action === 'hot') {
    const tag = String(b.tag || '').trim();
    if (!tag) return res.status(400).json({ msg: '标签必填' });
    if (tag === '未分类') return res.status(400).json({ msg: '未分类不能设为热门' });
    const counts = await blogTagCounts();
    if (!counts.some(t => t.name === tag)) return res.status(404).json({ msg: '标签不存在' });
    const nonHot = b.hot ? blogTagNonHotCache.filter(t => t !== tag)
      : [...new Set(blogTagNonHotCache.concat(tag))];
    await blogSaveTagNonHot(nonHot);
    return res.json({ ok: 1, tags: await blogTagCounts() });
  }
  const from = String(b.action === 'delete' ? b.tag : b.from || '').trim();
  /* 删除可带 replace：原带被删标签的文章改为带替换标签（去重）；不带则只删 */
  const to = b.action === 'rename' ? String(b.to || '').trim()
    : String(b.replace || '').trim().slice(0, 60);
  if (!from) return res.status(400).json({ msg: '标签必填' });
  if (from === '未分类') return res.status(400).json({ msg: '未分类不能改名或删除' });
  if (b.action === 'rename' && !to) return res.status(400).json({ msg: '新标签名不能为空' });
  if (to && /[,，、/|]/.test(to)) return res.status(400).json({ msg: '标签名不能含逗号等分隔符' });
  if (b.action === 'delete' && to === from) return res.status(400).json({ msg: '替换标签不能与被删标签相同' });
  if (b.action !== 'rename' && b.action !== 'delete') return res.status(400).json({ msg: '未知操作' });
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.query('SELECT id,category FROM blog_posts FOR UPDATE');
    let changed = 0;
    for (const r of rows) {
      const tags = blogSplitTags(r.category);
      if (!tags.includes(from)) continue;
      const next = [...new Set(tags.map(t => t === from ? to : t).filter(Boolean))];
      await conn.query('UPDATE blog_posts SET category=? WHERE id=?',
        [next.join(', ').slice(0, 120) || '未分类', r.id]);
      changed++;
    }
    /* 改名保持原位置/热门状态（合并去重）；删除从顺序与非热门名单移除，
       替换标签若为现有标签保持其自身位置/热门状态，若为新标签默认非热门 */
    const existBefore = new Set(rows.flatMap(r => blogSplitTags(r.category)));
    const [[ordRow]] = await conn.query('SELECT v FROM blog_settings WHERE id=2 FOR UPDATE');
    let ord = [];
    try { ord = ordRow && ordRow.v ? JSON.parse(ordRow.v) : []; } catch (e) { ord = []; }
    if (Array.isArray(ord) && ord.length)
      await blogSaveTagOrder(b.action === 'rename'
        ? ord.map(t => t === from ? to : t).filter(Boolean)
        : ord.filter(t => t !== from), conn);
    const [[hotRow]] = await conn.query('SELECT v FROM blog_settings WHERE id=3 FOR UPDATE');
    let nonHot = [];
    try { nonHot = hotRow && hotRow.v ? JSON.parse(hotRow.v) : []; } catch (e) { nonHot = []; }
    if (!Array.isArray(nonHot)) nonHot = [];
    if (b.action === 'rename') nonHot = nonHot.map(t => t === from ? to : t).filter(Boolean);
    else {
      nonHot = nonHot.filter(t => t !== from);
      if (to && to !== '未分类' && !existBefore.has(to)) nonHot.push(to);
    }
    await blogSaveTagNonHot(nonHot, conn);
    await conn.commit();
    res.json({ ok: 1, changed, tags: await blogTagCounts() });
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
}));
/* ---- Blog 媒体管理：仅管理员/系统设置权限；只管理原图，thumb 随原图删 ---- */
router.get('/dns/blog/images', auth, wrap(async (req, res) => {
  const _u = await me(req);
  if (!await isAdmin(req) && !(_u && _u.perm_system)) return res.status(403).json({ msg: '无系统设置权限' });
  await ensure();
  const refMap = await blogImageRefMap();
  const items = [];
  const months = new Set();
  await loadImageIndex();
  for (const [key, info] of allImages()) {
    if (key.startsWith('thumb/') || !BLOG_MEDIA_EXT.test(key)) continue;
    const ym = /^\d{4}-\d{2}\//.test(key) ? key.slice(0, 7) : '';
    const thumbName = blogThumbName(path.basename(key));
    const hasThumb = imageExists('thumb/' + thumbName);
    const refs = refMap.get(key) || { posts: [], avatar: false, icon: false };
    const mtype = BLOG_VIDEO_EXT.test(key) ? 'video' : (BLOG_ATTACH_EXT.test(key) ? 'file' : 'image');
    items.push({ key, name: path.basename(key), ym, size: info.size || 0, type: mtype,
      mtime: info.uploaded || 0,
      url: '/upload/' + key.split('/').map(encodeURIComponent).join('/'),
      thumb: mtype === 'image' && hasThumb ? '/upload/thumb/' + thumbName : '/upload/' + key.split('/').map(encodeURIComponent).join('/'),
      used: refs.posts.length > 0 || refs.avatar || refs.icon, posts: refs.posts, avatar: refs.avatar, icon: refs.icon });
    if (ym) months.add(ym);
  }
  const qYm = String(req.query.ym || '');
  const qUsed = String(req.query.used || '');
  const qType = String(req.query.type || '');
  const totalSize = items.reduce((a, it) => a + (it.size || 0), 0);
  const list = items
    .filter(it => (!qYm || it.ym === qYm) && (!qType || it.type === qType) && (!qUsed || (qUsed === 'used' ? it.used : !it.used)))
    .sort((a, b) => (b.mtime - a.mtime) || (a.key < b.key ? -1 : 1));
  if (req.query.page !== undefined) {
    const pageSize = 50;
    const pages = Math.max(1, Math.ceil(list.length / pageSize));
    const page = Math.min(pages, Math.max(1, parseInt(req.query.page, 10) || 1));
    return res.json({ ok: 1, months: [...months].sort().reverse(), total: items.length, totalSize, filteredSize: list.reduce((a, it) => a + (it.size || 0), 0),
      filtered: list.length, page, pages, pageSize,
      items: list.slice((page - 1) * pageSize, page * pageSize) });
  }
  res.json({ ok: 1, months: [...months].sort().reverse(), total: items.length, totalSize, filteredSize: list.reduce((a, it) => a + (it.size || 0), 0), items: list });
}));
router.post('/dns/blog/images/delete', auth, wrap(async (req, res) => {
  const _u = await me(req);
  if (!await isAdmin(req) && !(_u && _u.perm_system)) return res.status(403).json({ msg: '无系统设置权限' });
  const body = req.body || {};
  const keys = Array.isArray(body.keys) ? [...new Set(body.keys.map(x => String(x)))] : [];
  const force = !!body.force;
  if (!keys.length) return res.status(400).json({ msg: '请选择要删除的媒体' });
  if (keys.length > 200) return res.status(400).json({ msg: '一次最多删除 200 个' });
  const refMap = await blogImageRefMap();
  const deleted = [], failed = [], used = [];
  for (const key of keys) {
    if (key.startsWith('thumb/') || !blogImageAbsPath(key)) { failed.push({ key, msg: '路径不合法' }); continue; }
    const refs = refMap.get(key) || { posts: [], avatar: false, icon: false };
    if ((refs.posts.length > 0 || refs.avatar || refs.icon) && !force) { used.push({ key, posts: refs.posts, avatar: refs.avatar, icon: refs.icon }); continue; }
    try {
      const gone = await blogDeleteImageKey(key);
      if (gone.length) deleted.push(key);
      else failed.push({ key, msg: '文件不存在或删除失败' });
    } catch (e) { failed.push({ key, msg: e.message }); }
  }
  res.json({ ok: 1, deleted, failed, used });
}));

router.get('/dns/blog/:id', auth, wrap(async (req, res) => {
  const [[p]] = await pool.query('SELECT * FROM blog_posts WHERE id=?', [req.params.id]);
  if (!p) return res.status(404).json({ msg: '文章不存在' });
  res.json({ post: { ...p, can_edit: await canEditBlog(req, p) }, categories: await blogAllTags() });
}));
router.post('/dns/blog', auth, wrap(async (req, res) => {
  const b = req.body || {}; const u = await me(req);
  if (!String(b.title || '').trim()) return res.status(400).json({ msg: '标题必填' });
  const content = blogIsHtml(b.content) ? blogClean(b.content) : (b.content || '');
  await blogMarkNewTagsNonHot(blogNormalizeCategory(b.category));
  const [r] = await pool.query(
    'INSERT INTO blog_posts(title,category,content,status,author_id,public_visible,pinned,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
    [b.title, blogNormalizeCategory(b.category), content, b.status === 'published' ? 'published' : 'draft',
     u ? u.id : 0, b.public_visible ? 1 : 0, b.pinned ? 1 : 0, now(), now()]);
  res.json({ ok: 1, id: r.insertId });
}));
router.put('/dns/blog/:id', auth, wrap(async (req, res) => {
  const [[post]] = await pool.query('SELECT * FROM blog_posts WHERE id=?', [req.params.id]);
  if (!post) return res.status(404).json({ msg: '文章不存在' });
  if (!await canEditBlog(req, post)) return res.status(403).json({ msg: '只能编辑自己的文章' });
  const b = req.body || {};
  if (!String(b.title || '').trim()) return res.status(400).json({ msg: '标题必填' });
  const content = blogIsHtml(b.content) ? blogClean(b.content) : (b.content || '');
  const oldContent = post.content || '';
  await blogMarkNewTagsNonHot(blogNormalizeCategory(b.category));
  await pool.query('UPDATE blog_posts SET title=?,category=?,content=?,status=?,public_visible=?,pinned=COALESCE(?,pinned),updated_at=? WHERE id=?',
    [b.title, blogNormalizeCategory(b.category), content, b.status === 'published' ? 'published' : 'draft',
     b.public_visible ? 1 : 0, b.pinned === undefined ? null : (b.pinned ? 1 : 0), now(), req.params.id]);
  /* 编辑同步删图：旧正文有、新正文无的图片，无其他引用时删原图+缩略图 */
  const oldKeys = await blogLocalImageKeys(oldContent);
  const newKeys = await blogLocalImageKeys(content);
  const removed = new Set([...oldKeys].filter(k => !newKeys.has(k)));
  await blogCleanupImages(removed, Number(req.params.id));
  res.json({ ok: 1 });
}));
router.put('/dns/blog/:id/pin', auth, wrap(async (req, res) => {
  await ensure();
  const [[post]] = await pool.query('SELECT * FROM blog_posts WHERE id=?', [req.params.id]);
  if (!post) return res.status(404).json({ msg: '文章不存在' });
  const _u = await me(req);
  if (!await isAdmin(req) && !(_u && _u.perm_pin)) return res.status(403).json({ msg: '无置顶权限' });
  const pinned = (req.body || {}).pinned ? 1 : 0;
  const [r] = await pool.query('UPDATE blog_posts SET pinned=? WHERE id=?', [pinned, req.params.id]);
  if (!r.affectedRows) return res.status(404).json({ msg: '文章不存在' });
  res.json({ ok: 1, pinned });
}));
router.delete('/dns/blog/:id', auth, wrap(async (req, res) => {
  const [[p]] = await pool.query('SELECT * FROM blog_posts WHERE id=?', [req.params.id]);
  if (!p) return res.status(404).json({ msg: '文章不存在' });
  if (!await canEditBlog(req, p)) return res.status(403).json({ msg: '只能删除自己的文章' });
  await pool.query('DELETE FROM blog_posts WHERE id=?', [req.params.id]);
  /* 删文章同步删图：正文引用的本地图片，无其他文章/头像引用时删原图+缩略图 */
  const delKeys = await blogLocalImageKeys(p.content || '');
  await blogCleanupImages(delKeys, Number(req.params.id));
  res.json({ ok: 1 });
}));


/* ================= Cloudflare 入口：请求适配、登录、图片直出 ================= */
class BlogResponse {
  constructor() {
    this.statusCode = 200;
    this.headers = new Headers();
    this.body = '';
    this.headersSent = false;
  }
  set(name, value) { this.headers.set(name, value); return this; }
  append(name, value) { this.headers.append(name, value); return this; }
  type(t) {
    const map = {
      html: 'text/html; charset=utf-8',
      text: 'text/plain; charset=utf-8',
      json: 'application/json; charset=utf-8',
    };
    this.headers.set('Content-Type', map[t] || t);
    return this;
  }
  status(code) { this.statusCode = code; return this; }
  send(body) {
    this.body = body == null ? '' : body;
    if (!this.headers.has('Content-Type')) this.type('html');
    this.headersSent = true;
    return this;
  }
  json(obj) {
    this.type('json');
    this.body = JSON.stringify(obj);
    this.headersSent = true;
    return this;
  }
  end(body) {
    if (body !== undefined) this.body = body;
    this.headersSent = true;
    return this;
  }
  toResponse(method) {
    return new Response(method === 'HEAD' ? null : this.body, {
      status: this.statusCode,
      headers: this.headers,
    });
  }
}

async function parseRequest(request) {
  const url = new URL(request.url);
  const headers = {};
  request.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
  const query = {};
  url.searchParams.forEach((v, k) => { query[k] = v; });
  const req = {
    method: request.method,
    url: url.pathname + url.search,
    path: url.pathname,
    query,
    params: {},
    headers,
    body: {},
    protocol: url.protocol.replace(':', ''),
    ip: headers['cf-connecting-ip'] || '',
    get(name) { return headers[String(name || '').toLowerCase()] || ''; },
  };
  if (!['GET', 'HEAD'].includes(request.method)) {
    const type = String(headers['content-type'] || '').toLowerCase();
    try {
      if (type.includes('application/json')) {
        req.body = await request.json().catch(() => ({}));
      } else if (type.includes('multipart/form-data')) {
        const form = await request.formData();
        for (const [k, v] of form.entries()) {
          if (v && typeof v === 'object' && typeof v.arrayBuffer === 'function') {
            const file = {
              fieldname: k,
              originalname: v.name || '',
              mimetype: v.type || '',
              size: v.size || 0,
              buffer: await v.arrayBuffer(),
            };
            if (k === 'thumb') req.thumbFile = file;
            else if (k === 'file') {
              const _isImg = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(file.mimetype);
              const _isVid = ['video/mp4', 'video/webm', 'video/quicktime'].includes(file.mimetype);
              const _isAtt = /\.(zip|rar|7z|pdf|doc|docx|xls|xlsx|ppt|pptx|txt|md)$/i.test(file.originalname || '');
              const _lim = _isImg ? 10 * 1024 * 1024 : _isVid ? 200 * 1024 * 1024 : 50 * 1024 * 1024;
              if ((_isImg || _isVid || _isAtt) && file.size > _lim) {
                const e = new Error('文件过大');
                e.code = 'LIMIT_FILE_SIZE';
                req.uploadError = e;
              } else if (_isImg || _isVid || _isAtt) {
                req.file = file;
              }
            }
          } else {
            req.body[k] = String(v);
          }
        }
      } else if (type.includes('application/x-www-form-urlencoded')) {
        const form = await request.formData();
        for (const [k, v] of form.entries()) req.body[k] = String(v);
      } else {
        const text = await request.text();
        if (text) {
          try { req.body = JSON.parse(text); }
          catch { req.body = { text }; }
        }
      }
    } catch (e) {
      req.body = {};
    }
  }
  return req;
}

function publicUser(u) {
  if (!u) return null;
  return {
    id: Number(u.id), uid: u.uid, username: u.username,
    real_name: u.real_name || '', group: u.grp, grp: u.grp,
    status: u.status, mail: u.mail || '',
    isAdmin: u.grp === '管理员' || u.username === 'admin',
    perms: { system: !!u.perm_system, pin: !!u.perm_pin, tag: !!u.perm_tag },
    perm_system: u.perm_system, perm_pin: u.perm_pin, perm_tag: u.perm_tag,
    must_change_password: u.must_change_password ? 1 : 0,
  };
}

function sessionCookie(req, token, maxAge) {
  return BLOG_VIEWER_COOKIE + '=' + encodeURIComponent(token) +
    '; Path=/; Max-Age=' + maxAge + '; HttpOnly; SameSite=Lax' +
    (req.protocol === 'https' ? '; Secure' : '');
}

async function createSession(req, res, userId, maxAge = 7 * 86400) {
  const token = crypto.randomBytes(32).toString('base64url');
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  await pool.query('DELETE FROM blog_viewer_sessions WHERE expires_at<=?', [now()]);
  await pool.query(
    'INSERT INTO blog_viewer_sessions(token_hash,user_id,created_at,expires_at) VALUES(?,?,?,?)',
    [hash, userId, now(), now() + maxAge]);
  res.append('Set-Cookie', sessionCookie(req, token, maxAge));
  return token;
}

async function handleAuth(req, res) {
  const path = req.path;
  if (path === '/api/auth/login' && req.method === 'POST') {
    const username = String((req.body || {}).username || '').trim();
    const password = String((req.body || {}).password || '');
    if (!username || !password) return res.status(400).json({ msg: '请输入账号和密码' });
    const [[u]] = await pool.query('SELECT * FROM users WHERE username=?', [username]);
    let ok = false;
    if (u && u.status === '启用') {
      try { ok = await bcryptBlog.compare(password, u.password); } catch { ok = false; }
    }
    if (!ok) return res.status(401).json({ msg: '账号或密码错误' });
    await createSession(req, res, u.id);
    return res.json({ ok: 1, user: publicUser(u) });
  }
  if (path === '/api/auth/me' && req.method === 'GET') {
    const u = await sessionUser(req);
    if (!u) return res.status(401).json({ msg: '未登录或登录已过期' });
    return res.json(publicUser(u));
  }
  if (path === '/api/auth/logout' && req.method === 'POST') {
    const token = blogCookieValue(req, BLOG_VIEWER_COOKIE);
    if (token) {
      const hash = crypto.createHash('sha256').update(token).digest('hex');
      await pool.query('DELETE FROM blog_viewer_sessions WHERE token_hash=?', [hash]).catch(() => {});
    }
    res.append('Set-Cookie', sessionCookie(req, '', 0));
    return res.json({ ok: 1 });
  }
  if (path === '/api/auth/changepwd' && req.method === 'POST') {
    const u = await sessionUser(req);
    if (!u) return res.status(401).json({ msg: '未登录或登录已过期' });
    const oldPwd = String((req.body || {}).oldPwd || '');
    const newPwd = String((req.body || {}).newPwd || '');
    if (newPwd.length < 6) return res.status(400).json({ msg: '新密码至少 6 位' });
    let ok = false;
    try { ok = await bcryptBlog.compare(oldPwd, u.password); } catch { ok = false; }
    if (!ok) return res.status(400).json({ msg: '当前密码不正确' });
    const hash = await bcryptBlog.hash(newPwd, 10);
    await pool.query('UPDATE users SET password=?,must_change_password=0 WHERE id=?', [hash, u.id]);
    const token = blogCookieValue(req, BLOG_VIEWER_COOKIE);
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    await pool.query('DELETE FROM blog_viewer_sessions WHERE user_id=? AND token_hash<>?',
      [u.id, tokenHash]).catch(() => {});
    return res.json({ ok: 1 });
  }
  if (path === '/api/auth/sso-code' && req.method === 'POST') {
    const u = await sessionUser(req);
    if (!u) return res.status(401).json({ msg: '未登录或登录已过期' });
    const code = crypto.randomBytes(32).toString('base64url');
    const hash = crypto.createHash('sha256').update(code).digest('hex');
    await pool.query(
      'INSERT INTO blog_viewer_sessions(token_hash,user_id,created_at,expires_at) VALUES(?,?,?,?)',
      [hash, u.id, now(), now() + 43200]);
    return res.json({ ok: 1, code });
  }
  return res.status(404).json({ msg: 'Not Found' });
}

async function handleBlogImagesPage(req, res) {
  const viewer = await blogViewer(req); const all = await blogVisiblePosts(req); const cfg = await blogCfg();
  const main = `<section class="article"><div class="art-head page-head tag-page-head">
<h1 class="page-title">媒体管理</h1><span class="pian-cnt" id="imgCount"></span></div>
<style>
.img-tools{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin:8px 0 16px}
.img-tools select{border:1px solid #d7dce3;border-radius:8px;padding:7px 10px;font-family:inherit;background:transparent;color:inherit}
.img-tools button{border:none;background:#2563eb;color:#fff;border-radius:999px;padding:7px 16px;cursor:pointer;font-family:inherit}
.img-tools button:disabled{opacity:.55}.img-grid{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:10px}
.img-card{position:relative;border:1px solid #ece7dd;border-radius:12px;overflow:hidden;background:#fff}
.img-card img,.img-card video{width:100%;aspect-ratio:4/3;object-fit:cover;display:block;cursor:pointer;background:#111}
.img-file{width:100%;aspect-ratio:4/3;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;cursor:pointer;background:#faf8f3;color:inherit;text-decoration:none;padding:12px;box-sizing:border-box;text-align:center}
.img-file b{font-size:15px;color:#fff;background:#2563eb;border-radius:8px;padding:8px 12px}
.img-file span{font-size:12px;word-break:break-all;color:#888}
html.dark .img-file{background:#20242e}
.img-kind{position:absolute;left:6px;bottom:6px;color:#fff;font-size:11px;padding:2px 8px;border-radius:999px;background:rgba(0,0,0,.55);pointer-events:none}
.img-modal{position:fixed;inset:0;background:rgba(0,0,0,.72);display:none;align-items:center;justify-content:center;z-index:9999;padding:20px}
.img-modal.open{display:flex}.img-modal video{max-width:min(920px,94vw);max-height:86vh;border-radius:12px;background:#000}
.img-modal-close{position:absolute;top:14px;right:16px;width:40px;height:40px;border:0;border-radius:50%;background:rgba(255,255,255,.14);color:#fff;font-size:19px;cursor:pointer;z-index:2}
.img-badge{position:absolute;top:6px;right:6px;color:#fff;font-size:11px;padding:2px 8px;border-radius:999px}.img-badge.used{background:rgba(22,163,74,.38)}.img-badge.unused{background:rgba(220,38,38,.42)}
.img-check{position:absolute;top:6px;left:6px;width:18px;height:18px}
.img-del{position:absolute;right:6px;bottom:6px;border:none;background:rgba(220,38,38,.9);color:#fff;border-radius:6px;padding:3px 10px;cursor:pointer}
.img-pager{display:flex;gap:8px;flex-wrap:wrap;align-items:center;justify-content:center;margin:18px 0 6px}
.img-pager button{border:1px solid #d7dce3;background:transparent;color:inherit;border-radius:999px;padding:6px 14px;cursor:pointer;font-family:inherit}
.img-pager button:disabled{opacity:.45;cursor:default}
.img-pager button.cur{background:#2563eb;border-color:#2563eb;color:#fff}
.img-pager span{color:#888;font-size:13px}
html.dark .img-card{background:#20242e;border-color:#333945}
@media(max-width:900px){.img-grid{grid-template-columns:repeat(3,minmax(0,1fr))}}
@media(max-width:560px){.img-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
</style>
<div class="img-tools"><select id="imgType"><option value="">全部类型</option><option value="image">图片</option><option value="video">视频</option><option value="file">附件</option></select><select id="imgYm"><option value="">全部年月</option></select>
<select id="imgUsed"><option value="">全部状态</option><option value="used">使用中</option><option value="unused">未使用</option></select>
<button type="button" id="imgSelectUnused">全选未使用</button>
<button type="button" id="imgDeleteSelected">删除所选</button><span id="imgMsg"></span></div>
<div class="img-grid" id="imgGrid"><div style="color:#999">加载中…</div></div>
<div class="img-modal" id="imgModal"><button type="button" class="img-modal-close" id="imgModalClose" title="关闭" aria-label="关闭">✕</button><video id="imgModalVideo" controls playsinline preload="metadata"></video></div>
<div class="img-pager" id="imgPager"></div>
<script>
(function(){
 var grid=document.getElementById('imgGrid'),ym=document.getElementById('imgYm'),type=document.getElementById('imgType'),
  used=document.getElementById('imgUsed'),msg=document.getElementById('imgMsg'),pager=document.getElementById('imgPager'),items=[],curPage=1,totalPages=1;
 function esc(s){return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/"/g,'&quot;')}
 function load(){
  grid.innerHTML='<div style="color:#999">加载中…</div>';
  fetch('/api/dns/blog/images?ym='+encodeURIComponent(ym.value)+'&used='+encodeURIComponent(used.value)+'&type='+encodeURIComponent(type.value)+'&page='+curPage,{credentials:'same-origin'}).then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.msg||r.status);return j})})
   .then(function(j){
    items=j.items||[];curPage=j.page||1;totalPages=j.pages||1;renderPager();
    var fmt=function(n){n=+n||0;if(n>=1073741824)return (n/1073741824).toFixed(1).replace(/\.0$/,'')+'G';if(n>=1048576)return Math.round(n/1048576)+'M';if(n>=1024)return Math.round(n/1024)+'K';return n+'B'};
    var capEl=document.getElementById('imgCount'),ratio=(j.totalSize||0)/10737418240;
    capEl.textContent='共 '+j.total+' 个 · '+fmt(j.totalSize)+'/10G'+((j.filtered!=null&&j.filtered!==j.total)?' · 筛选 '+j.filtered+' 个 · '+fmt(j.filteredSize):'');
    capEl.style.color=ratio>=0.9?'#dc2626':(ratio>=0.8?'#d97706':'');
    capEl.style.fontWeight=ratio>=0.8?'700':'';
    var cur=ym.value;
    ym.innerHTML='<option value="">全部年月</option>'+(j.months||[]).map(function(m){return '<option'+(m===cur?' selected':'')+'>'+esc(m)+'</option>'}).join('');
    grid.innerHTML=items.map(function(it){
     return '<div class="img-card">'+(it.used?'':'<input type="checkbox" class="img-check" value="'+esc(it.key)+'">')+
      '<span class="img-badge '+(it.used?'used':'unused')+'">'+(it.used?'使用中':'未使用')+'</span>'+
      (it.type==='video'
        ? '<video src="'+esc(it.url)+'" data-url="'+esc(it.url)+'" title="'+esc(it.key)+'" preload="metadata" muted playsinline></video><span class="img-kind">视频</span>'
        : (it.type==='file'
          ? '<a class="img-file" href="'+esc(it.url)+'" download title="'+esc(it.key)+'"><b>'+esc((it.name.match(/\\.([a-z0-9]+)$/i)||[,'FILE'])[1].toUpperCase())+'</b><span>'+esc(it.name)+'<br>'+fmt(it.size)+'</span></a><span class="img-kind">附件</span>'
          : '<img src="'+esc(it.thumb)+'" data-url="'+esc(it.url)+'" title="'+esc(it.key)+'" loading="lazy">'))+
      (it.used?'':'<button type="button" class="img-del" data-key="'+esc(it.key)+'">删除</button>')+'</div>';
    }).join('')||'<div style="color:#999">暂无媒体</div>';
   }).catch(function(e){grid.innerHTML='<div style="color:#dc2626">加载失败：'+esc(e.message)+'（需管理员或系统设置权限）</div>'});
 }
 function del(keys,force){return fetch('/api/dns/blog/images/delete',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({keys:keys,force:!!force})}).then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.msg||r.status);return j})})}
 function renderPager(){
  if(totalPages<=1){pager.innerHTML='';return}
  var nums=[];
  for(var i=1;i<=totalPages;i++){if(i===1||i===totalPages||Math.abs(i-curPage)<=2)nums.push(i);else if(nums[nums.length-1]!=='…')nums.push('…')}
  pager.innerHTML='<button type="button" data-pg="prev"'+(curPage<=1?' disabled':'')+'>上一页</button>'+
   nums.map(function(n){return n==='…'?'<span>…</span>':'<button type="button" data-pg="'+n+'"'+(n===curPage?' class="cur"':'')+'>'+n+'</button>'}).join('')+
   '<button type="button" data-pg="next"'+(curPage>=totalPages?' disabled':'')+'>下一页</button>'+
   '<span>第 '+curPage+' / '+totalPages+' 页</span>';
 }
 pager.addEventListener('click',function(e){
  var btn=e.target.closest('button[data-pg]');if(!btn||btn.disabled)return;
  var v=btn.getAttribute('data-pg');
  curPage=v==='prev'?curPage-1:(v==='next'?curPage+1:parseInt(v,10)||1);
  load();window.scrollTo({top:0,behavior:'smooth'});
 });
 ym.addEventListener('change',function(){curPage=1;load()});
 type.addEventListener('change',function(){curPage=1;load()});
 used.addEventListener('change',function(){curPage=1;load()});
 document.getElementById('imgSelectUnused').addEventListener('click',function(){
  grid.querySelectorAll('.img-check').forEach(function(c){c.checked=true});
 });
 document.getElementById('imgDeleteSelected').addEventListener('click',function(){
  var keys=[].map.call(grid.querySelectorAll('.img-check:checked'),function(c){return c.value});
  if(!keys.length){msg.textContent='请先选择未使用媒体';return}
  if(!confirm('删除所选 '+keys.length+' 个媒体？'))return;
  del(keys,false).then(function(j){msg.textContent='已删除 '+(j.deleted||[]).length+' 个';load()})
   .catch(function(e){msg.textContent='删除失败：'+e.message});
 });
 var modal=document.getElementById('imgModal'),modalVideo=document.getElementById('imgModalVideo');
 function closeModalVid(){modalVideo.pause();modalVideo.removeAttribute('src');modalVideo.load();modal.classList.remove('open')}
 document.getElementById('imgModalClose').addEventListener('click',closeModalVid);
 modal.addEventListener('click',function(e){if(e.target===modal)closeModalVid()});
 document.addEventListener('keydown',function(e){if(e.key==='Escape'&&modal.classList.contains('open'))closeModalVid()});
 grid.addEventListener('click',function(e){
  var vid=e.target.closest('video[data-url]');
  if(vid){modalVideo.src=vid.getAttribute('data-url');modal.classList.add('open');modalVideo.play().catch(function(){});return}
  var btn=e.target.closest('.img-del');
  if(btn&&confirm('删除这个媒体？')){
   del([btn.getAttribute('data-key')],false).then(load)
    .catch(function(err){msg.textContent='删除失败：'+err.message});
  }
 });
 load();
})();
</script></section>`;
  blogPage(req, res, all, 'images', '媒体管理', main, { viewer }, cfg);
}

async function serveBlogImage(req, res) {
  let rel;
  const prefix = req.path.startsWith('/upload/blog/') ? '/upload/blog/' : '/upload/';
  try { rel = decodeURIComponent(req.path.slice(prefix.length)); }
  catch { return res.status(404).type('text').send('Not Found'); }
  if (!blogImageAbsPath(rel)) return res.status(404).type('text').send('Not Found');
  const idx = await blogImageAccessIndex();
  const key = await blogImageKeyFromUrl('/upload/' + rel, idx.stemIndex);
  if (!key) return res.status(404).type('text').send('Not Found');
  const entry = idx.map.get(key);
  const isPublic = !!(entry && entry.public);
  if (!isPublic) {
    const viewer = await blogImageViewer(req);
    if (!(viewer && (viewer.isAdmin || viewer.permSystem ||
        (entry && entry.owners.has(Number(viewer.id)))))) {
      res.set('Cache-Control', 'private, no-store');
      res.set('Vary', 'Cookie');
      return res.status(404).type('text').send('Not Found');
    }
  }
  const obj = await getImageObject(rel);
  if (!obj) return res.status(404).type('text').send('Not Found');
  const type = (obj.httpMetadata && obj.httpMetadata.contentType) ||
    ({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
       mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', ...BLOG_ATTACH_MIME }
      [rel.split('.').pop().toLowerCase()] || 'application/octet-stream');
  if (BLOG_ATTACH_EXT.test(rel))
    res.set('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(rel.split('/').pop()));
  res.set('Content-Type', type);
  if (obj.httpEtag) res.set('ETag', obj.httpEtag);
  if (isPublic) res.set('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
  else {
    res.set('Cache-Control', 'private, no-store');
    res.set('Vary', 'Cookie');
  }
  res.body = obj.body;
  res.headersSent = true;
  return res;
}

export async function handleBlogRequest(request, env, ctx) {
  setRuntime(env, ctx);
  const req = await parseRequest(request);
  const res = new BlogResponse();
  try {
    await ensure();
    await loadImageIndex();
    const p = req.path;
    if (p === '/favicon.ico') {
      res.status(302).set('Location', '/blog-icon.png').end('');
    } else if (p.startsWith('/upload/') && ['GET', 'HEAD'].includes(req.method)) {
      await serveBlogImage(req, res);
    } else if (p.startsWith('/api/auth/')) {
      await handleAuth(req, res);
    } else if (req.method === 'GET' && (p === '/' || p === '/blog' || p === '/blog/')) {
      await handlePublicBlogList(req, res);
    } else if (req.method === 'GET' && p === '/archives') {
      await handlePublicBlogArchives(req, res);
    } else if (req.method === 'GET' && p === '/tags') {
      await handlePublicBlogTags(req, res);
    } else if (req.method === 'GET' && p.startsWith('/tags/')) {
      req.params.tag = decodeURIComponent(p.slice('/tags/'.length));
      await handlePublicBlogTag(req, res);
    } else if (req.method === 'GET' && p === '/users') {
      await handlePublicBlogUsers(req, res);
    } else if (req.method === 'GET' && p === '/images') {
      await handleBlogImagesPage(req, res);
    } else if (req.method === 'GET' && p === '/rss.xml') {
      await handlePublicBlogRss(req, res);
    } else if (req.method === 'GET' && p === '/sitemap.xml') {
      await handlePublicBlogSitemap(req, res);
    } else if (req.method === 'GET' && p === '/robots.txt') {
      await handlePublicBlogRobots(req, res);
    } else if (req.method === 'GET' && p === '/blog-auth-check') {
      await handleBlogAuthCheck(req, res);
    } else if (req.method === 'GET' && /^\/\d+\.html$/.test(p)) {
      req.params.id = p.slice(1, -5);
      await handlePublicBlog(req, res);
    } else if (req.method === 'GET' && /^\/\d+$/.test(p)) {
      res.status(301).set('Location', p + '.html').end('');
    } else {
      let routePath = p;
      if (routePath.startsWith('/api/dns/')) routePath = routePath.slice(4);
      else if (routePath.startsWith('/api/blog/')) routePath = routePath.slice(4);
      const route = routes.find(r => r.method === req.method && r.re.test(routePath));
      if (!route) {
        if (p.startsWith('/api/')) res.status(404).json({ msg: 'Not Found' });
        else blogNotFound(req, res, await blogCfg(), await blogViewer(req));
      } else {
        const m = routePath.match(route.re);
        route.names.forEach((name, i) => { req.params[name] = decodeURIComponent(m[i + 1]); });
        let index = -1;
        const next = async () => {
          index += 1;
          const handler = route.handlers[index];
          if (handler) await handler(req, res, next);
        };
        await next();
        if (!res.headersSent) res.json({ ok: 1 });
      }
    }
  } catch (e) {
    console.error(e);
    if (!res.headersSent) {
      if (req.path.startsWith('/api/')) res.status(e.status || 500).json({ msg: e.message || '服务器错误' });
      else res.status(500).type('text').send('服务器错误：' + (e.message || e));
    }
  }
  return res.toResponse(req.method);
}
