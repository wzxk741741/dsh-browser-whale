/**
 * 页面读数与操作：全部走 CDP（Runtime.evaluate / Input.* / Page.*）。
 * 只在能挂调试器的页面上可用；edge:// 内部页面由调用方降级处理。
 */

import { WhaleError } from './util.mjs';
import { decodePng, encodePng, dataUrlFromPng } from './png.mjs';
import { enhance as enhanceImage } from './enhance.mjs';

const MAX_NODES_HARD = 300;

/**
 * 页内探测：这是不是人机验证？返回 { kind } 或 { kind:'image', selector }。
 * 只读，唯一副作用是给找不到 id 的验证码图临时加一个 id 方便定位。
 */
const CAPTCHA_PROBE = `(function(){
  var widgets = [
    ['recaptcha', 'iframe[src*="recaptcha"], .g-recaptcha'],
    ['hcaptcha', 'iframe[src*="hcaptcha"], .h-captcha'],
    ['turnstile', 'iframe[src*="challenges.cloudflare.com"], .cf-turnstile'],
    ['geetest', '.geetest_holder, .geetest_panel, [class*="geetest_"]'],
    ['aliyun', '#nc_1_wrapper, .nc-container, #nocaptcha'],
    ['tencent', '#tcaptcha_iframe, #tcaptcha_transform, .tcaptcha']
  ];
  for (var i = 0; i < widgets.length; i++) {
    try { if (document.querySelector(widgets[i][1])) return { kind: widgets[i][0] }; } catch (e) {}
  }

  // 强特征（名字里明说自己是验证码） / 弱特征（只是含 code/rand 之类）
  var STRONG = /captcha|verify|vcode|validate|checkcode|codeimg|code-img|imgcode|img-code|验证码/i;
  var WEAK = /(^|[^a-z])(code|rand|check|safe|yzm)([^a-z]|$)/i;

  function score(im) {
    var r = im.getBoundingClientRect();
    var w = r.width, h = r.height;
    if (w < 24 || h < 12) return -1;
    var s = 0;
    var sig = String(im.id) + ' ' + String(im.className) + ' ' + String(im.alt) + ' ' + String(im.src);
    if (STRONG.test(sig)) s += 6;
    else if (WEAK.test(sig)) s += 2;
    // 验证码图的常见尺寸区间
    if (w >= 40 && w <= 400 && h >= 16 && h <= 150) s += 3;
    if (w > 600 || h > 300) s -= 8;
    // 紧挨着"验证码"输入框再加分
    try {
      var box = im.parentElement;
      for (var d = 0; d < 3 && box; d++, box = box.parentElement) {
        var ins = box.querySelectorAll('input');
        for (var q = 0; q < ins.length; q++) {
          var ph = String(ins[q].placeholder) + ' ' + String(ins[q].name) + ' ' + String(ins[q].id);
          if (/验证码|captcha|vcode|verify/i.test(ph)) { s += 4; d = 3; break; }
        }
      }
    } catch (e) {}
    return s;
  }

  var best = null, bestScore = 0, total = 0;
  var imgs = document.querySelectorAll('img');
  for (var j = 0; j < imgs.length; j++) {
    var sc = score(imgs[j]);
    if (sc < 1) continue;
    total++;
    if (sc > bestScore) { bestScore = sc; best = imgs[j]; }
  }
  if (!best) return { kind: 'none' };
  if (!best.id) best.id = '__whale_captcha__';
  return { kind: 'image', selector: '#' + best.id, count: total, score: bestScore };
})()`;

export async function detectCaptcha(driver, tabId) {
  const { value, exception } = await evaluate(driver, tabId, CAPTCHA_PROBE);
  if (exception) return { kind: 'unknown', error: exception };
  return value || { kind: 'none' };
}

