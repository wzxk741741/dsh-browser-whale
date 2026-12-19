/**
 * 本地 bridge：给浏览器扩展用的 HTTP 长轮询通道 + 给 UI 面板用的只读 /state。
 * 零依赖（只用 node:http），只绑 127.0.0.1。
 *
 * 设计要点：
 *  - 扩展不能开服务器，所以只能「主动长轮询」拉命令；宿主永远不主动连扩展。
 *  - 同一时刻只保留一个等待中的 poll（旧的一律 204 打发），避免并发写出乱序。
 *  - 所有命令都有超时，超时后既不再回结果也不会泄漏 Promise。
 */

import http from 'node:http';
import path from 'node:path';
import { createReadStream, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { jsonSafe, ensureDir, WhaleError } from './util.mjs';

const MAX_BODY = 2 * 1024 * 1024;
const CAPTURE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(png|jpe?g|webp)$/i;

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new WhaleError('BODY_TOO_LARGE', '请求体超过 2MB'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve(null);
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new WhaleError('BAD_JSON', '请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function json(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function cors(res) {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-headers', 'content-type, x-whale-token');
  res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
}

export function createBridge(opts) {
  const {
    port = 43190,
    dataDir,
    getState = () => ({}),
    logger = () => {},
  } = opts;

  const capturesDir = ensureDir(path.join(dataDir, 'captures'));
  const tokenFile = path.join(dataDir, 'token');
  const pairFile = path.join(dataDir, 'pair.json');

  let token = '';
  try {
    token = existsSync(tokenFile) ? readFileSync(tokenFile, 'utf8').trim() : '';
  } catch {
    token = '';
  }
  if (!/^[a-f0-9]{32}$/.test(token)) {
    token = randomBytes(16).toString('hex');
    try {
      writeFileSync(tokenFile, token, 'utf8');
    } catch (e) {
      logger('warn', `无法写入 token 文件: ${e && e.message}`);
    }
  }

  let pair = { extensionId: null, pairedAt: 0, version: '', browser: '' };
  try {
    if (existsSync(pairFile)) pair = { ...pair, ...JSON.parse(readFileSync(pairFile, 'utf8')) };
  } catch {
    /* 忽略坏文件 */
  }
  const savePair = () => {
    try {
      writeFileSync(pairFile, JSON.stringify(pair, null, 2), 'utf8');
    } catch {
      /* 忽略 */
    }
  };

  /** @type {{ id:number, method:string, params:any, deadlineMs:number }[]} */
  const queue = [];
  /** @type {Map<number, {resolve:Function, reject:Function, timer:any}>} */
  const pending = new Map();
  let waiter = null;
  let seq = 0;
  let lastPollAt = 0;
  let server = null;
  let closed = false;
  let listening = false;
  let actualPort = port;
  let targetPort = port;

  const connected = () => !!lastPollAt && Date.now() - lastPollAt < 45000;

  function respondBatch(w, batch) {
    json(w.res, 200, { commands: batch });
  }

  function flush() {
    if (!waiter || queue.length === 0) return;
    const w = waiter;
    waiter = null;
    clearTimeout(w.timer);
    const batch = queue.splice(0, queue.length);
    try {
      respondBatch(w, batch);
    } catch {
      /* 客户端已断 */
    }
  }

  function enqueue(cmd) {
    queue.push(cmd);
    flush();
  }

  function command(method, params, timeoutMs = 30000) {
    if (closed) return Promise.reject(new WhaleError('BRIDGE_CLOSED', 'bridge 已关闭'));
    if (!connected()) {
      return Promise.reject(
        new WhaleError(
          'EXT_NOT_CONNECTED',
          '浏览器扩展还没有连上来。请在 Edge 的 edge://extensions 里加载本插件的 extension 目录，然后点扩展图标的「连接」。',
        ),
      );
    }
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        const i = queue.findIndex((c) => c.id === id);
        if (i >= 0) queue.splice(i, 1);
        reject(new WhaleError('TIMEOUT', `浏览器扩展在 ${Math.round(timeoutMs / 1000)}s 内没有回应 ${method}`));
      }, timeoutMs);
      if (timer.unref) timer.unref();
      pending.set(id, { resolve, reject, timer });
      enqueue({ id, method, params: params ?? {}, deadlineMs: Date.now() + timeoutMs });
    });
  }

  function settleResult(body) {
    const id = Number(body && body.id);
    const p = pending.get(id);
    if (!p) return false;
    pending.delete(id);
    clearTimeout(p.timer);
    if (body.ok) p.resolve(jsonSafe(body.value));
    else {
      const err = body.error || {};
      p.reject(new WhaleError(err.code || 'EXT_ERROR', err.message || '扩展返回失败', err.details));
    }
    return true;
  }

  function handlePair(req, res, body) {
    let extId = '';
    const origin = String(req.headers.origin || '');
    const m = /^chrome-extension:\/\/([a-p]{32})$/i.exec(origin);
    if (m) extId = m[1].toLowerCase();
    if (!extId) {
      const fromBody = String((body && body.extensionId) || '').toLowerCase();
      if (/^[a-p]{32}$/.test(fromBody)) extId = fromBody;
    }
    if (!extId) {
      return json(res, 400, { ok: false, error: { code: 'BAD_EXTENSION_ID', message: '缺少或非法的 extensionId' } });
    }
    const force = !!(body && body.force);
    if (pair.extensionId && pair.extensionId !== extId && !force) {
      return json(res, 409, {
        ok: false,
        error: {
          code: 'PAIR_DENIED',
          message: `本插件已与另一个扩展（${pair.extensionId.slice(0, 8)}…）配对。若确实是你新装的，请在扩展弹窗里勾选「强制重新配对」。`,
        },
      });
    }
    pair = {
      extensionId: extId,
      pairedAt: Date.now(),
      version: String((body && body.version) || ''),
      browser: String((body && body.browser) || ''),
    };
    savePair();
    logger('info', `扩展已配对: ${extId.slice(0, 8)}… v${pair.version} ${pair.browser}`);
    json(res, 200, { ok: true, token, port: actualPort });
  }

  function handlePoll(req, res, url) {
    const now = Date.now();
    lastPollAt = now;
    const waitMs = Math.min(30000, Math.max(1000, Number(url.searchParams.get('wait') || 25000) || 25000));

    req.on('close', () => {
      if (waiter && waiter.res === res) {
        clearTimeout(waiter.timer);
        waiter = null;
      }
    });

    if (queue.length > 0) {
      const batch = queue.splice(0, queue.length);
      return respondBatch({ res }, batch);
    }
    // 旧 poll 一律打发掉，只留最新一条
    if (waiter) {
      const old = waiter;
      waiter = null;
      clearTimeout(old.timer);
      try {
        old.res.writeHead(204, { 'cache-control': 'no-store' });
        old.res.end();
      } catch {
        /* 忽略 */
      }
    }
    const rec = { res, timer: null };
    rec.timer = setTimeout(() => {
      if (waiter !== rec) return;
      waiter = null;
      try {
        res.writeHead(204, { 'cache-control': 'no-store' });
        res.end();
      } catch {
        /* 忽略 */
      }
    }, waitMs);
    if (rec.timer.unref) rec.timer.unref();
    waiter = rec;
  }

  function setupHtml() {
    const st = getState();
    const extOk = !!(st.ext && st.ext.connected);
    const extPath = (st.extensionPath || '').replace(/\\/g, '\\\\');
    const badge = extOk
      ? '<span class="ok">● 扩展已连接</span>'
      : '<span class="bad">● 等待扩展连接</span>';
    return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>小鲸浏览器 · 连接向导</title>
<style>
  :root { color-scheme: dark light; }
  body { margin:0; font: 15px/1.65 -apple-system,"Segoe UI",system-ui,"Microsoft YaHei",sans-serif;
         background:#0f1115; color:#e6e8ee; }
  .wrap { max-width: 780px; margin: 0 auto; padding: 40px 24px 64px; }
  h1 { font-size: 26px; margin: 0 0 6px; }
  .sub { color:#9aa3b2; margin-bottom: 22px; }
  .card { background:#171a21; border:1px solid #262b36; border-radius:14px; padding:20px 22px; margin:14px 0; }
  .ok { color:#4ade80; font-weight:600; } .bad { color:#f59e0b; font-weight:600; }
  ol { padding-left: 22px; margin: 10px 0; } li { margin: 8px 0; }
  code { background:#0b0d12; border:1px solid #262b36; border-radius:7px; padding:2px 6px; font-size:13px; }
  .path { display:flex; gap:8px; align-items:center; margin-top:8px; }
  .path input { flex:1; background:#0b0d12; border:1px solid #262b36; color:#e6e8ee;
                border-radius:8px; padding:9px 11px; font:13px ui-monospace,Consolas,monospace; }
  button { background:#2b6cf6; color:#fff; border:0; border-radius:8px; padding:9px 15px; cursor:pointer; font-size:13px; }
  button:hover { background:#3b7bff; }
  .muted { color:#78808f; font-size:13px; }
  table { width:100%; border-collapse:collapse; font-size:13px; }
  td { padding:6px 8px; border-bottom:1px solid #222733; vertical-align:top; }
  td:first-child { color:#9aa3b2; width:140px; }
</style></head>
<body><div class="wrap">
  <h1>小鲸浏览器</h1>
  <div class="sub">让 DSH 看见并驱动你正在用的 Edge / Chrome。</div>

  <div class="card">${badge}
    <table style="margin-top:12px">
      <tr><td>bridge 端口</td><td><code>${st.port}</code></td></tr>
      <tr><td>扩展</td><td>${st.ext && st.ext.extensionId ? `<code>${st.ext.extensionId}</code>` : '<span class="muted">尚未配对</span>'}</td></tr>
      <tr><td>浏览器</td><td>${(st.ext && st.ext.browser) || '<span class="muted">—</span>'}</td></tr>
      <tr><td>数据目录</td><td><code>${st.dataDir || ''}</code></td></tr>
    </table>
  </div>

  <div class="card">
    <b>一次性安装（约 1 分钟）</b>
    <ol>
      <li>在 Edge 地址栏打开 <code>edge://extensions</code>（Chrome 是 <code>chrome://extensions</code>）</li>
      <li>右下角开启 <b>开发人员模式</b></li>
      <li>点 <b>加载解压缩的扩展</b>，选择下面这个目录</li>
      <li>回到这里刷新本页 —— 上面的指示灯应该变绿</li>
    </ol>
    <div class="path">
      <input id="p" readonly value="${st.extensionPath || ''}" />
      <button onclick="cp()">复制路径</button>
    </div>
    <p class="muted" style="margin:12px 0 0">
      加载后扩展会自动连上并记住连接（service worker 被回收后会自动重连），不需要一直开着弹窗。
    </p>
  </div>

  <div class="card">
    <b>它能做什么</b>
    <table>
      <tr><td>看见</td><td>列出所有窗口/标签、对任意标签截图（含 edge:// 设置页）、读取页面结构与文本</td></tr>
      <tr><td>操作</td><td>点击/输入/按键/滚动/悬停、打开关闭切换标签、前进后退、上传文件</td></tr>
      <tr><td>开发者</td><td>任意 CDP 命令（Network / Console / Emulation / Performance / DOM / Heap…）、控制台日志与网络请求</td></tr>
      <tr><td>配置</td><td>打开任何 edge:// 设置页、内容设置、隐私、代理、下载、扩展管理、Cookie/历史/书签、清除数据</td></tr>
    </table>
  </div>

  <div class="card">
    <b>排错</b>
    <table>
      <tr><td>灯一直是黄的</td><td>扩展里点一下图标 → 确认端口是 <code>${st.port}</code> → 点「重新连接」</td></tr>
      <tr><td>端口被占用</td><td>改 <code>cordis.patch.yml</code> 里的 <code>port</code>，重启 DSH，再在扩展弹窗里改同样的端口</td></tr>
      <tr><td>截图总是当前标签</td><td><code>edge://</code> 内部页面无法挂调试器，只能用「可见标签截图」，会临时把该标签切到前台</td></tr>
    </table>
  </div>
</div>
<script>
function cp(){ const el=document.getElementById('p'); el.select();
  navigator.clipboard.writeText(el.value).then(()=>{},()=>{ document.execCommand('copy'); }); }
setTimeout(()=>location.reload(), 3000);
</script>
</body></html>`;
  }

  async function handle(req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const p = url.pathname;
    cors(res);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }

    if (p === '/health') {
      return json(res, 200, {
        ok: true,
        name: 'whale-browser',
        version: opts.version || '1.0.0',
        extConnected: connected(),
        paired: !!pair.extensionId,
      });
    }

    if (p === '/state') {
      return json(res, 200, jsonSafe({ ok: true, ...getState(), port: actualPort }), { 'access-control-allow-origin': '*' });
    }

    if (p === '/setup' || p === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(setupHtml());
    }

    if (p === '/pair' && req.method === 'POST') {
      let body = null;
      try {
        body = await readBody(req);
      } catch (e) {
        return json(res, 400, { ok: false, error: { code: e.code || 'BAD_BODY', message: e.message } });
      }
      return handlePair(req, res, body);
    }

    // ---- 以下需要 token ----
    const given = String(req.headers['x-whale-token'] || '');
    if (given !== token) {
      return json(res, 401, { ok: false, error: { code: 'UNAUTHORIZED', message: '缺少或错误的 x-whale-token' } });
    }

    if (p === '/ext/poll' && req.method === 'GET') {
      return handlePoll(req, res, url);
    }

    if (p === '/ext/result' && req.method === 'POST') {
      let body = null;
      try {
        body = await readBody(req);
      } catch (e) {
        return json(res, 400, { ok: false, error: { code: e.code || 'BAD_BODY', message: e.message } });
      }
      const known = settleResult(body || {});
      return json(res, known ? 200 : 410, { ok: known });
    }

    if (p.startsWith('/captures/') && req.method === 'GET') {
      const name = decodeURIComponent(p.slice('/captures/'.length));
      if (!CAPTURE_RE.test(name)) {
        return json(res, 400, { ok: false, error: { code: 'BAD_NAME', message: '非法的文件名' } });
      }
      const file = path.join(capturesDir, name);
      if (!file.startsWith(capturesDir) || !existsSync(file)) {
        return json(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '截图不存在' } });
      }
      res.writeHead(200, {
        'content-type': name.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg',
        'cache-control': 'no-store',
      });
      return createReadStream(file).pipe(res);
    }

    return json(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: `没有这个端点: ${p}` } });
  }

  /** 单次 listen 尝试；失败时把自己清干净，方便上层重试。 */
  function listenOnce() {
    return new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        handle(req, res).catch((e) => {
          logger('error', `bridge 处理失败: ${e && e.message}`);
          try {
            json(res, 500, { ok: false, error: { code: 'BRIDGE_ERROR', message: String((e && e.message) || e) } });
          } catch {
            /* 忽略 */
          }
        });
      });
      server = srv;
      const dispose = () => {
        try {
          srv.removeAllListeners();
          srv.close?.();
        } catch {
          /* 忽略 */
        }
        if (server === srv) server = null;
      };
      srv.once('error', (e) => {
        dispose();
        if (e && e.code === 'EADDRINUSE') {
          reject(new WhaleError('PORT_IN_USE', `端口 ${targetPort} 被占用，请改 cordis.patch.yml 里的 port`));
        } else reject(e);
      });
      srv.listen(targetPort, '127.0.0.1', () => {
        actualPort = srv.address().port;
        listening = true;
        logger('info', `bridge 监听 http://127.0.0.1:${actualPort}`);
        resolve(actualPort);
      });
    });
  }

  return {
    dataDir,
    capturesDir,
    get token() {
      return token;
    },
    get port() {
      return actualPort;
    },
    get listening() {
      return listening;
    },
    get lastPollAt() {
      return lastPollAt;
    },
    get pair() {
      return { ...pair };
    },
    connected,
    command,
    /** 只在尚未监听时有效：换一个端口重试。 */
    setPort(p) {
      if (listening) return actualPort;
      const n = Number(p);
      if (Number.isFinite(n) && n > 1024 && n < 65536) targetPort = Math.floor(n);
      return targetPort;
    },
    async start() {
      if (server) return actualPort;
      // Windows 上刚关掉的监听端口会落在 TIME_WAIT，立刻重绑会 EADDRINUSE。
      // 这里先原地重试几轮（不轻易换端口，否则扩展配置就对不上了）。
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          return await listenOnce();
        } catch (e) {
          if (e && e.code === 'PORT_IN_USE' && attempt < 3) {
            await new Promise((r) => setTimeout(r, 700));
            continue;
          }
          throw e;
        }
      }
      throw new WhaleError('PORT_IN_USE', `端口 ${targetPort} 被占用`);
    },
    async close() {
      closed = true;
      if (waiter) {
        clearTimeout(waiter.timer);
        try {
          waiter.res.writeHead(204);
          waiter.res.end();
        } catch {
          /* 忽略 */
        }
        waiter = null;
      }
      for (const [, p] of pending) {
        clearTimeout(p.timer);
        p.reject(new WhaleError('BRIDGE_CLOSED', 'bridge 已关闭'));
      }
      pending.clear();
      queue.length = 0;
      if (server) {
        await new Promise((r) => server.close(() => r()));
        server = null;
      }
      listening = false;
    },
  };
}
