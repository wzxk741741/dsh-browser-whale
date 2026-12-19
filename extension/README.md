# Whale Browser Extension（MV3）

DSH 插件 `dsh-browser-whale` 的浏览器侧组件。它是一个**哑管道**：没有业务逻辑，只负责

1. 主动连本机 Host（`POST /pair` 拿 token），
2. 长轮询 `/ext/poll` 拉命令，
3. 用 `chrome.*` / `chrome.debugger` 执行，
4. 逐条把结果 `POST /ext/result` 回给 Host。

契约唯一来源：`../docs/PROTOCOL.md`（v1）。**方法名、参数、返回结构、错误码都以它为准，本扩展不额外发明协议。**

---

## 1. 安装（Edge / Chrome，开发者模式）

1. 打开 `edge://extensions`（Chrome 是 `chrome://extensions`）。
2. 打开右侧「开发者模式」。
3. 点「加载解压缩的扩展」，选择本目录 `dsh-browser-whale/extension`（里面有 `manifest.json` 的那层）。
4. 记下扩展 ID（32 位、只含 a–p 的字符），Popup 里也能看到、点击可复制。

不需要构建、不需要 npm、没有打包步骤；改完源码在扩展页点一次「重新加载」即可。

### 首次连接需要点按钮吗？

**不需要。** 扩展 service worker 一启动就会：

```
bootstrap() → chrome.alarms 注册 → kick() → ensurePaired()
   → 没有 token 就 POST /pair（自动）
   → 进入 /ext/poll?wait=25000 长轮询
```

- Host 没起：`/pair` 失败 → 退避 1s→2s→4s→…→15s 一直重试；Host 起来后**下一轮自动连上**，无需人工操作。
- 浏览器重启 / SW 被杀：已存的 token 还在 `chrome.storage.local`，唤醒后**直接 poll，不会重新 /pair**；
  `chrome.alarms` 每分钟兜底唤醒一次，避免 SW 被彻底睡死。
- Popup 里的按钮只在两种情况下需要：**改端口**（Host 不在 43190）和**强制重新配对**（Host 换了扩展 ID、旧 ID 仍被记着）。

---

## 2. Popup

显示：连接状态、当前端口、扩展 ID、浏览器版本、最近一次轮询时间、已执行命令数、已挂 debugger 的 tab、最近一次错误。

操作：

| 控件 | 作用 |
|---|---|
| 端口输入 +「保存并重新配对」 | 改 `chrome.storage.local` 里的端口、清空 token、立刻 `/pair` |
| 「重新配对」 | 用当前端口重试 `/pair`（清 token） |
| 「强制重新配对」 | 带 `{force:true}` 重试；仅在 Host 侧仍记着旧扩展 ID（409 PAIR_DENIED）时用 |
| 「打开 DSH 设置页」 | 新标签打开 `http://127.0.0.1:<当前端口>/setup` |

扩展 ID 点一下可复制（Host 的 `/state` 里要对照它）。

---

## 3. 权限含义

`manifest.json` 申请了下面这些。它们只服务于「宿主能通过本扩展操作浏览器」这一件事；
token 只存在本机 Host 手里，扩展不会主动往任何第三方发请求（除了 `127.0.0.1:<port>`）。

| 权限 | 为什么需要 |
|---|---|
| `debugger` | `debugger.attach/send/events/targets` 与 `capture.tab` 的 CDP 截图路径 |
| `tabs` | 契约 §4 的 tab 列表/创建/更新/截图、`tabs.waitReady` |
| `windows` | 窗口枚举/创建/聚焦（截图前激活窗口） |
| `storage` | 存 `whale.token` / `whale.port` |
| `alarms` | 每 1 分钟兜底唤醒 service worker（MV3 SW 会被挂起） |
| `scripting` | 白名单里的 `scripting.insertCSS`；`executeScript` 只接受真正的函数形态（见 §6） |
| `activeTab` | 契约要求；`captureVisibleTab` 需要它或 `<all_urls>`。内部页仍会因缺少「用户手势」而失败（见 §5） |
| `contentSettings` / `privacy` / `proxy` | 契约 §5.2 的属性读写型 API |
| `cookies` | `cookies.get/getAll/set/remove` |
| `management` | `management.getAll/get/setEnabled` |
| `history` / `bookmarks` / `downloads` / `sessions` / `tabGroups` / `browsingData` / `idle` | 契约 §5.1 白名单里对应 API |

`host_permissions`：`http://127.0.0.1/*`（连本机 Host）+ `<all_urls>`（tab 操作、截图、cookie）。

---

## 4. 已实现的 method

按 `PROTOCOL.md`：`system.hello`、`chrome.invoke`（严格白名单，白名单外 `FORBIDDEN_API`）、
`debugger.attach` / `detach` / `send` / `targets` / `events`、`tabs.waitReady`、`capture.tab`。
未知 method 回 `UNKNOWN_METHOD`。

几个实现细节：

