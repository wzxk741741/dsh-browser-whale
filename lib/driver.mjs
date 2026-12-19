/**
 * 扩展驱动：把 bridge 的 command() 包成一组语义化调用，并负责标签定位。
 * 宿主侧所有「浏览器动作」都从这里出发。
 */

import { WhaleError, oneLine } from './util.mjs';

const INTERNAL_RE = /^(edge|chrome|devtools|edge-extension|chrome-extension|edge-search|chrome-search|view-source):/i;

export function isInternalUrl(url) {
  return INTERNAL_RE.test(String(url || ''));
}

export class WhaleDriver {
  constructor(bridge, cfg = {}) {
    this.bridge = bridge;
    this.cfg = cfg;
    this.lastTabs = null;
    this.lastTabsAt = 0;
    this.cdpFailed = new Map(); // tabId -> { url, reason }
    this.attached = new Set();
    this._refreshing = null;
  }

  get connected() {
    return this.bridge.connected();
  }

  requireOnline() {
    if (!this.bridge.connected()) {
      throw new WhaleError(
        'EXT_NOT_CONNECTED',
        '浏览器扩展还没连上。请让主人在 Edge 的 edge://extensions 里加载本插件的 extension 目录（向导地址见 browser_status op=guide）。',
      );
    }
  }

  async call(method, params, timeoutMs) {
    this.requireOnline();
    return this.bridge.command(method, params, timeoutMs);
  }

  // ---------- 基础能力 ----------

  async hello() {
    return this.call('system.hello', {}, 10000);
  }

  /** chrome.* 白名单调用 */
  async chrome(path, ...args) {
    const out = await this.call('chrome.invoke', { path, args }, 30000);
    return out && typeof out === 'object' && 'result' in out ? out.result : out;
  }

  async tabsQuery(query) {
    return this.chrome('tabs.query', query || {});
  }

  async tabsGet(tabId) {
    return this.chrome('tabs.get', tabId);
  }

  async windowsGetAll() {
    return this.chrome('windows.getAll', { populate: false });
  }

  /** 拉一次全量视图（window + tab），带 1.5s 缓存。 */
  async snapshotTabs(force = false) {
    if (!force && this.lastTabs && Date.now() - this.lastTabsAt < 1500) return this.lastTabs;
    if (this._refreshing) return this._refreshing;
    this._refreshing = (async () => {
      const [tabs, windows] = await Promise.all([this.tabsQuery({}), this.windowsGetAll()]);
      this.lastTabs = { windows: Array.isArray(windows) ? windows : [], tabs: Array.isArray(tabs) ? tabs : [], at: Date.now() };
      this.lastTabsAt = Date.now();
      return this.lastTabs;
    })().finally(() => {
      this._refreshing = null;
    });
    return this._refreshing;
  }

  /**
   * 把模型给的 tab 引用解析成真实的标签对象。
   * 支持：省略 / "active" / 数字 tabId / 标题或 URL 的唯一子串。
   */
  async resolveTab(ref) {
    const snap = await this.snapshotTabs();
    const tabs = snap.tabs;
    if (!tabs.length) throw new WhaleError('NO_TABS', '浏览器里没有任何标签页。');

    const pickActive = () => {
      const focused = snap.windows.find((w) => w && w.focused);
      const pool = focused ? tabs.filter((t) => t.windowId === focused.id) : tabs;
      return pool.find((t) => t && t.active) || tabs.find((t) => t && t.active) || tabs[0];
    };

    if (ref === undefined || ref === null || ref === '' || ref === 'active' || ref === 'current') return pickActive();

    // `@` 菜单插入的引用形如 `@[标题](whale-tab://123)`，也可能只给 `whale-tab://123`
    const mention = /whale-tab:\/\/(\d+)/i.exec(String(ref));
    if (mention) ref = Number(mention[1]);

    if (typeof ref === 'number' || /^\d+$/.test(String(ref))) {
      const id = Number(ref);
      const hit = tabs.find((t) => t.id === id);
      if (!hit) throw new WhaleError('NO_TAB', `没有 id=${id} 的标签页。先调用 browser_tabs op=list 看清楚。`);
      return hit;
    }

    const needle = String(ref).toLowerCase();
    const hits = tabs.filter((t) => {
      const title = String(t.title || '').toLowerCase();
      const url = String(t.url || '').toLowerCase();
      return title.includes(needle) || url.includes(needle);
    });
    if (hits.length === 1) return hits[0];
    if (hits.length === 0) throw new WhaleError('NO_TAB', `没有标题或网址包含「${ref}」的标签页。`);
    // 多个命中时优先激活的
    return hits.find((t) => t.active) || hits[0];
  }

  // ---------- debugger ----------

  async attach(tabId) {
    const tab = await this.tabsGet(tabId).catch(() => null);
    if (tab && isInternalUrl(tab.url)) {
      const reason = `内部页面（${oneLine(tab.url, 60)}）不允许挂调试器`;
      this.cdpFailed.set(tabId, { url: tab.url, reason });
      throw new WhaleError('ATTACH_FAILED', reason);
    }
    try {
      const r = await this.call('debugger.attach', { tabId }, 20000);
      this.cdpFailed.delete(tabId);
      this.attached.add(tabId);
      return r;
    } catch (e) {
      this.attached.delete(tabId);
      this.cdpFailed.set(tabId, { url: tab && tab.url, reason: e.message });
      throw e;
    }
  }

  async detach(tabId) {
    this.attached.delete(tabId);
    return this.call('debugger.detach', { tabId }, 10000);
  }

  async send(tabId, method, params = {}, timeoutMs = 20000) {
    const out = await this.call('debugger.send', { tabId, method, params }, timeoutMs);
    return out && typeof out === 'object' && 'result' in out ? out.result : out;
  }

  async events(tabId, afterSeq = 0, limit = 100) {
    return this.call('debugger.events', { tabId, afterSeq, limit }, 15000);
  }

  /** 已挂则复用（扩展侧 attach 幂等）；未挂则尝试挂上。 */
  async ensureDebugger(tabId) {
    if (this.attached.has(tabId)) return true;
    await this.attach(tabId);
    this.attached.add(tabId);
    return true;
  }

  async waitReady(tabId, timeoutMs = 15000) {
    try {
      return await this.call('tabs.waitReady', { tabId, timeoutMs }, timeoutMs + 5000);
    } catch {
      return { ready: false };
    }
  }

  async capture({ tabId, fullPage = false, format = 'png', quality = 80, activate = false, timeoutMs = 15000 }) {
    // 截图是最容易在「最小化 / 重页面」时无限挂的一条，超时必须短、失败要快。
    return this.call('capture.tab', { tabId, fullPage, format, quality, activate }, timeoutMs);
  }
}
