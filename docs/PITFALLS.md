# 踩坑记录（给以后的我）

这份文件记录本项目**真实发生过**的事故与硬约束。改代码前先扫一眼，能省一次返工。

---

## 1. 【事故】工具参数名不能叫 `type`

**现象**：插件装上后，**每一轮对话都失败**：

```
本轮运行失败 · Invalid schema for function 'browser_chrome'
In context=('properties','type') … {"type":"string","description":"op=settings 的类型：…"}
```

不是面板坏了，也不是插件没加载 —— 是模型侧组装工具 schema 时就抛错，整个会话跑不动。

**原因**：`parameters` 里有个参数叫 `type`（`op=settings` 的类型），而 `type` 是 JSON Schema 关键字。
宿主把扁平参数表编译成 `{ type:'object', properties:{…} }` 后，校验器走到 `properties.type` 时把它当成关键字处理，直接判非法。

**修法**：改名（本项目改成 `settingType`），并保证 `parameters` 的 key 里**永远不出现** `type`。

---

## 2. 工具参数 schema 必须是 `JsonSchemaNode` 形态

宿主对工具 schema 的校验比 JSON Schema 宽松版更严，以下都踩过：

| 错法 | 后果 | 正确写法 |
| --- | --- | --- |
| `type: ['string','number']`（数组） | schema 非法 | `oneOf: [{type:'string'},{type:'number'}]` |
| `{ type:'object' }` 无 `additionalProperties` | 自由对象被判非法 | `{ type:'object', additionalProperties:true }` |
| `items: {}`（空对象） | array 元素无类型 | `items: { type:'object', additionalProperties:true }` |
| 属性级 `required: true` | 宿主按对象级数组理解 | 收集到 `parameters.required: [...]` |

本项目在 `lib/tools.mjs` 顶部有 `normalizeSchema()` / `compileParameters()` 统一处理，
**新增工具必须走 `tool()` 包装器**，不要手写 `parameters` 直接塞给 `ctx.tools.register`。

回归测试：`node probe/tools-unit.mjs`（不依赖 DSH，秒级，会直接点名哪条 schema 不合法）。

---

## 3. PowerShell 脚本必须纯 ASCII

`lib/capture-window.ps1` 由 Windows PowerShell 5.1 以 `-ExecutionPolicy Bypass -File` 调用。
PS 5.1 读**无 BOM 的 .ps1 按 ANSI(GBK) 解码**，中文注释会把引号/括号解成乱码，报
`表达式或语句中包含意外的标记`。

→ 这个文件里**只写英文注释**。（Node 侧源码可以随便中文。）

---

## 4. PowerShell 5.1 的其它坑

- `[uint[]]` 不存在，要写 `[uint32[]]`；`New-Object 'System.UInt32[]' $n` 更稳。
- 字符串插值里 `$($true)` 输出 `True`/`False`（**大写**），不是合法 JSON。
  拼 JSON 时必须手动转 `'true'`/`'false'`。
- 控制台默认按 OEM 码页输出，中文会乱码；脚本开头设
  `[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false`。
- `Write-Output` 的 JSON 可能带 BOM，Node 侧解析前要 `replace(/^\uFEFF/,'')`。

---

## 5. `windows.update` 的 state 与 focused 不能乱配

`chrome.windows.update(id, { state:'minimized', focused:true })` 会被 Chrome 拒绝：
`Invalid value for state`。

→ 只有 `state:'normal'` 时才带 `focused:true`；其它状态只传 `{ state }`。
（逃生口：`browser_chrome op=api api=windows.update args=[id,{"state":"minimized"}]`。）

---

## 6. 内部页面（edge:// / chrome://）的硬边界

- **挂不上 debugger**：`chrome.debugger.attach` 直接被拒（`Cannot access chrome:// and edge:// URLs`）。
- **扩展截不了图**：`captureVisibleTab` 要求用户手势授权 `activeTab`，service worker 永远拿不到。
- **可行解**：
  - 读写真实配置 → `browser_chrome op=api`（不依赖页面 DOM）；
  - 看界面 → 宿主侧 Win32 `PrintWindow` 整窗截图（`lib/screen.mjs`，与扩展无关）。
  - 窗口最小化时 PrintWindow 只能拿到 160×28 的空壳 → 先 `state=normal` 再拍。

---

## 7. 改已安装插件的代码 = 要重启 DSH

- 宿主（`index.js` / `lib/*.mjs`）改完，**当前进程不会重新 import**，必须重启 DSH 才生效。
- 客户端（`client.js`）改动可能被热更，但不要假定一定热更。
- 所以：**攒一批改动 → 全部过 `node --check` + `node probe/tools-unit.mjs` → 再让用户重启**。
  不要在用户正用着的时候零敲碎打地改宿主代码。

---

## 8. 万一又装坏了，怎么退

