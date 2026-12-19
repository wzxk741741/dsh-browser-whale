# Whale Browser · 组件协议 v1

本文件是 **宿主插件（Node）** 与 **浏览器扩展（MV3）** 之间唯一的契约。两侧都必须严格按此实现。

---

## 0. 角色

- **Host**：DSH 插件进程内的 Node 代码。跑一个本地 HTTP 服务（下称 *bridge*）。
- **Extension**：装进 Edge/Chrome 的 MV3 扩展。**主动**连 Host，**只做管道**，不含业务逻辑。
- **Panel**：DSH Web UI 里的客户端面板（只读）。

Host 是「唯一会发起请求」的一方；Extension 没有服务器，只能长轮询拉命令。

---

## 1. Bridge 服务

- 监听：`127.0.0.1:<port>`，默认 `43190`。
- 协议：HTTP/1.1，请求/响应体均为 UTF-8 JSON。
- 只绑 127.0.0.1（不监听 0.0.0.0）。
- 所有响应带 `Cache-Control: no-store`。

### 1.1 鉴权

- 除 `GET /health`、`GET /state`、`GET /setup`、`POST /pair` 外，全部需要请求头：
  `x-whale-token: <token>`
- Token 由 Host 生成（32 hex），持久化在 `<dataDir>/token`。
- 首次配对：扩展 `POST /pair`，Host 校验 `Origin: chrome-extension://<id>` 形式，
  首次即发放 token 并记住该 extension id；此后只有同一 id 可再取到 token。

---

## 2. 端点

### 2.1 `GET /health`（无鉴权）
```json
{ "ok": true, "name": "whale-browser", "version": "1.0.0", "extConnected": true, "paired": true }
```

### 2.2 `POST /pair`（无鉴权）
请求：`{ "extensionId": "abc...", "version": "1.0.0", "browser": "Edge/156.0" }`
响应：`{ "ok": true, "token": "...", "port": 43190 }`
拒绝（不同 extension id）：`409 { "ok": false, "error": { "code": "PAIR_DENIED", "message": "..." } }`
> 扩展应在拿到 409 时把 `message` 展示给用户，并在用户点击「强制重新配对」后带
> `{ "force": true }` 重试（Host 允许，但会记录日志）。

### 2.3 `GET /ext/poll?wait=25000`（鉴权）
- 长轮询。Host 最多等 `wait` 毫秒（上限 30000）。
- 有命令：`200 { "commands": [ Command, ... ] }`
- 无命令：`204`（无 body）
- 扩展应在收到 204 后**立即**发起下一次 poll；网络错误时退避重连（1s→2s→4s→…上限 15s）。
- Host 记录扩展「最后 poll 时间」，超过 45s 视为断开。

### 2.4 `POST /ext/result`（鉴权）
```json
{ "id": 12, "ok": true, "value": <any JSON> }
{ "id": 12, "ok": false, "error": { "code": "CDP_ERROR", "message": "...", "details": "..." } }
```
- Host 对未知 `id` 静默丢弃（扩展重启导致的迟到结果）。
- 单条命令 Host 默认超时 30s（`browser_cdp` 可到 60s）。

### 2.5 `GET /state`（无鉴权，CORS `*`，只读，供 Panel）
```json
{
  "ok": true,
  "version": "1.0.0",
  "port": 43190,
  "ext": { "connected": true, "lastPollMs": 300, "extensionId": "...", "version": "...", "browser": "Edg/156.0" },
  "tabs": { "at": 1699999999999, "windows": [...], "tabs": [...] },
  "dataDir": "C:\\Users\\x\\.dsh\\browser-whale",
  "extensionPath": "C:\\...\\dsh-browser-whale\\extension",
  "managed": { "running": false, "port": null }
}
```

### 2.6 `GET /captures/<file>.png`（无鉴权，只读，仅限 captures 目录内文件名）

---

## 3. Command 结构

```json
{ "id": 12, "method": "tabs.query", "params": { }, "deadlineMs": 1699999999999 }
```

扩展必须：
1. 按顺序执行（同一 poll 批内的命令串行亦可，并发亦可，但结果必须逐条回）。
2. 无论成功失败都回一条 result。
3. 对**未知 method** 回 `{ok:false, error:{code:"UNKNOWN_METHOD"}}`。

---

## 4. Method 清单

> 所有 `chrome.*` 原生 API 的结果**原样**返回；抛出异常时 `error.code = "CHROME_ERROR"`，
> `error.message` 为 `e.message`，`error.details` 为 `String(e.stack||"")` 截断 4000 字符。

