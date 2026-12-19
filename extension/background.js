// Whale Browser Bridge — MV3 background service worker
// 契约：docs/PROTOCOL.md（v1）。本 worker 只做「哑管道」：
//   1) 启动即 POST /pair 拿 token（存 chrome.storage.local）
//   2) 进入 /ext/poll 长轮询循环，收到命令后执行、逐条回 /ext/result
//   3) 断线退避 1s→2s→4s→…→15s；chrome.alarms 每 1 分钟兜底唤醒
// 不 eval 宿主字符串，不用 debugger 之外的方式注入脚本。

/* global chrome */

// ============================================================================
// 1. 常量
// ============================================================================

const DEFAULT_PORT = 43190;
const POLL_WAIT_MS = 25000; // 契约 §2.3 推荐值
const POLL_TIMEOUT_MS = POLL_WAIT_MS + 20000;
const PAIR_TIMEOUT_MS = 12000;
const RESULT_TIMEOUT_MS = 12000;
// 每条命令的硬超时：宁可快速失败，也不要让一条卡死的 CDP 命令拖死整条管道。
const COMMAND_TIMEOUT_MS = 20000;
const CAPTURE_TIMEOUT_MS = 12000; // 截图单独收紧：最小化/重页面时 Chrome 会无限挂
const BASE_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 15000;
const KEEPALIVE_ALARM = 'whale-keepalive';
const KEEPALIVE_PERIOD_MIN = 1;
const STORE_PORT = 'whale.port';
const STORE_TOKEN = 'whale.token';
const CAPTURE_VISIBLE_MIN_GAP_MS = 600; // captureVisibleTab 约 2 次/秒
const VISIBLE_SETTLE_MS = 250;
const EVENT_RING_MAX = 500; // 契约 §4.8
const EVENT_METHODS = new Set([
  'Log.entryAdded',
  'Runtime.consoleAPICalled',
  'Runtime.exceptionThrown',
  'Network.requestWillBeSent',
  'Network.responseReceived',
  'Network.loadingFailed',
  'Page.frameNavigated',
  'Page.javascriptDialogOpening',
]);
const KNOWN_ERROR_CODES = new Set([
  'UNKNOWN_METHOD',
  'FORBIDDEN_API',
  'CHROME_ERROR',
  'ATTACH_FAILED',
  'CDP_ERROR',
  'NO_TAB',
  'UNSUPPORTED_ARGS',
  'TIMEOUT',
]);

const MANIFEST = chrome.runtime.getManifest();

// ============================================================================
// 2. 基础工具
// ============================================================================

