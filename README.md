# Cloudflare Blog

一个可直接 fork 部署的个人 Blog：Cloudflare Pages + Pages Functions + D1 + R2。
界面、Vditor 前台编辑器、标签/用户/站点设置、私密文章与私密图片、转发链接生成、
对外发布 API 均在前台完成，不需要单独后台。

## 功能

- 首页、归档、标签、搜索、日/夜模式、RSS、sitemap、robots
- 前台登录、写文章、编辑、草稿、私密、置顶、删除
- Markdown/Vditor 编辑，粘贴/拖拽上传图片，封面/隐藏/宽度设置
- 宽封面、手机三图、图片灯箱、目录、上下篇
- 标签管理（顺序、热门/非热门）、用户管理、站点设置、贴图管理
- admin 建号，作者只能管理自己的文章；系统设置/置顶/标签权限可单独开关
- 转发链接生成：粘贴链接提取正文、图片本地化、封面选择、标签建议
- 发布 API：外部 AI/脚本用 API Key 发文，图片自动下载到 R2

## Fork 部署

想让 AI 全自动安装，把 [docs/AI-INSTALL.md](docs/AI-INSTALL.md) 发给你的 AI 即可。
装完是空站：没有文章、没有图片、没有默认头像，只有一个管理员账号。

### 1. 创建 Cloudflare 资源

在 Cloudflare 控制台创建：

- D1 数据库，例如 `blog-db`
- R2 存储桶，例如 `blog-images`

图片不需要公开 R2 域名。Blog 通过 `/upload/...` 从 R2 读取，
这样私密文章的图片也能做权限校验。

### 2. 创建 Pages 项目

Fork 本仓库后，在 Cloudflare Pages 中连接自己的仓库：

- Production branch：`main`
- Build command：`npm run build`
- Build output directory：`public`

### 3. 配置绑定

在 Pages 项目的 Settings → Bindings 中添加，Production 和 Preview 都要加：

| 类型 | 变量名 | 资源 |
| --- | --- | --- |
| D1 database | `DB` | 你的 D1 数据库 |
| R2 bucket | `IMAGES` | 你的 R2 存储桶 |

同时在 Settings → Runtime 中启用 `nodejs_compat` compatibility flag。

### 4. 配置环境变量

在 Pages 项目的 Settings → Variables and Secrets 中添加：

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `ADMIN_USERNAME` | 否 | 首次管理员用户名，默认 `admin` |
| `ADMIN_PASSWORD` | 建议 | 首次管理员密码；不设置则为 `admin`，登录后建议修改 |
| `SITE_NAME` | 否 | 首次站点名 |
| `SITE_AUTHOR` | 否 | 首次作者名 |
| `SITE_BIO` | 否 | 首次简介 |
| `BLOG_API_AUTHOR` | 否 | 发布 API 默认作者，默认 `admin` |

Production 和 Preview 都要配置。部署后访问站点，用管理员账号登录。
如果没有设置 `ADMIN_PASSWORD`，建议登录后修改默认密码 `admin`。

数据库表会在首次访问时自动创建；也可以提前执行
`migrations/0001_init.sql`。管理员和默认站点设置只在空库时创建，
之后修改环境变量不会覆盖已有账号或站点设置。

### 5. 绑定域名

在 Pages 项目的 Custom domains 中添加自己的域名即可。站点设置里没有域名项，
canonical、RSS 和 sitemap 自动识别访问域名。

## 本地开发

```bash
npm install
npm run dev
```

本地 D1/R2 由 Wrangler 模拟。需要远程数据库时：

```bash
cp wrangler.toml.example wrangler.toml
# 修改 database_name / database_id / bucket_name
npm run db:remote
npm run deploy
```

`wrangler.toml` 已加入 `.gitignore`，不要把自己的资源 ID 提交到公开仓库。

## 发布 API

发布 API 作者由环境变量 `BLOG_API_AUTHOR` 或站点配置 `apiAuthor` 决定（默认 `admin`）。
管理员登录后调用 `POST /api/dns/blog-api-key` 生成 API Key，Key 只显示一次。

```bash
curl https://your-domain.example/api/blog/ping \
  -H 'X-API-Key: blog_...'

curl https://your-domain.example/api/blog/meta \
  -H 'X-API-Key: blog_...'

curl -X POST https://your-domain.example/api/blog/publish \
  -H 'X-API-Key: blog_...' \
  -H 'Content-Type: application/json' \
  -d '{"title":"标题","content":"Markdown 正文","tags":["技术分享"]}'
```

正文和封面中的远程图片会下载到 R2。接口带 SSRF 防护：只允许
http/https，拒绝凭据、localhost 和解析到内网地址的域名，并限制
重定向、大小、类型和频率。Cloudflare Workers 无法像 Node 服务一样
固定解析 IP 后连接，DNS rebinding 防护弱于自建 Node 版。

## 更新

Fork 默认不会自动跟随上游更新，两种方式任选：

- **自动同步（推荐）**：仓库带了 `.github/workflows/sync-upstream.yml`，
  每天自动把上游更新合并进你的 `main`，Pages 随即自动部署。
  Fork 后 Actions 默认禁用，需先到仓库 **Actions** 页手动启用一次。
- **手动同步**：到你 fork 的仓库主页点 **Sync fork → Update branch**，
  同步完成后 Pages 自动部署。

更新只动代码，文章、用户、设置在 D1，图片在 R2，都不受影响。
如果你改过代码且与上游冲突，自动同步会失败，需要手动处理冲突后再同步。

## 平台差异

- 域名绑定和 HTTPS 由 Cloudflare Pages 负责，站点设置里没有域名项。
- 编辑器上传图片时，浏览器会缩放至最大 1080px 并生成缩略图。
- 转发/发布 API 下载的图片在 Worker 中不做缩放和缩略图生成；
  缺少缩略图时列表回退原图。
- 登录会话、文章、标签、用户和设置存 D1；图片存 R2。

## 目录

- `functions/_blog.js`：Blog 界面、编辑器和业务逻辑
- `functions/_platform.js`：D1/R2/Auth/Router 平台适配
- `functions/[[path]].js`：Pages Functions 入口
- `scripts/build.mjs`：构建时复制 Vditor 静态资源
- `migrations/0001_init.sql`：D1 表结构

## License

MIT
