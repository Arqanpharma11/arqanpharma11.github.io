/**
 * Image conditioning that runs before OCR.
 *
 * The single biggest failure on real pharmacy invoices is not small print, it
 * is uneven light: a phone photo with a shadow across the page makes global
 * thresholding pick one cutoff and the OCR returns nothing at all. So the first
 * step is flat-field correction (divide the page by a heavily blurred copy of
 * itself, which removes shadows and gradients and keeps the ink), then deskew,
 * then upscale, then a contrast stretch.
 *
 * Pure functions over grayscale Float32 buffers, so the same code runs in Node
 * (sharp) and in the browser (canvas ImageData).
 */

export function toGray(data, width, height, channels = 4) {
  const out = new Float32Array(width * height);
  for (let i = 0, p = 0; i < out.length; i++, p += channels) {
    out[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
  }
  return out;
}

/** Separable box blur; radius in pixels. */
export function boxBlur(src, width, height, radius) {
  const r = Math.max(1, Math.round(radius));
  const tmp = new Float32Array(width * height);
  const out = new Float32Array(width * height);
  const win = r * 2 + 1;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let sum = 0;
    for (let x = -r; x <= r; x++) sum += src[row + Math.min(width - 1, Math.max(0, x))];
    for (let x = 0; x < width; x++) {
      tmp[row + x] = sum / win;
      sum -= src[row + Math.min(width - 1, Math.max(0, x - r))];
      sum += src[row + Math.min(width - 1, Math.max(0, x + r + 1))];
    }
  }
  for (let x = 0; x < width; x++) {
    let sum = 0;
    for (let y = -r; y <= r; y++) sum += tmp[Math.min(height - 1, Math.max(0, y)) * width + x];
    for (let y = 0; y < height; y++) {
      out[y * width + x] = sum / win;
      sum -= tmp[Math.min(height - 1, Math.max(0, y - r)) * width + x];
      sum += tmp[Math.min(height - 1, Math.max(0, y + r + 1)) * width + x];
    }
  }
  return out;
}

/**
 * Flat-field correction: out = target * gray / background.
 * A shadow multiplies the page by a smooth factor; dividing by that factor
 * cancels it while leaving the ink's contrast intact.
 */
export function flatField(gray, width, height, { radius = 0.02, target = 245 } = {}) {
  const r = Math.max(8, Math.round(Math.min(width, height) * radius));
  const bg = boxBlur(gray, width, height, r);
  const out = new Float32Array(gray.length);
  for (let i = 0; i < gray.length; i++) {
    const b = bg[i] < 8 ? 8 : bg[i];
    out[i] = Math.min(255, (gray[i] * target) / b);
  }
  return out;
}

/** Percentile contrast stretch (robust to a few specks). */
export function stretch(gray, { lo = 0.02, hi = 0.98 } = {}) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < gray.length; i++) hist[Math.max(0, Math.min(255, gray[i] | 0))]++;
  const total = gray.length;
  let acc = 0, loV = 0, hiV = 255;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= total * lo) { loV = v; break; } }
  acc = 0;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= total * hi) { hiV = v; break; } }
  if (hiV <= loV) return gray;
  const scale = 255 / (hiV - loV);
  const out = new Float32Array(gray.length);
  for (let i = 0; i < gray.length; i++) out[i] = (gray[i] - loV) * scale;
  return out;
}

/** Variance of the horizontal ink profile; highest when the page is level. */
function profileScore(gray, width, height, angleDeg) {
  const tan = Math.tan((angleDeg * Math.PI) / 180);
  const sums = new Float32Array(height);
  for (let y = 0; y < height; y++) {
    let s = 0;
    const shift = Math.round((y - height / 2) * tan);
    for (let x = 0; x < width; x += 2) {
      const xx = x + shift;
      if (xx < 0 || xx >= width) continue;
      if (gray[y * width + xx] < 128) s += 1;
    }
    sums[y] = s;
  }
  let mean = 0;
  for (let y = 0; y < height; y++) mean += sums[y];
  mean /= height;
  let varc = 0;
  for (let y = 0; y < height; y++) varc += (sums[y] - mean) ** 2;
  return varc / height;
}

/** Estimate page skew in degrees by maximising the projection-profile variance. */
export function estimateSkew(gray, width, height, { range = 4, step = 0.25 } = {}) {
  const factor = Math.max(1, Math.floor(width / 900));
  const w = Math.floor(width / factor), h = Math.floor(height / factor);
  const small = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) small[y * w + x] = gray[(y * factor) * width + x * factor];
  let best = 0, bestScore = -1;
  for (let a = -range; a <= range; a += step) {
    const s = profileScore(small, w, h, a);
    if (s > bestScore) { bestScore = s; best = a; }
  }
  return best;
}

/** Bilinear upscale, used when the page arrived too small for the OCR model. */
export function upscale(gray, width, height, factor) {
  const w = Math.round(width * factor), h = Math.round(height * factor);
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const sy = y / factor, y0 = Math.min(height - 1, Math.floor(sy)), y1 = Math.min(height - 1, y0 + 1);
    const fy = sy - y0;
    for (let x = 0; x < w; x++) {
      const sx = x / factor, x0 = Math.min(width - 1, Math.floor(sx)), x1 = Math.min(width - 1, x0 + 1);
      const fx = sx - x0;
      const a = gray[y0 * width + x0], b = gray[y0 * width + x1];
      const c = gray[y1 * width + x0], d = gray[y1 * width + x1];
      out[y * w + x] = (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy;
    }
  }
  return { data: out, width: w, height: h };
}

export function toBytes(gray) {
  const out = new Uint8Array(gray.length);
  for (let i = 0; i < gray.length; i++) out[i] = Math.max(0, Math.min(255, gray[i]));
  return out;
}