class WhaleError extends Error {
  constructor(code, message, details) {
    super(message || code);
    this.name = 'WhaleError';
    this.code = code;
    this.details = typeof details === 'string' ? details : '';
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function truncate(text, max) {
  const s = typeof text === 'string' ? text : String(text ?? '');
  if (s.length <= max) return s;
  return s.slice(0, max) + '…';
}

/** 把任意值转成可 JSON 化的纯数据：去掉 undefined / 函数 / 循环引用，Date → ISO 字符串。 */
function toJsonSafe(value, seen = new WeakSet(), depth = 0) {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return value;
  if (type === 'number') return Number.isFinite(value) ? value : null;
  if (type === 'bigint') return value.toString();
  if (type === 'undefined' || type === 'function' || type === 'symbol') return undefined;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (depth > 8) return '[MaxDepth]';
  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  try {
    if (value instanceof Error) {
      return {
        name: String(value.name || 'Error'),
        message: String(value.message || ''),
        stack: truncate(String(value.stack || ''), 4000),
      };
    }
    if (value instanceof Map) {
      const out = {};
      for (const [k, v] of value) {
        const safe = toJsonSafe(v, seen, depth + 1);
        if (safe !== undefined) out[String(k)] = safe;
      }
      return out;
    }
    if (value instanceof Set) {
      const out = [];
      for (const v of value) {
        const safe = toJsonSafe(v, seen, depth + 1);
        out.push(safe === undefined ? null : safe);
      }
      return out;
    }
    if (Array.isArray(value) || ArrayBuffer.isView(value)) {
      const out = [];
      const arr = Array.isArray(value) ? value : Array.from(value);
      for (const v of arr) {
        const safe = toJsonSafe(v, seen, depth + 1);
        out.push(safe === undefined ? null : safe);
      }
      return out;
    }
    // 普通对象
    const out = {};
    for (const key of Object.keys(value)) {
      let v;
      try {
        v = value[key];
      } catch {
        continue;
      }
      const safe = toJsonSafe(v, seen, depth + 1);
      if (safe !== undefined) out[key] = safe;
    }
    return out;
  } catch {
    return String(value);
  } finally {
    seen.delete(value);
  }
}

function errorPayload(err) {
  const code = err && KNOWN_ERROR_CODES.has(err.code) ? err.code : 'CHROME_ERROR';
  const message = String((err && err.message) || err || 'unknown error');
  let details = err && err.details;
  if (typeof details !== 'string' || !details) {
    details = truncate(String((err && err.stack) || ''), 4000);
  }
  return { code, message, details: truncate(details, 4000) };
}

// ============================================================================
// 3. 运行统计（e2e / popup / 排错都用它；同时挂在 globalThis.__whaleStats）
// ============================================================================

const stats = {
  startedAt: Date.now(),
  extId: chrome.runtime.id,
  version: MANIFEST.version,
  manifestVersion: MANIFEST.manifest_version,
  port: DEFAULT_PORT,
  tokenPresent: false,
  pairAttempts: 0,
  pairOk: 0,
  lastPairAt: 0,
  pairDenied: null, // { message, at }
  pollCount: 0,
  pollErrors: 0,
  lastPollAt: 0,
  lastPollOkAt: 0,
  commands: 0,
  resultsPosted: 0,
  resultPostErrors: 0,
  lastCommand: null,
  lastError: '',
  lastErrorAt: 0,
  attachedTabs: [],
  attachedTargets: [],
  eventTabs: [],
  backoffMs: 0,
  polling: false,
};

function recordError(err) {
  stats.lastError = truncate(String((err && err.message) || err || 'error'), 2000);
  stats.lastErrorAt = Date.now();
}

function connectedNow() {
  return !!(stats.tokenPresent && stats.lastPollAt && Date.now() - stats.lastPollAt < 45000);
}

function syncTabStats() {
  const tabIds = [];
  const targetIds = [];
  for (const key of attachedKeys) {
    if (key.startsWith('t:')) tabIds.push(Number(key.slice(2)));
    else if (key.startsWith('x:')) targetIds.push(key.slice(2));
  }
  stats.attachedTabs = tabIds;
  stats.attachedTargets = targetIds;
  stats.eventTabs = Array.from(eventBuffers.keys());
  updateBadge();
}

// ============================================================================
// 4. 配置 / token
// ============================================================================

let currentAbort = null;

async function readConfig() {
  let stored = {};
  try {
    stored = await chrome.storage.local.get([STORE_PORT, STORE_TOKEN]);
  } catch (err) {
    recordError(err);
  }
  const rawPort = Number(stored[STORE_PORT]);
  const port = Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65535 ? rawPort : DEFAULT_PORT;
  const token = typeof stored[STORE_TOKEN] === 'string' ? stored[STORE_TOKEN] : '';
  stats.port = port;
  stats.tokenPresent = !!token;
  return { port, token };
}

async function writeConfig({ port, token }) {
  const patch = {};
  if (Number.isInteger(port) && port > 0 && port <= 65535) patch[STORE_PORT] = port;
  if (typeof token === 'string') patch[STORE_TOKEN] = token;
  if (Object.keys(patch).length) await chrome.storage.local.set(patch);
  if (patch[STORE_PORT]) stats.port = patch[STORE_PORT];
  if (patch[STORE_TOKEN] !== undefined) stats.tokenPresent = !!patch[STORE_TOKEN];
}

async function clearToken() {
  try {
    await chrome.storage.local.remove(STORE_TOKEN);
  } catch (err) {
    recordError(err);
  }
  stats.tokenPresent = false;
}

function baseUrl(port) {
  return `http://127.0.0.1:${port}`;
}

async function fetchWithTimeout(url, init, timeoutMs) {
  const ac = new AbortController();
  const timer = setTimeout(() => {
    try {
      ac.abort(new Error(`timeout after ${timeoutMs}ms`));
    } catch {
      /* ignore */
    }
  }, timeoutMs);
  try {
    return await fetch(url, { cache: 'no-store', ...init, signal: ac.signal });
  } finally {
    clearTimeout(timer);
  }
}

// ============================================================================
// 5. 配对 / 长轮询 / 回结果
// ============================================================================

let pairForcePending = false;
let pollAbort = null;

function detectBrowser() {
  const ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
  const uad = (typeof navigator !== 'undefined' && navigator.userAgentData) || null;
  let name = 'Unknown';
  let version = '';
  const edg = /Edg\/([\d.]+)/.exec(ua);
  const chr = /Chrome\/([\d.]+)/.exec(ua);
  if (edg) {
    name = 'Edge';
    version = edg[1];
  } else if (chr) {
    name = 'Chrome';
    version = chr[1];
  } else if (uad && Array.isArray(uad.brands)) {
    const real = uad.brands.filter((b) => b && !/Not.?A.?Brand/i.test(String(b.brand || '')));
    if (real.length) {
      name = /Edge/i.test(real[0].brand) ? 'Edge' : String(real[0].brand || 'Chromium');
      version = String(real[0].version || '');
    }
  }
  let os = 'unknown';
  const platform = (uad && uad.platform) || '';
  if (/Windows/i.test(platform) || /Windows/i.test(ua)) os = 'win';
  else if (/macOS|Mac OS X/i.test(platform) || /Mac OS X/i.test(ua)) os = 'mac';
  else if (/Android/i.test(platform) || /Android/i.test(ua)) os = 'android';
  else if (/CrOS/i.test(ua)) os = 'cros';
  else if (/Linux/i.test(platform) || /Linux/i.test(ua)) os = 'linux';

  let arch = 'unknown';
  if (/arm64|aarch64/i.test(ua)) arch = 'arm64';
  else if (/x86_64|x64|Win64|WOW64|amd64/i.test(ua)) arch = 'x86-64';
  else if (/i686|i386|x86/i.test(ua)) arch = 'x86';
  return { name, version, ua, os, arch };
}

function browserLabel() {
  const b = detectBrowser();
  return `${b.name}/${b.version}`;
}

async function pair({ force = false } = {}) {
  const cfg = await readConfig();
  const body = {
    extensionId: chrome.runtime.id, // 契约 §4.10 必须带
    version: MANIFEST.version,
    browser: browserLabel(),
  };
  if (force) body.force = true;
  stats.pairAttempts += 1;
  const res = await fetchWithTimeout(
    `${baseUrl(cfg.port)}/pair`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
    PAIR_TIMEOUT_MS,
  );
  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  if (res.status === 409) {
    const message = (json && json.error && json.error.message) || '配对被宿主拒绝（409）';
    stats.pairDenied = { message, at: Date.now() };
    recordError(new Error(message));
    throw new WhaleError('PAIR_DENIED', message, JSON.stringify(toJsonSafe(json) || {}));
  }
  if (!res.ok || !json || !json.ok) {
    const message = (json && json.error && json.error.message) || `pair 失败：HTTP ${res.status}`;
    recordError(new Error(message));
    throw new Error(message);
  }
  const token = String(json.token || '');
  const port = Number(json.port) > 0 ? Number(json.port) : cfg.port;
  await writeConfig({ port, token });
  stats.pairOk += 1;
  stats.lastPairAt = Date.now();
  stats.pairDenied = null;
  stats.lastError = '';
  syncTabStats();
  return { port, token };
}

/** 保证有 token；没有就 pair。返回 null 表示这一轮拿不到连接。 */
async function ensurePaired() {
  const cfg = await readConfig();
  if (cfg.token) return cfg;
  const force = pairForcePending;
  pairForcePending = false;
  try {
    return await pair({ force });
  } catch (err) {
    recordError(err);
    return null;
  }
}

async function pollOnce({ port, token }) {
  const ac = new AbortController();
  pollAbort = ac;
  const timer = setTimeout(() => {
    try {
      ac.abort(new Error('poll timeout'));
    } catch {
      /* ignore */
    }
  }, POLL_TIMEOUT_MS);
  try {
    const res = await fetch(`${baseUrl(port)}/ext/poll?wait=${POLL_WAIT_MS}`, {
      headers: { 'x-whale-token': token },
      cache: 'no-store',
      signal: ac.signal,
    });
    stats.pollCount += 1;
    if (res.status === 204) {
      stats.lastPollAt = Date.now();
      stats.lastPollOkAt = stats.lastPollAt;
      return { status: 204 };
    }
    if (res.status === 401 || res.status === 403) return { status: res.status };
    if (!res.ok) return { status: res.status };
    let json = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    stats.lastPollAt = Date.now();
    stats.lastPollOkAt = stats.lastPollAt;
    const commands = json && Array.isArray(json.commands) ? json.commands : [];
    return { status: 200, commands };
  } finally {
    clearTimeout(timer);
    if (pollAbort === ac) pollAbort = null;
  }
}

function abortPoll() {
  if (pollAbort) {
    try {
      pollAbort.abort(new Error('poll aborted by config change'));
    } catch {
      /* ignore */
    }
    pollAbort = null;
  }
}

async function postResult(result) {
  const cfg = await readConfig();
  if (!cfg.token) return;
  const body = JSON.stringify(result);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await fetchWithTimeout(
        `${baseUrl(cfg.port)}/ext/result`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-whale-token': cfg.token },
          body,
        },
        RESULT_TIMEOUT_MS,
      );
      if (res.status === 401 || res.status === 403) {
        await clearToken();
        return;
      }
      stats.resultsPosted += 1;
      return;
    } catch (err) {
      stats.resultPostErrors += 1;
      recordError(err);
      if (attempt === 0) await sleep(400);
    }
  }
}