/** 在页面里跑一段表达式，返回 { value, exception }。 */
export async function evaluate(driver, tabId, expression, { awaitPromise = false, timeoutMs = 30000 } = {}) {
  await driver.ensureDebugger(tabId);
  const res = await driver.send(
    tabId,
    'Runtime.evaluate',
    { expression, returnByValue: true, awaitPromise, userGesture: true, includeCommandLineAPI: false },
    timeoutMs,
  );
  if (res && res.exceptionDetails) {
    const d = res.exceptionDetails;
    const msg = (d.exception && (d.exception.description || d.exception.value)) || d.text || '脚本异常';
    return { value: undefined, exception: String(msg).slice(0, 800) };
  }
  return { value: res && res.result ? res.result.value : undefined, exception: null };
}

const SNAPSHOT_SRC = `function(sel, start, limit){
  var root = sel ? document.querySelector(sel) : document.body;
  if (!root) return { error: 'selector not found: ' + sel };
  var CAP = 1000;
  var all = [];
  var hardCapped = false;
  function vis(el){
    var r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    var cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) !== 0;
  }
  function txt(el){ return String(el.innerText || el.textContent || '').replace(/\\s+/g,' ').trim().slice(0, 100); }
  function roleOf(el){
    var explicit = el.getAttribute && el.getAttribute('role');
    if (explicit) return explicit;
    var tag = el.tagName.toLowerCase();
    if (tag === 'a') return 'link';
    if (tag === 'button') return 'button';
    if (tag === 'input'){ var t = String(el.type||'text').toLowerCase();
      if (t === 'checkbox') return 'checkbox'; if (t === 'radio') return 'radio';
      if (t === 'submit' || t === 'button') return 'button'; return 'textbox'; }
    if (tag === 'textarea') return 'textbox';
    if (tag === 'select') return 'combobox';
    if (/^h[1-6]$/.test(tag)) return 'heading';
    if (tag === 'img') return 'image';
    return '';
  }
  function interesting(el){
    var tag = el.tagName.toLowerCase();
    if (tag === 'a' || tag === 'button' || tag === 'input' || tag === 'textarea' || tag === 'select' || tag === 'img' || tag === 'summary') return true;
    if (/^h[1-6]$/.test(tag)) return true;
    if (el.isContentEditable) return true;
    if (el.getAttribute && (el.getAttribute('role') || el.getAttribute('onclick'))) return true;
    return false;
  }
  function walk(el){
    if (!el || el.nodeType !== 1) return;
    if (all.length >= CAP){ hardCapped = true; return; }
    if (vis(el) && interesting(el)) all.push(el);
    var kids = el.children;
    for (var i = 0; i < kids.length; i++) walk(kids[i]);
  }
  walk(root);
  var total = all.length;
  var from = Math.max(0, start | 0);
  var count = Math.max(1, limit | 0);
  var to = Math.min(total, from + count);
  var out = [];
  for (var j = from; j < to; j++){
    var el = all[j];
    var ref = 'w' + (j + 1);
    el.setAttribute('data-whale-ref', ref);
    var item = { ref: ref, tag: el.tagName.toLowerCase(), role: roleOf(el) || undefined };
    var text = txt(el); if (text) item.text = text;
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA'){
      item.type = String(el.type || 'text');
      item.value = String(el.value || '').slice(0, 60);
      if (el.placeholder) item.placeholder = String(el.placeholder).slice(0, 60);
    }
    if (el.tagName === 'A' && el.href) item.href = String(el.href).slice(0, 140);
    if (el.tagName === 'IMG'){ if (el.alt) item.alt = String(el.alt).slice(0, 60); if (el.src) item.src = String(el.src).slice(0, 140); }
    if (el.disabled) item.disabled = true;
    out.push(item);
  }
  return { url: location.href, title: document.title, nodes: out, total: total,
           from: from, to: to, hardCapped: hardCapped, readyState: document.readyState };
}`;

