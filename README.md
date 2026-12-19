# 小鲸浏览器（Whale Browser）

> 让 DSH 看见并驱动你**正在用的** Edge / Chrome —— 不用另开自动化浏览器，不用导出 Cookie，登录状态原样保留。

由两部分组成：

| 部分 | 是什么 | 装在哪 |
| --- | --- | --- |
| **DSH 插件**（本仓库根目录） | 宿主侧：本地 bridge + 6 个模型工具 + Web UI 面板 | DSH 插件系统 |
| **浏览器扩展**（`extension/`） | MV3 扩展：**哑管道**，把 `chrome.*` 与 CDP 原样转发给宿主 | Edge / Chrome |

扩展只是管道，所有判断、存储、格式化都在宿主。所以升级宿主不用重装扩展。

---

## 一分钟装好

### 1. 装插件

在 DSH 里安装本目录（`<path-to-dsh-browser-whale>`）作为本地插件，或在「插件」页里启用 `browser-whale` 这一行。

### 2. 装扩展

1. 打开 `edge://extensions`（Chrome 用 `chrome://extensions`）
2. 右下角开启 **开发人员模式**
3. 点 **加载解压缩的扩展**，选择：

   ```
   <path-to-dsh-browser-whale>\extension
   ```

扩展会自动连上本机 bridge 并记住连接；service worker 被回收后会自动重连，**不需要一直开着弹窗**。

连接向导（带复制路径按钮）：<http://127.0.0.1:43190/setup>

### 3. 确认

在 DSH 里让我调 `browser_status`，看到 `扩展：已连接` 就通了。

---

## 能做什么

### 在输入框里 `@` 一个标签页

在 DSH 输入框打 `@`，会多出一组「浏览器标签页」候选（当前开着的页面，带标题和站点）；
选中后会在草稿里插入一个引用 token `@[标题](whale-tab://123)`，随消息一起发给模型。

之后可以直接说「把这个页面的结果整理一下」——我用引用里的 `whale-tab://123` 定位标签，
不用猜是哪一页。打 `/` 还能找到「打开连接向导」。

> 输入框里没出现这组候选，说明客户端的 `inputTriggers` 服务不在（此时面板和其它功能照常，不影响使用）。

### 看见

| 能力 | 怎么用 |
| --- | --- |
| 所有窗口 / 标签页清单（标题、URL、激活、固定、静音、休眠、发声） | `browser_tabs op=list` |
| 对任意标签截图，返回本地 PNG 路径 | `browser_see`（我用 `read_image` 打开看） |
| 只拍一个元素（验证码 / 二维码 / 图标，CDP clip+scale 放大 3–6 倍） | `browser_see op=element selector=...` |
| 自动找页面上的图片验证码并做**通用增强** | `browser_see op=captcha` |
| 整页长截图（超出视口也能截） | `browser_see fullPage=true` |
| 一次性拍下每个窗口的活动标签 | `browser_see op=all` |
| 页面可交互元素清单（带 `ref`，可点击/填写） | `browser_page op=snapshot` |
| 大页面翻页读（每页按字符预算截断，返回 `nextCursor`） | `browser_page op=snapshot cursor=<上次的 nextCursor>` |
| 页面正文 / 按选择器批量提取 | `browser_page op=text / op=extract` |
| 控制台日志、异常、网络请求 | `browser_cdp op=events`（先 `Network.enable`） |

### 操作

`browser_page`：`click` / `fill` / `type` / `key`（支持 `Ctrl+A` 这类组合）/ `scroll` / `hover` / `select` / `wait` / `upload`（需明确给出本地绝对路径）/ `eval`。

**批量执行**（`op=batch`）：一次最多 12 步，按顺序跑，末尾用 `expect` 校验一次结果，避免来回十几轮工具调用：

```json
{
  "op": "batch",
  "steps": [
    { "op": "fill", "selector": "#kw", "value": "鲸鱼" },
    { "op": "click", "selector": "#search" },
    { "op": "wait", "selector": ".result-list" }
  ],
  "expect": { "url": "/search", "selector": ".result-item" }
}
```