// ============================================================================
// 6. chrome.invoke 白名单（契约 §5）
// ============================================================================

const DIRECT_PATHS = new Set(
  `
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
idle.queryState, idle.setDetectionInterval
`
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
);

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function getParentByPath(root, path) {
  const parts = path.split('.');
  let obj = root;
  for (let i = 0; i < parts.length - 1; i += 1) {
    obj = obj ? obj[parts[i]] : undefined;
    if (obj == null) return { parent: undefined, fn: undefined };
  }
  return { parent: obj, fn: obj ? obj[parts[parts.length - 1]] : undefined };
}

function classifyInvokePath(path) {
  const parts = path.split('.');
  if (!path || parts.some((p) => FORBIDDEN_KEYS.has(p) || !p)) return { kind: 'forbidden' };
  if (DIRECT_PATHS.has(path)) return { kind: 'direct' };
  if (parts.length === 2 && parts[0] === 'contentSettings') {
    const target = chrome.contentSettings ? chrome.contentSettings[parts[1]] : undefined;
    return target ? { kind: 'setting', target } : { kind: 'forbidden' };
  }
  if (parts.length === 2 && parts[0] === 'proxy' && parts[1] === 'settings') {
    const target = chrome.proxy ? chrome.proxy.settings : undefined;
    return target ? { kind: 'setting', target } : { kind: 'forbidden' };
  }
  if (
    parts.length === 3 &&
    parts[0] === 'privacy' &&
    (parts[1] === 'network' || parts[1] === 'services' || parts[1] === 'websites')
  ) {
    const ns = chrome.privacy ? chrome.privacy[parts[1]] : undefined;
    const target = ns ? ns[parts[2]] : undefined;
    return target ? { kind: 'setting', target } : { kind: 'forbidden' };
  }
  return { kind: 'forbidden' };
}

/**
 * 调用 chrome.* 函数：优先 promise，回调型 API 自动补 callback。
 * 回调型里通过 chrome.runtime.lastError 报错，必须转成 reject。
 */
function callChrome(fn, thisArg, args) {
  return new Promise((resolve, reject) => {
    const wantsCallback = typeof fn.length === 'number' && fn.length > args.length;
    let settled = false;
    let timer = null;
    const settle = (ok, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (ok) resolve(value);
      else reject(value);
    };
    const callback = (value) => {
      const lastErr = chrome.runtime && chrome.runtime.lastError;
      if (lastErr) settle(false, new Error(lastErr.message || String(lastErr)));
      else settle(true, value);
    };
    let ret;
    try {
      ret = wantsCallback ? fn.apply(thisArg, args.concat([callback])) : fn.apply(thisArg, args);
    } catch (err) {
      if (wantsCallback) {
        try {
          ret = fn.apply(thisArg, args);
        } catch (err2) {
          settle(false, err2);
          return;
        }
      } else {
        settle(false, err);
        return;
      }
    }
    if (ret && typeof ret.then === 'function') {
      ret.then(
        (v) => settle(true, v),
        (e) => settle(false, e),
      );
      return;
    }
    if (!wantsCallback) {
      settle(true, ret);
      return;
    }
    // 回调没来（某些 API 既不回 promise 也不回调）时兜底，避免永久挂住。
    timer = setTimeout(() => settle(true, ret), 25000);
  });
}

function validateExecuteScript(args) {
  const injection = args[0];
  if (!injection || typeof injection !== 'object' || Array.isArray(injection)) {
    throw new WhaleError('UNSUPPORTED_ARGS', 'scripting.executeScript 需要一个 Injection 对象');
  }
  const target = injection.target;
  if (!target || typeof target !== 'object' || !Number.isInteger(Number(target.tabId))) {
    throw new WhaleError('UNSUPPORTED_ARGS', '只支持 { target: { tabId }, func } 形态：target.tabId 必须存在');
  }
  if ('files' in injection) {
    throw new WhaleError('UNSUPPORTED_ARGS', 'files 形式不被支持（只允许 func 形态）');
  }
  if ('code' in injection) {
    throw new WhaleError('UNSUPPORTED_ARGS', '字符串代码注入被拒绝（安全策略：不 eval 宿主字符串）');
  }
  if (typeof injection.func === 'string') {
    throw new WhaleError('UNSUPPORTED_ARGS', 'func 不能是字符串（安全策略：不 eval 宿主字符串）');
  }
  if (typeof injection.func !== 'function') {
    throw new WhaleError(
      'UNSUPPORTED_ARGS',
      'func 必须是真正的函数；经 JSON 传输的源代码无法安全还原，已拒绝',
    );
  }
}

async function invokeSetting(target, args, path) {
  if (!target || typeof target.get !== 'function' || typeof target.set !== 'function') {
    throw new WhaleError('FORBIDDEN_API', `chrome.${path} 不是可读写的 ChromeSetting`);
  }
  if (args.length <= 1) {
    const details = args[0] && typeof args[0] === 'object' ? args[0] : {};
    return callChrome(target.get, target, [details]);
  }
  const setting = args[0] && typeof args[0] === 'object' ? args[0] : {};
  const scope = args[1] && typeof args[1] === 'object' ? args[1] : {};
  const details = { ...scope, ...setting };
  return callChrome(target.set, target, [details]);
}

