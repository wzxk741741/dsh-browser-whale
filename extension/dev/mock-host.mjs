// dev/mock-host.mjs — 给扩展自测用的「假 Host」
// 零依赖，只用 Node 内置模块；实现 PROTOCOL v1 的 /health /pair /ext/poll /ext/result /state。
//
// 两种用法：
//   1) 单独跑：node dev/mock-host.mjs --port 43190
//      然后在 Edge 里加载扩展，终端里用 JSON 行发命令：
//        tabs.query {"active":true}
//        {"method":"system.hello","params":{}}
//   2) 被 e2e.mjs import：createBridge({port}) 后 bridge.run('tabs.query', {...})
import http from 'node:http';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';

const MAX_WAIT_MS = 30000;
const DEFAULT_WAIT_MS = 25000;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const EXT_ID_RE = /^[a-p]{32}$/;
const VERSION = '1.0.0';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function jsonResponse(res, status, payload, extraHeaders = {}) {
  const body = payload === undefined ? '' : JSON.stringify(payload);
  const headers = {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    ...extraHeaders,
  };
  if (status !== 204) headers['content-length'] = Buffer.byteLength(body);
  res.writeHead(status, headers);
  res.end(status === 204 ? undefined : body);
}

function textResponse(res, status, text, contentType = 'text/html; charset=utf-8') {
  const buffer = Buffer.from(text, 'utf8');
  res.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': contentType,
    'content-length': buffer.length,
  });
  res.end(buffer);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error('invalid JSON body: ' + err.message));
      }
    });
    req.on('error', reject);
  });
}

/**
 * 创建一个假 Host。
 * @param {{port?: number, host?: string, token?: string, log?: (msg: string, data?: any) => void}} opts
 */
