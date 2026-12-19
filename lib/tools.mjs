/**
 * 模型侧工具定义。全部返回「文本 + 结构化」的最小回执，避免把整页塞进上下文。
 */

import path from 'node:path';
import { writeFileSync } from 'node:fs';
import { WhaleError, budget, clamp, oneLine, safeFileStem, jsonSafe } from './util.mjs';
import { isInternalUrl } from './driver.mjs';
import { captureWindow, processNameFor } from './screen.mjs';
import * as page from './page.mjs';

const VERSION = '1.0.2';

function textOf(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value.text === 'string') return value.text;
  return JSON.stringify(value);
}

/**
 * DSH 的 JsonSchemaNode 比宽松 JSON Schema 严，以下都踩过：
 *  - `type` 只能是单个字符串（数组要转 oneOf）
 *  - 自由 object 必须带 additionalProperties
 *  - array 的 items 不能是空对象
 *  - 属性级 required 要收集到对象级数组
 * 另外参数名**不能叫 `type`**（会撞 JSON Schema 关键字，模型侧直接 Invalid schema，整轮对话跑不动）。
 */
function normalizeSchema(def) {
  const schema = { ...(def || {}) };
  delete schema.required;
  if (Array.isArray(schema.type)) {
    schema.oneOf = schema.type.map((t) => ({ type: t }));
    delete schema.type;
  }
  if (schema.items && typeof schema.items === 'object') {
    schema.items =
      Object.keys(schema.items).length === 0
        ? { type: 'object', additionalProperties: true }
        : normalizeSchema(schema.items);
  }
  if (schema.properties && typeof schema.properties === 'object') {
    const props = {};
    for (const [k, v] of Object.entries(schema.properties)) props[k] = normalizeSchema(v);
    schema.properties = props;
  }
  if (Array.isArray(schema.oneOf)) schema.oneOf = schema.oneOf.map((v) => normalizeSchema(v));
  if (schema.type === 'object' && schema.properties === undefined && !('additionalProperties' in schema)) {
    schema.additionalProperties = true;
  }
  return schema;
}

function compileParameters(flat) {
  const properties = {};
  const required = [];
  for (const [key, def] of Object.entries(flat || {})) {
    properties[key] = normalizeSchema(def);
    if (def && def.required === true) required.push(key);
  }
  const schema = { type: 'object', properties };
  if (required.length) schema.required = required;
  return schema;
}

function tool(spec) {
  return {
    name: spec.name,
    description: `[whale v${VERSION}] ${spec.description}`,
    parameters: compileParameters(spec.parameters),
    output: {
      schema: { type: 'object', additionalProperties: true, description: '回执：text 为给模型的摘要，其余为结构化字段。' },
      render: (_args, value) => [{ type: 'text', text: textOf(value) }],
    },
    timeoutMs: spec.timeoutMs || 120000,
    isConcurrencySafe: () => false,
    async execute(args) {
      const a = args && typeof args === 'object' ? args : {};
      try {
        const out = await spec.run(a);
        return jsonSafe(out);
      } catch (e) {
        const code = (e && e.code) || 'ERROR';
        const msg = (e && e.message) || String(e);
        const detail = e && e.details ? `\n细节：${String(e.details).slice(0, 600)}` : '';
        return jsonSafe({ ok: false, code, text: `⚠️ ${code}: ${msg}${detail}` });
      }
    },
  };
}

// ---------------------------------------------------------------- 输出格式

function fmtTabs(snap) {
  const lines = [];
  const byWindow = new Map();
  for (const t of snap.tabs) {
    if (!byWindow.has(t.windowId)) byWindow.set(t.windowId, []);
    byWindow.get(t.windowId).push(t);
  }
  for (const w of snap.windows) {
    const list = byWindow.get(w.id) || [];
    const flags = [w.focused ? '聚焦' : null, w.state !== 'normal' ? w.state : null, w.incognito ? '无痕' : null]
      .filter(Boolean)
      .join(',');
    lines.push(`窗口 #${w.id}${flags ? ` (${flags})` : ''} · ${list.length} 个标签`);
    for (const t of list) {
      const mark = t.active ? '*' : ' ';
      const bits = [];
      if (t.pinned) bits.push('固定');
      if (t.mutedInfo && t.mutedInfo.muted) bits.push('静音');
      if (t.discarded) bits.push('已休眠');
      if (t.status === 'loading') bits.push('加载中');
      if (t.audible) bits.push('发声');
      const title = oneLine(t.title || '(无标题)', 60);
      const url = oneLine(t.url || '', 110);
      lines.push(`  ${mark} [${t.id}] ${title}${bits.length ? ` {${bits.join('/')}}` : ''}\n      ${url}`);
    }
  }
  if (!lines.length) lines.push('（没有标签页）');
  return lines.join('\n');
}

function fmtNode(n) {
  const role = n.role || n.tag;
  let desc = `[${n.ref}] ${role}`;
  if (n.text) desc += ` "${oneLine(n.text, 90)}"`;
  if (n.placeholder) desc += ` placeholder="${oneLine(n.placeholder, 40)}"`;
  if (n.value) desc += ` value="${oneLine(n.value, 40)}"`;
  if (n.href) desc += ` → ${oneLine(n.href, 100)}`;
  if (n.disabled) desc += ' (disabled)';
  return desc;
}

function fmtNodes(snapshot) {
  const lines = [];
  lines.push(`页面：${oneLine(snapshot.title, 80)}`);
  lines.push(`URL：${oneLine(snapshot.url, 160)}`);
  lines.push(`可交互元素 ${snapshot.count} 个${snapshot.truncated ? '（已截断，可用 selector 缩小范围）' : ''}`);
  for (const n of snapshot.nodes) lines.push(fmtNode(n));
  if (!snapshot.nodes.length) lines.push('（没有找到可交互元素）');
  return lines.join('\n');
}

function captureFile(paths, dataUrl, prefix) {
  const m = /^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/i.exec(String(dataUrl || ''));
  if (!m) throw new WhaleError('BAD_CAPTURE', '扩展返回的截图不是合法的 data URL');
  const ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
  const buf = Buffer.from(m[2], 'base64');
  const name = `${Date.now()}-${safeFileStem(prefix)}.${ext}`;
  const file = path.join(paths.capturesDir, name);
  writeFileSync(file, buf);
  return { file, name, bytes: buf.length, url: `${paths.baseUrl}/captures/${name}` };
}