async function chromeInvoke(params) {
  const path = typeof params.path === 'string' ? params.path.trim() : '';
  const args = Array.isArray(params.args) ? params.args : [];
  if (!path) throw new WhaleError('UNSUPPORTED_ARGS', 'path 必填');
  if (path.split('.').some((p) => FORBIDDEN_KEYS.has(p))) {
    throw new WhaleError('FORBIDDEN_API', `路径非法：${path}`);
  }
  const cls = classifyInvokePath(path);
  if (cls.kind === 'forbidden') {
    throw new WhaleError('FORBIDDEN_API', `路径不在 chrome.invoke 白名单：${path}`);
  }
  if (path === 'scripting.executeScript') validateExecuteScript(args);

  if (cls.kind === 'setting') {
    const value = await invokeSetting(cls.target, args, path);
    return { result: toJsonSafe(value) === undefined ? null : toJsonSafe(value) };
  }

  const { parent, fn } = getParentByPath(chrome, path);
  if (typeof fn !== 'function') {
    throw new WhaleError('FORBIDDEN_API', `chrome.${path} 不可用（缺少权限或不存在）`);
  }
  const value = await callChrome(fn, parent, args);
  const safe = toJsonSafe(value);
  return { result: safe === undefined ? null : safe };
}

// ============================================================================
// 7. debugger 管理（每个 debuggee 一条 Promise 链串行化）
//    debuggee 支持 { tabId }（契约 §4.3 主用）与 { targetId }（chrome.debugger 原生形态）。
//    实测 Edge 156：chrome:// / edge:// 页面用 tabId 或 targetId 都挂不上，
//    报错固定为 "Cannot access chrome:// and edge:// URLs"。
// ============================================================================

const attachedKeys = new Set(); // 't:123' / 'x:<targetId>'
const attachedDebuggees = new Map(); // key -> chrome.debugger.Debuggee
const attachedMeta = new Map(); // key -> { at, enableErrors }
const chainTails = new Map(); // key -> Promise
const eventBuffers = new Map(); // key -> { events: [], nextSeq, dropped }
const targetTabMap = new Map(); // targetId -> tabId（debugger.targets 时顺便缓存）

const tabKey = (tabId) => 't:' + tabId;
const targetKey = (targetId) => 'x:' + targetId;

function serializeKey(key, task) {
  const prev = chainTails.get(key) || Promise.resolve();
  const run = prev.then(task, task);
  const tail = run.catch(() => {});
  chainTails.set(key, tail);
  tail.then(() => {
    if (chainTails.get(key) === tail) chainTails.delete(key);
  });
  return run;
}

function requireTabId(params) {
  const tabId = Number(params && params.tabId);
  if (!Number.isInteger(tabId) || tabId <= 0) {
    throw new WhaleError('UNSUPPORTED_ARGS', 'tabId 必须是正整数');
  }
  return tabId;
}

/** debugger.* 统一入口：给了 targetId 就用 targetId，否则用 tabId。 */
function resolveDebuggee(params) {
  const targetId = params && typeof params.targetId === 'string' ? params.targetId.trim() : '';
  if (targetId) {
    return { debuggee: { targetId }, key: targetKey(targetId), kind: 'target', tabId: null, targetId };
  }
  const tabId = Number(params && params.tabId);
  if (!Number.isInteger(tabId) || tabId <= 0) {
    throw new WhaleError('UNSUPPORTED_ARGS', '需要 tabId（正整数）或 targetId（字符串）');
  }
  return { debuggee: { tabId }, key: tabKey(tabId), kind: 'tab', tabId, targetId: null };
}

function ensureEventBuffer(key) {
  let buf = eventBuffers.get(key);
  if (!buf) {
    buf = { events: [], nextSeq: 1, dropped: 0 };
    eventBuffers.set(key, buf);
  }
  return buf;
}

function appendEvent(key, method, safeParams) {
  const buf = ensureEventBuffer(key);
  const seq = buf.nextSeq;
  buf.nextSeq += 1;
  buf.events.push({ seq, ts: Date.now(), method, params: safeParams === undefined ? null : safeParams });
  while (buf.events.length > EVENT_RING_MAX) {
    buf.events.shift();
    buf.dropped += 1;
  }
}

function clearEventBuffer(key) {
  eventBuffers.delete(key);
  syncTabStats();
}

/** chrome.debugger.onEvent 的 source 里可能带 tabId（tab 形态挂载）或 targetId（targetId 形态挂载）。 */
function sourceKeys(source) {
  const keys = [];
  if (source && Number.isInteger(source.tabId)) keys.push(tabKey(source.tabId));
  if (source && typeof source.targetId === 'string' && source.targetId) keys.push(targetKey(source.targetId));
  return keys;
}

async function enableDomain(debuggee, method, errors) {
  try {
    await chrome.debugger.sendCommand(debuggee, method, {});
  } catch (err) {
    if (errors) errors.push(`${method}: ${String((err && err.message) || err)}`);
  }
}

async function dbgAttachTo(info) {
  if (attachedKeys.has(info.key)) return;
  try {
    await chrome.debugger.attach(info.debuggee, '1.3');
  } catch (err) {
    const message = String((err && err.message) || err || 'attach failed');
    throw new WhaleError('ATTACH_FAILED', message, truncate(String((err && err.stack) || ''), 4000));
  }
  attachedKeys.add(info.key);
  attachedDebuggees.set(info.key, info.debuggee);
  attachedMeta.set(info.key, { at: Date.now(), enableErrors: [] });
  syncTabStats();
  const errors = attachedMeta.get(info.key).enableErrors;
  await enableDomain(info.debuggee, 'Page.enable', errors);
  await enableDomain(info.debuggee, 'Runtime.enable', errors);
  await enableDomain(info.debuggee, 'Log.enable', errors);
  if (errors.length) {
    stats.lastError = truncate('domain enable 失败：' + errors.join('; '), 2000);
    stats.lastErrorAt = Date.now();
  }
}

async function dbgDetachTo(info) {
  try {
    await chrome.debugger.detach(info.debuggee);
  } catch {
    /* 本来就没挂 / tab 已关，按成功处理（契约 §4.4 返回 {ok:true}） */
  }
  attachedKeys.delete(info.key);
  attachedDebuggees.delete(info.key);
  attachedMeta.delete(info.key);
  clearEventBuffer(info.key);
  syncTabStats();
}

