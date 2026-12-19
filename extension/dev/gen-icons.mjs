// dev/gen-icons.mjs — 零依赖生成扩展图标（PNG，RGBA，带 4x 超采样）
// 用法：node dev/gen-icons.mjs
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.resolve(__dirname, '..', 'icons');

// ---------- PNG 编码 ----------
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // filter: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------- 绘图 ----------
const mix = (a, b, t) => a + (b - a) * t;
const hex = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];

const C_TOP = hex('#4a86ff');
const C_BOTTOM = hex('#0a2a6b');
const BODY = hex('#eef6ff');
const BELLY = hex('#b9dcff');
const INK = hex('#0a2a6b');
const SPOUT = hex('#ffffff');

function inCircle(x, y, cx, cy, r) {
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= r * r;
}

function inEllipse(x, y, cx, cy, rx, ry) {
  const dx = (x - cx) / rx;
  const dy = (y - cy) / ry;
  return dx * dx + dy * dy <= 1;
}

/** 归一化坐标 (0..1) 上采样一个点；返回 [r,g,b,a] */
function sample(nx, ny) {
  if (!inCircle(nx, ny, 0.5, 0.5, 0.485)) return [0, 0, 0, 0];

  // 背景圆：竖向渐变
  let color = [
    Math.round(mix(C_TOP[0], C_BOTTOM[0], ny)),
    Math.round(mix(C_TOP[1], C_BOTTOM[1], ny)),
    Math.round(mix(C_TOP[2], C_BOTTOM[2], ny)),
  ];
  let alpha = 1;

  const put = (rgb) => {
    color = rgb;
  };

  // 鲸鱼身体
  if (inEllipse(nx, ny, 0.5, 0.6, 0.305, 0.2)) put(BODY);
  // 尾巴（右下角小三角感）
  if (inEllipse(nx, ny, 0.78, 0.54, 0.085, 0.045)) put(BODY);
  // 肚皮
  if (inEllipse(nx, ny, 0.5, 0.665, 0.235, 0.098)) put(BELLY);
  // 眼睛
  if (inCircle(nx, ny, 0.415, 0.548, 0.037)) put(INK);
  // 水花
  if (inCircle(nx, ny, 0.5, 0.29, 0.03)) put(SPOUT);
  if (inCircle(nx, ny, 0.435, 0.335, 0.019)) put(SPOUT);
  if (inCircle(nx, ny, 0.565, 0.335, 0.019)) put(SPOUT);

  return [color[0], color[1], color[2], alpha];
}

function render(size, ss = 4) {
  const rgba = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < ss; sy += 1) {
        for (let sx = 0; sx < ss; sx += 1) {
          const nx = (x + (sx + 0.5) / ss) / size;
          const ny = (y + (sy + 0.5) / ss) / size;
          const [pr, pg, pb, pa] = sample(nx, ny);
          r += pr * pa;
          g += pg * pa;
          b += pb * pa;
          a += pa;
        }
      }
      const n = ss * ss;
      const outA = a / n;
      const idx = (y * size + x) * 4;
      if (outA === 0) {
        rgba[idx] = 0;
        rgba[idx + 1] = 0;
        rgba[idx + 2] = 0;
        rgba[idx + 3] = 0;
      } else {
        rgba[idx] = Math.round(r / a);
        rgba[idx + 1] = Math.round(g / a);
        rgba[idx + 2] = Math.round(b / a);
        rgba[idx + 3] = Math.round(outA * 255);
      }
    }
  }
  return rgba;
}

fs.mkdirSync(OUT_DIR, { recursive: true });
for (const size of [16, 32, 48, 128]) {
  const rgba = render(size);
  const png = encodePng(size, size, rgba);
  const file = path.join(OUT_DIR, `icon-${size}.png`);
  fs.writeFileSync(file, png);
  console.log(`wrote ${file} (${png.length} bytes)`);
}