规则：**失败即停、页面跳转即停**（旧 `ref` 在新文档里会点错地方；要强行继续就传 `continueOnNavigation: true`）。
回执会逐步列出 ✓/✗ 与耗时，`expect` 单独给一次通过/不通过。

`browser_tabs`：`open` / `close` / `focus` / `reload` / `duplicate` / `pin` / `mute` / `navigate` / `back` / `forward` / `window`。

### 验证码与小图：通用预处理（与站点无关）

`browser_see` 支持 `enhance`，对**任意网站**的图片验证码都适用，不是针对某个站写死的规则：

| 值 | 做什么 | 适合 |
| --- | --- | --- |
| `none` | 原图 | 默认 |
| `color` | 只保留有彩度的像素 | 文字有颜色、干扰线是灰黑（最常见） |
| `otsu` | 灰度 + Otsu 自动阈值二值化 | 整体偏灰/偏暗，不依赖固定亮度 |
| `denoise` | 3×3 中值滤波去细线，再二值化 | 1px 干扰线、噪点、点阵 |
| `auto` | 把「原图 / color / denoise+otsu」**竖排拼一张** | 不知道该用哪个时——一次看全自己挑 |

```json
{ "op": "captcha", "tab": 3 }                    // 自动找图 + 增强（推荐）
{ "op": "element", "selector": ".code-img", "enhance": "auto" }
```

`op=captcha` 还会先探测是不是**真·人机验证**（reCAPTCHA / hCaptcha / Turnstile / 极验 / 阿里、腾讯滑块）。
这类不是"图难读"而是反机器人机制，任何滤镜都无解，插件会直接回 `CAPTCHA_NEEDS_HUMAN` 让你手动过，而不是把账号试到锁定。

实现：宿主侧自带零依赖 PNG 编解码（`lib/png.mjs`）+ 像素变换（`lib/enhance.mjs`），跨平台、不装任何原生依赖。

### 开发者功能

`browser_cdp` 是逃生口：`Runtime` / `Page` / `DOM` / `CSS` / `Network` / `Emulation` / `Performance` / `HeapProfiler` / `Fetch` 随便发。

比如：移动端模拟（`Emulation.setDeviceMetricsOverride`）、禁用缓存、限速、暗色模式、地理位置覆盖、抓网络、读性能指标、注入 CSS。

### 浏览器配置

`browser_chrome`：

- `op=open` 打开任意内部页面：`edge://settings/*`、`edge://flags`、`edge://version`、`edge://extensions`、`edge://net-internals`、`edge://gpu`……
- `op=settings` 读写内容设置：cookies / javascript / images / popups / notifications / geolocation / microphone / camera / automaticDownloads / sound …
- `op=proxy` 读写代理
- `op=extensions` 列出、启用、停用扩展
- `op=history` / `downloads` / `cookies` 查询
- `op=clear` 清除浏览数据（cache / cookies / history / passwords …）
- `op=api` 直接调白名单内的任意 `chrome.*` API

---

## 已知边界（诚实版）

1. **`edge://` 内部页面读不到 DOM**。Chrome 不允许扩展给内部页面挂调试器（`ATTACH_FAILED`），这也是本插件与同类工具的硬边界。绕过办法：
   - 用 `browser_chrome op=api` 直接读写**真实设置**（不依赖页面 DOM，改完就是改完）；
   - 用 `browser_see` 截图看界面（见第 2 条）。
2. **内部页面没法用扩展截图**，宿主改用 **Windows 原生整窗截图**（`PrintWindow`）兜底：
   你请求 `browser_see` 拍 `edge://` 页面时，宿主会恢复窗口 → 抓整个浏览器窗口 → 把结果给你看。
   代价是拍到的是**整窗**（含标签栏、地址栏），不是纯页面区域。
   窗口被最小化时抓出来只有 160×28 的小图，先 `browser_tabs op=window windowAction=state state=normal` 恢复再拍。
   普通 http/https 页面不受影响，走 CDP 后台截图（不切前台，可整页）。