async function sendCommandChecked(debuggee, method, params) {
  try {
    return await chrome.debugger.sendCommand(debuggee, method, params || {});
  } catch (err) {
    let details = '';
    try {
      details = JSON.stringify({
        message: err && err.message,
        code: err && err.code,
        data: err && err.data,
      });
    } catch {
      details = String(err);
    }
    throw new WhaleError('CDP_ERROR', String((err && err.message) || err || method), truncate(details, 4000));
  }
}

async function dbgAttachEntry(params) {
  const info = resolveDebuggee(params);
  return serializeKey(info.key, async () => {
    await dbgAttachTo(info);
    if (info.kind === 'tab') return { tabId: info.tabId, attached: true };
    return { targetId: info.targetId, tabId: targetTabMap.get(info.targetId) ?? null, attached: true };
  });
}

async function dbgDetachEntry(params) {
  const info = resolveDebuggee(params);
  return serializeKey(info.key, async () => {
    await dbgDetachTo(info);
    return { ok: true };
  });
}

async function dbgSendEntry(params) {
  const info = resolveDebuggee(params);
  const cdpMethod = typeof params.method === 'string' ? params.method : '';
  if (!cdpMethod) throw new WhaleError('UNSUPPORTED_ARGS', 'method 必填');
  const cdpParams = params.params && typeof params.params === 'object' ? params.params : {};
  return serializeKey(info.key, async () => {
    if (!attachedKeys.has(info.key)) await dbgAttachTo(info); // 顺带兜底：未 attach 时自动挂
    const result = await sendCommandChecked(info.debuggee, cdpMethod, cdpParams);
    const safe = toJsonSafe(result);
    return { result: safe === undefined ? null : safe };
  });
}

async function dbgTargets() {
  let list;
  try {
    list = await chrome.debugger.getTargets();
  } catch (err) {
    throw new WhaleError('CHROME_ERROR', String((err && err.message) || err), truncate(String((err && err.stack) || ''), 4000));
  }
  const targets = (Array.isArray(list) ? list : []).map((t) => {
    const tabId = typeof t.tabId === 'number' ? t.tabId : null;
    if (tabId !== null) targetTabMap.set(String(t.id || ''), tabId);
    return {
      id: String(t.id || ''),
      type: String(t.type || ''),
      title: String(t.title || ''),
      url: String(t.url || ''),
      attached: !!t.attached,
      tabId, // page 类 target 才有；service_worker 等为 null
    };
  });
  return { targets };
}

/** debugger.events 的定位参数：tabId（数字或数字字符串）或 targetId（字符串）。 */
function eventsKeyFromParams(params) {
  const targetId = params && typeof params.targetId === 'string' ? params.targetId.trim() : '';
  if (targetId) return targetKey(targetId);
  const raw = params && params.tabId;
  if (typeof raw === 'string' && raw) return targetKey(raw); // 允许把 targetId 塞在 tabId 字段里
  const tabId = Number(raw);
  if (Number.isInteger(tabId) && tabId > 0) return tabKey(tabId);
  throw new WhaleError('UNSUPPORTED_ARGS', 'debugger.events 需要 tabId（数字）或 targetId（字符串）');
}

async function dbgEvents(params) {
  const key = eventsKeyFromParams(params);
  const afterSeq = Number.isFinite(Number(params.afterSeq)) ? Math.max(0, Math.floor(Number(params.afterSeq))) : 0;
  let limit = Number.isFinite(Number(params.limit)) ? Math.floor(Number(params.limit)) : 100;
  limit = Math.max(1, Math.min(EVENT_RING_MAX, limit));
  const buf = eventBuffers.get(key);
  if (!buf) return { events: [], nextSeq: 1, dropped: 0 };
  const events = buf.events.filter((e) => e.seq > afterSeq).slice(0, limit);
  return {
    events,
    nextSeq: buf.nextSeq,
    dropped: buf.dropped,
  };
}

// 事件订阅：必须在顶层注册，SW 唤醒后依然有效
chrome.debugger.onEvent.addListener((source, method, params) => {
  const keys = sourceKeys(source);
  if (!keys.length) return;
  const m = String(method || '');
  if (!EVENT_METHODS.has(m)) return; // 只缓冲白名单事件，省内存
  try {
    const safeParams = toJsonSafe(params);
    for (const key of keys) appendEvent(key, m, safeParams);
  } catch (err) {
    recordError(err);
  }
});

chrome.debugger.onDetach.addListener((source) => {
  for (const key of sourceKeys(source)) {
    attachedKeys.delete(key);
    attachedDebuggees.delete(key);
    attachedMeta.delete(key);
    eventBuffers.delete(key);
  }
  syncTabStats();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  const key = tabKey(tabId);
  attachedKeys.delete(key);
  attachedDebuggees.delete(key);
  attachedMeta.delete(key);
  eventBuffers.delete(key);
  for (const [targetId, mapped] of targetTabMap) {
    if (mapped === tabId) {
      const xKey = targetKey(targetId);
      attachedKeys.delete(xKey);
      attachedDebuggees.delete(xKey);
      attachedMeta.delete(xKey);
      eventBuffers.delete(xKey);
      targetTabMap.delete(targetId);
    }
  }
  syncTabStats();
});

// ============================================================================
// 8. capture.tab（契约 §4.7 两级策略）
// ============================================================================

let lastVisibleCaptureAt = 0;

function isDebuggableUrl(url) {
  const u = String(url || '');
  return /^(https?|file|data):/i.test(u);
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function jpegSize(bytes) {
  let i = 2;
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) {
      i += 1;
      continue;
    }
    const marker = bytes[i + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    const len = (bytes[i + 2] << 8) | bytes[i + 3];
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return {
        height: (bytes[i + 5] << 8) | bytes[i + 6],
        width: (bytes[i + 7] << 8) | bytes[i + 8],
      };
    }
    i += 2 + len;
  }
  return { width: 0, height: 0 };
}

function imageSizeFromBase64(b64) {
  try {
    // 只解码头部：2048 是 4 的倍数，atob 不会因 padding 报错
    const head = base64ToBytes(String(b64 || '').slice(0, 2048));
    if (head.length > 23 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) {
      return {
        width: (head[16] << 24) | (head[17] << 16) | (head[18] << 8) | head[19],
        height: (head[20] << 24) | (head[21] << 16) | (head[22] << 8) | head[23],
      };
    }
    if (head.length > 3 && head[0] === 0xff && head[1] === 0xd8) return jpegSize(head);
  } catch {
    /* ignore */
  }
  return { width: 0, height: 0 };
}

