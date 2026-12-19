// dev/exp-targetid.mjs — 实验：chrome.debugger 能否用 targetId 挂上 edge:// 内部页面
//
// 目的：capture.tab 的降级路径依赖 chrome.tabs.captureVisibleTab，而它对内部页报
//   "The 'activeTab' permission is not in effect because this extension has not been invoked."
// 我们要确认：debugger 的 targetId 形态能不能绕过这个限制。
//
// 做法：真 Edge + 临时 profile + --load-extension，连 CDP 到扩展 SW，
// 在 SW 里直接 await chrome.debugger.*（不经过扩展自己的封装），打印原始报错。
//
// 用法：node dev/exp-targetid.mjs [--cdp-port 9333] [--keep-profile]

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_DIR = path.resolve(__dirname, '..');
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const out = { cdpPort: 9333, keepProfile: false, onChromeUrls: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--cdp-port') out.cdpPort = Number(argv[++i]);
    else if (argv[i] === '--keep-profile') out.keepProfile = true;
    else if (argv[i] === '--on-chrome-urls') out.onChromeUrls = true;
  }
  return out;
}

async function getJson(url, timeoutMs = 2000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ac.signal });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function waitUntil(fn, { timeoutMs = 20000, intervalMs = 250, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`waitUntil 超时：${label}${lastErr ? ' / ' + lastErr.message : ''}`);
}