- **结果必须可 JSON 化**：所有返回值过 `toJsonSafe()`（去 `undefined`/函数、WeakSet 断循环引用、`Date`→ISO 字符串、`Map`/`Set`/TypedArray` 降级成纯数据）。
- **并发**：poll 回来的命令串行执行；同一 tab / target 的 `chrome.debugger` 命令走各自的 Promise 链串行化。
- **节流**：`captureVisibleTab` 全局 ≥600ms 间隔（Chrome 限约 2 次/秒），撞到限速会等 800ms 重试一次。
- **security**：不 `eval` 任何来自 Host 的字符串；除 `chrome.debugger` 外不用别的方式注入脚本。

### `debugger.attach` / `send` / `detach` / `events` 的定位参数

契约主用 `{tabId}`；本扩展**同时**支持 `chrome.debugger` 原生的 `{targetId}` 形态（对普通 http(s)/data 页可用）：

```jsonc
{ "targetId": "322AC3FB...", "method": "Runtime.evaluate", "params": { "expression": "1+1" } }
{ "tabId": 123, "afterSeq": 0, "limit": 100 }          // events 按 tab 查
{ "targetId": "322AC3FB...", "afterSeq": 0, "limit": 100 } // events 按 target 查
```

事件缓冲按「挂载时用的标识」分桶：用 `tabId` 挂的用 `tabId` 查，用 `targetId` 挂的用 `targetId` 查
（`debugger.events` 也接受把 targetId 塞在 `tabId` 字段里）。只缓冲
`Log.entryAdded` / `Runtime.consoleAPICalled` / `Runtime.exceptionThrown` / `Network.requestWillBeSent` /
`Network.responseReceived` / `Network.loadingFailed` / `Page.frameNavigated` / `Page.javascriptDialogOpening`，
每桶环形 500 条；`detach` 或 `tabs.onRemoved` 清桶。

`debugger.targets` 额外返回 `tabId`（page 类 target 才有，`service_worker` 等为 `null`）和 `attached`。

---

## 5. 已知限制（都是实测结论，不是猜的）

### 5.1 内部页（`edge://` / `chrome://` / `devtools://`）扩展完全插不进去

实测环境：Edge 156.0.4314.58，`dev/exp-targetid.mjs`。

| 尝试 | 结果 |
|---|---|
| `chrome.debugger.getTargets()` 里能不能看到 `edge://version` | **能**。`type:"page"`、`tabId:1199476160`、`attached:false`，`url:"edge://version/"` |
| `chrome.debugger.attach({targetId}, "1.3")` | **失败**，原文 `Cannot access chrome:// and edge:// URLs` |
| 对照 `chrome.debugger.attach({tabId}, "1.3")` | **失败**，同一句原文 |
| 加启动参数 `--extensions-on-chrome-urls` 再试 targetId / tabId | **仍然失败**，同一句原文 |
| `chrome.tabs.captureVisibleTab` 对内部页 | **失败**，原文 `The 'activeTab' permission is not in effect because this extension has not been invoked.` |

结论：
- 这是 Chromium 对**扩展通道**的硬限制（`chrome://`/`edge://` 受保护），不是权限写少了、也不是 tabId/targetId 形态问题。
- `capture.tab` 对内部页会先试 `captureVisibleTab`（契约 §4.7 分支 2），失败后再用 debugger 兜底一次（将来版本若放开可直接生效），
  都不行时返回**可读**的 `CHROME_ERROR`，message 形如
  「内部页面无法被扩展截图（edge://version/）：……请改用 http(s)/data 页面截图，或让用户先手动点一次扩展图标再试。」，
  `details` 里保留两条 Chrome 原文。`error.code` 仍按契约固定为 `CHROME_ERROR`（错误码表不可改）。
- 想截内部页，只能绕：让 Host 用 CDP 直接连浏览器（本扩展之外的通道），或者改截普通页面。

### 5.2 浏览器级 CDP 域在扩展通道里不存在

`Browser.*`（如 `Browser.getVersion`）、`Target.*` 这类**浏览器目标**才有的域，走 `debugger.send` 会报
`Browser.getVersion wasn't found`。这是正常的，扩展的 `chrome.debugger` 只有**页面级**会话。
浏览器版本请用 `system.hello`（本扩展已用 `navigator.userAgentData.getHighEntropyValues` 拿到完整版本，
例如 `156.0.4314.58`；UA 字符串里被裁剪成 `156.0.0.0`）。

### 5.3 `scripting.executeScript` 实际上只能拒绝

契约 §5.4 只允许 `{target:{tabId}, func}` 形态，且安全要求「不 eval 宿主字符串」。命令是 JSON 过来的，
`func` 只能是字符串 → 本扩展回 `UNSUPPORTED_ARGS`（消息说明原因）。要执行 JS 请走
`debugger.send { method: "Runtime.evaluate" }`（本扩展支持且实测可用）。

### 5.4 `permissions.request` 需要用户手势

service worker 里调用会抛错（`CHROME_ERROR`）。这是 Chrome 的设计，不是实现问题。