const fmtBytes = (n) => (n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)}MB` : `${Math.round(n / 1024)}KB`);

// ---------------------------------------------------------------- 工具

export function registerTools(ctx, env) {
  const { driver, bridge, paths, config } = env;
  const disposers = [];

  const add = (definition) => {
    disposers.push(ctx.tools.register(definition));
    return definition;
  };

  // 1 ── browser_status ------------------------------------------------
  add(
    tool({
      name: 'browser_status',
      description:
        '查看「小鲸浏览器」的连接状态与安装向导。用 op=status 看 bridge/扩展是否就绪、当前有几个浏览器窗口；op=guide 拿一份给主人看的安装步骤；op=hello 读扩展自报的浏览器版本与能力。任何浏览器工具返回 EXT_NOT_CONNECTED 时先调这个。',
      parameters: {
        op: { type: 'string', enum: ['status', 'guide', 'hello'], description: '默认 status' },
      },
      timeoutMs: 20000,
      async run(a) {
        const op = a.op || 'status';
        const pair = bridge.pair;
        const connected = bridge.connected();
        if (op === 'guide') {
          return {
            ok: true,
            text: [
              '小鲸浏览器的安装步骤（只需一次）：',
              '1. 在 Edge 地址栏打开 edge://extensions （Chrome 用 chrome://extensions）',
              '2. 打开右下角「开发人员模式」',
              '3. 点「加载解压缩的扩展」，选择这个目录：',
              `   ${paths.extensionPath}`,
              '4. 加载后扩展会自动连上，回到 DSH 调 browser_status op=status 确认 extConnected=true',
              '',
              `也可以让主人直接打开连接向导：${paths.setupUrl}`,
              `（bridge 端口 ${paths.port}；如果端口被占用，改 cordis.patch.yml 的 port 后重启 DSH）`,
            ].join('\n'),
            extensionPath: paths.extensionPath,
            setupUrl: paths.setupUrl,
          };
        }
        if (op === 'hello') {
          if (!connected) throw new WhaleError('EXT_NOT_CONNECTED', '扩展还没连上，看不到它的自报信息。先 op=guide。');
          const hello = await driver.hello();
          driver.lastHello = hello; // 记下来给 /state 用：配对时缓存的是旧版本，重载扩展后不会变
          return { ok: true, text: `扩展已连接：\n${JSON.stringify(hello, null, 2)}`, hello };
        }
        let tabSummary = null;
        if (connected) {
          try {
            const snap = await driver.snapshotTabs(true);
            tabSummary = { windows: snap.windows.length, tabs: snap.tabs.length };
          } catch {
            tabSummary = null;
          }
        }
        return {
          ok: true,
          text: [
            `bridge：${bridge.listening ? `运行中 http://127.0.0.1:${paths.port}` : '未启动'}`,
            `扩展：${connected ? '已连接' : '未连接'}` + (pair.extensionId ? ` (${pair.extensionId.slice(0, 10)}…)` : ''),
            pair.browser ? `浏览器：${pair.browser}` : '',
            tabSummary ? `窗口 ${tabSummary.windows} 个 / 标签 ${tabSummary.tabs} 个` : '',
            `数据目录：${paths.dataDir}`,
            `扩展目录：${paths.extensionPath}`,
            `安装向导：${paths.setupUrl}`,
            connected ? '' : '\n提示：扩展没连上时，先 browser_status op=guide 让主人按步骤加载扩展。',
          ]
            .filter(Boolean)
            .join('\n'),
          connected,
          port: paths.port,
          dataDir: paths.dataDir,
          extensionPath: paths.extensionPath,
          setupUrl: paths.setupUrl,
          pair,
          tabs: tabSummary,
        };
      },
    }),
  );

  // 2 ── browser_tabs --------------------------------------------------
  add(
    tool({
      name: 'browser_tabs',
      description:
        '浏览器标签页总控：op=list 列出所有窗口与标签（先看这个）；open 新开；close 关闭；focus 切到前台；reload 刷新；duplicate 复制；pin 固定；mute 静音；navigate 改地址（支持 edge:// 与 chrome:// 内部页面）；back/forward 前进后退；window 管理窗口。tab 参数可以是标签 id、标题/网址子串，或 "active"。',
      parameters: {
        op: {
          type: 'string',
          enum: ['list', 'open', 'close', 'focus', 'reload', 'duplicate', 'pin', 'mute', 'navigate', 'back', 'forward', 'window'],
          description: '默认 list',
        },
        tab: { type: ['string', 'number'], description: '目标标签：id / 标题或网址子串 / "active"' },
        url: { type: 'string', description: 'op=open 或 navigate 的地址；可直接给 edge://settings、chrome://flags 等' },
        query: { type: 'string', description: 'op=list 时按标题或网址过滤' },
        windowId: { type: 'number', description: '限定窗口 / op=window 的目标窗口' },
        index: { type: 'number', description: 'op=open 时的插入位置' },
        active: { type: 'boolean', description: 'op=open 是否立刻切过去，默认 true' },
        pinned: { type: 'boolean', description: 'op=pin 的目标状态，默认 true' },
        muted: { type: 'boolean', description: 'op=mute 的目标状态，默认 true' },
        newWindow: { type: 'boolean', description: 'op=open 时开新窗口' },
        incognito: { type: 'boolean', description: 'op=open 新窗口时用无痕' },
        windowAction: { type: 'string', enum: ['list', 'new', 'focus', 'state', 'close'], description: 'op=window 的子操作' },
        state: { type: 'string', enum: ['normal', 'minimized', 'maximized', 'fullscreen'], description: 'op=window windowAction=state 的目标状态' },
        bypassCache: { type: 'boolean', description: 'op=reload 是否绕过缓存' },
      },
      timeoutMs: 60000,
      async run(a) {
        const op = a.op || 'list';
        driver.requireOnline();

        if (op === 'list') {
          const snap = await driver.snapshotTabs(true);
          let tabs = snap.tabs;
          let windows = snap.windows;
          if (a.windowId != null) {
            tabs = tabs.filter((t) => t.windowId === a.windowId);
            windows = windows.filter((w) => w.id === a.windowId);
          }
          if (a.query) {
            const q = String(a.query).toLowerCase();
            tabs = tabs.filter((t) => `${t.title || ''} ${t.url || ''}`.toLowerCase().includes(q));
          }
          return {
            ok: true,
            text: fmtTabs({ tabs, windows }),
            windows: windows.map((w) => ({ id: w.id, focused: !!w.focused, state: w.state, incognito: !!w.incognito })),
            tabs: tabs.map((t) => ({
              id: t.id,
              windowId: t.windowId,
              index: t.index,
              active: !!t.active,
              pinned: !!t.pinned,
              title: t.title,
              url: t.url,
              status: t.status,
            })),
          };
        }

        if (op === 'open') {
          if (!a.url) throw new WhaleError('BAD_ARGS', 'op=open 需要 url');
          const createProps = {
            url: String(a.url),
            active: a.active !== false,
          };
          if (a.windowId != null) createProps.windowId = a.windowId;
          if (a.index != null) createProps.index = a.index;
          let tab;
          if (a.newWindow) {
            const win = await driver.chrome('windows.create', {
              url: String(a.url),
              incognito: !!a.incognito,
              focused: a.active !== false,
            });
            return { ok: true, text: `已在新窗口打开：${a.url}\n窗口 #${win.id}`, window: { id: win.id } };
          }
          tab = await driver.chrome('tabs.create', createProps);
          await driver.waitReady(tab.id, 15000).catch(() => null);
          return { ok: true, text: `已打开：[${tab.id}] ${oneLine(tab.title || a.url, 80)}\n${tab.url || a.url}`, tab: { id: tab.id, url: tab.url } };
        }

        if (op === 'window') {
          const wop = a.windowAction || 'list';
          if (wop === 'list') {
            const wins = await driver.windowsGetAll();
            const snap = await driver.snapshotTabs(true);
            const text = wins
              .map((w) => {
                const n = snap.tabs.filter((t) => t.windowId === w.id).length;
                return `#${w.id} ${w.focused ? '(聚焦)' : ''} ${w.state || ''} ${w.incognito ? '(无痕)' : ''} · ${n} 标签`;
              })
              .join('\n');
            return { ok: true, text: text || '（没有窗口）', windows: wins.map((w) => ({ id: w.id, focused: !!w.focused, state: w.state })) };
          }
          if (wop === 'new') {
            const win = await driver.chrome('windows.create', { url: a.url ? String(a.url) : undefined, incognito: !!a.incognito, focused: true });
            return { ok: true, text: `已新建窗口 #${win.id}`, window: { id: win.id } };
          }
          if (wop === 'focus') {
            const win = await driver.chrome('windows.update', Number(a.windowId), { focused: true });
            return { ok: true, text: `已聚焦窗口 #${win.id}`, window: { id: win.id } };
          }
          if (wop === 'state') {
            if (!a.state) throw new WhaleError('BAD_ARGS', 'windowAction=state 需要 state');
            // Chrome 会拒绝 `{state:'minimized', focused:true}`（报 Invalid value for state），
            // 所以只有回到 normal 时才顺带 focus。
            const patch = String(a.state) === 'normal' ? { state: 'normal', focused: true } : { state: String(a.state) };
            const win = await driver.chrome('windows.update', Number(a.windowId), patch);
            return { ok: true, text: `窗口 #${win.id} → ${a.state}`, window: { id: win.id } };
          }
          if (wop === 'close') {
            await driver.chrome('windows.remove', Number(a.windowId));
            return { ok: true, text: `已关闭窗口 #${a.windowId}` };
          }
          throw new WhaleError('BAD_ARGS', `未知 windowAction: ${wop}`);
        }

        // 其余 op 都需要目标标签
        const tab = await driver.resolveTab(a.tab);
        switch (op) {
          case 'close': {
            await driver.chrome('tabs.remove', tab.id);
            return { ok: true, text: `已关闭 [${tab.id}] ${oneLine(tab.title || tab.url, 70)}` };
          }
          case 'focus': {
            await driver.chrome('windows.update', tab.windowId, { focused: true });
            const t = await driver.chrome('tabs.update', tab.id, { active: true });
            return { ok: true, text: `已切到 [${t.id}] ${oneLine(t.title || t.url, 70)}`, tab: { id: t.id, url: t.url } };
          }
          case 'reload': {
            await driver.chrome('tabs.reload', tab.id, { bypassCache: !!a.bypassCache });
            await driver.waitReady(tab.id, 20000).catch(() => null);
            return { ok: true, text: `已刷新 [${tab.id}]`, tab: { id: tab.id } };
          }
          case 'duplicate': {
            const t = await driver.chrome('tabs.duplicate', tab.id);
            return { ok: true, text: `已复制为 [${t.id}]`, tab: { id: t.id, url: t.url } };
          }
          case 'pin': {
            const target = a.pinned !== false;
            const t = await driver.chrome('tabs.update', tab.id, { pinned: target });
            return { ok: true, text: `[${t.id}] ${target ? '已固定' : '已取消固定'}`, tab: { id: t.id } };
          }
          case 'mute': {
            const target = a.muted !== false;
            const t = await driver.chrome('tabs.update', tab.id, { muted: target });
            return { ok: true, text: `[${t.id}] ${target ? '已静音' : '已取消静音'}`, tab: { id: t.id } };
          }
          case 'navigate': {
            if (!a.url) throw new WhaleError('BAD_ARGS', 'op=navigate 需要 url');
            const r = await page.navigate(driver, tab.id, a.url);
            const t = await driver.chrome('tabs.get', tab.id).catch(() => null);
            return { ok: true, text: `已导航到 ${a.url}${t ? `\n当前：${oneLine(t.title, 70)}` : ''}`, navigated: r };
          }
          case 'back':
          case 'forward': {
            try {
              if (op === 'back') await driver.chrome('tabs.goBack', tab.id);
              else await driver.chrome('tabs.goForward', tab.id);
            } catch {
              await page.evaluate(driver, tab.id, op === 'back' ? 'history.back()' : 'history.forward()');
            }
            await driver.waitReady(tab.id, 15000).catch(() => null);
            return { ok: true, text: `已${op === 'back' ? '后退' : '前进'}`, tab: { id: tab.id } };
          }
          default:
            throw new WhaleError('BAD_ARGS', `未知 op: ${op}`);
        }
      },
    }),
  );

  // 3 ── browser_see ---------------------------------------------------
  add(
    tool({
      name: 'browser_see',
      description:
        '看见浏览器：截图并存成本地 PNG，返回文件路径（用 read_image 打开看）。op=tab 拍指定标签（普通网页走 CDP 后台截、支持整页；edge:// 内部页自动降级为整窗截图）；op=element 只拍一个元素（验证码/二维码/图标这类小目标，CDP clip+scale 一次调用出清晰放大图）；**op=captcha 自动找页面上的图片验证码并做通用增强**（真·人机验证如 reCAPTCHA/hCaptcha 会明确告诉你需要人工）；op=active 拍当前标签；op=all 每个窗口各拍一张；op=window 拍整个浏览器窗口（连标签栏/地址栏/工具栏一起，Windows 原生 PrintWindow，任何页面都能拍）。窗口最小化时会自动临时恢复再截、截完还原。',
      parameters: {
        op: { type: 'string', enum: ['tab', 'element', 'captcha', 'active', 'all', 'window'], description: '默认 tab' },
        tab: { type: ['string', 'number'], description: 'op=tab / op=element / op=captcha 的目标标签' },
        selector: { type: 'string', description: 'op=element 的 CSS 选择器' },
        ref: { type: 'string', description: 'op=element 的 ref（snapshot 返回的 w3 这种）' },
        scale: { type: 'number', description: 'op=element / op=captcha 的放大倍数，默认 3（上限 6）' },
        enhance: {
          type: 'string',
          enum: ['none', 'color', 'otsu', 'denoise', 'auto'],
          description:
            '通用图像预处理（与站点无关）：none 原图；color 只保留彩色像素（去灰黑干扰线）；otsu 自动二值化；denoise 中值滤波去细线再二值化；auto 把「原图/color/denoise+otsu」竖排拼一张，一次看全自己挑',
        },
        fullPage: { type: 'boolean', description: '截整页（仅普通网页有效），默认 false' },
        format: { type: 'string', enum: ['png', 'jpeg'], description: '默认 png' },
        quality: { type: 'number', description: 'jpeg 质量 1-100，默认 80' },
        activate: { type: 'boolean', description: '内部页面是否允许切到前台，默认 true' },
        match: { type: 'string', description: 'op=window 时按窗口标题子串挑选窗口（默认取当前活动标签所在窗口）' },
        index: { type: 'number', description: 'op=window 的窗口序号（match 没命中时用），默认 0' },
      },
      timeoutMs: 60000,
      async run(a) {
        const op = a.op || 'tab';
        const fmt = a.format === 'jpeg' ? 'jpeg' : 'png';
        const quality = clamp(a.quality ?? 80, 1, 100);

        /** 最小化窗口截图会无限挂，所以截图前临时恢复、截完还原。 */
        const ensureWindowVisible = async (tab) => {
          if (!tab || tab.windowId == null) return null;
          try {
            const win = await driver.chrome('windows.get', tab.windowId, { populate: false });
            if (win && win.state === 'minimized') {
              await driver.chrome('windows.update', tab.windowId, { state: 'normal' });
              return { windowId: tab.windowId };
            }
          } catch {
            /* 拿不到窗口信息就算了 */
          }
          return null;
        };
        const restoreWindow = async (info) => {
          if (!info) return;
          try {
            await driver.chrome('windows.update', info.windowId, { state: 'minimized' });
          } catch {
            /* 忽略 */
          }
        };

        const shootWindow = async (matchHint) => {
          const hint = String(matchHint || '').replace(/[\r\n\t"]/g, ' ').trim();
          const name = `${Date.now()}-window-${safeFileStem(hint || 'browser')}.png`;
          const file = path.join(paths.capturesDir, name);
          const r = await captureWindow({
            procName: processNameFor(bridge.pair.browser),
            match: hint,
            index: a.index || 0,
            outFile: file,
          });
          if (!r.ok) throw new WhaleError('WINDOW_CAPTURE_FAILED', r.error || '窗口截图失败', JSON.stringify(r));
          return {
            text: `🪟 整窗截图：${oneLine(r.title, 70)}\n文件：${file}\n${r.width}×${r.height} · ${fmtBytes(r.bytes)}${r.printWindow ? '' : '（PrintWindow 失败，用的屏幕拷贝）'}${r.minimized ? '（窗口当时是最小化的 → 先用 browser_tabs op=window windowAction=state state=normal 恢复再拍）' : ''}`,
            file,
            bytes: r.bytes,
            width: r.width,
            height: r.height,
            from: 'window',
          };
        };

        if (op === 'window') {
          let hint = a.match || '';
          if (!hint && bridge.connected()) {
            try {
              const snap = await driver.snapshotTabs();
              const act = snap.tabs.find((t) => t.active);
              if (act && act.title) hint = act.title;
            } catch {
              /* 忽略 */
            }
          }
          const one = await shootWindow(hint);
          return { ok: true, ...one };
        }

        driver.requireOnline();

        const take = async (tab) => {
          const restored = await ensureWindowVisible(tab);
          try {
            const out = await driver.capture({
              tabId: tab.id,
              fullPage: !!a.fullPage,
              format: fmt,
              quality,
              activate: a.activate !== false,
            });
            const saved = captureFile(paths, out.dataUrl, `t${tab.id}`);
            return {
              text: `📸 [${tab.id}] ${oneLine(tab.title || tab.url, 70)}\n${oneLine(tab.url, 140)}\n文件：${saved.file}\n方式：CDP 后台截图 · ${fmtBytes(saved.bytes)}`,
              file: saved.file,
              bytes: saved.bytes,
              from: out.from,
              tab: { id: tab.id, title: tab.title, url: tab.url },
            };
          } catch (e) {
            // 任何失败都退回整窗截图，而不是把错误直接甩给调用方
            try {
              const w = await shootWindow(tab.title || '');
              return {
                text: `📸 [${tab.id}] ${oneLine(tab.title || tab.url, 70)}\n${oneLine(tab.url, 140)}\n文件：${w.file}\n方式：整窗截图（CDP 截图失败已降级）· ${fmtBytes(w.bytes)}`,
                file: w.file,
                bytes: w.bytes,
                from: 'window',
                tab: { id: tab.id, title: tab.title, url: tab.url },
                note: String(e.message || '').slice(0, 200),
              };
            } catch {
              throw e;
            }
          } finally {
            await restoreWindow(restored);
          }
        };

        /** 小目标统一出口：窗口自动恢复/还原 + 可选通用增强 */
        const shootElement = async (tab, { selector, ref, scale = 3, enhanceMode = 'none', note = '' }) => {
          const restored = await ensureWindowVisible(tab);
          try {
            const shot = await page.captureElement(driver, tab.id, { selector, ref, scale, format: fmt, enhanceMode });
            const saved = captureFile(paths, shot.dataUrl, `el${tab.id}`);
            const enh = shot.enhance && shot.enhance !== 'none' ? ` · 增强：${shot.enhance}` : '';
            return {
              ok: true,
              text: `🔍 元素截图 ${oneLine(shot.selector, 60)}${note}\n${shot.pixels.width}×${shot.pixels.height}（${shot.scale}×）· ${fmtBytes(saved.bytes)}${enh}\n文件：${saved.file}`,
              file: saved.file,
              bytes: saved.bytes,
              width: shot.pixels.width,
              height: shot.pixels.height,
              from: 'element',
              enhance: shot.enhance,
              tab: { id: tab.id, title: tab.title, url: tab.url },
            };
          } finally {
            await restoreWindow(restored);
          }
        };

        if (op === 'captcha') {
          const tab = a.tab ? await driver.resolveTab(a.tab) : await driver.resolveTab('active');
          if (isInternalUrl(tab.url)) {
            throw new WhaleError('INTERNAL_PAGE', `内部页面（${oneLine(tab.url, 60)}）读不到 DOM，没法自动找验证码；用 op=tab 拍整页。`);
          }
          const info = await page.detectCaptcha(driver, tab.id);
          if (!info || info.kind === 'none') {
            throw new WhaleError(
              'NO_CAPTCHA',
              '页面上没找到图片验证码（也可能已经登录、或验证码不是图片）。可以自己指定：browser_see op=element selector=... enhance=auto',
            );
          }
          if (info.kind !== 'image') {
            throw new WhaleError(
              'CAPTCHA_NEEDS_HUMAN',
              `检测到 ${info.kind} 这类人机验证。它不是"图难读"，而是反机器人机制（reCAPTCHA / hCaptcha / Turnstile / 滑块 / 点选），任何滤镜都无解，也不该硬绕。请主人在浏览器里手动完成，然后继续。`,
            );
          }
          const mode = a.enhance && a.enhance !== 'none' ? a.enhance : 'auto';
          return shootElement(tab, {
            selector: info.selector,
            scale: clamp(a.scale ?? 4, 1, 6),
            enhanceMode: mode,
            note: info.count > 1 ? `（自动识别，共 ${info.count} 个候选取第一个）` : '（自动识别）',
          });
        }

        if (op === 'element') {
          if (!a.selector && !a.ref) throw new WhaleError('BAD_ARGS', 'op=element 需要 selector 或 ref');
          const tab = a.tab ? await driver.resolveTab(a.tab) : await driver.resolveTab('active');
          if (isInternalUrl(tab.url)) {
            throw new WhaleError('INTERNAL_PAGE', `内部页面（${oneLine(tab.url, 60)}）读不到 DOM，没法按元素截图；用 op=tab 拍整页。`);
          }
          return shootElement(tab, {
            selector: a.selector,
            ref: a.ref,
            scale: clamp(a.scale ?? 3, 1, 6),
            enhanceMode: a.enhance || 'none',
          });
        }

        if (op === 'all') {
          const snap = await driver.snapshotTabs(true);
          const actives = snap.windows
            .map((w) => snap.tabs.find((t) => t.windowId === w.id && t.active))
            .filter(Boolean)
            .slice(0, 4);
          if (!actives.length) throw new WhaleError('NO_TABS', '没有可截图的标签页');
          const results = [];
          for (const t of actives) results.push(await take(t));
          return {
            ok: true,
            text: results.map((r) => r.text).join('\n\n'),
            shots: results.map((r) => ({ file: r.file, tab: r.tab, from: r.from })),
          };
        }

        const tab = op === 'active' || !a.tab ? await driver.resolveTab('active') : await driver.resolveTab(a.tab);
        const one = await take(tab);
        return { ok: true, ...one };
      },
    }),
  );

  // 4 ── browser_page --------------------------------------------------
  const browserPageTool = add(
    tool({
      name: 'browser_page',
      description:
        '读取与操作网页（普通 http/https 页面）。op=snapshot 拿带 ref 的可交互元素清单（大页面用 cursor 翻页、按字符预算截断并按 nextCursor 续读）；text 取正文；extract 按选择器批量提取；eval 跑 JS；click/fill/type/key/scroll/hover/select 是动作；wait 等条件；upload 上传已授权的本地文件；**batch 一次执行最多 12 步并在末尾用 expect 校验一次结果**（失败或页面跳转就停，不会重放副作用）。只对能挂调试器的页面有效——edge:// 内部页面请用 browser_chrome。',
      parameters: {
        op: {
          type: 'string',
          enum: ['snapshot', 'text', 'extract', 'eval', 'click', 'fill', 'type', 'key', 'scroll', 'hover', 'select', 'wait', 'upload', 'batch'],
          description: '必填',
        },
        tab: { type: ['string', 'number'], description: '目标标签，默认当前活动标签；也可以直接贴 @ 菜单插入的 whale-tab:// 引用' },
        selector: { type: 'string', description: 'CSS 选择器' },
        ref: { type: 'string', description: 'snapshot 返回的 ref，如 "w3"' },
        expression: { type: 'string', description: 'op=eval 的 JS 表达式；op=wait 时用作条件表达式' },
        value: { type: ['string', 'number', 'boolean'], description: 'op=fill / select 的值' },
        key: { type: 'string', description: 'op=key 的按键，如 "Enter"、"Ctrl+A"' },
        text: { type: 'string', description: 'op=type 要输入的文本' },
        deltaY: { type: 'number', description: 'op=scroll 纵向像素，默认 600' },
        deltaX: { type: 'number', description: 'op=scroll 横向像素' },
        fields: { type: 'array', items: { type: 'string' }, description: 'op=extract 要的字段：text/href/value/src/html/title/id' },
        maxRows: { type: 'number', description: 'op=extract 最多几行，默认 20' },
        maxNodes: { type: 'number', description: 'op=snapshot 本页最多几个元素，默认 80（上限 300）' },
        cursor: { type: 'number', description: 'op=snapshot 的翻页游标，用上一次返回的 nextCursor' },
        maxChars: { type: 'number', description: 'op=snapshot 本次最多输出的字符数，默认取插件配置 snapshotChars' },
        timeoutMs: { type: 'number', description: 'op=wait 的超时毫秒，默认 10000' },
        submit: { type: 'boolean', description: 'op=fill 后是否回车提交' },
        files: { type: 'array', items: { type: 'string' }, description: 'op=upload 的绝对路径列表（需主人明确给出）' },
        steps: {
          type: 'array',
          items: { type: 'object', additionalProperties: true },
          description: 'op=batch 的步骤数组，每项形如 {op:"click", ref:"w3"}；最多 12 步，按顺序执行',
        },
        expect: {
          type: 'object',
          additionalProperties: true,
          description: 'op=batch 末尾的一次性校验，可含 url / selector / text / expression / visible，全中才算成功（selector 默认只要求元素存在，传 visible:true 才断言必须可见）',
        },
        continueOnNavigation: { type: 'boolean', description: 'op=batch 中页面跳转后是否继续执行，默认 false（跳转即停，避免拿旧 ref 点错）' },
      },
      timeoutMs: 180000,
      async run(a) {
        const op = a.op;
        if (!op) throw new WhaleError('BAD_ARGS', '需要 op');
        if (op === 'batch') return runBatch(a, browserPageTool);
        const tab = a.tab ? await driver.resolveTab(a.tab) : await driver.resolveTab('active');
        if (isInternalUrl(tab.url)) {
          throw new WhaleError(
            'INTERNAL_PAGE',
            `这是浏览器内部页面（${oneLine(tab.url, 60)}），无法挂调试器读 DOM。可以用 browser_see 截图看界面，或用 browser_chrome op=open/api 改配置。`,
          );
        }

        switch (op) {
          case 'snapshot': {
            const maxNodes = clamp(a.maxNodes ?? 80, 1, 300);
            const cursor = Math.max(0, Number(a.cursor) || 0);
            const snap = await page.snapshot(driver, tab.id, { selector: a.selector || null, maxNodes, cursor });
            const charBudget = clamp(a.maxChars ?? (config && config.snapshotChars) ?? 3000, 300, 20000);
            const lines = [];
            let used = 0;
            let emitted = 0;
            for (const node of snap.nodes) {
              const line = fmtNode(node);
              const cost = line.length + 1;
              if (emitted > 0 && used + cost > charBudget) break;
              lines.push(line);
              used += cost;
              emitted += 1;
            }
            const nextCursor = snap.from + emitted < snap.total ? snap.from + emitted : null;
            const header = `页面：${oneLine(snap.title, 80)}\nURL：${oneLine(snap.url, 160)}`;
            const range = `可交互元素 ${snap.total} 个${snap.hardCapped ? '（过多，只索引前 1000 个，用 selector 缩小范围）' : ''} · 本次 #${snap.from}~${snap.from + emitted}`;
            const tail = nextCursor != null ? ` · 还有下一段：cursor=${nextCursor}` : ' · 已读完';
            return {
              ok: true,
              text: `${header}\n${range}${tail}\n${lines.join('\n') || '（这一段没有元素）'}`,
              snapshot: { ...snap, nextCursor, emitted, chars: used },
            };
          }
          case 'text': {
            const t = await page.pageText(driver, tab.id, { selector: a.selector || null, maxChars: 4000 });
            return {
              ok: true,
              text: `${t.title}\n${t.url}\n\n${budget(t.text, 4000)}`,
              title: t.title,
              url: t.url,
              text: t.text,
            };
          }
          case 'extract': {
            if (!a.selector) throw new WhaleError('BAD_ARGS', 'op=extract 需要 selector');
            const r = await page.extract(driver, tab.id, {
              selector: a.selector,
              fields: Array.isArray(a.fields) && a.fields.length ? a.fields : ['text'],
              maxRows: a.maxRows || 20,
            });
            const lines = (r.rows || []).map((row, i) => `${i + 1}. ${Object.entries(row).map(([k, v]) => `${k}=${oneLine(v, 120)}`).join(' · ')}`);
            return {
              ok: true,
              text: `选择器 ${a.selector} · 命中 ${r.total} 个，取前 ${lines.length} 条\n${lines.join('\n') || '（空）'}`,
              result: r,
            };
          }
          case 'eval': {
            if (!a.expression) throw new WhaleError('BAD_ARGS', 'op=eval 需要 expression');
            const r = await page.evaluate(driver, tab.id, String(a.expression), { awaitPromise: true });
            if (r.exception) throw new WhaleError('PAGE_EVAL_FAILED', r.exception);
            const text = typeof r.value === 'string' ? r.value : JSON.stringify(r.value, null, 2);
            return { ok: true, text: budget(text, 4000), value: r.value };
          }
          case 'click': {
            const r = await page.clickElement(driver, tab.id, { selector: a.selector, ref: a.ref });
            return { ok: true, text: `已点击 ${oneLine(r.element.text || r.element.tag, 60)}（${r.via}）`, result: r };
          }
          case 'hover': {
            const r = await page.hoverElement(driver, tab.id, { selector: a.selector, ref: a.ref });
            return { ok: true, text: `已悬停 ${oneLine(r.element.text || r.element.tag, 60)}`, result: r };
          }
          case 'fill': {
            if (a.value === undefined) throw new WhaleError('BAD_ARGS', 'op=fill 需要 value');
            const r = await page.fillElement(driver, tab.id, {
              selector: a.selector,
              ref: a.ref,
              value: a.value,
              submit: !!a.submit,
            });
            return { ok: true, text: `已填入：${oneLine(r.value, 120)}${a.submit ? '（已回车）' : ''}`, result: r };
          }
          case 'type': {
            if (a.text === undefined) throw new WhaleError('BAD_ARGS', 'op=type 需要 text');
            if (a.selector || a.ref) await page.clickElement(driver, tab.id, { selector: a.selector, ref: a.ref });
            const r = await page.typeText(driver, tab.id, a.text);
            return { ok: true, text: `已输入 ${r.typed} 个字符`, result: r };
          }
          case 'key': {
            if (!a.key) throw new WhaleError('BAD_ARGS', 'op=key 需要 key');
            const r = await page.pressKey(driver, tab.id, a.key);
            return { ok: true, text: `已按键 ${r.pressed}`, result: r };
          }
          case 'scroll': {
            const r = await page.scrollPage(driver, tab.id, {
              deltaY: a.deltaY ?? 600,
              deltaX: a.deltaX ?? 0,
              selector: a.selector || null,
            });
            return { ok: true, text: `已滚动 ${r.deltaY}px`, result: r };
          }
          case 'select': {
            const r = await page.selectOption(driver, tab.id, { selector: a.selector, ref: a.ref, value: a.value });
            return { ok: true, text: r.selected ? `已选中 ${oneLine(r.value, 60)}` : `未选中：${JSON.stringify(r).slice(0, 400)}`, result: r };
          }
          case 'wait': {
            if (!a.selector && !a.expression) throw new WhaleError('BAD_ARGS', 'op=wait 需要 selector 或 expression');
            const r = await page.waitFor(driver, tab.id, {
              selector: a.selector || null,
              expression: a.expression || null,
              timeoutMs: a.timeoutMs || 10000,
            });
            return { ok: true, text: r.ok ? `条件已满足（${r.waitedMs}ms）` : `等待超时：${JSON.stringify(r.last).slice(0, 200)}`, result: r };
          }
          case 'upload': {
            if (!Array.isArray(a.files) || !a.files.length) throw new WhaleError('BAD_ARGS', 'op=upload 需要 files 绝对路径数组');
            if (!a.selector && !a.ref) throw new WhaleError('BAD_ARGS', 'op=upload 需要 selector 或 ref');
            const sel = a.ref ? `[data-whale-ref="${String(a.ref).replace(/"/g, '')}"]` : String(a.selector);
            await driver.ensureDebugger(tab.id);
            const doc = await driver.send(tab.id, 'DOM.getDocument', { depth: -1, pierce: true });
            const q = await driver.send(tab.id, 'DOM.querySelector', { nodeId: doc.root.nodeId, selector: sel });
            if (!q || !q.nodeId) throw new WhaleError('NO_ELEMENT', `找不到文件输入框：${sel}`);
            await driver.send(tab.id, 'DOM.setFileInputFiles', { files: a.files.map(String), nodeId: q.nodeId });
            return { ok: true, text: `已挂上 ${a.files.length} 个文件：${a.files.join(', ')}` };
          }
          default:
            throw new WhaleError('BAD_ARGS', `未知 op: ${op}`);
        }
      },
    }),
  );

  /**
   * 批量执行：把多次 browser_page 调用压成一次。
   * 规则：顺序执行、失败即停、页面跳转即停（旧 ref 在新文档里会点错地方），末尾用 expect 校验一次。
   */
  async function runBatch(a, toolDef) {
    const steps = Array.isArray(a.steps) ? a.steps : [];
    if (!steps.length) throw new WhaleError('BAD_ARGS', 'op=batch 需要 steps 数组，每项形如 {op:"click", ref:"w3"}');
    if (steps.length > 12) throw new WhaleError('BAD_ARGS', `一批最多 12 步，这次给了 ${steps.length} 步`);

    const tab = a.tab ? await driver.resolveTab(a.tab) : await driver.resolveTab('active');
    if (isInternalUrl(tab.url)) {
      throw new WhaleError(
        'INTERNAL_PAGE',
        `内部页面（${oneLine(tab.url, 60)}）没法批量操作 DOM；用 browser_see 看界面，或 browser_chrome 改配置。`,
      );
    }

    const hrefOf = () =>
      page
        .evaluate(driver, tab.id, 'location.origin + location.pathname + location.search')
        .then((r) => (typeof r.value === 'string' ? r.value : null))
        .catch(() => null);

    const baseHref = await hrefOf();
    const receipts = [];
    let stoppedAt = null;
    let stoppedReason = null;

    for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i] && typeof steps[i] === 'object' ? steps[i] : {};
      const stepOp = step.op;
      if (!stepOp || stepOp === 'batch') {
        receipts.push({ i, op: stepOp || '', ok: false, text: '这一步缺少 op（或不允许嵌套 batch）' });
        stoppedAt = i;
        stoppedReason = 'bad-step';
        break;
      }
      const args = { ...a, ...step, op: stepOp, tab: tab.id };
      delete args.steps;
      delete args.expect;
      delete args.continueOnNavigation;

      const started = Date.now();
      const outcome = await toolDef.execute(args);
      const ms = Date.now() - started;
      const okFlag = !(outcome && outcome.ok === false);
      receipts.push({
        i,
        op: stepOp,
        ok: okFlag,
        ms,
        text: oneLine((outcome && outcome.text) || '', 160),
        code: outcome && outcome.code ? outcome.code : undefined,
      });
      if (!okFlag) {
        stoppedAt = i;
        stoppedReason = 'failed';
        break;
      }
      if (!a.continueOnNavigation && ['click', 'fill', 'key', 'select', 'navigate', 'type', 'upload'].includes(stepOp)) {
        const now = await hrefOf();
        if (baseHref && now && now !== baseHref) {
          stoppedAt = i;
          stoppedReason = 'navigated';
          break;
        }
      }
    }

    let expect = null;
    if (a.expect && typeof a.expect === 'object') {
      try {
        expect = await checkExpect(tab.id, a.expect);
      } catch (e) {
        expect = { ok: false, error: (e && e.message) || String(e) };
      }
    }

    const done = receipts.filter((r) => r.ok).length;
    const reasonText =
      stoppedReason === 'navigated' ? '页面跳转' : stoppedReason === 'failed' ? '这一步失败' : stoppedReason === 'bad-step' ? '步骤非法' : '';
    const head = `批量执行：${done}/${steps.length} 步成功${stoppedAt != null ? `（停在第 ${stoppedAt + 1} 步：${reasonText}）` : ''}`;
    const body = receipts
      .map(
        (r) =>
          `  ${r.ok ? '✓' : '✗'} ${r.i + 1}. ${r.op}${r.ms != null ? ` (${r.ms}ms)` : ''} ${r.text}${r.code ? ` [${r.code}]` : ''}`,
      )
      .join('\n');
    const expectText = expect
      ? `\nexpect：${expect.ok ? '✓ 通过' : '✗ 未通过'}${
          expect.checks ? ` · ${expect.checks.map((c) => `${c.name}${c.ok ? '✓' : '✗'}`).join(' ')}` : ''
        }${expect.error ? ` (${expect.error})` : ''}`
      : '';
    return { ok: true, text: `${head}\n${body}${expectText}`, receipts, stoppedAt, stoppedReason, expect };
  }

  /** expect 的一次性校验：url / selector / text / expression / visible。 */
  async function checkExpect(tabId, spec) {
    const checks = [];
    if (spec.url != null) {
      const r = await page.evaluate(driver, tabId, 'location.href');
      const href = typeof r.value === 'string' ? r.value : '';
      checks.push({ name: 'url', ok: href.includes(String(spec.url)), detail: oneLine(href, 120) });
    }
    if (spec.selector != null) {
      const sel = JSON.stringify(String(spec.selector));
      const r = await page.evaluate(
        driver,
        tabId,
        `(function(){var el=document.querySelector(${sel}); if(!el) return {found:false}; var b=el.getBoundingClientRect(); return {found:true, visible: b.width>0 && b.height>0};})()`,
      );
      const v = r.value || {};
      // 默认只要求「元素存在」：容器（body / #app）常常是零高度，默认按可见性判会误报。
      // 真要断言可见，显式传 visible: true。
      const requireVisible = spec.visible === true;
      checks.push({
        name: 'selector',
        ok: !!v.found && (!requireVisible || !!v.visible),
        detail: !v.found ? '未找到' : v.visible ? '可见' : '存在但不可见',
      });
    }
    if (spec.text != null) {
      const needle = JSON.stringify(String(spec.text));
      const r = await page.evaluate(
        driver,
        tabId,
        `(function(){var t=String(document.body?document.body.innerText:'');return t.indexOf(${needle})>=0;})()`,
      );
      checks.push({ name: 'text', ok: r.value === true, detail: oneLine(String(spec.text), 60) });
    }
    if (spec.expression != null) {
      const r = await page.evaluate(
        driver,
        tabId,
        `(function(){try{return !!(${String(spec.expression)})}catch(e){return false}})()`,
      );
      checks.push({ name: 'expression', ok: r.value === true, detail: oneLine(String(spec.expression), 80) });
    }
    if (!checks.length) {
      checks.push({ name: 'empty', ok: false, detail: 'expect 里没有可校验的字段（url/selector/text/expression）' });
    }
    return { ok: checks.every((c) => c.ok), checks };
  }

  // 5 ── browser_chrome ------------------------------------------------
  add(
    tool({
      name: 'browser_chrome',
      description:
        '浏览器本身的能力（不是网页）：op=open 打开任意 edge:// / chrome:// 内部页面（设置、flags、扩展、下载、历史、书签、net-internals…）；op=info 看版本与扩展清单；op=settings 读写内容设置（cookies/javascript/images/popups/…）；op=proxy 读写代理；op=extensions 列出/启停扩展；op=history / downloads / cookies 查询；op=clear 清除浏览数据；op=api 直接调任意白名单 chrome API。',
      parameters: {
        op: { type: 'string', enum: ['open', 'info', 'settings', 'proxy', 'extensions', 'history', 'downloads', 'cookies', 'clear', 'api'], description: '必填' },
        url: { type: 'string', description: 'op=open 的地址，如 "edge://settings/privacy"；op=settings 读值时作为探测 URL，默认 https://example.com/' },
        settingType: { type: 'string', description: 'op=settings 的类型：cookies/javascript/images/popups/notifications/geolocation/microphone/camera/automaticDownloads/sound…' },
        pattern: { type: 'string', description: 'op=settings 的作用域，默认 "<all_urls>"' },
        setting: { type: 'string', description: 'op=settings 的目标值：allow / block / ask / session_only' },
        mode: { type: 'string', description: 'op=proxy 的 mode：direct / system / fixed_servers / auto_detect / pac_script' },
        rules: { type: 'object', description: 'op=proxy mode=fixed_servers 时的 {bypassList, fallbackProxy}' },
        action: { type: 'string', description: 'op=extensions 的 toggle / op=cookies 的 list|set|remove' },
        id: { type: 'string', description: 'op=extensions toggle 的扩展 id' },
        enabled: { type: 'boolean', description: 'op=extensions toggle 的目标状态' },
        query: { type: 'string', description: 'op=history 的搜索词' },
        limit: { type: 'number', description: '返回条数上限，默认 20' },
        domain: { type: 'string', description: 'op=cookies 的域名，如 ".example.com" 或 "example.com"' },
        cookies: { type: 'array', items: { type: 'object' }, description: 'op=cookies action=set 时要写的 cookie 对象列表' },
        dataTypes: { type: 'array', items: { type: 'string' }, description: 'op=clear 的数据类型：cache/cookies/downloads/formData/history/indexedDB/localStorage/passwords' },
        since: { type: 'number', description: 'op=clear 的时间起点（毫秒时间戳），默认全部' },
        api: { type: 'string', description: 'op=api 的 chrome API 路径，如 "management.getAll"' },
        args: { type: 'array', items: {}, description: 'op=api 的参数数组' },
      },
      timeoutMs: 90000,
      async run(a) {
        const op = a.op;
        if (!op) throw new WhaleError('BAD_ARGS', '需要 op');
        driver.requireOnline();

        switch (op) {
          case 'open': {
            if (!a.url) throw new WhaleError('BAD_ARGS', 'op=open 需要 url');
            const tab = await driver.chrome('tabs.create', { url: String(a.url), active: true });
            await driver.waitReady(tab.id, 20000).catch(() => null);
            return {
              ok: true,
              text: `已打开 ${a.url}（标签 [${tab.id}]）\n提示：内部页面读不到 DOM，可以用 browser_see 截图看界面。`,
              tab: { id: tab.id, url: tab.url },
            };
          }
          case 'info': {
            const hello = await driver.hello().catch(() => null);
            const manifest = await driver.chrome('runtime.getManifest').catch(() => null);
            const platform = await driver.chrome('runtime.getPlatformInfo').catch(() => null);
            const exts = await driver.chrome('management.getAll').catch(() => []);
            const enabledExts = (exts || []).filter((e) => e && e.enabled !== false);
            return {
              ok: true,
              text: [
                hello ? `浏览器：${hello.browser && hello.browser.name} ${hello.browser && hello.browser.version}` : '浏览器：未知',
                `平台：${platform ? `${platform.os}/${platform.arch}` : '未知'}`,
                `本扩展：v${manifest ? manifest.version : '?'}`,
                `已安装扩展 ${Array.isArray(exts) ? exts.length : 0} 个（启用 ${enabledExts.length} 个）`,
              ].join('\n'),
              hello,
            };
          }
          case 'settings': {
            if (!a.settingType) throw new WhaleError('BAD_ARGS', 'op=settings 需要 settingType');
            const target = `contentSettings.${a.settingType}`;
            if (a.setting) {
              const r = await driver.chrome(
                target,
                { setting: String(a.setting) },
                { primaryPattern: a.pattern || '<all_urls>' },
              );
              return { ok: true, text: `已把 ${a.settingType}（${a.pattern || '<all_urls>'}）设为 ${a.setting}`, result: r };
            }
            // ChromeSetting.get 需要 primaryUrl（不是 primaryPattern）
            const url = a.url || 'https://example.com/';
            const r = await driver.chrome(target, { primaryUrl: url });
            return { ok: true, text: `${a.settingType}（${url}）：${JSON.stringify(r)}`, result: r };
          }
          case 'proxy': {
            if (a.mode) {
              const value = { mode: String(a.mode) };
              if (a.rules && typeof a.rules === 'object') value.rules = a.rules;
              await driver.chrome('proxy.settings', { value });
              return { ok: true, text: `代理已设为 ${a.mode}` };
            }
            const r = await driver.chrome('proxy.settings');
            return { ok: true, text: `当前代理：${JSON.stringify(r)}`, result: r };
          }
          case 'extensions': {
            const exts = await driver.chrome('management.getAll');
            if (a.action === 'toggle') {
              if (!a.id) throw new WhaleError('BAD_ARGS', 'op=extensions action=toggle 需要 id');
              await driver.chrome('management.setEnabled', String(a.id), a.enabled === true);
              return { ok: true, text: `扩展 ${a.id} → ${a.enabled === true ? '启用' : '停用'}` };
            }
            const rows = (exts || [])
              .slice()
              .sort((x, y) => Number(y.enabled) - Number(x.enabled))
              .slice(0, 40)
              .map((e) => `${e.enabled ? '●' : '○'} ${e.name} v${e.version} · ${e.id}`);
            return {
              ok: true,
              text: `已安装扩展 ${(exts || []).length} 个：\n${rows.join('\n')}`,
              extensions: (exts || []).map((e) => ({ id: e.id, name: e.name, version: e.version, enabled: !!e.enabled })),
            };
          }
          case 'history': {
            const items = await driver.chrome('history.search', { text: String(a.query || ''), maxResults: clamp(a.limit ?? 20, 1, 100) });
            const rows = (items || []).map((h) => `${new Date(h.lastVisitTime).toISOString().slice(0, 16).replace('T', ' ')} · ${oneLine(h.title, 50)} · ${oneLine(h.url, 90)}`);
            return { ok: true, text: rows.length ? rows.join('\n') : '（没有匹配的历史记录）', count: rows.length };
          }
          case 'downloads': {
            const items = await driver.chrome('downloads.search', { query: a.query ? [String(a.query)] : undefined, limit: clamp(a.limit ?? 20, 1, 100) });
            const rows = (items || []).map((d) => `${d.state} · ${d.filename} · ${d.bytesReceived}/${d.totalBytes || '?'}`);
            return { ok: true, text: rows.length ? rows.join('\n') : '（没有下载记录）', count: rows.length };
          }
          case 'cookies': {
            if (a.action === 'set') {
              const list = Array.isArray(a.cookies) ? a.cookies : [];
              const out = [];
              for (const c of list) {
                out.push(await driver.chrome('cookies.set', c));
              }
              return { ok: true, text: `已写入 ${out.length} 个 cookie` };
            }
            if (a.action === 'remove') {
              if (!a.domain) throw new WhaleError('BAD_ARGS', 'op=cookies action=remove 需要 domain');
              await driver.chrome('cookies.remove', { url: `https://${String(a.domain).replace(/^\./, '')}`, name: a.query || '' });
              return { ok: true, text: '已删除 cookie' };
            }
            const items = await driver.chrome('cookies.getAll', a.domain ? { domain: String(a.domain) } : {});
            const rows = (items || []).slice(0, clamp(a.limit ?? 20, 1, 100)).map((c) => `${c.domain} · ${c.name}=${oneLine(c.value, 40)}${c.secure ? ' (secure)' : ''}${c.httpOnly ? ' (httpOnly)' : ''}`);
            return { ok: true, text: rows.length ? `${(items || []).length} 个 cookie：\n${rows.join('\n')}` : '（没有 cookie）', count: (items || []).length };
          }
          case 'clear': {
            const dataTypes = Array.isArray(a.dataTypes) && a.dataTypes.length ? a.dataTypes : ['cache'];
            const since = a.since ? Number(a.since) : 0;
            await driver.chrome('browsingData.remove', { since, ...Object.fromEntries(dataTypes.map((t) => [t, true])) });
            return { ok: true, text: `已清除：${dataTypes.join(', ')}${since ? `（自 ${new Date(since).toISOString()}）` : '（全部时间）'}` };
          }
          case 'api': {
            if (!a.api) throw new WhaleError('BAD_ARGS', 'op=api 需要 api');
            const r = await driver.chrome(String(a.api), ...(Array.isArray(a.args) ? a.args : []));
            return { ok: true, text: budget(JSON.stringify(r, null, 2) ?? 'null', 4000), result: r };
          }
          default:
            throw new WhaleError('BAD_ARGS', `未知 op: ${op}`);
        }
      },
    }),
  );

  // 6 ── browser_cdp ---------------------------------------------------
  add(
    tool({
      name: 'browser_cdp',
      description:
        '开发者能力逃生口：直接发任意 Chrome DevTools Protocol 命令（Network / Console / Emulation / Performance / DOM / CSS / HeapProfiler / Page / Input / Fetch…）。op=send 发命令；events 读扩展缓冲的控制台/网络事件（seq 递增，环形 500 条）；attach/detach 管调试会话；targets 列所有调试目标。先用 Runtime.evaluate / Page.captureScreenshot 这类基础命令探路，再上复杂域。',
      parameters: {
        op: { type: 'string', enum: ['send', 'events', 'attach', 'detach', 'targets'], description: '默认 send' },
        tab: { type: ['string', 'number'], description: '目标标签，默认当前活动标签' },
        method: { type: 'string', description: 'CDP 方法名，如 "Network.enable"' },
        params: { type: 'object', description: 'CDP 参数对象' },
        afterSeq: { type: 'number', description: 'op=events 从哪个 seq 之后开始读，默认 0' },
        limit: { type: 'number', description: 'op=events 最多返回条数，默认 50' },
      },
      timeoutMs: 150000,
      async run(a) {
        const op = a.op || 'send';
        driver.requireOnline();
        if (op === 'targets') {
          const r = await driver.call('debugger.targets', {}, 15000);
          const list = (r && r.targets) || [];
          return {
            ok: true,
            text: list.map((t) => `${t.type} ${t.attached ? '[已挂]' : ''} ${oneLine(t.title, 50)} · ${oneLine(t.url, 100)}`).join('\n') || '（没有目标）',
            targets: list,
          };
        }
        const tab = a.tab ? await driver.resolveTab(a.tab) : await driver.resolveTab('active');
        if (op === 'attach') {
          await driver.attach(tab.id);
          return { ok: true, text: `已挂上 [${tab.id}] ${oneLine(tab.url, 80)}` };
        }
        if (op === 'detach') {
          await driver.detach(tab.id);
          return { ok: true, text: `已脱开 [${tab.id}]` };
        }
        if (op === 'events') {
          const r = await driver.events(tab.id, Number(a.afterSeq) || 0, clamp(a.limit ?? 50, 1, 200));
          const events = (r && r.events) || [];
          const lines = events.map((e) => {
            const p = e.params || {};
            if (e.method === 'Log.entryAdded') return `[${e.seq}] log ${p.entry && p.entry.level}: ${oneLine(p.entry && p.entry.text, 200)}`;
            if (e.method === 'Runtime.consoleAPICalled') return `[${e.seq}] console.${p.type}: ${oneLine((p.args || []).map((x) => x.value ?? x.description ?? '').join(' '), 200)}`;
            if (e.method === 'Runtime.exceptionThrown') return `[${e.seq}] exception: ${oneLine(p.exceptionDetails && p.exceptionDetails.text, 200)}`;
            if (e.method === 'Network.requestWillBeSent') return `[${e.seq}] → ${p.request && p.request.method} ${oneLine(p.request && p.request.url, 160)}`;
            if (e.method === 'Network.responseReceived') return `[${e.seq}] ← ${p.response && p.response.status} ${oneLine(p.response && p.response.url, 160)}`;
            if (e.method === 'Network.loadingFailed') return `[${e.seq}] ✕ ${oneLine(p.errorText, 120)}`;
            if (e.method === 'Page.frameNavigated') return `[${e.seq}] nav ${oneLine(p.frame && p.frame.url, 160)}`;
            return `[${e.seq}] ${e.method}`;
          });
          return {
            ok: true,
            text: lines.length ? `事件 ${lines.length} 条（nextSeq=${r.nextSeq}）\n${lines.join('\n')}` : '（没有新事件；网络事件需要先 op=send method=Network.enable）',
            events,
            nextSeq: r && r.nextSeq,
          };
        }
        if (!a.method) throw new WhaleError('BAD_ARGS', 'op=send 需要 method');
        if (isInternalUrl(tab.url)) {
          throw new WhaleError('INTERNAL_PAGE', `内部页面（${oneLine(tab.url, 60)}）挂不上调试器；改用 browser_see 截图或 browser_chrome。`);
        }
        const result = await driver.send(tab.id, String(a.method), a.params && typeof a.params === 'object' ? a.params : {}, 120000);
        const text = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
        return { ok: true, text: budget(text, 6000), result };
      },
    }),
  );

  return () => {
    for (const d of disposers) {
      try {
        d();
      } catch {
        /* 忽略 */
      }
    }
  };
}
