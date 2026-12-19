/**
 * 小鲸浏览器（Whale Browser）—— 宿主半边。
 *
 * 职责：
 *  1. 起一个只绑 127.0.0.1 的 bridge（HTTP 长轮询），让浏览器扩展连上来；
 *  2. 注册 6 个模型工具，把「看 / 操作 / 开发者 / 配置」四类能力接出去；
 *  3. 给 DSH Web UI 面板提供只读 /state。
 *
 * 设计约束：零第三方依赖（Node 内置 http 即可），插件卸载时彻底释放端口与定时器。
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBridge } from './lib/bridge.mjs';
import { WhaleDriver } from './lib/driver.mjs';
import { registerTools } from './lib/tools.mjs';
import { dshHome, ensureDir, clamp } from './lib/util.mjs';

const VERSION = '1.0.2';
const HERE = path.dirname(fileURLToPath(import.meta.url));

export const inject = ['tools'];

export function apply(ctx, config) {
  const cfg = config && typeof config === 'object' ? config : {};
  const wantPort = clamp(cfg.port ?? 43190, 1024, 65535);
  const snapshotChars = clamp(cfg.snapshotChars ?? 3000, 400, 20000);

  const dataDir = ensureDir(path.join(dshHome(), 'browser-whale'));
  const extensionPath = path.join(HERE, 'extension');

  let driver = null;
  let refreshAt = 0;
  let helloProbeAt = 0;

  const log = (level, msg) => {
    try {
      if (level === 'error') console.error(`[browser-whale] ${msg}`);
      else console.log(`[browser-whale] ${msg}`);
    } catch {
      /* 忽略 */
    }
  };

  const bridge = createBridge({
    port: wantPort,
    dataDir,
    version: VERSION,
    logger: log,
    getState: () => {
      const pair = bridge.pair;
      const connected = bridge.connected();
      // 面板轮询时顺带刷新标签快照（不阻塞本次响应）
      if (connected && driver && Date.now() - refreshAt > 2000) {
        refreshAt = Date.now();
        driver.snapshotTabs(true).catch(() => {});
      }
      // 第一次连上时问一次 hello，拿到扩展真实版本（/pair 里存的是配对那一刻的旧值）
      if (connected && driver && !driver.lastHello && !helloProbeAt) {
        helloProbeAt = Date.now();
        driver
          .hello()
          .then((h) => {
            driver.lastHello = h;
          })
          .catch(() => {
            helloProbeAt = 0;
          });
      }
      const cached = driver && driver.lastTabs;
      return {
        version: VERSION,
        port: bridge.port,
        dataDir,
        extensionPath,
        setupUrl: `http://127.0.0.1:${bridge.port}/setup`,
        ext: {
          connected,
          lastPollMs: bridge.lastPollAt ? Date.now() - bridge.lastPollAt : null,
          extensionId: pair.extensionId,
          version:
            (driver && driver.lastHello && driver.lastHello.extension && driver.lastHello.extension.version) ||
            pair.version,
          browser: pair.browser,
        },
        tabs: cached ? { at: cached.at, windows: cached.windows, tabs: cached.tabs } : null,
        managed: { running: false, port: null },
        snapshotChars,
      };
    },
  });

  driver = new WhaleDriver(bridge, { snapshotChars });

  const paths = {
    dataDir,
    capturesDir: bridge.capturesDir,
    extensionPath,
    get port() {
      return bridge.port;
    },
    get baseUrl() {
      return `http://127.0.0.1:${bridge.port}`;
    },
    get setupUrl() {
      return `http://127.0.0.1:${bridge.port}/setup`;
    },
  };

  // 注册工具（立即注册，扩展没连上时工具会给出可读的安装指引）
  const disposeTools = registerTools(ctx, { driver, bridge, paths, config: { snapshotChars } });
  ctx.effect(() => disposeTools);

  // 起 bridge；被占用时顺延几个端口，并把真实端口写进日志/面板
  ctx.effect(() => {
    (async () => {
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          const realPort = await bridge.start();
          log('info', `已就绪：http://127.0.0.1:${realPort}/setup`);
          return;
        } catch (e) {
          if (e && e.code === 'PORT_IN_USE') {
            const next = wantPort + attempt + 1;
            log('warn', `端口 ${wantPort + attempt} 被占用，改试 ${next}…`);
            bridge.setPort(next);
            continue;
          }
          log('error', `bridge 启动失败: ${(e && e.message) || e}`);
          return;
        }
      }
      log('error', 'bridge 连续 5 个端口都被占用，浏览器扩展将无法连接。请改 cordis.patch.yml 的 port。');
    })().catch((e) => log('error', `bridge 启动异常: ${e && e.message}`));
    return () => {
      bridge.close().catch(() => {});
    };
  }, 'browser-whale:bridge');

  log('info', `插件已加载 v${VERSION} · 数据目录 ${dataDir}`);
}
