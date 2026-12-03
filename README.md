# 微光 · Glimmer

供日常自用的浏览器工具箱，包含 JSON 格式化与结构查看、分表定位、照片裁剪、SQL IN 条件生成和接口调试（类 Postman，支持导入 Bash / Windows CMD cURL）。

在线入口：https://lianliankan007.github.io/glimmer/

项目与 GitHub 仓库名称：`glimmer`；中文展示名称：微光。

工具也可以通过首页地址片段直接打开：`#json`、`#sharding`、`#photo`、`#sql`、`#api`。

## 使用方式

打开在线入口或本地 `index.html`，通过左侧标签切换工具。输入内容和照片在浏览器内处理，当前实现不将这些内容上传到服务器；SQL 工具只生成文本，不连接数据库或执行语句。

### 接口调试本地代理（解决 CORS 与内网 HTTP 接口）

纯静态页面在浏览器直接请求内网 HTTP 接口或未开放 CORS 的接口时，会触发浏览器安全拦截（`Failed to fetch` / 混合内容 / CORS）。在项目根目录运行零依赖的本地代理服务即可解决：

```shell
node local-server.cjs
```

启动后：
- 可直接打开本地地址 http://127.0.0.1:8765/#api ，或继续使用线上 GitHub Pages 地址；
- 页面会自动检测并连接本地代理（顶部显示绿色「本地代理」），支持转发内网 HTTP/HTTPS 接口并真实透传 `Cookie` / `Set-Cookie`。

## 发布方式

GitHub Pages 使用 `master` 分支的根目录作为发布源。在仓库的 **Settings → Pages** 中，选择 **Deploy from a branch**、`master` 和 **/ (root)**。

项目是纯静态页面，无需安装依赖或编译。根目录的 `.nojekyll` 用于跳过 Jekyll 处理，让 HTML、CSS 和 JavaScript 按原文件发布。推送到 `master` 后，GitHub 会自动重新部署；部署状态可在仓库的 **Actions** 或 **Settings → Pages** 中查看。

首页和工具页使用相对资源路径，新增工具时也应保持这一约定，以适配 `/glimmer/` 项目路径。

Pages 网站公开可访问。处理工具输入时不上传内容，不代表仓库和发布文件具有私有访问控制。

## 验证测试

安装 Node.js 后，在项目根目录执行：

```shell
node --test tests/sql-helper.test.cjs tests/api-tester.test.cjs
```