function imageSizeFromDataUrl(dataUrl) {
  const m = /^data:image\/[a-z0-9.+-]+;base64,(.*)$/is.exec(String(dataUrl || ''));
  if (!m) return { width: 0, height: 0 };
  const body = m[1];
  try {
    const head = base64ToBytes(body.slice(0, 2048));
    if (head.length > 23 && head[0] === 0x89 && head[1] === 0x50) {
      return {
        width: (head[16] << 24) | (head[17] << 16) | (head[18] << 8) | head[19],
        height: (head[20] << 24) | (head[21] << 16) | (head[22] << 8) | head[23],
      };
    }
    if (head.length > 3 && head[0] === 0xff && head[1] === 0xd8) return jpegSize(head);
  } catch {
    /* ignore */
  }
  return { width: 0, height: 0 };
}

async function waitCaptureVisibleSlot() {
  const now = Date.now();
  if (lastVisibleCaptureAt) {
    const gap = now - lastVisibleCaptureAt;
    if (gap < CAPTURE_VISIBLE_MIN_GAP_MS) await sleep(CAPTURE_VISIBLE_MIN_GAP_MS - gap);
  }
  lastVisibleCaptureAt = Date.now();
}

async function callCaptureVisible(windowId, opts) {
  const attempt = async () => {
    if (windowId !== undefined) return chrome.tabs.captureVisibleTab(windowId, opts);
    return chrome.tabs.captureVisibleTab(opts);
  };
  try {
    return await attempt();
  } catch (err) {
    const msg = String((err && err.message) || err || '');
    if (/MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND|rate/i.test(msg)) {
      await sleep(800);
      lastVisibleCaptureAt = Date.now();
      return attempt();
    }
    throw new WhaleError('CHROME_ERROR', msg || 'captureVisibleTab 失败', truncate(String((err && err.stack) || ''), 4000));
  }
}

async function captureVisible(tab, { format, quality, activate }) {
  const tabId = tab.id;
  const windowId = Number.isInteger(tab.windowId) ? tab.windowId : undefined;
  if (activate || tab.active !== true) {
    try {
      await chrome.tabs.update(tabId, { active: true });
    } catch (err) {
      stats.lastError = truncate('capture 激活 tab 失败：' + String((err && err.message) || err), 2000);
    }
    if (windowId !== undefined) {
      try {
        await chrome.windows.update(windowId, { focused: true });
      } catch {
        /* 窗口可能已关闭，忽略 */
      }
    }
    await sleep(VISIBLE_SETTLE_MS);
  }
  await waitCaptureVisibleSlot();
  const opts = { format };
  if (format === 'jpeg' && quality) opts.quality = quality;
  let dataUrl;
  try {
    dataUrl = await callCaptureVisible(windowId, opts);
  } catch (err) {
    if (err instanceof WhaleError) throw err;
    throw new WhaleError('CHROME_ERROR', String((err && err.message) || err), truncate(String((err && err.stack) || ''), 4000));
  }
  let size = imageSizeFromDataUrl(dataUrl);
  if (!size.width || !size.height) {
    try {
      const win = windowId !== undefined ? await chrome.windows.get(windowId) : null;
      size = { width: (win && win.width) || 0, height: (win && win.height) || 0 };
    } catch {
      /* ignore */
    }
  }
  return { dataUrl, from: 'visible', width: size.width, height: size.height };
}

function isInternalUrl(url) {
  return /^(chrome|edge|devtools|chrome-extension|edge-extension|chrome-search|view-source|about):/i.test(String(url || ''));
}

async function captureViaDebugger(tabId, { format, quality, fullPage }) {
  const info = { debuggee: { tabId }, key: tabKey(tabId), kind: 'tab', tabId, targetId: null };
  await dbgAttachTo(info);
  const shotParams = { format };
  if (format === 'jpeg' && quality) shotParams.quality = quality;
  if (fullPage) shotParams.captureBeyondViewport = true;
  const shot = await sendCommandChecked(info.debuggee, 'Page.captureScreenshot', shotParams);
  if (!shot || typeof shot.data !== 'string' || !shot.data) {
    throw new WhaleError('CDP_ERROR', 'Page.captureScreenshot 返回空 data');
  }
  const size = imageSizeFromBase64(shot.data);
  return {
    dataUrl: `data:image/${format};base64,${shot.data}`,
    from: 'debugger',
    width: size.width,
    height: size.height,
  };
}

/** 两级策略都失败时，给一句人能看懂的话（code 仍按契约用 CHROME_ERROR，原文进 details）。 */
function captureFailureError(url, attempts) {
  const parts = attempts.map(
    (a) => `${a.from === 'debugger' ? 'CDP 截图' : 'visible 截图'}：${(a.error && a.error.message) || a.error}`,
  );
  const details = truncate(parts.join('\n'), 4000);
  if (isInternalUrl(url)) {
    return new WhaleError(
      'CHROME_ERROR',
      `内部页面无法被扩展截图（${url}）：Edge/Chrome 不允许扩展对 chrome:// / edge:// 页面挂 debugger` +
        `（Chrome 原文 "Cannot access chrome:// and edge:// URLs"），captureVisibleTab 又要求用户手势授权 activeTab，` +
        `而 service worker 永远拿不到手势。请改用 http(s)/data 页面截图，或让用户先手动点一次扩展图标再试。`,
      details,
    );
  }
  return new WhaleError('CHROME_ERROR', `截图失败：${truncate(parts.join('；'), 1200)}`, details);
}

