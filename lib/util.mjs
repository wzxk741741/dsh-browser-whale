/** 小工具集合：路径、睡眠、JSON 消毒、字符预算。 */

import os from 'node:os';
import path from 'node:path';
import { mkdirSync } from 'node:fs';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function clamp(n, lo, hi) {
  const x = Number(n);
  if (!Number.isFinite(x)) return lo;
  return Math.min(hi, Math.max(lo, x));
}

/** 截断长文本，保留头尾，避免把整页塞进上下文。 */
export function budget(text, max = 3000) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  const head = Math.floor(max * 0.75);
  const tail = Math.max(0, max - head - 24);
  return `${s.slice(0, head)}\n…[省略 ${s.length - head - tail} 字]…\n${tail > 0 ? s.slice(-tail) : ''}`;
}

/**
 * 宿主用 lossless-JSON 校验工具返回值：undefined / NaN / Infinity / -0 / Date / Map /
 * 类实例 / 循环引用都会被整条拒收（表现为「工具通道被打死」）。
 * 所有工具出口统一过这里。
 */
export function jsonSafe(root) {
  const seen = new WeakSet();
  const walk = (v) => {
    if (v === null) return null;
    const t = typeof v;
    if (t === 'string' || t === 'boolean') return v;
    if (t === 'number') {
      if (!Number.isFinite(v)) return 0;
      if (Object.is(v, -0)) return 0;
      return v;
    }
    if (t === 'undefined' || t === 'function' || t === 'symbol' || t === 'bigint') return undefined;
    if (v instanceof Date) return v.toISOString();
    if (ArrayBuffer.isView(v) || v instanceof ArrayBuffer) return { bytes: v.byteLength };
    if (Array.isArray(v)) {
      if (seen.has(v)) return null;
      seen.add(v);
      const arr = v.map((x) => walk(x)).filter((x) => x !== undefined);
      seen.delete(v);
      return arr;
    }
    if (typeof v === 'object') {
      if (seen.has(v)) return null;
      seen.add(v);
      const out = {};
      for (const k of Object.keys(v)) {
        const w = walk(v[k]);
        if (w !== undefined) out[k] = w;
      }
      seen.delete(v);
      return out;
    }
    return undefined;
  };
  const out = walk(root);
  return out === undefined ? null : out;
}

export function textBlock(text, max) {
  return [{ type: 'text', text: typeof max === 'number' ? budget(text, max) : String(text) }];
}

/** DSH 数据根：优先 DSH_HOME，其次 ~/.dsh。 */
export function dshHome() {
  const fromEnv = process.env.DSH_HOME;
  if (fromEnv && String(fromEnv).trim()) return String(fromEnv).trim();
  return path.join(os.homedir(), '.dsh');
}

export function ensureDir(dir) {
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function safeFileStem(input) {
  const s = String(input ?? '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  return s.slice(0, 60) || 'capture';
}

/** 把任意 selector / 文本压成一行，便于放进单行回执。 */
export function oneLine(s, max = 120) {
  return String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

export class WhaleError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}