export function createBridge(opts = {}) {
  const host = opts.host || '127.0.0.1';
  const log = opts.log || (() => {});
  let actualPort = Number(opts.port) > 0 ? Number(opts.port) : 43190;

  let seq = 0;
  let server = null;
  let pendingPoll = null; // { res, timer }
  const queue = [];
  const waiters = new Map(); // id -> { resolve, timer, method }

  const state = {
    name: 'whale-browser',
    version: VERSION,
    token: opts.token || crypto.randomBytes(16).toString('hex'),
    extensionId: null,
    extVersion: null,
    browser: null,
    paired: false,
    lastPollAt: 0,
    pairDenied: null,
    commandsServed: 0,
    resultsReceived: 0,
    orphanResults: 0,
    runTimeouts: 0,
    requests: 0,
    startedAt: Date.now(),
    log: [], // 最近的请求摘要（给 e2e 排错用）
  };

  function note(entry) {
    state.requests += 1;
    state.log.push({ at: Date.now(), ...entry });
    if (state.log.length > 200) state.log.shift();
  }

  function sendCommands(res, commands) {
    state.commandsServed += commands.length;
    log(`dispatch ${commands.length} cmd(s)`, commands.map((c) => `${c.id}:${c.method}`).join(', '));
    jsonResponse(res, 200, { commands });
  }

  function deliver() {
    if (!pendingPoll || queue.length === 0) return;
    const { res, timer } = pendingPoll;
    pendingPoll = null;
    clearTimeout(timer);
    const commands = queue.splice(0, queue.length);
    sendCommands(res, commands);
  }

  function health() {
    return {
      ok: true,
      name: state.name,
      version: state.version,
      extConnected: !!(state.lastPollAt && Date.now() - state.lastPollAt < MAX_WAIT_MS + 5000),
      paired: !!state.extensionId,
    };
  }

  function publicState() {
    return {
      ok: true,
      version: state.version,
      port: actualPort,
      ext: {
        connected: !!(state.lastPollAt && Date.now() - state.lastPollAt < MAX_WAIT_MS + 5000),
        lastPollMs: state.lastPollAt ? Date.now() - state.lastPollAt : null,
        extensionId: state.extensionId,
        version: state.extVersion,
        browser: state.browser,
      },
      counters: {
        commandsServed: state.commandsServed,
        resultsReceived: state.resultsReceived,
        orphanResults: state.orphanResults,
        runTimeouts: state.runTimeouts,
      },
      dataDir: '(mock)',
      extensionPath: '(mock)',
      managed: { running: false, port: null },
    };
  }

  async function handlePair(req, res) {
    const body = await readBody(req);
    const origin = String(req.headers.origin || '');
    const originId = origin.startsWith('chrome-extension://')
      ? origin.slice('chrome-extension://'.length).split('/')[0]
      : null;
    // 契约 §4.10：① Origin 头；② body.extensionId；③ 校验 /^[a-p]{32}$/
    const candidate = originId || String(body.extensionId || '');
    if (!EXT_ID_RE.test(candidate)) {
      note({ path: '/pair', status: 400, reason: 'bad extension id', candidate });
      jsonResponse(res, 400, {
        ok: false,
        error: { code: 'BAD_EXTENSION_ID', message: `extension id 形态不合法：${candidate || '(空)'}` },
      });
      return;
    }
    if (state.extensionId && state.extensionId !== candidate && body.force !== true) {
      const message = `已配对的扩展 id 是 ${state.extensionId}，当前请求来自 ${candidate}`;
      state.pairDenied = { message, at: Date.now() };
      note({ path: '/pair', status: 409, reason: 'PAIR_DENIED', candidate });
      jsonResponse(res, 409, { ok: false, error: { code: 'PAIR_DENIED', message } });
      return;
    }
    const forced = state.extensionId && state.extensionId !== candidate;
    state.extensionId = candidate;
    state.extVersion = body.version || state.extVersion;
    state.browser = body.browser || state.browser;
    state.paired = true;
    state.pairDenied = null;
    note({ path: '/pair', status: 200, extensionId: candidate, forced });
    log(`/pair ok extensionId=${candidate}${forced ? ' (force)' : ''}`);
    jsonResponse(res, 200, { ok: true, token: state.token, port: actualPort });
  }

  function handlePoll(req, res, url) {
    const token = req.headers['x-whale-token'];
    if (token !== state.token) {
      note({ path: '/ext/poll', status: 401 });
      jsonResponse(res, 401, { ok: false, error: { code: 'UNAUTHORIZED', message: 'bad token' } });
      return;
    }
    state.lastPollAt = Date.now();
    state.paired = true;
    note({ path: '/ext/poll', status: 'open' });

    // 契约 §7：同一时刻只保留最新一条等待者，旧的一律立即 204
    if (pendingPoll) {
      const old = pendingPoll;
      pendingPoll = null;
      clearTimeout(old.timer);
      try {
        old.res.writeHead(204, { 'cache-control': 'no-store' });
        old.res.end();
      } catch {
        /* ignore */
      }
    }

    if (queue.length) {
      sendCommands(res, queue.splice(0, queue.length));
      return;
    }

    const rawWait = Number(url.searchParams.get('wait'));
    const waitMs = Number.isFinite(rawWait) && rawWait > 0 ? Math.min(rawWait, MAX_WAIT_MS) : DEFAULT_WAIT_MS;
    const timer = setTimeout(() => {
      if (pendingPoll && pendingPoll.res === res) pendingPoll = null;
      try {
        res.writeHead(204, { 'cache-control': 'no-store' });
        res.end();
      } catch {
        /* ignore */
      }
    }, waitMs);
    pendingPoll = { res, timer };
    res.on('close', () => {
      if (pendingPoll && pendingPoll.res === res) {
        pendingPoll = null;
        clearTimeout(timer);
      }
    });
  }

  async function handleResult(req, res) {
    const token = req.headers['x-whale-token'];
    if (token !== state.token) {
      note({ path: '/ext/result', status: 401 });
      jsonResponse(res, 401, { ok: false, error: { code: 'UNAUTHORIZED', message: 'bad token' } });
      return;
    }
    const body = await readBody(req);
    const id = body.id;
    const waiter = waiters.get(id);
    if (!waiter) {
      state.orphanResults += 1;
      note({ path: '/ext/result', status: 200, orphan: true, id });
      jsonResponse(res, 200, { ok: true });
      return;
    }
    waiters.delete(id);
    clearTimeout(waiter.timer);
    state.resultsReceived += 1;
    if (body.ok) {
      waiter.resolve({ id, ok: true, method: waiter.method, value: body.value });
      log(`result #${id} ${waiter.method} OK`);
    } else {
      waiters.delete(id);
      waiter.resolve({ id, ok: false, method: waiter.method, error: body.error });
      log(`result #${id} ${waiter.method} FAIL ${body.error && body.error.code}: ${body.error && body.error.message}`);
    }
    note({ path: '/ext/result', status: 200, id, ok: !!body.ok });
    jsonResponse(res, 200, { ok: true });
  }

  async function route(req, res) {
    const url = new URL(req.url, `http://${host}:${actualPort}`);
    const pathname = url.pathname;

    if (req.method === 'GET' && pathname === '/health') return jsonResponse(res, 200, health());
    if (req.method === 'GET' && pathname === '/state') {
      return jsonResponse(res, 200, publicState(), { 'access-control-allow-origin': '*' });
    }
    if (req.method === 'GET' && pathname === '/setup') {
      return textResponse(
        res,
        200,
        `<!doctype html><meta charset="utf-8"><title>Whale mock host</title>
<body style="font:14px/1.6 system-ui;background:#0d1420;color:#e8eef7;padding:24px">
<h1>Whale Bridge · mock host</h1>
<p>token: <code>${state.token}</code></p>
<p>extension: <code>${state.extensionId || '(未配对)'}</code></p>
<p>connected: <b>${health().extConnected}</b> · commands: ${state.commandsServed}</p>
<p>这是 e2e 用的假宿主，不是真的 DSH。</p>
</body>`,
      );
    }
    if (req.method === 'POST' && pathname === '/pair') return handlePair(req, res);
    if (req.method === 'GET' && pathname === '/ext/poll') return handlePoll(req, res, url);
    if (req.method === 'POST' && pathname === '/ext/result') return handleResult(req, res);

    // 手工调试用的控制面（只在 127.0.0.1 上）
    if (req.method === 'POST' && pathname === '/ctl/run') {
      const body = await readBody(req);
      const result = await run(body.method, body.params || {}, { timeoutMs: body.timeoutMs });
      return jsonResponse(res, 200, result);
    }
    if (req.method === 'GET' && pathname === '/ctl/log') return jsonResponse(res, 200, state.log);

    jsonResponse(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: `no route for ${req.method} ${pathname}` } });
  }

  /** 下发一条命令，等扩展回结果（永不 reject，统一返回 {id, ok, value|error}）。 */
  function run(method, params = {}, { timeoutMs = 30000 } = {}) {
    const id = ++seq;
    const command = { id, method, params, deadlineMs: Date.now() + timeoutMs };
    const promise = new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!waiters.has(id)) return;
        waiters.delete(id);
        state.runTimeouts += 1;
        log(`timeout #${id} ${method}`);
        resolve({ id, ok: false, method, error: { code: 'TIMEOUT', message: `bridge: no result in ${timeoutMs}ms` } });
      }, timeoutMs + 1500);
      waiters.set(id, { resolve, timer, method });
    });
    queue.push(command);
    deliver();
    return promise;
  }

  async function waitForExtension(timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (state.extensionId && state.lastPollAt && Date.now() - state.lastPollAt < MAX_WAIT_MS + 5000) return true;
      await sleep(100);
    }
    return false;
  }

  async function listen() {
    if (server) return actualPort;
    server = http.createServer((req, res) => {
      route(req, res).catch((err) => {
        log('route error: ' + err.message);
        try {
          jsonResponse(res, 500, { ok: false, error: { code: 'MOCK_ERROR', message: err.message } });
        } catch {
          /* ignore */
        }
      });
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(actualPort, host, () => resolve());
    });
    actualPort = server.address().port;
    return actualPort;
  }

  async function close() {
    for (const waiter of waiters.values()) clearTimeout(waiter.timer);
    waiters.clear();
    if (pendingPoll) {
      clearTimeout(pendingPoll.timer);
      try {
        pendingPoll.res.writeHead(204, { 'cache-control': 'no-store' });
        pendingPoll.res.end();
      } catch {
        /* ignore */
      }
      pendingPoll = null;
    }
    if (!server) return;
    await new Promise((resolve) => server.close(() => resolve()));
    server = null;
  }

  return {
    get port() {
      return actualPort;
    },
    get token() {
      return state.token;
    },
    get state() {
      return state;
    },
    get server() {
      return server;
    },
    listen,
    close,
    run,
    waitForExtension,
    health,
    publicState,
    pending: () => (pendingPoll ? 1 : 0),
  };
}