/** 分页读取可交互元素；`cursor` 为全局序号偏移，宿主可再按字符预算裁剪。 */
export async function snapshot(driver, tabId, { selector = null, maxNodes = 80, cursor = 0 } = {}) {
  const limit = Math.min(MAX_NODES_HARD, Math.max(1, Number(maxNodes) || 80));
  const start = Math.max(0, Number(cursor) || 0);
  const expr = `(${SNAPSHOT_SRC})(${JSON.stringify(selector)}, ${start}, ${limit})`;
  const { value, exception } = await evaluate(driver, tabId, expr);
  if (exception) throw new WhaleError('PAGE_EVAL_FAILED', exception);
  if (value && value.error) throw new WhaleError('PAGE_EVAL_FAILED', value.error);
  const result = value || { nodes: [], total: 0, from: 0, to: 0 };
  result.cursor = start;
  result.nextCursor = result.to < result.total ? result.to : null;
  return result;
}

export async function pageText(driver, tabId, { selector = null, maxChars = 4000 } = {}) {
  const sel = selector ? JSON.stringify(selector) : 'null';
  const expr = `(function(s){ var el = s ? document.querySelector(s) : document.body;
    if (!el) return { error: 'selector not found: ' + s };
    return { url: location.href, title: document.title, text: String(el.innerText || el.textContent || '').slice(0, ${Math.max(200, Math.min(20000, Number(maxChars) || 4000))}) };
  })(${sel})`;
  const { value, exception } = await evaluate(driver, tabId, expr);
  if (exception) throw new WhaleError('PAGE_EVAL_FAILED', exception);
  if (value && value.error) throw new WhaleError('PAGE_EVAL_FAILED', value.error);
  return value;
}

export async function extract(driver, tabId, { selector, fields = ['text'], maxRows = 20 } = {}) {
  const expr = `(function(sel, fields, maxRows){
    var els = Array.prototype.slice.call(document.querySelectorAll(sel)).slice(0, maxRows);
    var rows = els.map(function(el){
      var row = {};
      fields.forEach(function(f){
        if (f === 'text') row.text = String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 200);
        else if (f === 'href') row.href = el.href || (el.getAttribute && el.getAttribute('href')) || '';
        else if (f === 'value') row.value = String(el.value === undefined ? '' : el.value);
        else if (f === 'src') row.src = el.src || '';
        else if (f === 'html') row.html = String(el.innerHTML || '').slice(0, 400);
        else if (f === 'title') row.title = el.title || el.getAttribute('aria-label') || '';
        else if (f === 'id') row.id = el.id || '';
      });
      return row;
    });
    return { selector: sel, total: document.querySelectorAll(sel).length, rows: rows };
  })(${JSON.stringify(String(selector || ''))}, ${JSON.stringify(Array.isArray(fields) ? fields : ['text'])}, ${Math.min(200, Math.max(1, Number(maxRows) || 20))})`;
  const { value, exception } = await evaluate(driver, tabId, expr);
  if (exception) throw new WhaleError('PAGE_EVAL_FAILED', exception);
  return value;
}

function selectorFor({ selector, ref }) {
  if (ref) return `[data-whale-ref="${String(ref).replace(/"/g, '')}"]`;
  if (selector) return String(selector);
  throw new WhaleError('BAD_ARGS', '需要 selector 或 ref（ref 来自 browser_page op=snapshot）');
}

const RESOLVE_SRC = `function(sel){
  var el = document.querySelector(sel);
  if (!el) return { found: false };
  try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch (e) {}
  var r = el.getBoundingClientRect();
  var cs = getComputedStyle(el);
  return {
    found: true,
    x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height,
    visible: r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none',
    tag: el.tagName.toLowerCase(),
    text: String(el.innerText || el.value || '').replace(/\\s+/g,' ').trim().slice(0, 80),
    inViewport: r.top < (window.innerHeight || 0) && r.bottom > 0
  };
}`;

