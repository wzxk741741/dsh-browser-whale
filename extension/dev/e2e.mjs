// dev/e2e.mjs — 真实 Edge 端到端自测
//
// 做四件事：
//   1) 起一个零依赖 mock host（实现 PROTOCOL v1）
//   2) 用临时 profile 启动真实 Edge，--load-extension 加载本扩展
//   3) 连 CDP（浏览器端点），找到扩展的 service_worker target，读 globalThis.__whaleStats
//   4) 通过 mock host 下发命令，逐项验证 system.hello / chrome.invoke(tabs.*) /
//      capture.tab / debugger.attach / debugger.send / debugger.events / 错误码
//
// 用法：
//   node dev/e2e.mjs                 # 默认端口 43190，CDP 端口 9333
//   node dev/e2e.mjs --port 43191 --cdp-port 9334 --keep-profile
//
// 说明：Edge 窗口会短暂出现（需要真实可见 tab 才能测 captureVisibleTab），跑完自动关闭。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createBridge } from './mock-host.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_DIR = path.resolve(__dirname, '..');
const DEFAULT_PORT = 43190;
const DEFAULT_CDP_PORT = 9333;
const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const out = {
    port: DEFAULT_PORT,
    cdpPort: DEFAULT_CDP_PORT,
    edge: null,
    keepProfile: false,
    verbose: false,
    headless: false,
    withSwReload: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--port') out.port = Number(argv[++i]);
    else if (a === '--cdp-port') out.cdpPort = Number(argv[++i]);
    else if (a === '--edge') out.edge = argv[++i];
    else if (a === '--keep-profile') out.keepProfile = true;
    else if (a === '--verbose') out.verbose = true;
    else if (a === '--headless') out.headless = true;
    else if (a === '--with-sw-reload') out.withSwReload = true;
  }
  return out;
}

async function waitUntil(fn, { timeoutMs = 20000, intervalMs = 200, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`waitUntil 超时：${label}${lastErr ? `（最后错误：${lastErr.message}）` : ''}`);
}

async function getJson(url, timeoutMs = 2000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ac.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function isPortFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => server.close(() => resolve(true)));
    server.listen(port, host);
  });
}

function pickFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// ---------------------------------------------------------------------------
// 极简 CDP 客户端（Node 24 内置 WebSocket，零依赖）
// ---------------------------------------------------------------------------
class CDP {
  constructor(url) {
    this.url = url;
    this.ws = null;
    this.nextId = 0;
    this.pending = new Map();
    this.consoleLogs = [];
    this.closed = false;
  }