// ---------------------------------------------------------------------------
// 独立运行（REPL）
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--port') out.port = Number(argv[++i]);
    else if (a === '--token') out.token = argv[++i];
    else if (a === '--help') out.help = true;
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`用法: node dev/mock-host.mjs [--port 43190] [--token <hex>]

启动后会在 Edge 里手动加载 ../extension，扩展会自动 /pair + /ext/poll。
终端里输入（一行一条）：
  tabs.query {"active":true}
  {"method":"capture.tab","params":{"tabId":123}}
  state
  quit
`);
    return;
  }
  const bridge = createBridge({
    port: args.port,
    token: args.token,
    log: (msg, data) => console.log(`[mock] ${msg}${data ? ' · ' + data : ''}`),
  });
  const port = await bridge.listen();
  console.log(`[mock] listening http://127.0.0.1:${port}`);
  console.log(`[mock] token = ${bridge.token}`);
  console.log('[mock] 加载扩展后应自动配对；输入 state / <method> <json> / quit');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
  rl.on('line', async (line) => {
    const text = line.trim();
    if (!text) return;
    if (text === 'quit' || text === 'exit') {
      await bridge.close();
      process.exit(0);
    }
    if (text === 'state') {
      console.log(JSON.stringify(bridge.publicState(), null, 2));
      return;
    }
    let method;
    let params = {};
    if (text.startsWith('{')) {
      try {
        const parsed = JSON.parse(text);
        method = parsed.method;
        params = parsed.params || {};
      } catch (err) {
        console.log('JSON 解析失败:', err.message);
        return;
      }
    } else {
      const space = text.indexOf(' ');
      method = space === -1 ? text : text.slice(0, space);
      const rest = space === -1 ? '' : text.slice(space + 1).trim();
      if (rest) {
        try {
          params = JSON.parse(rest);
        } catch (err) {
          console.log('params JSON 解析失败:', err.message);
          return;
        }
      }
    }
    const result = await bridge.run(method, params, { timeoutMs: 30000 });
    const text2 = JSON.stringify(result, null, 2);
    console.log(text2.length > 4000 ? text2.slice(0, 4000) + '\n…(截断)' : text2);
  });
  process.on('SIGINT', async () => {
    await bridge.close();
    process.exit(0);
  });
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
