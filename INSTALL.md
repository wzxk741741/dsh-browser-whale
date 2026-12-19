# 换一台电脑安装（跨机器 / 跨环境）

这个包是**自包含**的：插件零第三方依赖、无构建步骤，扩展是加载解压目录。
拷过去就能用，不需要 `npm install`，不需要编译。

---

## 0. 目标机器需要什么

| 项 | 要求 | 说明 |
| --- | --- | --- |
| 系统 | **Windows 10/11** 最完整 | macOS / Linux 也能跑，但「整窗截图」不可用（见 §5） |
| 浏览器 | **Edge 或 Chrome ≥ 125**（Chromium 内核） | 不支持 Firefox / Safari |
| DSH | 与本机同代或更新 | 插件只用到 `ctx.tools.register` / `ctx.effect` 与客户端 `slots`（`inputTriggers` 可选） |
| Node | **≥ 20** | 插件跑在 DSH 进程内，用的是 DSH 自带的 Node，不用单独装 |
| 网络 | 无要求 | 全部走本机 `127.0.0.1`，不需要外网 |

> 包里没有 `node_modules`。运行时也不需要——**没有第三方依赖**。

---

## 1. 解压

把 zip 解到任意目录，例如：

```
D:\plugins\dsh-browser-whale\
    index.js
    lib\...
    extension\...        ← 扩展在这里
    client.js  locale\  icon.svg
    cordis.patch.yml
    package.json
```

**路径不要带空格**会更省心（扩展 ID 由路径派生，带空格也能用，只是排错时不直观）。

---

## 2. 装 DSH 插件

在 DSH 里：**插件 → 添加插件 → 本地目录**，选上面的目录（或直接 `package.json` 所在目录）。

装完确认：

1. 插件列表里出现 **小鲸浏览器（dsh-browser-whale）**，开关是开的
2. 左侧导航出现 **浏览器** 图标
3. 打开 `http://127.0.0.1:43190/health` → `{"ok":true,...}`

> 端口被占用时插件会自动顺延到 43191…43194，日志里会打真实端口。
> 也可以直接改 `cordis.patch.yml` 里的 `port` 固定住（改完要同步改扩展弹窗里的端口）。

---

## 3. 装浏览器扩展

1. 打开 `edge://extensions`（Chrome 是 `chrome://extensions`）
2. 右下角开 **开发人员模式**
3. **加载解压缩的扩展** → 选 `<解压目录>\extension`
4. 记下扩展的 ID（形如 `dgnjhffcjmloppdldpdgapmojahbiemi`），后面排错要用

扩展会自动连 `127.0.0.1:43190` 并完成配对，**不需要**点配对码。
一直连不上就去扩展弹窗把端口改成插件实际端口，点「重新连接」。

---

## 4. 验证

| 检查 | 期望 |
| --- | --- |
| `http://127.0.0.1:43190/health` | `{"ok":true,"version":"1.0.2","extConnected":true,...}` |
| 让 AI 调 `browser_status op=status` | `扩展：已连接` + 窗口/标签数 |
| `browser_status op=hello` | `extension.version` = `1.0.2` |
| 输入框打 `@` | 出现「浏览器标签页」候选 |

---

## 5. 环境差异与降级（重要）

| 情况 | 表现 | 处理 |
| --- | --- | --- |
| **非 Windows** | `browser_see op=window` 返回 `WINDOW_CAPTURE_FAILED: 当前平台不支持窗口截图` | 其它全部功能正常；`op=tab` / `op=element` 走 CDP，跨平台可用 |
| **Edge 与 Chrome 都有** | 默认按扩展自报的浏览器名选进程名（`msedge` / `chrome`） | 想指定就看 `browser_status op=hello` 的 `browser.name` |
| **浏览器缩放 ≠ 100%** | 元素截图按真实 `devicePixelRatio` 换算，无需手动处理 | 若仍截歪，用 `op=tab` + 自己裁剪兜底 |
| **DSH 版本不同** | 工具方法基本一致；若 `inputTriggers` 不存在，`@` 候选不出现 | 面板与所有工具照常，只是少一个入口；工具描述前缀 `[whale v1.0.2]` 可用于确认加载的是哪版 |
| **端口被占用** | 自动顺延 43191–43194 | 或改 `cordis.patch.yml` 的 `port` |
| **扩展 ID 变了**（换路径/换机器） | 新机器是全新数据目录，会自动配对 | 若**复用了旧的数据目录**（`<DSH_HOME>/browser-whale/`），配对会 409：删掉 `pair.json` 重连，或在扩展弹窗点「强制重新配对」 |
| **同一个标签被 DevTools 占着** | 挂调试器失败（`ATTACH_FAILED`） | 关掉 DevTools 再试 |
| **`edge://` 内部页面** | 读不到 DOM（Chrome 限制） | 用 `op=tab` 整窗截图 + `browser_chrome op=api` 改配置 |

---

## 6. 数据放在哪

```
<DSH_HOME>\browser-whale\      （未设 DSH_HOME 时是 %USERPROFILE%\.dsh\browser-whale）
    token          扩展的长期凭据（32 hex）
    pair.json      已配对的扩展 id / 浏览器版本
    captures\      所有截图
```

**换机器不需要拷这个目录**——重新配对更干净。里面可能含你页面截图，注意别外传。

---

## 7. 排错

| 现象 | 先看这里 |
| --- | --- |
| `browser_status` 说没连上 | `edge://extensions` 里扩展有没有报错；点扩展图标看端口是不是 43190 |
| `/health` 打不开 | DSH 里插件是否启用；端口是否被顺延（看 DSH 日志 `[browser-whale]`） |
| 工具列表里没有 `browser_*` | 插件没激活；看 DSH 插件页那一行是否 failed |
| 截图一直超时 | 确认窗口不是最小化（1.0.1 起会自动恢复，仍失败就手动恢复） |
| 验证码读不对 | 用 `browser_see op=captcha`（自动找图 + 三版对比）；真·人机验证会直接提示需要人工 |

更细的坑见 [`docs/PITFALLS.md`](docs/PITFALLS.md)，两端协议见 [`docs/PROTOCOL.md`](docs/PROTOCOL.md)。
