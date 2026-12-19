/**
 * 通用图像预处理（纯像素运算，零依赖）。
 *
 * 验证码的干扰手段五花八门，**没有一招通吃**。这里提供的是一组"按性质"的通用变换：
 *   - color : 只保留有彩度的像素（干扰线/噪点通常是灰黑，文字通常有颜色）→ 任意颜色都适用
 *   - otsu  : 灰度 + Otsu 自动阈值二值化（不依赖固定亮度，暗底亮底都能分）
 *   - denoise: 3×3 中值滤波抹掉 1px 细线/噪点，再 Otsu
 *   - auto  : 把 原图 / color / denoise+otsu 竖排拼一张，让模型一次看全自己挑
 *
 * 真正专业的做法是让模型看到多个版本，而不是赌某一个滤镜。
 */

/** RGBA → 灰度（加权） */
export function toGray(img) {
  const { width, height, data } = img;
  const gray = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    gray[i] = (data[p] * 299 + data[p + 1] * 587 + data[p + 2] * 114) / 1000;
  }
  return gray;
}

/** Otsu 自动阈值 */
export function otsuThreshold(gray) {
  const hist = new Float64Array(256);
  for (let i = 0; i < gray.length; i++) hist[gray[i]] += 1;
  const total = gray.length;
  let sum = 0;
  for (let t = 0; t < 256; t++) sum += t * hist[t];
  let sumB = 0;
  let wB = 0;
  let best = 0;
  let bestVar = -1;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > bestVar) {
      bestVar = between;
      best = t;
    }
  }
  return best;
}

/** 二值化：低于阈值转黑，其余转白（保留 alpha=255） */
export function binarize(img, threshold) {
  const gray = toGray(img);
  const out = new Uint8Array(img.width * img.height * 4);
  for (let i = 0; i < gray.length; i++) {
    const v = gray[i] <= threshold ? 0 : 255;
    out[i * 4] = v;
    out[i * 4 + 1] = v;
    out[i * 4 + 2] = v;
    out[i * 4 + 3] = 255;
  }
  return { width: img.width, height: img.height, data: out };
}

/** 只保留有彩度的像素（去灰黑干扰线），minChroma 默认 40 */
export function chromaKeep(img, minChroma = 40) {
  const { width, height, data } = img;
  const out = new Uint8Array(width * height * 4);
  for (let i = 0, p = 0; i < width * height; i++, p += 4) {
    const r = data[p];
    const g = data[p + 1];
    const b = data[p + 2];
    const chroma = Math.max(r, g, b) - Math.min(r, g, b);
    const v = chroma > minChroma ? 0 : 255;
    out[p] = v;
    out[p + 1] = v;
    out[p + 2] = v;
    out[p + 3] = 255;
  }
  return { width, height, data: out };
}

/** 3×3 中值滤波（抹 1px 细线），逐通道 */
export function median3(img) {
  const { width, height, data } = img;
  const out = new Uint8Array(width * height * 4);
  const win = new Array(9);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      for (let ch = 0; ch < 3; ch++) {
        let n = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = Math.min(height - 1, Math.max(0, y + dy));
          for (let dx = -1; dx <= 1; dx++) {
            const xx = Math.min(width - 1, Math.max(0, x + dx));
            win[n++] = data[(yy * width + xx) * 4 + ch];
          }
        }
        win.sort((a, b) => a - b);
        out[o + ch] = win[4];
      }
      out[o + 3] = 255;
    }
  }
  return { width, height, data: out };
}

/** 竖排拼接（带灰分隔条），用于 auto 多版本对比 */
export function stackVertical(images, gap = 6) {
  if (!images.length) throw new Error('没有可拼接的图片');
  const width = Math.max(...images.map((i) => i.width));
  const height = images.reduce((h, i) => h + i.height, 0) + gap * (images.length - 1);
  const data = new Uint8Array(width * height * 4);
  data.fill(255);
  let y0 = 0;
  for (const img of images) {
    for (let y = 0; y < img.height; y++) {
      for (let x = 0; x < img.width; x++) {
        const s = (y * img.width + x) * 4;
        const d = ((y0 + y) * width + x) * 4;
        data[d] = img.data[s];
        data[d + 1] = img.data[s + 1];
        data[d + 2] = img.data[s + 2];
        data[d + 3] = 255;
      }
    }
    y0 += img.height + gap;
    for (let y = y0 - gap; y < y0 && y < height; y++) {
      for (let x = 0; x < width; x++) {
        const d = (y * width + x) * 4;
        data[d] = data[d + 1] = data[d + 2] = 200;
      }
    }
  }
  return { width, height, data };
}

export const ENHANCE_MODES = ['none', 'color', 'otsu', 'denoise', 'auto'];

/**
 * 按模式处理一张 RGBA 图。
 * @returns {{image:{width,height,data}, applied:string, variants?:string[]}}
 */
export function enhance(img, mode = 'none') {
  const m = String(mode || 'none').toLowerCase();
  if (m === 'none' || !ENHANCE_MODES.includes(m)) return { image: img, applied: 'none' };

  if (m === 'color') return { image: chromaKeep(img, 40), applied: 'color' };

  if (m === 'otsu') {
    const gray = toGray(img);
    return { image: binarize(img, otsuThreshold(gray)), applied: 'otsu' };
  }

  if (m === 'denoise') {
    const clean = median3(img);
    const gray = toGray(clean);
    return { image: binarize(clean, otsuThreshold(gray)), applied: 'denoise' };
  }

  // auto：原图 / 去彩色干扰 / 去噪+二值，竖排一张，让模型自己挑
  const clean = median3(img);
  const cleanGray = toGray(clean);
  const variants = [
    img,
    chromaKeep(img, 40),
    binarize(clean, otsuThreshold(cleanGray)),
  ];
  return { image: stackVertical(variants, 6), applied: 'auto', variants: ['raw', 'color', 'denoise+otsu'] };
}
