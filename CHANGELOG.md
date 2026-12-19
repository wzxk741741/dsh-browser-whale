# 更新记录

## 1.0.2

**新增：验证码 / 小图的通用预处理**

- `browser_see` 新增 `enhance`：`none` / `color` / `otsu` / `denoise` / `auto`。
  与站点无关——按性质处理（彩度、自动阈值、中值去噪），不是给某个站写死的规则。
- `auto` 把「原图 / color / denoise+otsu」竖排拼成一张，让模型一次看全自己挑。
- 新增 `browser_see op=captcha`：自动打分找到页面上的图片验证码并增强；
  命中 reCAPTCHA / hCaptcha / Turnstile / 极验 / 阿里、腾讯滑块时返回 `CAPTCHA_NEEDS_HUMAN`，
  明确告知需要人工，不硬猜。
- 新模块 `lib/png.mjs`（零依赖 PNG 编解码）与 `lib/enhance.mjs`（像素变换）。

**修复**

- 元素截图在**浏览器缩放 ≠ 100%** 时截歪：CDP `clip` 用的是位图像素，之前按 CSS 像素传了。
  现在按页面真实 `devicePixelRatio` 换算（含 HiDPI）。
- `browser_see` 任何 CDP 截图失败都自动降级为整窗截图，不再把错误直接抛给调用方。
- `/state` 里的 `ext.version` 之前是配对时缓存的旧值，重载扩展后不刷新；现在会主动 `hello` 校正。

## 1.0.1

- 截图前自动恢复最小化窗口（截完还原）：修复最小化时 `Page.captureScreenshot` 无限挂、白等 30–60 秒。
- 截图超时 60s → 15s（扩展侧 12s）；扩展每条命令硬超时 20s，超时对该 tab best-effort detach。
- 扩展 `handleBatch` 改为并发执行（同 tab 的 CDP 顺序由 `serializeKey` 保证），一条卡死不再拖死其它命令。
- `browser_page op=snapshot` 支持 `cursor` 翻页 + 字符预算裁剪（`nextCursor`）。
- `browser_page op=batch`：一次最多 12 步，失败/页面跳转即停，末尾 `expect` 校验一次。
- `browser_page tab` 支持 `@` 菜单插入的 `whale-tab://<id>` 引用。
- 修复工具参数名 `type` 与 JSON Schema 关键字冲突（改为 `settingType`）导致整轮对话失败的问题；
  参数 schema 统一走 `normalizeSchema` / `compileParameters` 规范化。

## 1.0.0

- 首个可用版本：本地 bridge（HTTP 长轮询，零依赖）+ MV3 扩展 + 6 个工具
  （`browser_status` / `browser_tabs` / `browser_see` / `browser_page` / `browser_chrome` / `browser_cdp`）。
- 支持既有 Edge/Chrome 标签页：清单、截图（CDP 后台 / 整窗 PrintWindow）、页面读取与操作、
  任意 CDP 命令、内容设置 / 代理 / 扩展 / 历史 / 下载 / Cookie / 清数据。
- `@` 菜单可引用标签页；DSH 侧栏面板显示连接状态与标签列表。