class CDP {
  constructor(url) {
    this.url = url;
    this.nextId = 0;
    this.pending = new Map();
    this.logs = [];
  }
  async connect() {
    const ws = new WebSocket(this.url);
    this.ws = ws;
    await new Promise((resolve, reject) => {
      const ok = () => { cleanup(); resolve(); };
      const bad = (e) => { cleanup(); reject(new Error('ws: ' + ((e && e.message) || 'error'))); };
      const cleanup = () => { ws.removeEventListener('open', ok); ws.removeEventListener('error', bad); };
      ws.addEventListener('open', ok);
      ws.addEventListener('error', bad);
    });
    ws.addEventListener('message', (ev) => {
      let m;
      try { m = JSON.parse(String(ev.data)); } catch { return; }
      if (m.id && this.pending.has(m.id)) {
        const p = this.pending.get(m.id);
        this.pending.delete(m.id);
        clearTimeout(p.timer);
        m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
      } else if (m.method === 'Runtime.consoleAPICalled') {
        this.logs.push((m.params.args || []).map((a) => a.value ?? a.description).join(' '));
      }
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.nextId;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('cdp timeout ' + method)); }, 30000);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify(payload));
    });
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const result = { steps: [] };
  const step = (name, ok, detail) => {
    result.steps.push({ name, ok, detail });
    console.log(`\n=== ${name} === ${ok ? '✅' : '❌'}`);
    if (detail !== undefined) console.log(typeof detail === 'string' ? detail : JSON.stringify(detail, null, 2));
  };

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-exp-'));
  const edgeArgs = [
    `--remote-debugging-port=${args.cdpPort}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-allow-origins=*',
    '--disable-features=DisableLoadExtensionCommandLineSwitch',
    `--load-extension=${EXT_DIR}`,
    `--disable-extensions-except=${EXT_DIR}`,
    '--window-size=1280,860',
    '--window-position=40,40',
    'about:blank',
  ];
  if (args.onChromeUrls) {
    edgeArgs.unshift('--extensions-on-chrome-urls');
    console.log('[exp] 额外启用 --extensions-on-chrome-urls');
  }
  console.log('Edge: ' + EDGE);
  console.log('args: ' + edgeArgs.join(' '));
  const edge = spawn(EDGE, edgeArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
  const edgeErr = [];
  edge.stderr.on('data', (d) => edgeErr.push(String(d).trim()));

  let cdp = null;
  try {
    const version = await waitUntil(() => getJson(`http://127.0.0.1:${args.cdpPort}/json/version`), { timeoutMs: 30000, label: 'cdp' });
    console.log('browser: ' + version.Browser);
    cdp = new CDP(version.webSocketDebuggerUrl);
    await cdp.connect();

    const swTarget = await waitUntil(
      async () => {
        const { targetInfos } = await cdp.send('Target.getTargets');
        return targetInfos.find((t) => t.type === 'service_worker' && /chrome-extension:\/\/[a-p]{32}\/background\.js/.test(t.url || '')) || null;
      },
      { timeoutMs: 25000, label: 'extension sw target' },
    );
    const extId = /chrome-extension:\/\/([a-p]{32})\//.exec(swTarget.url)[1];
    console.log('extension id: ' + extId);
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: swTarget.targetId, flatten: true });
    await cdp.send('Runtime.enable', {}, sessionId);

    const evalSw = async (expression, awaitPromise = true) => {
      const res = await cdp.send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true, userGesture: false }, sessionId);
      if (res.exceptionDetails) throw new Error('eval 异常: ' + JSON.stringify(res.exceptionDetails).slice(0, 400));
      return res.result ? res.result.value : undefined;
    };

    // 打开一个 edge://version
    const created = await cdp.send('Target.createTarget', { url: 'edge://version' });
    console.log('Target.createTarget(edge://version) → ' + created.targetId);
    await sleep(2500);

    // 1) getTargets 里能不能看到内部页 target
    const targets = await evalSw(`(async () => {
      const list = await chrome.debugger.getTargets();
      return JSON.stringify(list.map(t => ({
        id: t.id, type: t.type, url: t.url, title: t.title,
        attached: t.attached, tabId: (typeof t.tabId === 'number' ? t.tabId : null),
        hasTabIdProp: 'tabId' in t,
        keys: Object.keys(t)
      })));
    })()`);
    const targetList = JSON.parse(targets);
    result.targetsSample = targetList;
    const internalTargets = targetList.filter((t) => /^edge:\/\//i.test(t.url || ''));
    step('chrome.debugger.getTargets() 是否能看到 edge:// target', internalTargets.length > 0, {
      total: targetList.length,
      internalTargets,
      sampleKeys: targetList[0] ? targetList[0].keys : [],
    });

    if (!internalTargets.length) {
      throw new Error('getTargets 里没有 edge:// target，实验无法继续');
    }
    const target = internalTargets[0];
    result.target = target;

    // 2) 用 targetId 直接 attach
    const attachRes = await evalSw(`(async () => {
      try {
        await chrome.debugger.attach({ targetId: ${JSON.stringify(target.id)} }, '1.3');
        return 'ATTACH_OK';
      } catch (e) {
        return 'ATTACH_ERR: ' + (e && e.message);
      }
    })()`);
    result.attach = attachRes;
    step('chrome.debugger.attach({targetId}) 到 edge:// 页面', attachRes === 'ATTACH_OK', attachRes);

    if (attachRes === 'ATTACH_OK') {
      // 2.1 Runtime.evaluate 读 document.title
      const evalRes = await evalSw(`(async () => {
        try {
          const r = await chrome.debugger.sendCommand({ targetId: ${JSON.stringify(target.id)} }, 'Runtime.evaluate',
            { expression: 'document.title', returnByValue: true });
          return 'EVAL_OK: ' + JSON.stringify(r);
        } catch (e) {
          return 'EVAL_ERR: ' + (e && e.message);
        }
      })()`);
      result.runtimeEvaluate = evalRes;
      step('sendCommand({targetId}) Runtime.evaluate document.title', evalRes.startsWith('EVAL_OK'), evalRes);

      // 2.2 Page.captureScreenshot
      const shotRes = await evalSw(`(async () => {
        try {
          const r = await chrome.debugger.sendCommand({ targetId: ${JSON.stringify(target.id)} }, 'Page.captureScreenshot', { format: 'png' });
          return 'SHOT_OK: ' + (r && r.data ? r.data.length : 0) + ' chars, head=' + (r && r.data ? r.data.slice(0, 24) : '');
        } catch (e) {
          return 'SHOT_ERR: ' + (e && e.message);
        }
      })()`);
      result.captureScreenshot = shotRes;
      step('sendCommand({targetId}) Page.captureScreenshot', shotRes.startsWith('SHOT_OK'), shotRes);

      // 2.3 事件：onEvent 的 source 里是 targetId 还是 tabId？
      const eventProbe = await evalSw(`(async () => {
        const seen = [];
        const listener = (source, method) => { seen.push({ source, method }); };
        chrome.debugger.onEvent.addListener(listener);
        try {
          await chrome.debugger.sendCommand({ targetId: ${JSON.stringify(target.id)} }, 'Runtime.enable', {});
          await chrome.debugger.sendCommand({ targetId: ${JSON.stringify(target.id)} }, 'Runtime.evaluate', { expression: 'console.warn("target-id-experiment", 7*6)' });
          await new Promise(r => setTimeout(r, 900));
        } catch (e) {
          return JSON.stringify({ error: String(e && e.message), seen });
        } finally {
          chrome.debugger.onEvent.removeListener(listener);
        }
        return JSON.stringify({ seen });
      })()`);
      result.eventSource = eventProbe;
      step('onEvent 的 source 形态（targetId / tabId）', true, eventProbe);

      // 2.4 detach
      const detachRes = await evalSw(`(async () => {
        try { await chrome.debugger.detach({ targetId: ${JSON.stringify(target.id)} }); return 'DETACH_OK'; }
        catch (e) { return 'DETACH_ERR: ' + (e && e.message); }
      })()`);
      result.detach = detachRes;
      step('chrome.debugger.detach({targetId})', detachRes === 'DETACH_OK', detachRes);
    }

    // 3) 对照：tabId 形态挂 edge:// tab 的原始报错
    const tabIdRes = await evalSw(`(async () => {
      const tabs = await chrome.tabs.query({});
      const t = tabs.find(x => /^edge:\\/\\//i.test(x.url || ''));
      if (!t) return 'NO_EDGE_TAB';
      try { await chrome.debugger.attach({ tabId: t.id }, '1.3'); return 'TAB_ATTACH_OK tabId=' + t.id; }
      catch (e) { return 'TAB_ATTACH_ERR: ' + (e && e.message); }
    })()`);
    result.tabAttach = tabIdRes;
    step('对照：attach({tabId}) 到同一个 edge:// tab', tabIdRes.startsWith('TAB_ATTACH_OK'), tabIdRes);

    // 4) 对照：captureVisibleTab 的原始报错
    const visRes = await evalSw(`(async () => {
      const tabs = await chrome.tabs.query({});
      const t = tabs.find(x => /^edge:\\/\\//i.test(x.url || ''));
      if (!t) return 'NO_EDGE_TAB';
      try {
        await chrome.tabs.update(t.id, { active: true });
        if (t.windowId !== undefined) await chrome.windows.update(t.windowId, { focused: true });
        await new Promise(r => setTimeout(r, 400));
        const dataUrl = await chrome.tabs.captureVisibleTab(t.windowId, { format: 'png' });
        return 'VISIBLE_OK: ' + (dataUrl ? dataUrl.length : 0);
      } catch (e) { return 'VISIBLE_ERR: ' + (e && e.message); }
    })()`);
    result.captureVisibleTab = visRes;
    step('对照：chrome.tabs.captureVisibleTab 对 edge:// tab', visRes.startsWith('VISIBLE_OK'), visRes);
  } finally {
    try { cdp && cdp.ws && cdp.ws.close(); } catch {}
    spawnSync('taskkill', ['/PID', String(edge.pid), '/T', '/F'], { stdio: 'ignore' });
    if (!args.keepProfile) {
      for (let i = 0; i < 5; i += 1) {
        try { fs.rmSync(profileDir, { recursive: true, force: true }); break; } catch { await sleep(300); }
      }
    } else {
      console.log('profile kept: ' + profileDir);
    }
  }

  const out = path.join(os.tmpdir(), 'whale-exp-targetid.json');
  fs.writeFileSync(out, JSON.stringify(result, null, 2));
  console.log('\n结论 JSON: ' + out);
  const attachOk = (result.attach || '').startsWith('ATTACH_OK');
  console.log(`\n>>> targetId attach: ${attachOk ? '成功' : '失败'}`);
  console.log('>>> Runtime.evaluate: ' + (result.runtimeEvaluate || '(未测)'));
  console.log('>>> Page.captureScreenshot: ' + (result.captureScreenshot || '(未测)'));
  console.log('>>> 对照 tabId attach: ' + (result.tabAttach || ''));
  console.log('>>> 对照 captureVisibleTab: ' + (result.captureVisibleTab || ''));
  if (edgeErr.length) console.log('\nEdge stderr 尾部:\n' + edgeErr.slice(-8).join('\n'));
}

main().catch((err) => {
  console.error('实验失败: ' + (err && err.stack ? err.stack : err));
  process.exitCode = 1;
});