### 4.1 `system.hello`
params: 无
value:
```json
{
  "extension": { "id": "...", "version": "1.0.0", "manifestVersion": 3 },
  "browser": { "name": "Edge", "version": "156.0.4314.58", "ua": "..." },
  "platform": { "os": "win", "arch": "x86-64" },
  "capabilities": ["tabs", "windows", "debugger", "capture", "chromeApi"]
}
```

### 4.2 `chrome.invoke`
params:
```json
{ "path": "tabs.query", "args": [ { "currentWindow": true } ] }
```
value: `{ "result": <chrome API 返回值（可 JSON 化后）> }`

- `path` 为白名单内的点路径（见 §5）。
- `args` 为数组，原样展开传给该 API。
- 回调型 API 必须包成 Promise。
- 特殊：属性读写型（`privacy.*`、`proxy.settings`）由扩展内部转换成 get/set，
  见 §5.4。
- 结果必须**可 JSON 化**（去掉 `Promise`、函数；Tab 对象原样即可）。

### 4.3 `debugger.attach`
params: `{ "tabId": 123 }`
value: `{ "tabId": 123, "attached": true }`；内部必须 `Page.enable` + `Runtime.enable` + `Log.enable`。
失败（内部页面 / 已被 DevTools 占用 / 受保护页）：
`error.code = "ATTACH_FAILED"`，`error.message` 保留 Chrome 原文（含 "Cannot access a chrome:// URL" 之类）。

### 4.4 `debugger.detach`
params: `{ "tabId": 123 }` → `{ "ok": true }`

### 4.5 `debugger.send`
params: `{ "tabId": 123, "method": "Page.captureScreenshot", "params": { } }`
value: `{ "result": <CDP 返回 result 原样> }`
失败：`error.code = "CDP_ERROR"`（`error.details` 带 `JSON.stringify(cdpError)`）。

### 4.6 `debugger.targets`
params: 无
value: `{ "targets": [ { "id": "...", "type": "page", "title": "...", "url": "...", "attached": false } ] }`

### 4.7 `capture.tab`
params:
```json
{ "tabId": 123, "fullPage": false, "format": "png", "quality": 80, "activate": false }
```
value: `{ "dataUrl": "data:image/png;base64,...", "from": "debugger" | "visible", "width": 1280, "height": 720 }`

实现（扩展内部判定）：
1. URL 是 `http:` / `https:` / `file:` / `data:` 且 `debugger.attach` 成功 →
   `Page.captureScreenshot`（`fullPage:true` 时加 `captureBeyondViewport:true`），`from:"debugger"`。
2. 其余（`edge://`、`chrome://`、`chrome-extension://`、`devtools://`、受保护页）→
   **先 `chrome.tabs.update(tabId,{active:true})` 并 `chrome.windows.update(windowId,{focused:true})`**
   （仅当 `activate` 为 true 或该 tab 不是 active 时），等 250ms，
   再 `chrome.tabs.captureVisibleTab(windowId, {format})`，`from:"visible"`。
   - `captureVisibleTab` 需要扩展具备 `<all_urls>` 或 `activeTab`；manifest 里已带 `tabs` + `activeTab` + `<all_urls>`。

### 4.8 `debugger.events`（事件缓冲，**必须实现**）
params: `{ "tabId": 123, "afterSeq": 0, "limit": 100 }`
value:
```json
{ "events": [ { "seq": 1, "ts": 1699999999999, "method": "Log.entryAdded", "params": { } } ],
  "nextSeq": 101, "dropped": 0 }
```

扩展必须：
- 在 `chrome.debugger.onEvent` 里把 `(tabId, method, params)` 追加到 `events[tabId]`，自增 `seq`，
  **环形缓冲上限 500 条**（超出丢弃最旧并累加 `dropped`）。
- `detach` / `tabs.onRemoved` 时清掉该 tab 的缓冲。
- 只缓冲 `Log.entryAdded`、`Runtime.consoleAPICalled`、`Runtime.exceptionThrown`、
  `Network.requestWillBeSent`、`Network.responseReceived`、`Network.loadingFailed`、
  `Page.frameNavigated`、`Page.javascriptDialogOpening` 这几类（其余丢弃，省内存）。
- 返回 `seq > afterSeq` 的最多 `limit` 条，按 seq 升序。

> 宿主用 `debugger.send({method:'Network.enable'|'Log.enable'|'Runtime.enable'})` 显式开启，
> 扩展的 `debugger.attach` 里已默认开 `Log`/`Runtime`。

### 4.9 `tabs.waitReady`
params: `{ "tabId": 123, "timeoutMs": 10000 }`
value: `{ "ready": true, "status": "complete" }` —— 轮询 `chrome.tabs.get` 直到 `status === "complete"` 或超时。