  async connect() {
    const ws = new WebSocket(this.url);
    this.ws = ws;
    await new Promise((resolve, reject) => {
      const onOpen = () => {
        cleanup();
        resolve();
      };
      const onError = (ev) => {
        cleanup();
        reject(new Error(`WebSocket 连接失败：${(ev && ev.message) || 'unknown'}`));
      };
      const cleanup = () => {
        ws.removeEventListener('open', onOpen);
        ws.removeEventListener('error', onError);
      };
      ws.addEventListener('open', onOpen);
      ws.addEventListener('error', onError);
    });
    ws.addEventListener('message', (ev) => this.onMessage(ev.data));
    ws.addEventListener('close', () => {
      this.closed = true;
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error('CDP 连接已关闭'));
      }
      this.pending.clear();
    });
  }

  onMessage(data) {
    let msg;
    try {
      msg = JSON.parse(String(data));
    } catch {
      return;
    }
    if (msg.id && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(`${msg.error.message}${msg.error.data ? ' · ' + msg.error.data : ''}`));
      else p.resolve(msg.result);
      return;
    }
    if (msg.method === 'Runtime.consoleAPICalled') {
      const args = (msg.params && msg.params.args) || [];
      this.consoleLogs.push(args.map((a) => a.value ?? a.description ?? a.type).join(' '));
      if (this.consoleLogs.length > 200) this.consoleLogs.shift();
    } else if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params && msg.params.exceptionDetails;
      this.consoleLogs.push('[exception] ' + (d && (d.text || (d.exception && d.exception.description))));
    }
  }

  send(method, params = {}, sessionId) {
    if (this.closed) return Promise.reject(new Error('CDP 连接已关闭'));
    const id = ++this.nextId;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 超时：${method}`));
      }, 30000);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify(payload));
    });
  }

  close() {
    try {
      this.ws && this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: !!ok, detail });
  const mark = ok ? 'PASS' : 'FAIL';
  let line = `[${mark}] ${name}`;
  if (detail !== undefined) {
    const text = typeof detail === 'string' ? detail : JSON.stringify(detail);
    line += `\n          ${text.length > 600 ? text.slice(0, 600) + '…' : text}`;
  }
  console.log(line);
}
function note(msg) {
  console.log(`[info] ${msg}`);
}
function warn(msg) {
  console.log(`[warn] ${msg}`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const edgeExe = args.edge || EDGE_CANDIDATES.find((p) => fs.existsSync(p));
  if (!edgeExe) throw new Error(`找不到 Edge，试过：\n${EDGE_CANDIDATES.join('\n')}`);

  const summary = {
    edge: edgeExe,
    extDir: EXT_DIR,
    startedAt: new Date().toISOString(),
  };

  // ---- 1. mock host ----
  const preferredFree = await isPortFree(args.port);
  const bridgePort = preferredFree ? args.port : await pickFreePort();
  const bridge = createBridge({
    port: bridgePort,
    log: args.verbose ? (msg, data) => note(`[mock] ${msg}${data ? ' · ' + data : ''}`) : () => {},
  });
  await bridge.listen();
  note(`mock host 跑在 http://127.0.0.1:${bridge.port}（token ${bridge.token.slice(0, 8)}…）`);
  if (bridge.port !== DEFAULT_PORT) {
    warn(`默认端口 ${DEFAULT_PORT} 被占用，改用 ${bridge.port}；扩展加载后会用 __whaleBridge.applyPort 切端口`);
  }
  summary.mockPort = bridge.port;

  // ---- 2. 启动 Edge ----
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-e2e-'));
  summary.profileDir = profileDir;
  const edgeArgs = [
    `--remote-debugging-port=${args.cdpPort}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-allow-origins=*',
    '--disable-features=DisableLoadExtensionCommandLineSwitch,EdgeSplashScreen',
    `--load-extension=${EXT_DIR}`,
    `--disable-extensions-except=${EXT_DIR}`,
    '--window-size=1280,860',
    '--window-position=40,40',
    'about:blank',
  ];
  if (args.headless) edgeArgs.unshift('--headless=new');
  note(`启动 Edge：${edgeExe}`);
  note(`参数：${edgeArgs.join(' ')}`);
  const edge = spawn(edgeExe, edgeArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
  const edgeOut = [];
  const edgeErr = [];
  edge.stdout.on('data', (d) => {
    const s = String(d).trim();
    if (!s) return;
    edgeOut.push(s);
    if (args.verbose) note('[edge:out] ' + s.slice(0, 500));
  });
  edge.stderr.on('data', (d) => {
    const s = String(d).trim();
    if (!s) return;
    edgeErr.push(s);
    if (args.verbose) note('[edge:err] ' + s.slice(0, 500));
  });

  let cdp = null;
  try {
    // ---- 3. 等 CDP 端口 ----
    const version = await waitUntil(
      async () => getJson(`http://127.0.0.1:${args.cdpPort}/json/version`),
      { timeoutMs: 30000, label: 'Edge CDP /json/version' },
    );
    summary.browser = version.Browser;
    summary.cdpProtocol = version['Protocol-Version'];
    note(`CDP 就绪：${version.Browser}`);
    cdp = new CDP(version.webSocketDebuggerUrl);
    await cdp.connect();

    // ---- 4. 找扩展的 service worker target ----
    let swTarget = null;
    let targetSnapshot = [];
    try {
      swTarget = await waitUntil(
        async () => {
          const { targetInfos } = await cdp.send('Target.getTargets');
          targetSnapshot = targetInfos;
          return (
            targetInfos.find(
              (t) => t.type === 'service_worker' && /chrome-extension:\/\/[a-p]{32}\/background\.js/.test(t.url || ''),
            ) || null
          );
        },
        { timeoutMs: 25000, intervalMs: 300, label: '扩展 service_worker target' },
      );
    } catch (err) {
      warn('没看到扩展的 service_worker target，当前 targets：');
      console.log(JSON.stringify(targetSnapshot.map((t) => ({ type: t.type, url: t.url })), null, 2));
      check('扩展被 Edge --load-extension 加载（SW target 出现）', false, err.message);
      summary.edgeErrTail = edgeErr.slice(-15);
      console.log('\nEdge stderr 尾部：\n' + (edgeErr.slice(-15).join('\n') || '(空)'));
      throw err;
    }
    const extId = /chrome-extension:\/\/([a-p]{32})\//.exec(swTarget.url)[1];
    summary.extId = extId;
    summary.swTargetUrl = swTarget.url;
    check('扩展被 Edge --load-extension 加载（SW target 出现）', true, { type: swTarget.type, url: swTarget.url });

    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: swTarget.targetId, flatten: true });
    await cdp.send('Runtime.enable', {}, sessionId);

    const evalSw = async (expression, { awaitPromise = false, returnByValue = true } = {}) => {
      const res = await cdp.send(
        'Runtime.evaluate',
        { expression, awaitPromise, returnByValue, userGesture: false },
        sessionId,
      );
      if (res.exceptionDetails) {
        const detail = JSON.stringify(res.exceptionDetails);
        throw new Error('SW 内求值异常：' + detail.slice(0, 500));
      }
      return res.result ? res.result.value : undefined;
    };

    // ---- 5. 让扩展连到我们的 mock（端口不同则改配置） ----
    if (bridge.port !== DEFAULT_PORT) {
      const r = await evalSw(
        `(async () => { try { await globalThis.__whaleBridge.applyPort(${bridge.port}, { force: true }); return 'ok'; } catch (e) { return 'ERR: ' + (e && e.message); } })()`,
        { awaitPromise: true },
      );
      note(`applyPort(${bridge.port}) → ${r}`);
    }

    const connected = await bridge.waitForExtension(35000);
    check('扩展连上 mock host（/pair + /ext/poll 长轮询）', connected, {
      extensionId: bridge.state.extensionId,
      tokenFromPair: bridge.state.token === bridge.token,
      lastPollAgoMs: bridge.state.lastPollAt ? Date.now() - bridge.state.lastPollAt : null,
    });
    if (!connected) {
      const statsText = await evalSw('JSON.stringify(globalThis.__whaleStats)').catch(() => '(读不到)');
      warn('扩展未连上，SW stats：' + statsText);
      throw new Error('扩展未连上 mock host');
    }

    // ---- 6. 命令测试 ----
    const run = (method, params, timeoutMs = 30000) => bridge.run(method, params, { timeoutMs });
    const invoke = (p, a = [], timeoutMs = 30000) => run('chrome.invoke', { path: p, args: a }, timeoutMs);

    // 6.1 system.hello
    const hello = await run('system.hello', {}, 10000);
    check(
      'system.hello',
      hello.ok &&
        hello.value &&
        hello.value.extension.id === extId &&
        Array.isArray(hello.value.capabilities) &&
        hello.value.capabilities.includes('debugger'),
      hello.ok ? hello.value : hello.error,
    );

    // 6.2 chrome.invoke → tabs.query
    const tabsQuery = await invoke('tabs.query', [{}]);
    check(
      'chrome.invoke tabs.query',
      tabsQuery.ok && Array.isArray(tabsQuery.value.result) && tabsQuery.value.result.length >= 1,
      tabsQuery.ok ? { count: tabsQuery.value.result.length, first: tabsQuery.value.result[0] && tabsQuery.value.result[0].url } : tabsQuery.error,
    );

    // 6.3 chrome.invoke → tabs.create（内部页 edge://version）
    let internalTabId = null;
    let internalCreatedVia = null;
    const tabCreate = await invoke('tabs.create', [{ url: 'edge://version', active: true }]);
    if (tabCreate.ok && tabCreate.value && tabCreate.value.result && tabCreate.value.result.id) {
      internalTabId = tabCreate.value.result.id;
      internalCreatedVia = 'chrome.tabs.create';
      check('chrome.invoke tabs.create(edge://version)', true, { tabId: internalTabId, url: tabCreate.value.result.url });
    } else {
      check('chrome.invoke tabs.create(edge://version)', false, tabCreate.error);
      // 退化路径：用 CDP 直接开内部页（tabs.create 对 edge:// 可能被浏览器拒绝）
      const created = await cdp.send('Target.createTarget', { url: 'edge://version' });
      note('CDP Target.createTarget 创建 edge://version → ' + created.targetId);
      const found = await waitUntil(
        async () => {
          const r = await invoke('tabs.query', [{ url: 'edge://version*' }]);
          const list = r.ok ? r.value.result : [];
          return list.length ? list[0] : null;
        },
        { timeoutMs: 8000, label: 'edge://version tab 出现在 tabs.query' },
      );
      internalTabId = found.id;
      internalCreatedVia = 'cdp Target.createTarget';
      warn(`tabs.create 内部页失败，改用 CDP 建 tab（tabId=${internalTabId}），后续 capture.tab 仍然测到内部页`);
    }
    summary.internalCreatedVia = internalCreatedVia;

    // 6.4 tabs.waitReady
    if (internalTabId) {
      const ready = await run('tabs.waitReady', { tabId: internalTabId, timeoutMs: 8000 }, 12000);
      check('tabs.waitReady', ready.ok && !!ready.value, ready.ok ? ready.value : ready.error);
    }

    // 6.5 capture.tab（内部页 → visible 分支）
    // 实测 Edge 156：内部页两条路都不可用（扩展不能挂 edge:// 的 debugger，captureVisibleTab 需要 activeTab 手势），
    // 因此这里接受两种结果：拿到 dataUrl（某些环境可行）或一句可读的 CHROME_ERROR（我们实现的降级报错）。
    if (internalTabId) {
      const cap = await run('capture.tab', { tabId: internalTabId, format: 'png', activate: true }, 40000);
      const value = cap.ok ? cap.value : null;
      const dataOk = !!(value && typeof value.dataUrl === 'string' && value.dataUrl.startsWith('data:image/png;base64,') && value.dataUrl.length > 500);
      const readableError = !cap.ok && cap.error && cap.error.code === 'CHROME_ERROR' && /内部页面无法被扩展截图/.test(cap.error.message || '');
      check(
        'capture.tab edge://version（内部页：截图或可读错误）',
        dataOk || readableError,
        dataOk ? { from: value.from, width: value.width, height: value.height, bytes: value.dataUrl.length } : cap.error,
      );
      if (dataOk) {
        const outFile = path.join(os.tmpdir(), 'whale-e2e-edge-version.png');
        fs.writeFileSync(outFile, Buffer.from(value.dataUrl.split(',')[1], 'base64'));
        note(`截图已存：${outFile}`);
        summary.captureInternal = { file: outFile, from: value.from, width: value.width, height: value.height };
      }
    }

    // 6.6 data: 页面 → debugger 分支
    const dataUrl = 'data:text/html,<title>whale-e2e</title><h1 style="font:40px sans-serif">hello whale</h1>';
    const dataTabRes = await invoke('tabs.create', [{ url: dataUrl, active: false }]);
    let dataTabId = null;
    if (dataTabRes.ok && dataTabRes.value && dataTabRes.value.result) {
      dataTabId = dataTabRes.value.result.id;
      check('chrome.invoke tabs.create(data:)', true, { tabId: dataTabId });
    } else {
      check('chrome.invoke tabs.create(data:)', false, dataTabRes.error);
    }

    if (dataTabId) {
      const ready = await run('tabs.waitReady', { tabId: dataTabId, timeoutMs: 8000 }, 12000);
      check('tabs.waitReady(data:)', ready.ok && ready.value && ready.value.ready === true, ready.ok ? ready.value : ready.error);

      const attach = await run('debugger.attach', { tabId: dataTabId }, 20000);
      check('debugger.attach（data: 页）', attach.ok && attach.value && attach.value.attached === true, attach.ok ? attach.value : attach.error);

      const send = await run('debugger.send', { tabId: dataTabId, method: 'Runtime.evaluate', params: { expression: '6*7', returnByValue: true } }, 20000);
      const evalValue = send.ok && send.value && send.value.result && send.value.result.result ? send.value.result.result.value : undefined;
      check('debugger.send Runtime.evaluate（6*7=42）', send.ok && evalValue === 42, send.ok ? { value: evalValue } : send.error);

      // 触发 console 事件，再读 debugger.events 证明事件缓冲工作
      await run('debugger.send', { tabId: dataTabId, method: 'Runtime.evaluate', params: { expression: 'console.warn("whale-e2e-console", 1+1)' } }, 20000).catch(() => {});
      await sleep(600);
      const ev = await run('debugger.events', { tabId: dataTabId, afterSeq: 0, limit: 100 }, 20000);
      const events = ev.ok && ev.value ? ev.value.events : [];
      const consoleEvents = events.filter((e) => e.method === 'Runtime.consoleAPICalled');
      check(
        'debugger.events（缓冲 Runtime.consoleAPICalled）',
        ev.ok && events.length > 0 && consoleEvents.length > 0 && typeof ev.value.nextSeq === 'number',
        ev.ok ? { total: events.length, consoleEvents: consoleEvents.length, methods: [...new Set(events.map((e) => e.method))], nextSeq: ev.value.nextSeq } : ev.error,
      );

      const capDbg = await run('capture.tab', { tabId: dataTabId, format: 'png' }, 40000);
      const capVal = capDbg.ok ? capDbg.value : null;
      const dbgShotOk = !!(capVal && typeof capVal.dataUrl === 'string' && capVal.dataUrl.startsWith('data:image/png;base64,') && capVal.from === 'debugger' && capVal.width > 0);
      check('capture.tab data: 页（debugger 分支）', dbgShotOk, capDbg.ok ? { from: capVal.from, width: capVal.width, height: capVal.height, bytes: capVal.dataUrl.length } : capDbg.error);
      if (dbgShotOk) {
        const outFile = path.join(os.tmpdir(), 'whale-e2e-data-page.png');
        fs.writeFileSync(outFile, Buffer.from(capVal.dataUrl.split(',')[1], 'base64'));
        note(`截图已存：${outFile}`);
        summary.captureData = { file: outFile, from: capVal.from, width: capVal.width, height: capVal.height };
      }

      const targets = await run('debugger.targets', {}, 15000);
      const targetList = targets.ok && targets.value ? targets.value.targets : [];
      const pageTarget = targetList.find((t) => t.type === 'page' && t.tabId === dataTabId) || null;
      check(
        'debugger.targets（含 attached / tabId）',
        targets.ok && targetList.length > 0 && !!pageTarget && typeof pageTarget.tabId === 'number',
        targets.ok ? { count: targetList.length, dataPageTarget: pageTarget } : targets.error,
      );

      const detach = await run('debugger.detach', { tabId: dataTabId }, 15000);
      check('debugger.detach', detach.ok && detach.value && detach.value.ok === true, detach.ok ? detach.value : detach.error);

      // targetId 形态（对齐 chrome.debugger 原生；内部页同样挂不上，普通页可用）
      if (pageTarget) {
        const at = await run('debugger.attach', { targetId: pageTarget.id }, 20000);
        check('debugger.attach({targetId}) 普通页', at.ok && at.value && at.value.attached === true, at.ok ? at.value : at.error);

        const sd = await run('debugger.send', { targetId: pageTarget.id, method: 'Runtime.evaluate', params: { expression: '1+1', returnByValue: true } }, 20000);
        const sdValue = sd.ok && sd.value && sd.value.result && sd.value.result.result ? sd.value.result.result.value : undefined;
        check('debugger.send({targetId})', sd.ok && sdValue === 2, sd.ok ? { value: sdValue } : sd.error);

        await run('debugger.send', { targetId: pageTarget.id, method: 'Runtime.evaluate', params: { expression: 'console.log("targetid-events", 3)' } }, 20000).catch(() => {});
        await sleep(600);
        const evx = await run('debugger.events', { targetId: pageTarget.id, afterSeq: 0, limit: 50 }, 15000);
        const evxEvents = evx.ok && evx.value ? evx.value.events : [];
        check(
          'debugger.events({targetId})',
          evx.ok && evxEvents.some((e) => e.method === 'Runtime.consoleAPICalled'),
          evx.ok ? { count: evxEvents.length, methods: [...new Set(evxEvents.map((e) => e.method))] } : evx.error,
        );

        const dtx = await run('debugger.detach', { targetId: pageTarget.id }, 15000);
        check('debugger.detach({targetId})', dtx.ok && dtx.value && dtx.value.ok === true, dtx.ok ? dtx.value : dtx.error);
      }
    }

    // 6.7 错误码
    const forbidden = await invoke('debugger.attach', [{ tabId: 1 }]);
    check('错误码 FORBIDDEN_API（chrome.invoke debugger.attach）', !forbidden.ok && forbidden.error && forbidden.error.code === 'FORBIDDEN_API', forbidden.ok ? '意外成功' : forbidden.error);

    const unsupported = await invoke('scripting.executeScript', [{ target: { tabId: 1 }, func: 'return document.title' }]);
    check('错误码 UNSUPPORTED_ARGS（executeScript 字符串 func）', !unsupported.ok && unsupported.error && unsupported.error.code === 'UNSUPPORTED_ARGS', unsupported.ok ? '意外成功' : unsupported.error);

    const unknown = await run('tabs.nope', {}, 10000);
    check('错误码 UNKNOWN_METHOD', !unknown.ok && unknown.error && unknown.error.code === 'UNKNOWN_METHOD', unknown.ok ? '意外成功' : unknown.error);

    const noTab = await run('tabs.waitReady', { tabId: 987654321, timeoutMs: 1000 }, 10000);
    check('错误码 NO_TAB', !noTab.ok && noTab.error && noTab.error.code === 'NO_TAB', noTab.ok ? '意外成功' : noTab.error);

    // 6.8 读扩展 SW 里的统计，证明「它自己认为连上了」
    const statsText = await evalSw('JSON.stringify(globalThis.__whaleStats)');
    const statsObj = JSON.parse(statsText);
    summary.swStats = statsObj;
    note('扩展 SW 内 globalThis.__whaleStats：');
    console.log(JSON.stringify(statsObj, null, 2));
    check(
      'SW 内统计：配对成功 + 轮询过 + 执行过命令',
      statsObj.pairOk >= 1 && statsObj.pollCount >= 1 && statsObj.commands >= 10,
      { pairOk: statsObj.pairOk, pollCount: statsObj.pollCount, commands: statsObj.commands, lastError: statsObj.lastError },
    );

    summary.mockCounters = {
      commandsServed: bridge.state.commandsServed,
      resultsReceived: bridge.state.resultsReceived,
      orphanResults: bridge.state.orphanResults,
      runTimeouts: bridge.state.runTimeouts,
    };
    note('mock host 计数：' + JSON.stringify(summary.mockCounters));
    check(
      'mock host 收到结果数与下发命令数一致',
      bridge.state.resultsReceived === bridge.state.commandsServed && bridge.state.runTimeouts === 0,
      summary.mockCounters,
    );

    if (args.withSwReload) {
      note('测试 SW 重启后的 token 复用（chrome.runtime.reload）…');
      const beforeStats = JSON.parse(await evalSw('JSON.stringify(globalThis.__whaleStats)'));
      const reloadAt = Date.now();
      await evalSw('setTimeout(() => chrome.runtime.reload(), 60); "scheduled"', { awaitPromise: false }).catch(() => {});
      const newSw = await waitUntil(
        async () => {
          const { targetInfos } = await cdp.send('Target.getTargets');
          const sw = targetInfos.find(
            (t) => t.type === 'service_worker' && /chrome-extension:\/\/[a-p]{32}\/background\.js/.test(t.url || ''),
          );
          if (!sw || sw.targetId === swTarget.targetId) return null;
          return sw;
        },
        { timeoutMs: 25000, intervalMs: 300, label: 'reload 后新 SW target' },
      );
      const { sessionId: sid2 } = await cdp.send('Target.attachToTarget', { targetId: newSw.targetId, flatten: true });
      await cdp.send('Runtime.enable', {}, sid2);
      const eval2 = async (expr) => {
        const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true }, sid2);
        if (r.exceptionDetails) return undefined;
        return r.result ? r.result.value : undefined;
      };
      // 等新 SW 模块初始化（__whaleStats 出现）
      const statsText = await waitUntil(
        async () => {
          const txt = await eval2('JSON.stringify(globalThis.__whaleStats || null)');
          return txt && txt !== 'null' ? txt : null;
        },
        { timeoutMs: 20000, intervalMs: 300, label: 'reload 后 __whaleStats 出现' },
      );
      // 等宿主侧看到新 SW 的 poll 请求到达
      const pollSeen = await waitUntil(
        async () => bridge.state.lastPollAt > reloadAt,
        { timeoutMs: 25000, intervalMs: 200, label: 'reload 后宿主收到新 poll' },
      );
      const baselineStats = JSON.parse(statsText);
      // 用一条命令证明重连后能正常收命令（也把 pollCount 推起来）
      const afterReloadHello = await run('system.hello', {}, 20000);
      const afterStatsText = await eval2('JSON.stringify(globalThis.__whaleStats)');
      const afterStats = JSON.parse(afterStatsText);
      check(
        'SW 重启后复用 storage 里的 token（不重新 /pair）',
        beforeStats.pairOk >= 1 &&
          baselineStats.pairOk === 0 &&
          baselineStats.tokenPresent === true &&
          afterStats.tokenPresent === true &&
          afterStats.pollCount >= 1 &&
          afterStats.polling === true &&
          afterReloadHello.ok === true,
        {
          beforePairOk: beforeStats.pairOk,
          afterRestartPairOk: baselineStats.pairOk,
          afterPollCount: afterStats.pollCount,
          tokenPresent: afterStats.tokenPresent,
          polling: afterStats.polling,
          newTarget: newSw.targetId !== swTarget.targetId,
          pollSeenAfterReload: !!pollSeen,
          helloAfterReload: afterReloadHello.ok,
        },
      );
    }

    if (cdp.consoleLogs.length) {
      note('SW console 尾部：\n  ' + cdp.consoleLogs.slice(-10).join('\n  '));
    }
  } finally {
    // ---- 7. 清理 ----
    if (args.keepProfile) {
      note(`保留 profile：${profileDir}`);
    }
    try {
      if (cdp) cdp.close();
    } catch {
      /* ignore */
    }
    try {
      spawnSync('taskkill', ['/PID', String(edge.pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      /* ignore */
    }
    await bridge.close().catch(() => {});
    if (!args.keepProfile) {
      for (let i = 0; i < 5; i += 1) {
        try {
          fs.rmSync(profileDir, { recursive: true, force: true });
          break;
        } catch {
          await sleep(300);
        }
      }
    }
  }

  // ---- 8. 汇总 ----
  const failed = checks.filter((c) => !c.ok);
  summary.checks = checks;
  summary.passed = checks.length - failed.length;
  summary.failed = failed.length;
  summary.finishedAt = new Date().toISOString();
  console.log('\n================ 结果汇总 ================');
  for (const c of checks) console.log(`${c.ok ? '✔' : '✘'} ${c.name}`);
  console.log(`\n通过 ${summary.passed}/${checks.length}`);
  if (failed.length) {
    console.log('失败项：');
    for (const c of failed) console.log(`  ✘ ${c.name} → ${JSON.stringify(c.detail)}`);
  }
  const reportFile = path.join(os.tmpdir(), 'whale-e2e-report.json');
  fs.writeFileSync(reportFile, JSON.stringify(summary, null, 2));
  console.log(`\n完整报告：${reportFile}`);
  process.exitCode = failed.length ? 1 : 0;
}

main().catch((err) => {
  console.error('\n[e2e 致命错误] ' + (err && err.stack ? err.stack : err));
  process.exitCode = 1;
});