async function captureTab(params) {
  const tabId = requireTabId(params);
  const fullPage = params.fullPage === true;
  const rawFormat = String(params.format || 'png').toLowerCase();
  const format = rawFormat === 'jpeg' || rawFormat === 'jpg' ? 'jpeg' : 'png';
  const rawQuality = Number(params.quality);
  const quality = Number.isFinite(rawQuality) ? Math.max(1, Math.min(100, Math.round(rawQuality))) : format === 'jpeg' ? 80 : undefined;
  const activate = params.activate === true;
  const opts = { format, quality, fullPage };

  return serializeKey(tabKey(tabId), async () => {
    let tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch (err) {
      throw new WhaleError('NO_TAB', String((err && err.message) || err), truncate(String((err && err.stack) || ''), 4000));
    }
    const url = tab.url || tab.pendingUrl || '';
    const attempts = [];

    // 契约 §4.7 分支 1：http(s)/file/data 且 debugger 挂得上 → CDP 截图
    if (isDebuggableUrl(url)) {
      try {
        return await captureViaDebugger(tabId, opts);
      } catch (err) {
        attempts.push({ from: 'debugger', error: err });
        stats.lastError = truncate('debugger 截图失败，降级 visible：' + String((err && err.message) || err), 2000);
        stats.lastErrorAt = Date.now();
      }
    }

    // 契约 §4.7 分支 2：其余页面（内部页 / 受保护页）→ 激活后 captureVisibleTab
    try {
      return await captureVisible(tab, { format, quality, activate });
    } catch (err) {
      attempts.push({ from: 'visible', error: err });
    }

    // 兜底：某些环境/版本若能挂内部页，这条会成功（实测 Edge 156 不行，保留以便未来生效）
    if (!isDebuggableUrl(url)) {
      try {
        return await captureViaDebugger(tabId, opts);
      } catch (err) {
        attempts.push({ from: 'debugger', error: err });
      }
    }

    throw captureFailureError(url, attempts);
  });
}

// ============================================================================
// 9. tabs.waitReady（契约 §4.9）
// ============================================================================

const WAIT_READY_POLL_MS = 150;

async function tabsWaitReady(params) {
  const tabId = requireTabId(params);
  let timeoutMs = Number(params.timeoutMs);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) timeoutMs = 10000;
  timeoutMs = Math.max(100, Math.min(60000, Math.floor(timeoutMs)));
  const deadline = Date.now() + timeoutMs;
  let status = 'unknown';
  for (;;) {
    let tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch (err) {
      throw new WhaleError('NO_TAB', String((err && err.message) || err), truncate(String((err && err.stack) || ''), 4000));
    }
    status = String(tab.status || 'unknown');
    if (status === 'complete') return { ready: true, status };
    if (Date.now() >= deadline) return { ready: false, status };
    await sleep(WAIT_READY_POLL_MS);
  }
}

// ============================================================================
// 10. system.hello / dispatch
// ============================================================================

async function fullBrowserVersion(fallback) {
  try {
    const uad = typeof navigator !== 'undefined' ? navigator.userAgentData : null;
    if (!uad || typeof uad.getHighEntropyValues !== 'function') return fallback;
    const high = await uad.getHighEntropyValues(['fullVersionList']);
    const list = (high && Array.isArray(high.fullVersionList)) ? high.fullVersionList : [];
    const real = list.filter((b) => b && !/Not.?A.?Brand/i.test(String(b.brand || '')));
    const pick = real.find((b) => /Edge/i.test(String(b.brand || ''))) || real[0];
    return (pick && pick.version) || fallback;
  } catch {
    return fallback;
  }
}

async function hello() {
  const b = detectBrowser();
  const version = await fullBrowserVersion(b.version);
  return {
    extension: {
      id: chrome.runtime.id,
      version: MANIFEST.version,
      manifestVersion: MANIFEST.manifest_version,
    },
    browser: { name: b.name, version, ua: b.ua },
    platform: { os: b.os, arch: b.arch },
    capabilities: ['tabs', 'windows', 'debugger', 'capture', 'chromeApi'],
  };
}

async function dispatch(cmd) {
  const method = String((cmd && cmd.method) || '');
  const params = cmd && cmd.params && typeof cmd.params === 'object' ? cmd.params : {};
  switch (method) {
    case 'system.hello':
      return hello();
    case 'chrome.invoke':
      return chromeInvoke(params);
    case 'debugger.attach':
      return dbgAttachEntry(params);
    case 'debugger.detach':
      return dbgDetachEntry(params);
    case 'debugger.send':
      return dbgSendEntry(params);
    case 'debugger.targets':
      return dbgTargets();
    case 'debugger.events':
      return dbgEvents(params);
    case 'tabs.waitReady':
      return tabsWaitReady(params);
    case 'capture.tab':
      return captureTab(params);
    default:
      throw new WhaleError('UNKNOWN_METHOD', `未知 method：${method || '(空)'}`);
  }
}