async function resolveElement(driver, tabId, arg) {
  const expr = `(${RESOLVE_SRC})(${JSON.stringify(selectorFor(arg))})`;
  const { value, exception } = await evaluate(driver, tabId, expr);
  if (exception) throw new WhaleError('PAGE_EVAL_FAILED', exception);
  if (!value || !value.found) throw new WhaleError('NO_ELEMENT', `找不到元素：${selectorFor(arg)}`);
  return value;
}

/** 单元素截图：CDP clip + scale，一次调用拿到清晰的小目标（验证码、图标、二维码）。 */
export async function captureElement(driver, tabId, { selector, ref, scale = 3, padding = 4, format = 'png', enhanceMode = 'none' } = {}) {
  const sel = selectorFor({ selector, ref });
  const box = await evaluate(
    driver,
    tabId,
    `(function(sel){
      var el = document.querySelector(sel);
      if (!el) return { found: false };
      try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch (e) {}
      var r = el.getBoundingClientRect();
      var cs = getComputedStyle(el);
      return { found: true, x: r.x, y: r.y, w: r.width, h: r.height,
               sx: window.scrollX || 0, sy: window.scrollY || 0,
               dpr: window.devicePixelRatio || 1,
               visible: r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' };
    })(${JSON.stringify(sel)})`,
  );
  if (box.exception) throw new WhaleError('PAGE_EVAL_FAILED', box.exception);
  const b = box.value || {};
  if (!b.found) throw new WhaleError('NO_ELEMENT', `找不到元素：${sel}`);
  if (!b.visible) throw new WhaleError('NO_ELEMENT', `元素存在但不可见（0 尺寸）：${sel}`);

  const pad = Math.max(0, Math.min(40, Number(padding) || 0));
  const s = Math.max(1, Math.min(6, Number(scale) || 3));
  // 关键：CDP 的 clip 用的是**位图像素**，getBoundingClientRect 给的是 CSS 像素。
  // 浏览器缩放（80%）或高 DPI 屏上 dpr ≠ 1，不换算就会截到旁边去（实测踩过）。
  const dpr = Number(b.dpr) > 0 ? Number(b.dpr) : 1;
  const clip = {
    x: Math.max(0, (b.x + (b.sx || 0) - pad) * dpr),
    y: Math.max(0, (b.y + (b.sy || 0) - pad) * dpr),
    width: Math.max(1, (b.w + pad * 2) * dpr),
    height: Math.max(1, (b.h + pad * 2) * dpr),
    scale: s,
  };
  const shot = await driver.send(
    tabId,
    'Page.captureScreenshot',
    { format: format === 'jpeg' ? 'jpeg' : 'png', clip, captureBeyondViewport: true },
    15000,
  );
  if (!shot || typeof shot.data !== 'string') throw new WhaleError('CDP_ERROR', '元素截图没有返回数据');

  let dataUrl = `data:image/${format === 'jpeg' ? 'jpeg' : 'png'};base64,${shot.data}`;
  let pixels = { width: Math.round(clip.width * s), height: Math.round(clip.height * s) };
  let applied = 'none';
  const mode = String(enhanceMode || 'none').toLowerCase();

  // 通用预处理：验证码这类小目标在宿主机上换像素（无需任何第三方依赖）
  if (mode !== 'none') {
    try {
      const decoded = decodePng(Buffer.from(shot.data, 'base64'));
      const result = enhanceImage(decoded, mode);
      dataUrl = dataUrlFromPng(encodePng(result.image));
      pixels = { width: result.image.width, height: result.image.height };
      applied = result.applied;
    } catch (e) {
      applied = `failed: ${(e && e.message) || e}`;
    }
  }

  return {
    dataUrl,
    css: { x: clip.x, y: clip.y, width: clip.width, height: clip.height },
    pixels,
    dpr,
    scale: s,
    selector: sel,
    enhance: applied,
  };
}

const MOUSE = (x, y, extra = {}) => ({ x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1, ...extra });