### 5.5 `debugger` 被 DevTools 占用

某个 tab 已经开着 DevTools 时，`debugger.attach` 会得到
`Another debugger is already attached to tab with id N`，本扩展按契约原样放进 `ATTACH_FAILED.message`。

---

## 6. 排错

| 现象 | 排查 |
|---|---|
| Popup 显示「未连接（等待 Host 启动）」 | DSH 的 Host 没起，或端口不对。先确认 `http://127.0.0.1:43190/health` 能打开，再看端口 |
| Popup 显示「配对被拒绝」 | 409 `PAIR_DENIED`：Host 记着另一个扩展 ID。确认是不是换了 profile / 重装过扩展；确认后点「强制重新配对」 |
| `chrome://` / `edge://` 页 `capture.tab` 失败 | 见 §5.1，属于浏览器限制 |
| `ATTACH_FAILED: Cannot access chrome:// and edge:// URLs` | 同上，内部页 |
| `ATTACH_FAILED: Another debugger is already attached ...` | 关掉该 tab 的 DevTools |
| `CHROME_ERROR: The 'activeTab' permission is not in effect ...` | 内部页截图 + 缺手势，见 §5.1 |
| 命令一直超时 | 看 Popup 的「最近轮询」是否在动（说明 SW 活着）；再确认 Host 的 `/state` 里 `ext.connected` |
| 扩展页报 `Service worker (Inactive)` | 正常，MV3 会挂起；alarm 每分钟唤醒，发命令会自动唤醒 |
| 改了代码不生效 | `edge://extensions` 里点该扩展的「重新加载」；注意 Popup 也要重开 |

调试钩子（仅供 DevTools / e2e 用，不在协议里）：

```js
globalThis.__whaleStats    // 运行统计：pairOk / pollCount / commands / lastError / attachedTabs …
globalThis.__whaleBridge   // { stats, snapshot(), applyPort(port,{force}), pair({force}), kick(reason) }
```

---

## 7. 开发自测

零依赖，Node 20+（脚本用 Node 24 内置 `WebSocket` 测 CDP）。

```powershell
cd dsh-browser-whale/extension

# 1) 语法
node --check background.js
node --check popup.js
node --check dev/mock-host.mjs
node --check dev/e2e.mjs
node --check dev/exp-targetid.mjs

# 2) 假 Host（零依赖 HTTP，实现 /health /pair /ext/poll /ext/result /state）
node dev/mock-host.mjs --port 43190
#   另一个终端：手搓命令（REPL 一行一条）
#     tabs.query {"active":true}
#     {"method":"capture.tab","params":{"tabId":123}}
#     state

# 3) 真实 Edge 端到端（会短暂弹一个 Edge 窗口，跑完自动关）
node dev/e2e.mjs                  # 21 项核心断言
node dev/e2e.mjs --with-sw-reload # 额外验证 SW 重启后复用 token（不重新 /pair）

# 4) 内部页 debugger 实验（结论见 §5.1）
node dev/exp-targetid.mjs
node dev/exp-targetid.mjs --on-chrome-urls
```

`dev/e2e.mjs` 会用临时 profile + `--load-extension` 启动 Edge，然后通过 CDP 连浏览器端点，
找到扩展的 `service_worker` target，读 `globalThis.__whaleStats`，同时用 mock host 下发命令逐项断言。
端口被占用时它会自动换端口并通过 `__whaleBridge.applyPort` 让扩展切过去。

---

## 8. 文件结构

```
extension/
  manifest.json          # MV3，minimum_chrome_version 125
  background.js          # service worker（type: module）：pair / poll / 命令执行 / debugger / 截图 / 事件缓冲
  popup.html|js|css      # 状态展示 + 端口/配对
  icons/icon-{16,32,48,128}.png
  dev/
    gen-icons.mjs        # 零依赖生成图标（node dev/gen-icons.mjs）
    mock-host.mjs        # 假 Host + REPL
    e2e.mjs              # 真 Edge 端到端
    exp-targetid.mjs     # 内部页 targetId 实验
  README.md
```

---

## 9. 实测记录（本机）

```
Edge: 156.0.4314.58   Node: 24.20.0   Windows 11 (10.0.22631)
扩展 ID: dgnjhffcjmloppdldpdgapmojahbiemi（每次加载临时 profile 会变）

node dev/e2e.mjs --with-sw-reload  → 26/26 PASS
  system.hello: browser.version=156.0.4314.58
  chrome.invoke tabs.create(edge://version): tabId=...
  debugger.attach(data: 页) → {tabId, attached:true}
  debugger.send Runtime.evaluate → 42
  debugger.events → Runtime.consoleAPICalled, nextSeq=2
  capture.tab data: → from:"debugger", 1256x768
  capture.tab edge://version → CHROME_ERROR（可读文案，见 §5.1）
  debugger.attach({targetId}) 普通页 → {targetId, tabId, attached:true}
  SW reload 后: pairOk=0（没有重新配对）, pollCount≥1, tokenPresent=true
```
