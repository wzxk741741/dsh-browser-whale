/**
 * Windows 原生窗口截图。
 *
 * 为什么需要它：`edge://` / `chrome://` 内部页面既挂不上 debugger，扩展的
 * captureVisibleTab 又要求用户手势授权 activeTab —— 于是「看见设置页长什么样」
 * 这条路在扩展侧是死的。但宿主在本机进程里，可以直接用 Win32 的 PrintWindow(2)
 * 把整个浏览器窗口（连标签栏、地址栏一起）抓下来。这条通路与扩展是否连上无关。
 *
 * 只有 Windows 可用；其他平台返回明确的 unsupported。
 */

import { execFile } from 'node:child_process';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, 'capture-window.ps1');
const TIMEOUT_MS = 25000;

const PROCESS_OF = { edge: 'msedge', msedge: 'msedge', chrome: 'chrome', chromium: 'chrome', brave: 'brave' };

/** 从扩展自报的 browser.name / UA 推断 Windows 进程名。 */
export function processNameFor(browser, ua) {
  const s = `${browser || ''} ${ua || ''}`.toLowerCase();
  if (s.includes('edg')) return 'msedge';
  if (s.includes('brave')) return 'brave';
  if (s.includes('chromium')) return 'chrome';
  if (s.includes('chrome')) return 'chrome';
  return 'msedge';
}

export function screenCaptureSupported() {
  return process.platform === 'win32' && existsSync(SCRIPT);
}

/**
 * @param {{procName?:string, match?:string, index?:number, outFile:string}} opts
 * @returns {Promise<{ok:boolean, file?:string, width?:number, height?:number, title?:string,
 *                    printWindow?:boolean, minimized?:boolean, bytes?:number, windows?:number, error?:string}>}
 */
export function captureWindow(opts) {
  const { outFile, match = '', index = 0 } = opts;
  const procName = PROCESS_OF[String(opts.procName || '').toLowerCase()] || String(opts.procName || 'msedge');
  return new Promise((resolve) => {
    if (!screenCaptureSupported()) {
      resolve({ ok: false, error: `当前平台不支持窗口截图（process.platform=${process.platform}）` });
      return;
    }
    execFile(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-ProcName', procName, '-OutFile', outFile, '-Match', String(match || ''), '-Index', String(Number(index) || 0)],
      { timeout: TIMEOUT_MS, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        // PowerShell 可能把 JSON 写进 stdout 或 stderr，且退出码不一定为 0；只认最后一行合法 JSON。
        const pick = (text) => {
          const lines = String(text || '')
            .replace(/^\uFEFF/, '')
            .split(/\r?\n/)
            .map((s) => s.replace(/^\uFEFF/, '').trim())
            .filter(Boolean);
          for (let i = lines.length - 1; i >= 0; i--) {
            if (!lines[i].startsWith('{')) continue;
            try {
              return JSON.parse(lines[i]);
            } catch {
              /* 继续往前找 */
            }
          }
          return null;
        };
        const parsed = pick(stdout) || pick(stderr);
        if (parsed) {
          resolve(parsed);
          return;
        }
        resolve({ ok: false, error: String((err && err.message) || stderr || stdout || 'unknown error').slice(0, 500) });
      },
    );
  });
}
