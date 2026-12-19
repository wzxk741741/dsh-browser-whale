/**
 * dsh-browser-whale · 客户端半边（DSH Web UI 面板）
 *
 * 形态：浏览器端 `window.__ModuleLoader__.load` 懒工厂，plain JS（无 import / 无 JSX / 无 CDN）。
 * 注册：
 *   - `sidebar.panellist`：左侧导航的一个图标入口（id = 插件 id）
 *   - `main`：中央面板（key = 同一个 id，点图标即打开它）
 *
 * 面板只读地轮询宿主 bridge 的 `GET http://127.0.0.1:<port>/state`（该端点带 CORS `*`），
 * 每 3s 一次，卸载时清定时器。任何 fetch 失败 / 字段缺失都不允许抛错。
 */
window.__ModuleLoader__.load({
  id: 'dsh-browser-whale',
  factory: function (require) {
    'use strict';

    var module = { exports: {} };
    var exports = module.exports;

    var React = require('react');
    var h = React.createElement;

    var PLUGIN_ID = 'dsh-browser-whale';
    var NS = 'browserWhale'; // locale 命名空间
    var SIDEBAR_SLOT = 'sidebar.panellist'; // 已确认：{ name, id, order, label, locale } + 图标组件
    var MAIN_SLOT = 'main'; // 已确认：{ name, key, locale } + 面板组件
    var DEFAULT_PORT = 43190;
    var POLL_MS = 3000;
    var FLASH_MS = 2200;
    var EDGE_URL = 'edge://extensions';

    // ---------------------------------------------------------------------
    // 内置双语词典（与 locale/zh.json、locale/en.json 结构完全一致；
    // 运行时优先用 ctx.locale，拿不到时退化成这份字典）
    // ---------------------------------------------------------------------
    var DICT = {
      zh: {
        meta: {
          title: '小鲸浏览器',
          description: '让 AI 看见并操作你正在用的 Edge 浏览器：标签页、截图、页面操作、开发者工具与浏览器设置。',
        },
        nav: { title: '浏览器' },
        panel: {
          aria: '小鲸浏览器面板',
          title: '小鲸浏览器',
          subtitle: '看看你的 Edge：连接状态和所有标签页。',
        },
        status: {
          connected: '已连接 Edge',
          waiting: '等待扩展连接',
          error: '宿主未响应',
          checking: '正在检查…',
        },
        card: { connection: '连接' },
        field: {
          extId: '扩展 ID',
          browser: '浏览器版本',
          heartbeat: '最近心跳',
          port: '端口',
          portAria: '本地 bridge 端口',
        },
        action: { applyPort: '应用', refresh: '刷新' },
        value: { unknown: '—', notReported: '未报告' },
        heartbeat: {
          ms: '{n} 毫秒前',
          s: '{n} 秒前',
          min: '{n} 分钟前',
          none: '还没有心跳',
        },
        guide: {
          title: '安装扩展（4 步）',
          intro: '扩展还没连上。装一次就好，之后会自动重连：',
          step1: '在 Edge 地址栏打开',
          step2: '打开右上角的「开发者模式」开关',
          step3: '点「加载解压缩的扩展」',
          step4: '选中下面这个扩展目录',
          copyUrl: '复制地址',
          copyPath: '复制路径',
          pathMissing: '宿主还没报告扩展目录，先确认插件已启用再点刷新。',
        },
        copy: { ok: '已复制', failed: '复制失败，请手动选中文本' },
        port: { invalid: '端口要填 1–65535 的数字' },
        tabs: {
          title: '标签页',
          count: '{n} 个标签页',
          window: '窗口 {n}',
          focused: '当前窗口',
          active: '当前标签页',
          copyAria: '复制链接：{title}',
          emptyDisconnected: '扩展还没连上，先按上面的步骤装好扩展哦',
          emptyConnected: '扩展连上了，但没看到标签页…打开一个网页再刷新试试',
          emptyError: '读不到宿主状态',
          emptyErrorHint: '确认插件已启用，或换个端口再试。',
        },
        footer: {
          setup: '打开安装页',
          updated: '最后更新 {time}',
          never: '还没成功读过状态',
        },
        setup: {
          blocked: '浏览器拦截了新窗口，请手动打开 {url}',
          failed: '打不开安装页，请手动访问 {url}',
        },
        error: { render: '面板渲染出错了，其他功能还能用。' },
      },
      en: {
        meta: {
          title: 'Whale Browser',
          description: 'Let the AI see and drive the Edge browser you are using: tabs, screenshots, page actions, DevTools and browser settings.',
        },
        nav: { title: 'Browser' },
        panel: {
          aria: 'Whale Browser panel',
          title: 'Whale Browser',
          subtitle: 'A look at your Edge: connection state and every tab.',
        },
        status: {
          connected: 'Edge connected',
          waiting: 'Waiting for the extension',
          error: 'Host not responding',
          checking: 'Checking…',
        },
        card: { connection: 'Connection' },
        field: {
          extId: 'Extension ID',
          browser: 'Browser version',
          heartbeat: 'Last heartbeat',
          port: 'Port',
          portAria: 'Local bridge port',
        },
        action: { applyPort: 'Apply', refresh: 'Refresh' },
        value: { unknown: '—', notReported: 'Not reported' },
        heartbeat: {
          ms: '{n} ms ago',
          s: '{n} s ago',
          min: '{n} min ago',
          none: 'No heartbeat yet',
        },
        guide: {
          title: 'Install the extension (4 steps)',
          intro: 'The extension is not connected yet. Install it once and it reconnects by itself:',
          step1: 'Open this address in Edge',
          step2: 'Turn on the “Developer mode” switch',
          step3: 'Click “Load unpacked”',
          step4: 'Pick the extension folder below',
          copyUrl: 'Copy address',
          copyPath: 'Copy path',
          pathMissing: 'The host has not reported the extension folder yet. Check that the plugin is enabled, then refresh.',
        },
        copy: { ok: 'Copied', failed: 'Copy failed — select the text manually' },
        port: { invalid: 'Port must be a number between 1 and 65535' },
        tabs: {
          title: 'Tabs',
          count: '{n} tabs',
          window: 'Window {n}',
          focused: 'Focused',
          active: 'Active tab',
          copyAria: 'Copy link: {title}',
          emptyDisconnected: 'The extension is not connected yet — follow the steps above',
          emptyConnected: 'The extension is connected but reported no tabs… open a page and refresh',
          emptyError: 'Cannot read the host state',
          emptyErrorHint: 'Make sure the plugin is enabled, or try another port.',
        },
        footer: {
          setup: 'Open setup page',
          updated: 'Updated {time}',
          never: 'No successful read yet',
        },
        setup: {
          blocked: 'The browser blocked the new window — open {url} yourself',
          failed: 'Cannot open the setup page — visit {url} yourself',
        },
        error: { render: 'The panel failed to render; other features still work.' },
      },
    };

    // ---------------------------------------------------------------------
    // 小工具（全部不抛错）
    // ---------------------------------------------------------------------
    function echo(message) {
      try {
        if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-browser-whale] ' + message);
      } catch (error) {
        /* 连 console 都没有就算了 */
      }
    }

    function isObj(value) {
      return !!value && typeof value === 'object' && !Array.isArray(value);
    }

    function asStr(value) {
      if (typeof value === 'string') return value;
      if (typeof value === 'number' && isFinite(value)) return String(value);
      return '';
    }

    function asNum(value) {
      if (typeof value === 'number' && isFinite(value)) return value;
      if (typeof value === 'string' && value.trim() !== '') {
        var parsed = Number(value);
        if (isFinite(parsed)) return parsed;
      }
      return null;
    }

    function normPort(value) {
      var num = asNum(value);
      if (num === null) return null;
      num = Math.round(num);
      if (num < 1 || num > 65535) return null;
      return num;
    }

    function flatten(source, prefix, out) {
      var target = out || {};
      if (!isObj(source)) return target;
      var keys = Object.keys(source);
      for (var i = 0; i < keys.length; i++) {
        var key = keys[i];
        var value = source[key];
        var path = prefix ? prefix + '.' + key : key;
        if (isObj(value)) flatten(value, path, target);
        else target[path] = value;
      }
      return target;
    }

    var FLAT = { zh: flatten(DICT.zh, '', {}), en: flatten(DICT.en, '', {}) };

    function interpolate(text, params) {
      if (!params || text === undefined || text === null) return text;
      return String(text).replace(/\{(\w+)\}/g, function (whole, name) {
        return Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : whole;
      });
    }

    function detectLang() {
      try {
        var nav = typeof navigator !== 'undefined' ? navigator : null;
        if (!nav) return 'en';
        var tags = Array.isArray(nav.languages) && nav.languages.length ? nav.languages : [nav.language];
        for (var i = 0; i < tags.length; i++) {
          if (String(tags[i] || '').toLowerCase().indexOf('zh') === 0) return 'zh';
        }
      } catch (error) {
        /* 忽略 */
      }
      return 'en';
    }

    /**
     * 造一个翻译函数：优先用客户端 `locale` 服务（register + bind），
     * 服务不可用时退化成内置字典。
     * @param ctx 客户端 cordis 上下文（可为 null，表示纯字典模式）
     */
    function makeT(ctx) {
      var bound = null;
      if (ctx && typeof ctx.get === 'function') {
        var locale = null;
        try {
          locale = ctx.get('locale'); // 服务未注入时 ctx.get 返回 undefined
        } catch (error) {
          locale = null;
        }
        if (locale && (typeof locale.register === 'function' || typeof locale.bind === 'function')) {
          if (typeof locale.register === 'function' && typeof ctx.effect === 'function') {
            try {
              ctx.effect(function () {
                return locale.register(NS, { zh: FLAT.zh, en: FLAT.en });
              }, 'dsh-browser-whale: dictionaries');
            } catch (error) {
              echo('locale.register 失败（可能已注册过），改用内置词典：' + error);
            }
          }
          if (typeof locale.bind === 'function') {
            try {
              bound = locale.bind(NS);
            } catch (error) {
              bound = null;
            }
          }
        }
      }

      var lang = detectLang();
      return function t(key, params) {
        if (bound) {
          try {
            var translated = bound(key, params);
            if (typeof translated === 'string' && translated !== key) return translated;
          } catch (error) {
            /* 掉到内置词典 */
          }
        }
        var text = FLAT[lang] ? FLAT[lang][key] : undefined;
        if (text === undefined) text = FLAT.en[key];
        if (text === undefined) return key;
        return interpolate(text, params);
      };
    }

    var fallbackT = makeT(null);

    // ---------------------------------------------------------------------
    // /state 归一化：任何字段缺、类型错，这里都必须还能返回一个可渲染的对象
    // ---------------------------------------------------------------------
    function normalizeState(raw) {
      var source = isObj(raw) ? raw : {};
      var extRaw = isObj(source.ext) ? source.ext : {};
      var tabsRaw = isObj(source.tabs) ? source.tabs : null;
      var windows = [];
      var tabs = [];
      var i;

      if (tabsRaw && Array.isArray(tabsRaw.windows)) {
        for (i = 0; i < tabsRaw.windows.length; i++) {
          var win = tabsRaw.windows[i];
          if (!isObj(win) || win.id === undefined || win.id === null) continue;
          windows.push({
            id: win.id,
            focused: win.focused === true,
            state: asStr(win.state),
          });
        }
      }

      if (tabsRaw && Array.isArray(tabsRaw.tabs)) {
        for (i = 0; i < tabsRaw.tabs.length; i++) {
          var tab = tabsRaw.tabs[i];
          if (!isObj(tab)) continue;
          var id = tab.id === undefined || tab.id === null ? 'i' + i : tab.id;
          tabs.push({
            id: id,
            windowId: tab.windowId === undefined || tab.windowId === null ? null : tab.windowId,
            index: asNum(tab.index),
            active: tab.active === true,
            title: asStr(tab.title),
            url: asStr(tab.url),
          });
        }
      }

      var managedRaw = isObj(source.managed) ? source.managed : {};

      return {
        ok: source.ok !== false,
        version: asStr(source.version),
        port: normPort(source.port) || DEFAULT_PORT,
        ext: {
          connected: extRaw.connected === true,
          lastPollMs: asNum(extRaw.lastPollMs),
          extensionId: asStr(extRaw.extensionId),
          version: asStr(extRaw.version),
          browser: asStr(extRaw.browser),
          name: asStr(extRaw.name),
        },
        windows: windows,
        tabs: tabs,
        at: asNum(tabsRaw ? tabsRaw.at : null),
        dataDir: asStr(source.dataDir),
        extensionPath: asStr(source.extensionPath),
        setupUrl: asStr(source.setupUrl),
        managed: { running: managedRaw.running === true, port: asNum(managedRaw.port) },
      };
    }

    /** 按窗口分组；窗口顺序：focused 优先，其余保持宿主给的顺序 */
    function groupTabs(snapshot) {
      var tabs = snapshot && Array.isArray(snapshot.tabs) ? snapshot.tabs : [];
      var windows = snapshot && Array.isArray(snapshot.windows) ? snapshot.windows : [];
      var order = [];
      var buckets = {};
      var meta = {};
      var i;

      function ensure(key, descriptor) {
        if (!buckets[key]) {
          buckets[key] = [];
          order.push(key);
          meta[key] = descriptor;
        }
        return buckets[key];
      }

      for (i = 0; i < windows.length; i++) {
        var win = windows[i];
        if (!isObj(win)) continue;
        var winKey = String(win.id);
        ensure(winKey, { id: win.id, focused: win.focused === true, state: asStr(win.state) });
      }
      for (i = 0; i < tabs.length; i++) {
        var tab = tabs[i];
        var key = String(tab.windowId);
        ensure(key, { id: tab.windowId, focused: false, state: '' }).push(tab);
      }

      var groups = [];
      for (i = 0; i < order.length; i++) {
        var bucketKey = order[i];
        var list = buckets[bucketKey] || [];
        if (!list.length) continue; // 空窗口不占位置
        list.sort(function (a, b) {
          var ai = a.index === null ? 9999 : a.index;
          var bi = b.index === null ? 9999 : b.index;
          if (ai !== bi) return ai - bi;
          return String(a.id) < String(b.id) ? -1 : 1;
        });
        groups.push({ id: meta[bucketKey].id, focused: meta[bucketKey].focused, state: meta[bucketKey].state, tabs: list });
      }

      // focused 置顶，其余保持原有相对顺序
      var focusedFirst = [];
      var rest = [];
      for (i = 0; i < groups.length; i++) {
        (groups[i].focused ? focusedFirst : rest).push(groups[i]);
      }
      return focusedFirst.concat(rest);
    }

    /** URL 太长时中间省略（头多尾少，保留协议 + 主机 + 尾巴） */
    function shortUrl(url, max) {
      var limit = typeof max === 'number' && max > 8 ? Math.floor(max) : 72;
      var text = asStr(url);
      if (!text || text.length <= limit) return text;
      var head = Math.ceil((limit - 1) * 0.62);
      var tail = limit - 1 - head;
      if (tail < 1) tail = 1;
      return text.slice(0, head) + '\u2026' + text.slice(text.length - tail);
    }

    function heartbeatText(snapshot, t) {
      var translate = typeof t === 'function' ? t : fallbackT;
      var ext = snapshot && isObj(snapshot.ext) ? snapshot.ext : null;
      if (!ext) return translate('value.unknown');
      var ms = ext.lastPollMs;
      if (ms === null || ms === undefined) return translate('heartbeat.none');
      if (ms < 1000) return translate('heartbeat.ms', { n: Math.max(0, Math.round(ms)) });
      if (ms < 60000) return translate('heartbeat.s', { n: Math.round(ms / 100) / 10 });
      return translate('heartbeat.min', { n: Math.round(ms / 6000) / 10 });
    }

    function pad2(value) {
      return value < 10 ? '0' + value : String(value);
    }

    function formatClock(timestamp) {
      var num = asNum(timestamp);
      if (num === null || num <= 0) return '';
      try {
        var date = new Date(num);
        return pad2(date.getHours()) + ':' + pad2(date.getMinutes()) + ':' + pad2(date.getSeconds());
      } catch (error) {
        return '';
      }
    }

    /** 复制到剪贴板：优先 navigator.clipboard，失败兜底 textarea + execCommand */
    function copyText(text) {
      var value = String(text === undefined || text === null ? '' : text);
      if (!value) return Promise.resolve(false);

      function legacyCopy() {
        try {
          if (typeof document === 'undefined' || !document.body) return false;
          var area = document.createElement('textarea');
          area.value = value;
          area.setAttribute('readonly', 'readonly');
          area.style.position = 'fixed';
          area.style.top = '-1000px';
          area.style.opacity = '0';
          document.body.appendChild(area);
          area.select();
          var ok = false;
          try {
            ok = document.execCommand('copy');
          } catch (error) {
            ok = false;
          }
          document.body.removeChild(area);
          return ok === true;
        } catch (error) {
          return false;
        }
      }

      try {
        var clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : null;
        if (clipboard && typeof clipboard.writeText === 'function') {
          return clipboard.writeText(value).then(
            function () {
              return true;
            },
            function () {
              return legacyCopy();
            },
          );
        }
      } catch (error) {
        /* 掉到 fallback */
      }
      return Promise.resolve(legacyCopy());
    }

    // ---------------------------------------------------------------------
    // 图形
    // ---------------------------------------------------------------------
    function WhaleGlyph(props) {
      var size = props && typeof props.size === 'number' && props.size > 0 ? props.size : 18;
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'none',
          'aria-hidden': 'true',
          focusable: 'false',
          style: { display: 'block', flex: 'none' },
        },
        h('rect', { x: 2.4, y: 4.2, width: 19.2, height: 15.6, rx: 3.2, stroke: 'currentColor', strokeWidth: 1.5 }),
        h('path', { d: 'M2.4 8.7h19.2', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
        h('circle', { cx: 5.4, cy: 6.5, r: 0.75, fill: 'currentColor' }),
        h('circle', { cx: 7.9, cy: 6.5, r: 0.75, fill: 'currentColor', opacity: 0.55 }),
        h('ellipse', { cx: 13.2, cy: 15.1, rx: 5.1, ry: 2.9, fill: 'currentColor' }),
        h('path', { d: 'M8.1 15.1 4.7 12.7l1.3 2.4-1.3 2.4z', fill: 'currentColor' }),
        h('path', {
          d: 'M11.3 12.2c0-1.2.7-2 1.6-2.4',
          stroke: 'currentColor',
          strokeWidth: 1.2,
          strokeLinecap: 'round',
        }),
      );
    }

    function SidebarIcon(props) {
      var size = props && typeof props.size === 'number' && props.size > 0 ? props.size : 18;
      return h(WhaleGlyph, { size: size });
    }

    function RefreshIcon() {
      return h(
        'svg',
        {
          width: 13,
          height: 13,
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
          focusable: 'false',
          style: { display: 'block', flex: 'none' },
        },
        h('path', { d: 'M13.4 8a5.4 5.4 0 1 1-1.6-3.8' }),
        h('path', { d: 'M13.2 2.4v3.3H9.9' }),
      );
    }

    // ---------------------------------------------------------------------
    // 样式（全部用主题 token，带兜底色；不写死任何品牌色）
    // ---------------------------------------------------------------------
    var CSS = [
      '.bw{',
      '--bw-ink:var(--dsw-alias-label-primary,#1f2329);',
      '--bw-muted:var(--dsw-alias-label-secondary,#5f6875);',
      '--bw-faint:var(--dsw-alias-label-tertiary,#8a919c);',
      '--bw-bg:var(--dsw-alias-bg-base,#fff);',
      '--bw-card:var(--dsw-alias-bg-layer-1,#f7f8fa);',
      '--bw-card2:var(--dsw-alias-bg-layer-2,#eef1f5);',
      '--bw-line:var(--dsw-alias-border-l2,#e3e6eb);',
      '--bw-line-soft:var(--dsw-alias-border-l1,#eef0f3);',
      '--bw-hover:var(--dsw-alias-interactive-bg-hover,#f1f3f6);',
      '--bw-brand:var(--dsw-alias-brand-primary,#0057ff);',
      '--bw-ok:var(--dsw-alias-state-success-primary,#12a150);',
      '--bw-warn:var(--dsw-alias-state-warn-primary,#b45309);',
      '--bw-bad:var(--dsw-alias-state-danger-primary,#d92d20);',
      '--bw-focus:var(--dsw-focus-ring-color,#0057ff);',
      '--bw-mono:var(--dsw-font-family-mono,ui-monospace,SFMono-Regular,Consolas,monospace);',
      '--bw-font:var(--dsw-font-family,"Segoe UI",system-ui,-apple-system,"Microsoft YaHei UI","Microsoft YaHei",sans-serif);',
      '--bw-radius:var(--dsw-radius-md,8px);',
      'color:var(--bw-ink);font-family:var(--bw-font);font-size:13.5px;line-height:1.55;',
      'box-sizing:border-box;height:100%;overflow:auto;padding:22px 20px 28px;background:var(--bw-bg);',
      '}',
      '.bw *{box-sizing:border-box}',
      '.bw-inner{max-width:860px;margin:0 auto}',
      '.bw :is(button,input):focus-visible{outline:2px solid var(--bw-focus);outline-offset:2px}',
      '.bw-header{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:6px}',
      '.bw-headmain{min-width:0}',
      '.bw-titlerow{display:flex;align-items:center;gap:9px;min-width:0}',
      '.bw h2{font-size:19px;font-weight:600;letter-spacing:-.3px;margin:0}',
      '.bw-sub{margin:4px 0 0;color:var(--bw-muted);font-size:12.5px}',
      '.bw-badge{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--bw-line);',
      'border-radius:999px;padding:2px 10px;font-size:12px;white-space:nowrap;background:var(--bw-card);',
      'color:var(--bw-muted);margin-top:9px}',
      '.bw-badge .bw-bullet{width:7px;height:7px;border-radius:50%;background:currentColor;flex:none;opacity:.75}',
      '.bw-badge.is-ok{color:var(--bw-ok)}',
      '.bw-badge.is-warn{color:var(--bw-warn)}',
      '.bw-badge.is-bad{color:var(--bw-bad)}',
      '.bw-headactions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.bw-btn{font:inherit;font-size:12.5px;color:var(--bw-ink);background:var(--bw-bg);border:1px solid var(--bw-line);',
      'border-radius:var(--bw-radius);padding:5px 11px;min-height:30px;display:inline-flex;align-items:center;',
      'gap:6px;cursor:pointer;white-space:nowrap}',
      '.bw-btn:hover{background:var(--bw-hover)}',
      '.bw-btn:disabled{opacity:.5;cursor:default}',
      '.bw-btn--tiny{min-height:24px;padding:1px 8px;font-size:11.5px}',
      '.bw-btn--primary{border-color:var(--bw-brand);color:var(--bw-brand)}',
      '.bw-card{background:var(--bw-card);border:1px solid var(--bw-line-soft);',
      'border-radius:calc(var(--bw-radius) + 2px);padding:14px 16px;margin:14px 0 0}',
      '.bw-card h3{font-size:13px;font-weight:600;margin:0 0 10px;color:var(--bw-ink)}',
      '.bw-kv{display:grid;grid-template-columns:auto 1fr;gap:7px 16px;margin:0;align-items:center}',
      '.bw-kv dt{color:var(--bw-muted);font-size:12.5px;white-space:nowrap;margin:0}',
      '.bw-kv dd{margin:0;min-width:0;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}',
      '.bw-mono{font-family:var(--bw-mono);font-size:12px}',
      '.bw-portrow{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.bw-port{width:96px;font-family:var(--bw-mono);font-size:12px;padding:4px 8px;min-height:30px;',
      'border:1px solid var(--bw-line);border-radius:6px;background:var(--bw-bg);color:inherit;font-variant-numeric:tabular-nums}',
      '.bw-guideintro{margin:0 0 4px}',
      '.bw-steps{margin:10px 0 0;padding-left:20px}',
      '.bw-steps li{margin:0 0 10px}',
      '.bw-steps li:last-child{margin-bottom:0}',
      '.bw-code{font-family:var(--bw-mono);font-size:12px;background:var(--bw-card2);border-radius:6px;',
      'padding:1px 6px;overflow-wrap:anywhere;margin:0 4px}',
      '.bw-pathrow{display:flex;align-items:flex-start;gap:8px;flex-wrap:wrap;margin-top:7px}',
      '.bw-path{flex:1 1 240px;min-width:0;font-family:var(--bw-mono);font-size:12px;background:var(--bw-bg);',
      'border:1px solid var(--bw-line);border-radius:6px;padding:6px 9px;overflow-wrap:anywhere}',
      '.bw-hint{margin:6px 0 0;font-size:12px;color:var(--bw-muted)}',
      '.bw-toolbar{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:10px}',
      '.bw-toolbarleft{display:flex;align-items:baseline;gap:9px;min-width:0;flex-wrap:wrap}',
      '.bw-toolbar h3{margin:0}',
      '.bw-count{color:var(--bw-faint);font-size:12px;font-variant-numeric:tabular-nums}',
      '.bw-window+.bw-window{margin-top:14px}',
      '.bw-windowhead{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--bw-muted);margin:0 0 4px}',
      '.bw-tag{font-size:11px;color:var(--bw-muted);border:1px solid var(--bw-line);border-radius:999px;',
      'padding:0 7px;line-height:17px;white-space:nowrap;flex:none}',
      '.bw-tabs{list-style:none;margin:0;padding:0}',
      '.bw-tabs li+li{border-top:1px solid var(--bw-line-soft)}',
      '.bw-tab{display:flex;align-items:center;gap:9px;width:100%;text-align:left;background:none;border:0;',
      'border-radius:6px;padding:8px 6px;cursor:pointer;font:inherit;color:inherit}',
      '.bw-tab:hover{background:var(--bw-hover)}',
      '.bw-tabdot{width:7px;height:7px;border-radius:50%;background:var(--bw-line);flex:none}',
      '.bw-tab.is-active .bw-tabdot{background:var(--bw-ok)}',
      '.bw-tabtext{min-width:0;flex:1}',
      '.bw-tabtext strong{display:block;font-weight:500;font-size:12.8px;overflow:hidden;',
      'text-overflow:ellipsis;white-space:nowrap}',
      '.bw-tabtext small{display:block;color:var(--bw-faint);font-size:11.5px;overflow:hidden;',
      'text-overflow:ellipsis;white-space:nowrap;margin-top:1px}',
      '.bw-copied{font-size:11px;color:var(--bw-ok);flex:none}',
      '.bw-empty{text-align:center;padding:20px 10px;color:var(--bw-muted);font-size:12.5px}',
      '.bw-empty strong{display:block;color:var(--bw-ink);font-size:13px;font-weight:500;margin-bottom:6px}',
      '.bw-empty p{margin:0}',
      '.bw-errdetail{margin-top:8px;font-family:var(--bw-mono);font-size:11.5px;color:var(--bw-faint);overflow-wrap:anywhere}',
      '.bw-notice{margin:8px 0 0;font-size:12px;min-height:17px;color:var(--bw-muted)}',
      '.bw-notice.is-ok{color:var(--bw-ok)}',
      '.bw-notice.is-warn{color:var(--bw-warn)}',
      '.bw-foot{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding-top:14px;',
      'border-top:1px solid var(--bw-line-soft);margin-top:16px}',
      '.bw-updated{color:var(--bw-faint);font-size:11.5px;font-variant-numeric:tabular-nums}',
      '@media (max-width:460px){.bw{padding:16px 13px 24px}.bw-kv{grid-template-columns:1fr;gap:2px 0}',
      '.bw-kv dd{margin-bottom:6px}.bw-kv dd:last-child{margin-bottom:0}}',
    ].join('');

    // ---------------------------------------------------------------------
    // 面板
    // ---------------------------------------------------------------------
    function BrowserPanel(props) {
      var t = props && typeof props.t === 'function' ? props.t : fallbackT;

      var portState = React.useState(DEFAULT_PORT);
      var port = portState[0];
      var setPort = portState[1];

      var draftState = React.useState(String(DEFAULT_PORT));
      var draft = draftState[0];
      var setDraft = draftState[1];

      var snapshotState = React.useState(null);
      var snapshot = snapshotState[0];
      var setSnapshot = snapshotState[1];

      var phaseState = React.useState('loading');
      var phase = phaseState[0];
      var setPhase = phaseState[1];

      var errorState = React.useState('');
      var error = errorState[0];
      var setError = errorState[1];

      var atState = React.useState(0);
      var fetchedAt = atState[0];
      var setFetchedAt = atState[1];

      var noticeState = React.useState(null);
      var notice = noticeState[0];
      var setNotice = noticeState[1];

      var nonceState = React.useState(0);
      var nonce = nonceState[0];
      var setNonce = nonceState[1];

      var timerRef = React.useRef(null);

      React.useEffect(function () {
        return function () {
          if (timerRef.current) {
            clearTimeout(timerRef.current);
            timerRef.current = null;
          }
        };
      }, []);

      // 轮询：进面板即 fetch，每 3s 一次；端口变化 / 手动刷新时重建
      React.useEffect(
        function () {
          var alive = true;
          var inFlight = false;

          function load(initial) {
            if (inFlight) return;
            inFlight = true;
            if (initial) setPhase('loading');

            var url = 'http://127.0.0.1:' + port + '/state';
            var request;
            var controller = null;
            var timeoutId = null;
            var settled = false;

            function settle() {
              if (settled) return;
              settled = true;
              if (timeoutId) {
                clearTimeout(timeoutId);
                timeoutId = null;
              }
            }

            try {
              // 本地 bridge 正常是毫秒级；万一卡住，5s 就掐断，别让轮询死等
              if (typeof AbortController === 'function') {
                controller = new AbortController();
                timeoutId = setTimeout(function () {
                  try {
                    controller.abort();
                  } catch (error) {
                    /* 已经结束了 */
                  }
                }, 5000);
              }
              request = fetch(url, {
                cache: 'no-store',
                credentials: 'omit',
                signal: controller ? controller.signal : undefined,
              });
            } catch (error) {
              inFlight = false;
              settle();
              if (alive) {
                setPhase('error');
                setError(String((error && error.message) || error));
              }
              return;
            }

            Promise.resolve(request)
              .then(function (response) {
                settle();
                if (!response || response.ok !== true) {
                  throw new Error('HTTP ' + (response && response.status ? response.status : '?'));
                }
                return response.json();
              })
              .then(function (json) {
                settle();
                if (!alive) return;
                setSnapshot(normalizeState(json));
                setPhase('ready');
                setError('');
                setFetchedAt(Date.now());
              })
              .catch(function (failure) {
                settle();
                if (!alive) return;
                setPhase('error');
                setError(String((failure && failure.message) || failure));
              })
              .then(function () {
                settle();
                inFlight = false;
              });
          }

          load(true);
          var timer = setInterval(function () {
            load(false);
          }, POLL_MS);

          return function () {
            alive = false;
            if (timer) clearInterval(timer);
          };
        },
        [port, nonce],
      );

      var connected = !!(snapshot && snapshot.ext && snapshot.ext.connected);
      var groups = groupTabs(snapshot);
      var tabCount = snapshot && Array.isArray(snapshot.tabs) ? snapshot.tabs.length : 0;
      var statusText =
        phase === 'error'
          ? t('status.error')
          : phase === 'loading'
            ? t('status.checking')
            : connected
              ? t('status.connected')
              : t('status.waiting');
      var statusClass = phase === 'error' ? 'is-bad' : connected ? 'is-ok' : 'is-warn';

      function flash(next) {
        setNotice(next);
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(function () {
          setNotice(null);
        }, FLASH_MS);
      }

      function refresh() {
        setNonce(function (value) {
          return value + 1;
        });
      }

      function applyPort() {
        var next = normPort(draft);
        if (next === null) {
          flash({ kind: 'warn', text: t('port.invalid'), key: null });
          return;
        }
        setDraft(String(next));
        if (next === port) refresh();
        else setPort(next);
      }

      function copy(key, text) {
        var value = String(text === undefined || text === null ? '' : text);
        if (!value) return;
        copyText(value).then(function (ok) {
          if (ok) flash({ kind: 'ok', text: t('copy.ok'), key: key });
          else flash({ kind: 'warn', text: t('copy.failed'), key: null });
        });
      }

      function openSetup() {
        var url =
          snapshot && snapshot.setupUrl ? snapshot.setupUrl : 'http://127.0.0.1:' + port + '/setup';
        var opened = null;
        try {
          opened = window.open(url, '_blank');
          if (opened) {
            try {
              opened.opener = null;
            } catch (error) {
              /* 跨源时改不了，无害 */
            }
          }
        } catch (error) {
          opened = null;
          flash({ kind: 'warn', text: t('setup.failed', { url: url }), key: null });
          return;
        }
        if (!opened) flash({ kind: 'warn', text: t('setup.blocked', { url: url }), key: null });
      }

      function labelCopied(key) {
        return !!(notice && notice.kind === 'ok' && notice.key === key);
      }

      function renderConnectionCard() {
        var rows = [
          h('dt', { key: 'k-ext' }, t('field.extId')),
          h(
            'dd',
            { key: 'v-ext', className: 'bw-mono' },
            snapshot && snapshot.ext.extensionId ? snapshot.ext.extensionId : t('value.notReported'),
          ),
          h('dt', { key: 'k-browser' }, t('field.browser')),
          h(
            'dd',
            { key: 'v-browser', className: 'bw-mono' },
            snapshot && snapshot.ext.browser ? snapshot.ext.browser : t('value.unknown'),
          ),
          h('dt', { key: 'k-heart' }, t('field.heartbeat')),
          h('dd', { key: 'v-heart' }, heartbeatText(snapshot, t)),
          h('dt', { key: 'k-port' }, t('field.port')),
          h(
            'dd',
            { key: 'v-port' },
            h(
              'div',
              { className: 'bw-portrow' },
              h('input', {
                type: 'number',
                min: 1,
                max: 65535,
                step: 1,
                className: 'bw-port',
                value: draft,
                'aria-label': t('field.portAria'),
                onChange: function (event) {
                  setDraft(String(event.target.value));
                },
                onKeyDown: function (event) {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    applyPort();
                  }
                },
              }),
              h(
                'button',
                { type: 'button', className: 'bw-btn', onClick: applyPort },
                h('span', null, t('action.applyPort')),
              ),
            ),
          ),
        ];
        return h(
          'section',
          { className: 'bw-card', 'aria-label': t('card.connection') },
          h('h3', null, t('card.connection')),
          h('dl', { className: 'bw-kv' }, rows),
        );
      }

      function renderGuide() {
        var path = snapshot && snapshot.extensionPath ? snapshot.extensionPath : '';
        return h(
          'section',
          { className: 'bw-card bw-guide', 'aria-label': t('guide.title') },
          h('h3', null, t('guide.title')),
          h('p', { className: 'bw-sub bw-guideintro' }, t('guide.intro')),
          h(
            'ol',
            { className: 'bw-steps' },
            h(
              'li',
              null,
              h('span', null, t('guide.step1') + ' '),
              h('code', { className: 'bw-code' }, EDGE_URL),
              h(
                'button',
                {
                  type: 'button',
                  className: 'bw-btn bw-btn--tiny',
                  onClick: function () {
                    copy('edge-url', EDGE_URL);
                  },
                },
                h('span', null, labelCopied('edge-url') ? t('copy.ok') : t('guide.copyUrl')),
              ),
            ),
            h('li', null, t('guide.step2')),
            h('li', null, t('guide.step3')),
            h(
              'li',
              null,
              h('span', null, t('guide.step4')),
              path
                ? h(
                    'div',
                    { className: 'bw-pathrow' },
                    h('code', { className: 'bw-path' }, path),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'bw-btn',
                        onClick: function () {
                          copy('ext-path', path);
                        },
                      },
                      h('span', null, labelCopied('ext-path') ? t('copy.ok') : t('guide.copyPath')),
                    ),
                  )
                : h('p', { className: 'bw-hint' }, t('guide.pathMissing')),
            ),
          ),
        );
      }

      function renderTabRow(group, tab) {
        var key = 'w' + String(group.id) + '-t' + String(tab.id);
        var title = tab.title || tab.url || t('value.unknown');
        var aria = t('tabs.copyAria', { title: title }) + (tab.active ? ' · ' + t('tabs.active') : '');
        return h(
          'li',
          { key: key },
          h(
            'button',
            {
              type: 'button',
              className: 'bw-tab' + (tab.active ? ' is-active' : ''),
              title: tab.url || title,
              'aria-label': aria,
              onClick: function () {
                copy(key, tab.url || title);
              },
            },
            h('span', { className: 'bw-tabdot', 'aria-hidden': 'true' }),
            h(
              'span',
              { className: 'bw-tabtext' },
              h('strong', null, title),
              tab.url ? h('small', null, shortUrl(tab.url, 72)) : null,
            ),
            tab.active ? h('span', { className: 'bw-tag' }, t('tabs.active')) : null,
            labelCopied(key) ? h('span', { className: 'bw-copied' }, t('copy.ok')) : null,
          ),
        );
      }

      function renderWindow(group) {
        return h(
          'div',
          { className: 'bw-window', key: 'w-' + String(group.id) },
          h(
            'div',
            { className: 'bw-windowhead' },
            h('span', null, t('tabs.window', { n: group.id })),
            group.focused ? h('span', { className: 'bw-tag' }, t('tabs.focused')) : null,
          ),
          h(
            'ul',
            { className: 'bw-tabs' },
            group.tabs.map(function (tab) {
              return renderTabRow(group, tab);
            }),
          ),
        );
      }

      function renderTabsBody() {
        if (phase === 'error') {
          return h(
            'div',
            { className: 'bw-empty' },
            h('strong', null, t('tabs.emptyError')),
            h('p', null, t('tabs.emptyErrorHint')),
            error ? h('p', { className: 'bw-errdetail' }, error) : null,
          );
        }
        if (!snapshot) {
          return h('div', { className: 'bw-empty' }, h('p', null, t('status.checking')));
        }
        if (!connected) {
          return h(
            'div',
            { className: 'bw-empty' },
            h('strong', null, t('tabs.emptyDisconnected')),
          );
        }
        if (!groups.length) {
          return h('div', { className: 'bw-empty' }, h('strong', null, t('tabs.emptyConnected')));
        }
        return h(
          'div',
          { className: 'bw-windows' },
          groups.map(function (group) {
            return renderWindow(group);
          }),
        );
      }

      function renderTabsCard() {
        return h(
          'section',
          { className: 'bw-card', 'aria-label': t('tabs.title') },
          h(
            'div',
            { className: 'bw-toolbar' },
            h(
              'div',
              { className: 'bw-toolbarleft' },
              h('h3', null, t('tabs.title')),
              phase === 'ready' ? h('span', { className: 'bw-count' }, t('tabs.count', { n: tabCount })) : null,
            ),
            h(
              'button',
              { type: 'button', className: 'bw-btn', onClick: refresh, disabled: phase === 'loading' },
              h(RefreshIcon, null),
              h('span', null, t('action.refresh')),
            ),
          ),
          renderTabsBody(),
        );
      }

      function buildBody() {
        var children = [];
        children.push(
          h(
            'header',
            { className: 'bw-header' },
            h(
              'div',
              { className: 'bw-headmain' },
              h('div', { className: 'bw-titlerow' }, h(WhaleGlyph, { size: 22 }), h('h2', null, t('panel.title'))),
              h('p', { className: 'bw-sub' }, t('panel.subtitle')),
              h(
                'span',
                { className: 'bw-badge ' + statusClass },
                h('i', { className: 'bw-bullet', 'aria-hidden': 'true' }),
                h('span', null, statusText),
              ),
            ),
            h(
              'div',
              { className: 'bw-headactions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'bw-btn',
                  onClick: refresh,
                  disabled: phase === 'loading',
                },
                h(RefreshIcon, null),
                h('span', null, t('action.refresh')),
              ),
            ),
          ),
        );

        if (notice) {
          children.push(
            h(
              'p',
              {
                className: 'bw-notice ' + (notice.kind === 'ok' ? 'is-ok' : 'is-warn'),
                role: 'status',
                'aria-live': 'polite',
              },
              notice.text,
            ),
          );
        }

        children.push(renderConnectionCard());
        if (!connected) children.push(renderGuide());
        children.push(renderTabsCard());

        children.push(
          h(
            'footer',
            { className: 'bw-foot' },
            h(
              'button',
              { type: 'button', className: 'bw-btn bw-btn--primary', onClick: openSetup },
              h('span', null, t('footer.setup')),
            ),
            h(
              'span',
              { className: 'bw-updated' },
              fetchedAt ? t('footer.updated', { time: formatClock(fetchedAt) }) : t('footer.never'),
            ),
          ),
        );

        return children;
      }

      var children;
      try {
        children = buildBody();
      } catch (error) {
        // 渲染兜底：宁可退化成一张错误卡，也不能让 slot entry 整个消失
        echo('面板渲染失败：' + error);
        children = [
          h(
            'div',
            { className: 'bw-card' },
            h('h3', null, t('panel.title')),
            h('p', null, t('error.render')),
            h('p', { className: 'bw-errdetail' }, String((error && error.message) || error)),
          ),
        ];
      }

      return h(
        'section',
        { className: 'bw', 'aria-label': t('panel.aria') },
        h('div', { className: 'bw-inner' }, children),
      );
    }

    // ---------------------------------------------------------------------
    // 插件体
    // ---------------------------------------------------------------------
    function safeEffect(ctx, factory, label) {
      try {
        if (ctx && typeof ctx.effect === 'function') return ctx.effect(factory, label);
        var disposer = factory();
        return disposer;
      } catch (error) {
        echo(label + ' 挂载失败：' + error);
        return null;
      }
    }

    /**
     * 槽位晚到的兜底：侧栏 / main 由别的客户端插件安装，注册顺序不保证。
     * 这里每 250ms 重试一次（最多 40 次 ≈ 10s），成功即停；cleanup 时全部退订。
     */
    function injectSlot(slots, name, factory, label) {
      var dispose = null;
      var timer = null;
      var stopped = false;
      var attempts = 0;

      function attempt() {
        if (stopped) return;
        attempts += 1;
        try {
          dispose = slots.inject(name, factory);
        } catch (error) {
          if (attempts >= 40) {
            echo(label + '：槽位 ' + name + ' 一直不可用（' + error + '）');
            return;
          }
          timer = setTimeout(attempt, 250);
        }
      }

      attempt();

      return function disposeSlot() {
        stopped = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (typeof dispose === 'function') {
          try {
            dispose();
          } catch (error) {
            /* 已经释放过 */
          }
        }
        dispose = null;
      };
    }

    function apply(ctx) {
      var slots = null;
      try {
        slots = ctx && typeof ctx.get === 'function' ? ctx.get('slots') : null;
      } catch (error) {
        slots = null;
      }
      if (!slots) {
        try {
          slots = ctx.slots;
        } catch (error) {
          slots = null;
        }
      }
      if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') {
        echo('slots 服务不可用，浏览器面板没有挂载');
        return;
      }

      var t = makeT(ctx);

      function PanelEntry() {
        return h(BrowserPanel, { t: t });
      }

      // 样式：随插件卸载一起移除
      safeEffect(
        ctx,
        function () {
          if (typeof document === 'undefined' || !document.head) return function () {};
          var style = document.createElement('style');
          style.setAttribute('data-dsw-plugin', PLUGIN_ID);
          style.textContent = CSS;
          document.head.appendChild(style);
          return function () {
            try {
              style.remove();
            } catch (error) {
              /* 已被清掉 */
            }
          };
        },
        'dsh-browser-whale: styles',
      );

      // 左侧导航入口（id 与中央面板的 key 相同，点它就会打开面板）
      safeEffect(
        ctx,
        function () {
          return injectSlot(
            slots,
            SIDEBAR_SLOT,
            function () {
              return slots.register(
                {
                  name: SIDEBAR_SLOT,
                  id: PLUGIN_ID,
                  order: 42,
                  label: function () {
                    return t('nav.title');
                  },
                  locale: NS,
                },
                SidebarIcon,
              );
            },
            '侧栏入口',
          );
        },
        'dsh-browser-whale: sidebar entry',
      );

      // 中央面板
      safeEffect(
        ctx,
        function () {
          return injectSlot(
            slots,
            MAIN_SLOT,
            function () {
              return slots.register({ name: MAIN_SLOT, key: PLUGIN_ID, locale: NS }, PanelEntry);
            },
            '中央面板',
          );
        },
        'dsh-browser-whale: main panel',
      );

      // @ / 输入触发器：inputTriggers 是可选依赖，拿不到就静默跳过
      try {
        if (typeof ctx.inject === 'function') {
          safeEffect(
            ctx,
            function () {
              return ctx.inject(['inputTriggers'], function (scope) {
                var service = null;
                try {
                  service = scope.inputTriggers;
                } catch (error) {
                  service = null;
                }
                if (!service && scope && typeof scope.get === 'function') {
                  try {
                    service = scope.get('inputTriggers');
                  } catch (error) {
                    service = null;
                  }
                }
                installInputTriggers(ctx, service);
              });
            },
            'dsh-browser-whale: inputTriggers',
          );
        } else {
          var directTrigger = null;
          try {
            directTrigger = ctx && typeof ctx.get === 'function' ? ctx.get('inputTriggers') : null;
          } catch (error) {
            directTrigger = null;
          }
          installInputTriggers(ctx, directTrigger);
        }
      } catch (error) {
        echo('@ 触发器装配失败：' + error);
      }
    }

    // ---------------------------------------------------------------------
    // @ / 输入触发器：把「当前打开的标签页」变成可引用的上下文
    // 依赖 inputTriggers 是**可选的**：服务不在就静默跳过，面板照常工作。
    // ---------------------------------------------------------------------
    var TRIGGER_PORTS = [DEFAULT_PORT, DEFAULT_PORT + 1, DEFAULT_PORT + 2, DEFAULT_PORT + 3, DEFAULT_PORT + 4];
    var triggerPort = null;

    function clipText(value, max) {
      var text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
      return text.length > max ? text.slice(0, max - 1) + '…' : text;
    }

    function formatMention(title, tabId) {
      var safe = String(title || '标签页').replace(/[\[\]\\\r\n]/g, ' ').slice(0, 128);
      return '@[' + safe + '](whale-tab://' + tabId + ')';
    }

    function fetchBridgeState(port, signal) {
      return fetch('http://127.0.0.1:' + port + '/state', { cache: 'no-store', signal: signal })
        .then(function (res) {
          if (!res.ok) throw new Error('HTTP ' + res.status);
          return res.json();
        });
    }

    /** 宿主端口可能被配置改过 / 被占用顺延过，按默认区间挨个试，命中就缓存。 */
    async function loadBridgeState(signal) {
      if (triggerPort != null) {
        try {
          return await fetchBridgeState(triggerPort, signal);
        } catch (error) {
          triggerPort = null;
        }
      }
      for (var i = 0; i < TRIGGER_PORTS.length; i += 1) {
        try {
          var state = await fetchBridgeState(TRIGGER_PORTS[i], signal);
          triggerPort = TRIGGER_PORTS[i];
          return state;
        } catch (error) {
          /* 试下一个端口 */
        }
      }
      return null;
    }

    function TabIcon(props) {
      var size = (props && props.size) || 14;
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 16 16',
          'aria-hidden': true,
          style: { display: 'block' },
        },
        h('path', {
          fill: 'currentColor',
          d: 'M8 1.6a6.4 6.4 0 100 12.8A6.4 6.4 0 008 1.6zm0 1.2c1.5 0 2.8.6 3.8 1.6H4.2A5.2 5.2 0 018 2.8zM3.3 5.7h9.4a5.2 5.2 0 010 4.6H3.3a5.2 5.2 0 010-4.6zm4.7 6.4a5.2 5.2 0 01-3.8-1.6h7.6a5.2 5.2 0 01-3.8 1.6z',
        }),
      );
    }

    function setupCandidate(description) {
      return {
        name: '浏览器连接',
        label: '浏览器连接',
        description: description,
        section: '小鲸浏览器',
        icon: TabIcon,
        value: 'setup',
      };
    }

    function installInputTriggers(ctx, inputTriggers) {
      if (!inputTriggers || typeof inputTriggers.registerSource !== 'function') {
        echo('inputTriggers 服务不可用，@ 标签页引用未启用');
        return;
      }

      function openSetup() {
        var port = triggerPort != null ? triggerPort : DEFAULT_PORT;
        try {
          window.open('http://127.0.0.1:' + port + '/setup', '_blank', 'noopener');
        } catch (error) {
          echo('打开连接向导失败：' + error);
        }
      }

      function onPick(payload) {
        var candidate = payload && payload.candidate;
        if (!candidate) return { text: '' };
        if (candidate.value === 'setup') {
          openSetup();
          return { text: '' };
        }
        var data = null;
        try {
          data = JSON.parse(candidate.value);
        } catch (error) {
          return { text: '' };
        }
        if (!data || data.tabId == null) return { text: '' };
        var ref = formatMention(data.label, data.tabId);
        return {
          insert: {
            source: 'whale-tabs',
            ref: ref,
            label: data.label,
            appearance: 'file',
            clipboardText: ref,
          },
        };
      }

      var lexicon = function () {
        return [];
      };
      var subscribeLexicon = function () {
        return function () {};
      };

      safeEffect(
        ctx,
        function () {
          return inputTriggers.registerSource({
            trigger: '@',
            name: 'whale-tabs',
            showGroupTitle: false,
            lexicon: lexicon,
            subscribeLexicon: subscribeLexicon,
            candidates: async function (session, request) {
              var query = request && request.query ? String(request.query).trim().toLowerCase() : '';
              if (request && (request.quoted || request.drilled)) return [];
              var state = await loadBridgeState(request && request.signal);
              if (!state) return [setupCandidate('宿主 bridge 没响应，点这里打开连接向导')];
              if (!state.ext || !state.ext.connected) {
                return [setupCandidate('扩展未连接，点这里打开连接向导')];
              }
              var tabs = (state.tabs && state.tabs.tabs) || [];
              var items = [];
              for (var i = 0; i < tabs.length && items.length < 30; i += 1) {
                var tab = tabs[i] || {};
                var haystack = ((tab.title || '') + ' ' + (tab.url || '')).toLowerCase();
                if (query && haystack.indexOf(query) < 0) continue;
                var label = clipText(tab.title || tab.url || '标签 ' + tab.id, 80);
                items.push({
                  name: label,
                  label: label,
                  description: shortUrl(tab.url || ''),
                  section: '浏览器标签页',
                  icon: TabIcon,
                  value: JSON.stringify({ tabId: tab.id, label: label }),
                });
              }
              if (!items.length) {
                items.push(setupCandidate(query ? '没有匹配的标签页' : '当前没有标签页'));
              }
              return items;
            },
            onPick: onPick,
            openReference: function () {
              return false;
            },
            codec: {
              clipboardText: function (ref) {
                return ref;
              },
              serialize: async function (ref) {
                return ref;
              },
            },
          });
        },
        'dsh-browser-whale: @ trigger',
      );

      safeEffect(
        ctx,
        function () {
          return inputTriggers.registerSource({
            trigger: '/',
            name: 'whale-browser',
            showGroupTitle: false,
            lexicon: lexicon,
            subscribeLexicon: subscribeLexicon,
            candidates: async function (session, request) {
              var query = request && request.query ? String(request.query).trim().toLowerCase() : '';
              if (query && 'browser 浏览器'.indexOf(query) < 0) return [];
              return [setupCandidate('打开小鲸浏览器的连接向导')];
            },
            onPick: onPick,
          });
        },
        'dsh-browser-whale: / trigger',
      );
    }

    exports.inject = ['slots'];
    exports.apply = apply;

    // 供 probe 自测用的内部钩子（DSH 加载器只读 apply/inject，其余字段无害）
    exports.__test = {
      DICT: DICT,
      CSS: CSS,
      normalizeState: normalizeState,
      groupTabs: groupTabs,
      shortUrl: shortUrl,
      heartbeatText: heartbeatText,
      formatClock: formatClock,
      flatten: flatten,
      makeT: makeT,
      copyText: copyText,
      WhaleGlyph: WhaleGlyph,
      SidebarIcon: SidebarIcon,
      BrowserPanel: BrowserPanel,
      PLUGIN_ID: PLUGIN_ID,
      SIDEBAR_SLOT: SIDEBAR_SLOT,
      MAIN_SLOT: MAIN_SLOT,
    };

    return module.exports;
  },
});