export async function clickElement(driver, tabId, arg, { button = 'left', clickCount = 1 } = {}) {
  const el = await resolveElement(driver, tabId, arg);
  if (!el.visible) {
    // 兜底：直接走 DOM click（有些元素 0 尺寸但可点）
    const { value, exception } = await evaluate(
      driver,
      tabId,
      `(function(sel){ var el = document.querySelector(sel); if (!el) return false; el.click(); return true; })(${JSON.stringify(selectorFor(arg))})`,
    );
    if (exception) throw new WhaleError('PAGE_EVAL_FAILED', exception);
    return { clicked: !!value, via: 'dom-click', element: el };
  }
  const seq = ['mouseMoved', 'mousePressed', 'mouseReleased'];
  for (const type of seq) {
    await driver.send(tabId, 'Input.dispatchMouseEvent', MOUSE(el.x, el.y, { type, button, clickCount }), 15000);
  }
  return { clicked: true, via: 'mouse', element: el };
}

export async function hoverElement(driver, tabId, arg) {
  const el = await resolveElement(driver, tabId, arg);
  await driver.send(tabId, 'Input.dispatchMouseEvent', MOUSE(el.x, el.y, { type: 'mouseMoved' }), 15000);
  return { hovered: true, element: el };
}

export async function fillElement(driver, tabId, { selector, ref, value, submit = false }) {
  const sel = selectorFor({ selector, ref });
  const expr = `(function(sel, val){
    var el = document.querySelector(sel);
    if (!el) return { found: false };
    el.focus();
    if (el.isContentEditable) {
      el.textContent = val;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: val }));
    } else {
      var proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype
                : el.tagName === 'SELECT' ? HTMLSelectElement.prototype
                : HTMLInputElement.prototype;
      var desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc && desc.set) desc.set.call(el, val); else el.value = val;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return { found: true, value: String(el.value === undefined ? (el.textContent || '') : el.value).slice(0, 200) };
  })(${JSON.stringify(sel)}, ${JSON.stringify(String(value ?? ''))})`;
  const { value: out, exception } = await evaluate(driver, tabId, expr);
  if (exception) throw new WhaleError('PAGE_EVAL_FAILED', exception);
  if (!out || !out.found) throw new WhaleError('NO_ELEMENT', `找不到输入框：${sel}`);
  if (submit) await pressKey(driver, tabId, 'Enter');
  return out;
}

export async function selectOption(driver, tabId, { selector, ref, value }) {
  const sel = selectorFor({ selector, ref });
  const expr = `(function(sel, val){
    var el = document.querySelector(sel);
    if (!el) return { found: false };
    if (el.tagName === 'SELECT') {
      var ok = false;
      for (var i = 0; i < el.options.length; i++) {
        var o = el.options[i];
        if (o.value === val || o.textContent.trim() === val) { el.selectedIndex = i; ok = true; break; }
      }
      if (!ok) return { found: true, selected: false, options: Array.prototype.map.call(el.options, function(o){ return o.value + '=' + o.textContent.trim(); }).slice(0, 30) };
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { found: true, selected: true, value: el.value };
    }
    return { found: true, selected: false, reason: 'not a <select>' };
  })(${JSON.stringify(sel)}, ${JSON.stringify(String(value ?? ''))})`;
  const { value: out, exception } = await evaluate(driver, tabId, expr);
  if (exception) throw new WhaleError('PAGE_EVAL_FAILED', exception);
  return out;
}