function withTimeout(promise, ms, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new WhaleError('TIMEOUT', message)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

async function executeCommand(cmd) {
  const id = cmd ? cmd.id : undefined;
  const method = cmd ? cmd.method : undefined;
  stats.commands += 1;
  stats.lastCommand = { id, method, at: Date.now() };
  const budget = method === 'capture.tab' ? CAPTURE_TIMEOUT_MS : COMMAND_TIMEOUT_MS;
  try {
    const value = await withTimeout(dispatch(cmd), budget, `命令执行超时：${method}`);
    const safe = toJsonSafe(value);
    return { id, ok: true, value: safe === undefined ? null : safe };
  } catch (err) {
    const payload = errorPayload(err);
    if (payload.code === 'TIMEOUT') {
      recordError(err);
      // 超时的 CDP 会话多半已经僵住：best-effort 脱开，下一次 attach 重新来，
      // 否则后续 send 会排在这条永不返回的命令后面一起挂。
      const params = (cmd && cmd.params) || {};
      const tabId = Number(params.tabId);
      if (Number.isInteger(tabId)) {
        void dbgDetachSafe(tabId);
      }
    }
    return { id, ok: false, error: payload };
  }
}

/** 超时兜底：脱开该 tab 的调试器（失败就算了，绝不抛） */
async function dbgDetachSafe(tabId) {
  try {
    const key = tabKey(tabId);
    if (attachedKeys.has(key)) {
      await chrome.debugger.detach({ tabId });
    }
  } catch (err) {
    /* 已经掉了 */
  } finally {
    attachedKeys.delete(tabKey(tabId));
  }
}

/**
 * 一批命令**并发**执行，而不是串行 await。
 * 关键：一条卡死的 debugger.send 不应让同一批里的 tabs.query 也一起卡住。
 * 同一个 tab 上的 CDP 顺序由 dispatch 内部的 serializeKey 保证。
 */
async function handleBatch(commands) {
  await Promise.all(
    commands.map((cmd) =>
      executeCommand(cmd)
        .then(postResult)
        .catch((err) => {
          try {
            recordError(err);
          } catch (e) {
            /* 忽略 */
          }
        }),
    ),
  );
}

// ============================================================================
// 11. 主循环 / 生命周期
// ============================================================================

let loopRunning = false;
let backoffMs = BASE_BACKOFF_MS;

function nextBackoff() {
  const value = backoffMs;
  backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
  stats.backoffMs = backoffMs;
  return value;
}

function resetBackoff() {
  backoffMs = BASE_BACKOFF_MS;
  stats.backoffMs = 0;
}

async function runLoop() {
  if (loopRunning) return;
  loopRunning = true;
  stats.polling = true;
  try {
    for (;;) {
      try {
        const cfg = await ensurePaired();
        if (!cfg) {
          await sleep(nextBackoff());
          continue;
        }
        const startedAt = Date.now();
        const result = await pollOnce(cfg);
        if (result.status === 200) {
          resetBackoff();
          await handleBatch(result.commands);
        } else if (result.status === 204) {
          resetBackoff();
          // Host 立刻回 204 时给一点间隔，避免空转
          if (Date.now() - startedAt < 300) await sleep(250);
        } else if (result.status === 401 || result.status === 403) {
          await clearToken();
          await sleep(500);
        } else {
          throw new Error(`poll 返回 HTTP ${result.status}`);
        }
      } catch (err) {
        stats.pollErrors += 1;
        recordError(err);
        await sleep(nextBackoff());
      }
    }
  } finally {
    loopRunning = false;
    stats.polling = false;
  }
}

function kick(reason) {
  stats.lastKick = { reason, at: Date.now() };
  if (loopRunning) return;
  runLoop().catch((err) => {
    recordError(err);
    loopRunning = false;
    stats.polling = false;
  });
}

function safeActionCall(fn, arg) {
  try {
    const ret = fn(arg);
    if (ret && typeof ret.catch === 'function') ret.catch(() => {});
  } catch {
    /* ignore */
  }
}

function updateBadge() {
  try {
    if (!chrome.action || !chrome.action.setBadgeText) return;
    const connected = connectedNow();
    safeActionCall((v) => chrome.action.setBadgeText(v), { text: connected ? '●' : '○' });
    safeActionCall((v) => chrome.action.setBadgeBackgroundColor(v), { color: connected ? '#1f9d55' : '#8a8f98' });
    safeActionCall((v) => chrome.action.setTitle(v), {
      title: connected
        ? `Whale Bridge 已连接 · 端口 ${stats.port}`
        : `Whale Bridge 未连接 · 端口 ${stats.port}（点开检查）`,
    });
  } catch {
    /* ignore */
  }
}

function installAlarm() {
  try {
    chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: KEEPALIVE_PERIOD_MIN });
  } catch (err) {
    recordError(err);
  }
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (!alarm || alarm.name !== KEEPALIVE_ALARM) return;
    updateBadge();
    kick('alarm');
  });
}

// ---- popup 消息 ----
function statusSnapshot() {
  const cfgPort = stats.port || DEFAULT_PORT;
  const b = detectBrowser();
  return {
    extId: chrome.runtime.id,
    version: MANIFEST.version,
    manifestVersion: MANIFEST.manifest_version,
    port: cfgPort,
    tokenPresent: stats.tokenPresent,
    connected: connectedNow(),
    polling: stats.polling,
    lastPollAt: stats.lastPollAt || 0,
    lastPollAgoMs: stats.lastPollAt ? Date.now() - stats.lastPollAt : null,
    pairAttempts: stats.pairAttempts,
    pairOk: stats.pairOk,
    lastPairAt: stats.lastPairAt || 0,
    pairDenied: stats.pairDenied,
    lastError: stats.lastError || '',
    lastErrorAt: stats.lastErrorAt || 0,
    commands: stats.commands,
    resultsPosted: stats.resultsPosted,
    attachedTabs: stats.attachedTabs || [],
    attachedTargets: stats.attachedTargets || [],
    browser: { name: b.name, version: b.version, ua: b.ua },
    platform: { os: b.os, arch: b.arch },
    backoffMs: stats.backoffMs,
    startedAt: stats.startedAt,
    setupUrl: `http://127.0.0.1:${cfgPort}/setup`,
  };
}

async function applyPort(port, { force = false } = {}) {
  const p = Number(port);
  if (!Number.isInteger(p) || p < 1 || p > 65535) {
    throw new WhaleError('UNSUPPORTED_ARGS', '端口必须是 1-65535 的整数');
  }
  abortPoll();
  await writeConfig({ port: p, token: '' });
  if (force) pairForcePending = true;
  const result = await pair({ force });
  stats.pairDenied = null;
  kick('applyPort');
  return result;
}

function respond(sendResponse, payload) {
  try {
    sendResponse(payload);
  } catch {
    /* popup 已关闭 */
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const type = msg && msg.type;
  if (type === 'whale.status') {
    respond(sendResponse, { ok: true, snapshot: statusSnapshot() });
    return false;
  }
  if (type === 'whale.setPort') {
    (async () => {
      try {
        const r = await applyPort(msg.port, { force: msg.force === true });
        respond(sendResponse, { ok: true, snapshot: statusSnapshot(), pair: r });
      } catch (err) {
        respond(sendResponse, { ok: false, error: String((err && err.message) || err), snapshot: statusSnapshot() });
      }
    })();
    return true;
  }
  if (type === 'whale.pair') {
    (async () => {
      try {
        const r = await pair({ force: msg.force === true });
        kick('popup-pair');
        respond(sendResponse, { ok: true, snapshot: statusSnapshot(), pair: r });
      } catch (err) {
        respond(sendResponse, { ok: false, error: String((err && err.message) || err), snapshot: statusSnapshot() });
      }
    })();
    return true;
  }
  if (type === 'whale.wake') {
    kick('popup-wake');
    respond(sendResponse, { ok: true, snapshot: statusSnapshot() });
    return false;
  }
  return false;
});

chrome.runtime.onInstalled.addListener(() => {
  installAlarm();
  kick('installed');
});
chrome.runtime.onStartup.addListener(() => {
  installAlarm();
  kick('startup');
});

// ============================================================================
// 12. 启动 + 调试钩子（e2e 用 globalThis.__whaleStats 读状态）
// ============================================================================

globalThis.__whaleStats = stats;
globalThis.__whaleBridge = {
  stats,
  snapshot: statusSnapshot,
  applyPort,
  pair,
  kick,
  connectedNow,
};

function bootstrap() {
  installAlarm();
  updateBadge();
  kick('boot');
}

bootstrap();