3. **`Browser.*` 这类浏览器级 CDP 域不可用**：扩展只能给「标签页」挂调试器，页面会话里没有浏览器域。
4. **同一个标签只能有一个调试器**：如果你手动打开了 DevTools，插件会挂不上，关掉 DevTools 再试。
5. 扩展用的是**加载解压缩**方式，没上商店；只支持 Chromium 系（Edge / Chrome），不支持 Firefox / Safari。
6. `host_permissions` 需要 `<all_urls>`（否则读不了任意页面、也截不了图）。这是这类工具的固有代价，请只装自己看得懂源码的扩展。
7. `browser_tabs op=window windowAction=state` 设成 `minimized` 时不能同时带 `focused`（Chrome 会报
   `Invalid value for state`）。当前实现已避开；若遇到，用 `browser_chrome op=api api=windows.update args=[id,{"state":"minimized"}]`。

---

## 实测记录（Edge 156，真实浏览器）

| 能力 | 结果 |
| --- | --- |
| 扩展连接 / 自动重连 | ✅ 装上即配对，service worker 被回收后自恢复 |
| 标签页清单（15 标签 / 1 窗口） | ✅ 标题、URL、激活态、窗口状态都准 |
| 整窗截图（`PrintWindow`） | ✅ 1195×1032，标签栏 + 地址栏 + 页面全在 |
| 普通网页 CDP 读页面 | ✅ `browser_page op=snapshot` 拿到 7 个可交互元素（含 ref） |
| 内容设置读取 | ✅ `contentSettings.cookies` → `{"setting":"allow"}` |
| 调试目标枚举 | ✅ 列出 17 个 target（含扩展自己的 SW） |
| 浏览器信息 | ✅ Edge 156.0.4314.58 / win-x64 / 2 个扩展 |

---

## 配置

`cordis.patch.yml`：

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `port` | `43190` | 本地 bridge 端口；改了就同步改扩展弹窗里的端口 |
| `snapshotChars` | `3000` | 单次读数默认字符预算 |

数据目录：`<DSH_HOME>/browser-whale/`（未设置 `DSH_HOME` 时为 `~/.dsh/browser-whale/`），里面有：

```
token            扩展的长期凭据（32 hex）
pair.json        已配对的扩展 id / 浏览器版本
captures/        所有截图
```

---

## 排错

| 现象 | 原因 / 处理 |
| --- | --- |
| `browser_status` 显示未连接 | 扩展没加载或在报错；去 `edge://extensions` 看有没有红色错误，点扩展图标的「重新连接」 |
| 端口被占用 | 插件会自动顺延到 43191…43194，日志里会打真实端口；也可以在 `cordis.patch.yml` 里改死一个端口 |
| 截图总是当前标签 | 内部页面只能用可见标签截图，会临时把标签切前台，属预期 |
| `NO_ELEMENT` | 页面可能变了；先 `browser_page op=snapshot` 重新拿 ref |
| 页面操作全失败 | 该标签可能开了 DevTools，或处于 `edge://`；先 `browser_cdp op=targets` 看状态 |

---

## 架构

```
DSH 进程
 ├── index.js ── lib/tools.mjs   6 个工具（browser_*）
 │                └── lib/page.mjs     DOM 快照 / 点击 / 输入（CDP）
 │                └── lib/driver.mjs   标签定位、debugger 生命周期
 ├── lib/bridge.mjs   127.0.0.1:43190  HTTP 长轮询 + /state + /setup + /captures
 └── client.js        DSH 面板（状态 / 安装指引 / 标签列表）

Edge 扩展（extension/）
 └── background.js    /pair → /ext/poll 长轮询 → 执行 → /ext/result
                      ├── chrome.*  白名单转发
                      ├── debugger  attach / send / events（CDP）
                      └── capture   两级截图策略
```

命令永远是宿主发起、扩展长轮询接收；扩展不监听端口，所以不需要防火墙放行。

---

## 开发

```sh
# 端到端验证（真 Edge + 临时 profile + --load-extension + 真扩展）
node ..\probe\e2e-host.mjs

# 只测 bridge（配对 / 长轮询 / 超时 / 鉴权）
node ..\probe\bridge-test.mjs
```

协议契约见 [`docs/PROTOCOL.md`](docs/PROTOCOL.md)。改协议要两边一起改。