### 4.10 配对细节补充
- Host 校验顺序：① 请求头 `Origin` 若为 `chrome-extension://<id>` 提取 id；
  ② 否则用 body 里的 `extensionId`；③ 校验 `/^[a-p]{32}$/` 形态。
- `/pair` 返回的 token 是**长期凭据**，扩展存 `chrome.storage.local`，SW 重启后直接复用；
  只有 token 失效（Host 换了 dataDir）才重新 `/pair`。

---

## 5. `chrome.invoke` 白名单

扩展必须拒绝白名单外路径（`error.code = "FORBIDDEN_API"`）。

### 5.1 直接映射（返回 Promise 的 API）
```
tabs.query, tabs.get, tabs.create, tabs.update, tabs.remove, tabs.reload,
tabs.duplicate, tabs.move, tabs.group, tabs.ungroup, tabs.highlight,
tabs.discard, tabs.goBack, tabs.goForward, tabs.captureVisibleTab,
windows.getAll, windows.get, windows.getCurrent, windows.getLastFocused,
windows.create, windows.update, windows.remove,
tabGroups.query, tabGroups.get, tabGroups.update,
scripting.executeScript, scripting.insertCSS,
history.search, history.deleteUrl, history.deleteRange, history.deleteAll,
bookmarks.getTree, bookmarks.search, bookmarks.create, bookmarks.remove, bookmarks.update,
downloads.search, downloads.download, downloads.pause, downloads.resume, downloads.cancel,
downloads.erase, downloads.show, downloads.showDefaultFolder,
browsingData.settings, browsingData.remove,
cookies.getAll, cookies.get, cookies.set, cookies.remove,
sessions.getRecentlyClosed, sessions.restore,
management.getAll, management.get, management.setEnabled,
permissions.getAll, permissions.contains, permissions.request, permissions.remove,
storage.local.get, storage.local.set, storage.local.clear,
alarms.get, alarms.getAll, alarms.create, alarms.clear,
runtime.getPlatformInfo, runtime.getManifest,
idle.queryState, idle.setDetectionInterval,
```
> `storage.local.set` 的 args 需先 await（Chrome 有回调，用 Promise 包装即可）。

### 5.2 属性读写型（专门处理）
```
contentSettings.<type>           例如 contentSettings.cookies
proxy.settings
privacy.network.<prop>           例如 privacy.network.webRTCIPHandlingPolicy
privacy.services.<prop>
privacy.websites.<prop>
```
形如 `chrome.invoke {path:"contentSettings.cookies", args:[{primaryUrl:"https://example.com/"}]}`
→ 扩展识别为 **get**（args 长度 ≤1；注意 `ChromeSetting.get` 只认 `primaryUrl`，
传 `primaryPattern` 会报 "Unexpected property"）。
`chrome.invoke {path:"contentSettings.cookies", args:[{ setting:"block" }, {primaryPattern:"<all_urls>"}]}`
→ 扩展合并成 `set({primaryPattern:"<all_urls>", setting:"block"})`。

### 5.3 明确禁止
`debugger.*`（走专用方法）、`management.uninstall`、`management.installReplacement`、
`tabs.captureVisibleTab` 以外的窗口截图、`desktopCapture`、`nativeMessaging`。

### 5.4 `scripting.executeScript` 约束
只允许 `{ target: { tabId }, func 或 args }` 形态；扩展需把字符串 form 拒绝
（`error.code = "UNSUPPORTED_ARGS"`）。

---

## 6. 错误码

| code | 含义 |
|---|---|
| `UNKNOWN_METHOD` | method 不在清单 |
| `FORBIDDEN_API` | chrome.invoke 路径不在白名单 |
| `CHROME_ERROR` | chrome.* 抛错 |
| `ATTACH_FAILED` | debugger 挂不上（内部页/被占用） |
| `CDP_ERROR` | CDP 命令失败 |
| `NO_TAB` | tabId 不存在 |
| `UNSUPPORTED_ARGS` | 参数形态不支持 |
| `TIMEOUT` | 扩展内部超时（少见） |

---

## 7. 生命周期

- Host 启动即监听；无扩展连接时所有工具返回可读的「未连接」说明（含安装指引），**不抛异常**。
- 扩展 SW 被杀：下次唤醒立刻 `/pair` 拿 token + `/ext/poll`，无需人工干预。
- Host 重启：扩展下次 poll 失败 → 退避重连 → 拿到新 token（`/pair` 幂等）。
- 同一时刻只允许一个扩展 id；重复 poll 并行时 Host 只保留最新一条等待者（旧的立即 204）。
