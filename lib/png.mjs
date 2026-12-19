/**
 * 零依赖 PNG 编解码（只做 8bit、非隔行）。
 *
 * 为什么需要：验证码这类小目标要在宿主侧做像素处理（去干扰线 / 二值化），
 * 而 CDP 截图给的是 PNG。装 sharp/jimp 这类原生依赖太重，PNG 本身又只是
 * "zlib 压缩 + 逐行 filter"，自己写 150 行就够，还能跨平台。
 *
 * 支持：colorType 0(灰度) / 2(RGB) / 6(RGBA) / 3(调色板)，bitDepth 8。
 * 输出统一为 RGBA 的 Uint8Array。
 */

import zlib from 'node:zlib';

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function crcTable() {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
}
const CRC = crcTable();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** @returns {{width:number,height:number,data:Uint8Array}} data 为 RGBA */
export function decodePng(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  if (buf.length < 8 || !buf.subarray(0, 8).equals(SIGNATURE)) throw new Error('not a PNG');

  let off = 8;
  let ihdr = null;
  let palette = null;
  const idat = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const body = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      ihdr = {
        width: body.readUInt32BE(0),
        height: body.readUInt32BE(4),
        bitDepth: body[8],
        colorType: body[9],
        interlace: body[12],
      };
    } else if (type === 'PLTE') {
      palette = Buffer.from(body);
    } else if (type === 'IDAT') {
      idat.push(Buffer.from(body));
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  if (!ihdr) throw new Error('PNG 缺少 IHDR');
  if (ihdr.bitDepth !== 8) throw new Error(`暂不支持 bitDepth=${ihdr.bitDepth}`);
  if (ihdr.interlace !== 0) throw new Error('暂不支持隔行 PNG');

  const { width, height, colorType } = ihdr;
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 6 ? 4 : 0;
  if (!channels) throw new Error(`暂不支持 colorType=${colorType}`);

  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = new Uint8Array(height * stride);
  let pos = 0;

  for (let y = 0; y < height; y++) {
    const filter = raw[pos++];
    const line = raw.subarray(pos, pos + stride);
    pos += stride;
    const start = y * stride;
    const prevStart = start - stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? out[start + x - channels] : 0;
      const b = y > 0 ? out[prevStart + x] : 0;
      const c = x >= channels && y > 0 ? out[prevStart + x - channels] : 0;
      let v = line[x];
      switch (filter) {
        case 0:
          break;
        case 1:
          v = (v + a) & 0xff;
          break;
        case 2:
          v = (v + b) & 0xff;
          break;
        case 3:
          v = (v + ((a + b) >> 1)) & 0xff;
          break;
        case 4:
          v = (v + paeth(a, b, c)) & 0xff;
          break;
        default:
          throw new Error(`未知 PNG filter=${filter}`);
      }
      out[start + x] = v;
    }
  }

  // 统一成 RGBA
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, p = 0; i < width * height; i++, p += channels) {
    if (colorType === 6) {
      rgba[i * 4] = out[p];
      rgba[i * 4 + 1] = out[p + 1];
      rgba[i * 4 + 2] = out[p + 2];
      rgba[i * 4 + 3] = out[p + 3];
    } else if (colorType === 2) {
      rgba[i * 4] = out[p];
      rgba[i * 4 + 1] = out[p + 1];
      rgba[i * 4 + 2] = out[p + 2];
      rgba[i * 4 + 3] = 255;
    } else if (colorType === 0) {
      rgba[i * 4] = rgba[i * 4 + 1] = rgba[i * 4 + 2] = out[p];
      rgba[i * 4 + 3] = 255;
    } else if (colorType === 3) {
      const idx = out[p] * 3;
      rgba[i * 4] = palette ? palette[idx] : 0;
      rgba[i * 4 + 1] = palette ? palette[idx + 1] : 0;
      rgba[i * 4 + 2] = palette ? palette[idx + 2] : 0;
      rgba[i * 4 + 3] = 255;
    }
  }
  return { width, height, data: rgba };
}

function chunk(type, body) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(body.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, body])), 0);
  return Buffer.concat([len, typeBuf, body, crcBuf]);
}

/** @param {{width:number,height:number,data:Uint8Array}} img data 为 RGBA */
export function encodePng(img) {
  const { width, height, data } = img;
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter none
    Buffer.from(data.buffer, data.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

export function pngFromDataUrl(dataUrl) {
  const m = /^data:image\/(png|jpeg|jpg);base64,(.+)$/i.exec(String(dataUrl || ''));
  if (!m) throw new Error('不是合法的图片 data URL');
  if (m[1].toLowerCase() !== 'png') throw new Error('只接受 PNG');
  return Buffer.from(m[2], 'base64');
}

export function dataUrlFromPng(buf) {
  return `data:image/png;base64,${buf.toString('base64')}`;
}