1. 先看是不是 schema 问题：`node probe/tools-unit.mjs`。
2. 临时停用（不卸载）：
   `plugin_manager set_plugin target=dsh-browser-whale enabled=false`
3. 或者从 `<DSH_HOME>\profiles\desktop\package.json` 的
   `dsh.profile.bundles` 里去掉 `dsh-browser-whale` 一行，重启 DSH。
4. 改文件前先备份：`Copy-Item lib\tools.mjs lib\tools.mjs.bak-<时间>`。

---

## 9. 开发期自测顺序（从便宜到贵）

```sh
node probe/bridge-test.mjs     # 只测 bridge：配对/长轮询/超时/鉴权，秒级
node probe/tools-unit.mjs      # 只测工具定义与 schema，秒级，抓上次那类事故
node probe/e2e-host.mjs        # 真 Edge + 临时 profile + 真扩展，需要 43190 空闲
```

`e2e-host.mjs` 需要 bridge 端口空闲；如果 DSH 正开着（占着 43190），先别跑它。

---

## 10. 给主人贴截图时，路径必须是「工作区相对路径」

截图落在数据目录（`<DSH_HOME>\browser-whale\captures\…`）里，**DSH 页面的 markdown 图片
只从工作区取文件**，直接写 `![](<USERPROFILE>\x.png)` 会显示「图片无法预览」。

→ 要在对话里给主人看图时，先复制进工作区再贴相对路径：

```powershell
Copy-Item '<DSH_HOME>\browser-whale\captures\<name>.png' 'captures\<name>.png'
```

```
![说明](<captures/<name>.png>)
```

（工具回执里给绝对路径是给 `read_image` 用的，两者不冲突。）

---

## 11. 最小化窗口截图会挂死；批处理串行会堵管道（已修）

**现象**（2026-11-07 实测：登录一个竞赛平台时踩到）：

- 窗口**最小化**时 `Page.captureScreenshot` 与 `captureVisibleTab` **都不返回**，
  宿主 30s / 60s 超时，白等 90 秒。
- 更糟：扩展的 `handleBatch` 是 `for … await` **串行**执行，一条卡死的 `debugger.send`
  会把同一批里的 `tabs.query` 一起卡住 —— 表现像「插件整个失联」，其实只是排在后面。

**修法**：

1. 宿主截图前先 `windows.get` 看状态，`minimized` 就临时 `state=normal`，**截完还原**。
2. 截图超时 60s → **15s**（扩展侧 12s）；任何失败都**降级整窗截图**，不把错误甩给调用方。
3. 扩展 `handleBatch` 改成 `Promise.all` **并发**；同一 tab 的 CDP 顺序仍由 `serializeKey` 保证。
4. 扩展每条命令硬超时 20s（截图 12s）；超时后对该 tab **best-effort detach**，
   避免后续命令排在一条永不返回的命令后面。

**教训**：截图是最容易「无限挂」的路径，任何截图 API 都必须带**短超时 + 降级**。

---

## 12. 【事故】用 PowerShell 批量改 UTF-8 源码 = 灾难（2026-11-07）

**我干了什么**：为了改版本号，用

```powershell
(Get-Content x.mjs -Raw) -replace ... | Set-Content -Encoding UTF8 x.mjs
```

**为什么炸**：PowerShell 5.1 的 `Get-Content` 对**无 BOM 的 UTF-8** 按 **ANSI(GBK)** 解码，
`Set-Content -Encoding UTF8` 又把乱码后的字符串按 UTF-8 写回。结果 5 万字符的文件里
256 处中文被永久破坏（GBK 解不了的字节变成 `?`，**不可逆**），`node --check` 直接挂。

**怎么救回来的**：
1. 会话日志（`~/.dsh/sessions/<ws>/<sid>/session.v4.jsonl.zstd`）里存着**每一次 write/edit 的完整参数**。
2. 按 magic `28 B5 2F FD` 切 zstd 帧逐段解压，拿到事件流。
3. 过滤 `type === 'tool/call'` 且 `data.name in (write, edit)`、`arguments` 里 `file_path` 匹配目标文件的事件。
4. 按 `time` 排序回放：`write` 打底 → 逐条 `edit` 做 `old_string → new_string` 替换。
5. 另一会话用 **pwsh 脚本**做的改动不在日志里 → 那部分按记忆补回（`normalizeSchema`/`settingType`）。

脚本留在 `probe/recover-from-log.mjs`。

**铁律**：
- **改源码只用 `edit` / `write` 工具**（它们按 UTF-8 读写）。
- 非要用 PowerShell，就 `[IO.File]::ReadAllText($p,[Text.UTF8Encoding]::new($false))`
  + `[IO.File]::WriteAllText($p,$t,(New-Object Text.UTF8Encoding $false))`，**绝不用 `Get-Content`/`Set-Content`**。
- 改完**立刻** `node --check` + 跑 `probe/tools-unit.mjs`。


