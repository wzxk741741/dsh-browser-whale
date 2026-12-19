// popup.js — 只读展示 + 改端口 / 重新配对 / 打开 DSH 设置页
/* global chrome */

const $ = (id) => document.getElementById(id);
const els = {
  dot: $('dot'),
  conn: $('conn'),
  curPort: $('cur-port'),
  extId: $('ext-id'),
  browser: $('browser'),
  lastPoll: $('last-poll'),
  cmdCount: $('cmd-count'),
  attached: $('attached'),
  version: $('version'),
  port: $('port'),
  savePort: $('save-port'),
  repair: $('repair'),
  forcePair: $('force-pair'),
  openSetup: $('open-setup'),
  lastError: $('last-error'),
};

let portTouched = false;
let busy = false;

function ago(ms) {
  if (!ms && ms !== 0) return '—';
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 1) return '刚刚';
  if (sec < 60) return `${sec} 秒前`;
  if (sec < 3600) return `${Math.round(sec / 60)} 分钟前`;
  return `${Math.round(sec / 3600)} 小时前`;
}

function setBusy(value) {
  busy = value;
  for (const btn of [els.savePort, els.repair, els.forcePair]) btn.disabled = value;
}

function render(snapshot) {
  if (!snapshot) return;
  const connected = !!snapshot.connected;
  const denied = snapshot.pairDenied && snapshot.pairDenied.message;

  els.dot.className = 'dot';
  if (connected) {
    els.dot.classList.add('ok');
    els.conn.textContent = `已连接 · 端口 ${snapshot.port}`;
    els.conn.className = 'v ok';
  } else if (denied) {
    els.dot.classList.add('bad');
    els.conn.textContent = '配对被拒绝';
    els.conn.className = 'v bad';
  } else {
    els.dot.classList.add('warn');
    els.conn.textContent = snapshot.tokenPresent ? '已配对，等待轮询' : '未连接（等待 Host 启动）';
    els.conn.className = 'v warn';
  }

  els.curPort.textContent = String(snapshot.port);
  els.extId.textContent = snapshot.extId || '—';
  els.extId.title = '点击复制扩展 ID';
  els.browser.textContent = snapshot.browser && snapshot.browser.name
    ? `${snapshot.browser.name} ${snapshot.browser.version}`
    : '—';
  els.version.textContent = snapshot.version || '—';
  els.lastPoll.textContent = snapshot.lastPollAgoMs === null || snapshot.lastPollAgoMs === undefined
    ? '—'
    : ago(snapshot.lastPollAgoMs);
  els.cmdCount.textContent = String(snapshot.commands ?? 0);
  const attachedTabs = (snapshot.attachedTabs && snapshot.attachedTabs.length) ? snapshot.attachedTabs.join(', ') : '';
  const attachedTargets = (snapshot.attachedTargets && snapshot.attachedTargets.length)
    ? `${snapshot.attachedTargets.length} 个 target`
    : '';
  els.attached.textContent = attachedTabs && attachedTargets
    ? `${attachedTabs} + ${attachedTargets}`
    : (attachedTabs || attachedTargets || '无');

  if (!portTouched) els.port.value = String(snapshot.port);

  let err = '';
  if (denied) err = `配对拒绝：${denied}`;
  else if (snapshot.lastError) err = snapshot.lastError;
  els.lastError.textContent = err;
}

async function ask(message) {
  try {
    return await chrome.runtime.sendMessage(message);
  } catch (err) {
    return { ok: false, error: '后台 service worker 未响应：' + String((err && err.message) || err) };
  }
}

async function refresh() {
  if (busy) return;
  const res = await ask({ type: 'whale.status' });
  if (res && res.ok) {
    render(res.snapshot);
  } else if (res && res.error) {
    els.lastError.textContent = res.error;
  }
}

async function doPair(force) {
  setBusy(true);
  els.lastError.textContent = force ? '正在强制重新配对…' : '正在重新配对…';
  const res = await ask({ type: 'whale.pair', force });
  setBusy(false);
  if (res && res.snapshot) render(res.snapshot);
  if (!res || !res.ok) {
    els.lastError.textContent = `配对失败：${(res && res.error) || '未知错误'}`;
  } else {
    els.lastError.textContent = '';
  }
}

async function doSavePort() {
  const port = Number(els.port.value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    els.lastError.textContent = '端口必须是 1-65535 的整数';
    return;
  }
  setBusy(true);
  els.lastError.textContent = `正在切换到端口 ${port} 并重新配对…`;
  const res = await ask({ type: 'whale.setPort', port });
  setBusy(false);
  portTouched = false;
  if (res && res.snapshot) render(res.snapshot);
  if (!res || !res.ok) {
    els.lastError.textContent = `切换端口失败：${(res && res.error) || '未知错误'}`;
  } else {
    els.lastError.textContent = '';
  }
}

els.port.addEventListener('input', () => {
  portTouched = true;
});
els.savePort.addEventListener('click', doSavePort);
els.repair.addEventListener('click', () => doPair(false));
els.forcePair.addEventListener('click', () => doPair(true));
els.extId.addEventListener('click', async () => {
  const id = els.extId.textContent || '';
  if (!id || id === '—') return;
  try {
    await navigator.clipboard.writeText(id);
    els.extId.title = '已复制';
  } catch {
    /* ignore */
  }
});
els.openSetup.addEventListener('click', async () => {
  const port = Number(els.port.value) || 43190;
  await chrome.tabs.create({ url: `http://127.0.0.1:${port}/setup` });
});

refresh();
setInterval(refresh, 1000);
