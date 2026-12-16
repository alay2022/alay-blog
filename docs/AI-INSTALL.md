---
name: cloudflare-blog-auto-install
description: 全自动把 alay2022/alay-blog 部署到用户自己的 Cloudflare Pages + D1 + R2，并绑定域名、验证空站可登录。用户说“帮我装这个 Blog / fork 部署 / 一键安装”时使用。
---

# Cloudflare Blog 全自动安装技能

仓库：https://github.com/alay2022/alay-blog

目标：AI 独立完成部署，用户只提供必要选择。装完是一个**空站**：
没有文章、没有图片、没有默认头像（只显示作者名首字）、只有一个管理员账号。
不要导入任何示例文章，不要生成示例图片。

## 开始前只问用户三件事

1. 域名（可以先用 `*.pages.dev`，之后再绑）
2. 站名和作者名（不给就用 `Blog记事本` / 管理员用户名）
3. 管理员密码（让用户通过安全方式提供，不要让用户把密码发在公开聊天里；
   用户不提供时用默认 `admin`，并明确提醒登录后立即修改）

除此之外不要让用户手动操作控制台。能用 API / Wrangler 做的全部自己做；
只有登录 Cloudflare、GitHub 授权这类必须本人完成的步骤才请用户点一下。

## 部署步骤

1. **Fork 仓库**到用户 GitHub 账号（或直接用原仓库连接 Pages 也可以，
   但 fork 后用户能自己改代码，优先 fork）。
2. **创建 D1 数据库**，例如 `blog-db`，记下 database_id。
3. **创建 R2 存储桶**，例如 `blog-images`。不需要公开 R2 域名，
   图片走站点 `/upload/...` 路径并做私密鉴权。
4. **创建 Pages 项目**并连接 fork 后的仓库：
   - Production branch：`main`
   - Build command：`npm run build`
   - Build output directory：`public`
5. **配置绑定**（Production 和 Preview 都要）：
   - D1 database，变量名 `DB`
   - R2 bucket，变量名 `IMAGES`
   - Compatibility flag：`nodejs_compat`
   - Compatibility date：`2025-04-01` 或更新
6. **环境变量：一个都不用建**，零变量全自动。首次访问自动建表、
   建管理员（账号 `admin`、密码 `admin`）和默认站点设置。
   只有用户明确给了管理员密码/站名/作者名时，才可选设置
   `ADMIN_PASSWORD`、`SITE_NAME`、`SITE_AUTHOR`、`SITE_BIO`
   （Production 和 Preview 都设）；没给就跳过，不要追问。
   不要设置 `SITE_URL`、`IMG_URL`，当前版本不需要。
7. **触发部署**并等到成功。数据库表和管理员账号在首次访问时自动创建，
   不需要手动跑 migration（也可以提前执行 `migrations/0001_init.sql`）。
8. **绑定域名**：在 Pages 项目 Custom domains 里添加用户域名，
   DNS 按 Cloudflare 提示自动或手动加 CNAME。站点设置里没有域名项，
   不要去后台填域名，canonical/RSS 会自动识别访问域名。

## 验证清单（全部通过才算装完）

- 首页 200，文章列表为空，显示 0 篇
- 用管理员账号登录成功（首次登录不强制改密码，但要提醒改默认密码）
- 左侧作者卡无头像图片、只显示首字，属正常
- 写一篇测试草稿、上传一张图片、保存后删除，确认 D1 和 R2 都通；
  删除后不要留下测试文章
- `/rss.xml`、`/sitemap.xml`、`/tags`、`/archives` 均 200
- 未登录访问私密文章和未引用图片返回 404

## 交付时告诉用户

- 站点地址和管理员用户名
- 密码是否还是默认 `admin`（是的话提醒立即改）
- 文章、图片、头像都是空的，需要自己发第一篇、在站点设置里传头像
- 代码在用户自己的 fork 仓库里，推送 `main` 分支会自动重新部署
- 发布 API 默认关闭（没生成 Key 就不能用），需要时管理员登录后
  调用 `POST /api/dns/blog-api-key` 生成

## 红线

- 不要把用户的密码、API Key、Cloudflare Token 写进仓库或聊天记录
- 不要把自己的 `wrangler.toml`（含资源 ID）提交到公开仓库
- 不要替用户生成发布 API Key
- 不要导入演示数据冒充“装好了”