const KEYS = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', vk: 9 },
  Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  Delete: { key: 'Delete', code: 'Delete', vk: 46 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  Home: { key: 'Home', code: 'Home', vk: 36 },
  End: { key: 'End', code: 'End', vk: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', vk: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  Space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
};

/** 支持 "Enter"、"Ctrl+A"、"Meta+R" 这类写法。 */
export async function pressKey(driver, tabId, combo) {
  const parts = String(combo || '')
    .split('+')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!parts.length) throw new WhaleError('BAD_ARGS', '需要 key，例如 "Enter" 或 "Ctrl+A"');
  const base = parts[parts.length - 1];
  const mods = { ctrl: false, alt: false, meta: false, shift: false };
  for (const p of parts.slice(0, -1)) {
    const k = p.toLowerCase();
    if (k === 'ctrl' || k === 'control') mods.ctrl = true;
    else if (k === 'alt') mods.alt = true;
    else if (k === 'meta' || k === 'cmd' || k === 'win') mods.meta = true;
    else if (k === 'shift') mods.shift = true;
  }
  const def = KEYS[base] || {
    key: base.length === 1 ? base : base,
    code: base.length === 1 ? `Key${base.toUpperCase()}` : base,
    vk: base.length === 1 ? base.toUpperCase().charCodeAt(0) : 0,
    text: base.length === 1 ? base : undefined,
  };
  const modifiers = (mods.alt ? 1 : 0) | (mods.ctrl ? 2 : 0) | (mods.meta ? 4 : 0) | (mods.shift ? 8 : 0);
  const baseEv = { key: def.key, code: def.code, windowsVirtualKeyCode: def.vk, nativeVirtualKeyCode: def.vk, modifiers };
  await driver.send(tabId, 'Input.dispatchKeyEvent', { type: def.text ? 'keyDown' : 'rawKeyDown', ...baseEv }, 15000);
  if (def.text) await driver.send(tabId, 'Input.dispatchKeyEvent', { type: 'char', text: def.text, ...baseEv }, 15000);
  await driver.send(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...baseEv }, 15000);
  return { pressed: combo };
}

/** 直接插入文本（不走逐键），比 type 快。 */
export async function typeText(driver, tabId, text) {
  await driver.ensureDebugger(tabId);
  await driver.send(tabId, 'Input.insertText', { text: String(text ?? '') }, 20000);
  return { typed: String(text ?? '').length };
}

export async function scrollPage(driver, tabId, { deltaY = 600, deltaX = 0, selector = null } = {}) {
  let x = 400;
  let y = 300;
  if (selector) {
    const el = await resolveElement(driver, tabId, { selector });
    x = Math.round(el.x);
    y = Math.round(el.y);
  } else {
    const { value } = await evaluate(driver, tabId, `({ x: Math.round(window.innerWidth/2), y: Math.round(window.innerHeight/2) })`);
    if (value) {
      x = value.x;
      y = value.y;
    }
  }
  await driver.send(
    tabId,
    'Input.dispatchMouseEvent',
    { type: 'mouseWheel', x, y, deltaX: Number(deltaX) || 0, deltaY: Number(deltaY) || 0, button: 'none' },
    15000,
  );
  return { scrolled: true, deltaY: Number(deltaY) || 0 };
}

export async function waitFor(driver, tabId, { selector = null, expression = null, timeoutMs = 10000, pollMs = 250 } = {}) {
  const deadline = Date.now() + Math.min(60000, Math.max(500, Number(timeoutMs) || 10000));
  const testExpr = expression
    ? `(function(){ try { return !!(${expression}); } catch (e) { return false; } })()`
    : `(function(){ return !!document.querySelector(${JSON.stringify(String(selector))}); })()`;
  let last = null;
  while (Date.now() < deadline) {
    const { value, exception } = await evaluate(driver, tabId, testExpr);
    last = exception || value;
    if (value === true) return { ok: true, waitedMs: Math.min(60000, Number(timeoutMs) || 10000) - (deadline - Date.now()) };
    await new Promise((r) => setTimeout(r, Math.max(100, Math.min(1000, Number(pollMs) || 250))));
  }
  return { ok: false, last };
}

export async function navigate(driver, tabId, url) {
  await driver.chrome('tabs.update', tabId, { url: String(url) });
  const ready = await driver.waitReady(tabId, 20000);
  return { navigated: true, url: String(url), ready };
}
