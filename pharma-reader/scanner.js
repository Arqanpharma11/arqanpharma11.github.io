/**
 * Document scanner — the capture path that makes the reader's job possible.
 *
 * A plain phone photo is what limits accuracy: the page is at an angle, the
 * light is uneven, and the paper is smaller than the frame. So this module
 * takes the picture, finds the four corners of the paper, lets the pharmacist
 * drag them, warps the page flat, and cleans it up — then hands the cleaned
 * page to the same reader every other path uses.
 *
 * Nothing here is required: the file picker and the watched folder keep working
 * exactly as before.
 */

import { toGray, stretch } from './engine/preprocess/core.js';

/* ------------------------------------------------------------------ support */
export function cameraAvailable() {
  if (!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)) return false;
  const coarse = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
  const mobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
  return !!(coarse || mobile);
}

/* ------------------------------------------------------------- edge finding */
/** Sobel magnitude on a small grayscale copy. */
function edges(gray, w, h) {
  const mag = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const gx = -gray[i - w - 1] - 2 * gray[i - 1] - gray[i + w - 1]
        + gray[i - w + 1] + 2 * gray[i + 1] + gray[i + w + 1];
      const gy = -gray[i - w - 1] - 2 * gray[i - w] - gray[i - w + 1]
        + gray[i + w - 1] + 2 * gray[i + w] + gray[i + w + 1];
      mag[i] = Math.abs(gx) + Math.abs(gy);
    }
  }
  return mag;
}

/** Largest connected blob of edge pixels, with its four extreme points. */
function largestQuad(mask, w, h) {
  const seen = new Uint8Array(w * h);
  let best = null;
  const stack = [];
  for (let start = 0; start < w * h; start++) {
    if (!mask[start] || seen[start]) continue;
    stack.length = 0;
    stack.push(start);
    seen[start] = 1;
    let count = 0;
    let minX = w, maxX = 0, minY = h, maxY = 0;
    let p1 = null, p2 = null, p3 = null, p4 = null;
    let v1 = Infinity, v2 = -Infinity, v3 = -Infinity, v4 = Infinity;
    while (stack.length) {
      const i = stack.pop();
      const x = i % w;
      const y = (i - x) / w;
      count++;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (x + y < v1) { v1 = x + y; p1 = [x, y]; }
      if (x - y > v2) { v2 = x - y; p2 = [x, y]; }
      if (x + y > v3) { v3 = x + y; p3 = [x, y]; }
      if (x - y < v4) { v4 = x - y; p4 = [x, y]; }
      if (x > 0 && mask[i - 1] && !seen[i - 1]) { seen[i - 1] = 1; stack.push(i - 1); }
      if (x < w - 1 && mask[i + 1] && !seen[i + 1]) { seen[i + 1] = 1; stack.push(i + 1); }
      if (y > 0 && mask[i - w] && !seen[i - w]) { seen[i - w] = 1; stack.push(i - w); }
      if (y < h - 1 && mask[i + w] && !seen[i + w]) { seen[i + w] = 1; stack.push(i + w); }
    }
    const area = (maxX - minX) * (maxY - minY);
    if (!best || area > best.area) best = { area, count, box: [minX, minY, maxX, maxY], pts: [p1, p2, p3, p4] };
  }
  return best;
}

/** Order four points as top-left, top-right, bottom-right, bottom-left. */
function orderQuad(pts) {
  const cx = pts.reduce((s, p) => s + p[0], 0) / 4;
  const cy = pts.reduce((s, p) => s + p[1], 0) / 4;
  const withAngle = pts.map((p) => ({ p, a: Math.atan2(p[1] - cy, p[0] - cx) }));
  withAngle.sort((u, v) => u.a - v.a);
  const ring = withAngle.map((x) => x.p);
  // ring is counter-clockwise from -pi; rotate so the first point is top-left
  let start = 0;
  let bestSum = Infinity;
  ring.forEach((p, i) => {
    const s = p[0] + p[1];
    if (s < bestSum) { bestSum = s; start = i; }
  });
  const out = [];
  for (let k = 0; k < 4; k++) out.push(ring[(start + k) % 4]);
  return out;
}

/**
 * Is this quadrilateral the page, or a patch inside it?
 *
 * A crop that is too small is the worst failure the scanner can have: the
 * pharmacist gets an empty invoice with no idea why. So a candidate has to
 * cover most of the frame, sit close to the frame's shape, and leave little of
 * the page outside its edges. Otherwise the caller falls back to the full frame
 * with an inset, which the corners can always be dragged from.
 */
function quadLooksReal(quad, w, h) {
  if (!quad || quad.length !== 4) return false;
  const area = Math.abs(polyArea(quad));
  if (area < w * h * 0.55 || area > w * h * 1.02) return false;

  const xs = quad.map((p) => p[0]);
  const ys = quad.map((p) => p[1]);
  const boxW = Math.max(...xs) - Math.min(...xs);
  const boxH = Math.max(...ys) - Math.min(...ys);
  if (boxW < w * 0.72 || boxH < h * 0.72) return false;

  const quadAspect = boxW / Math.max(1, boxH);
  const frameAspect = w / Math.max(1, h);
  if (Math.abs(Math.log(quadAspect / frameAspect)) > 0.45) return false;

  for (let i = 0; i < 4; i++) {
    const a = quad[i];
    const b = quad[(i + 1) % 4];
    if (Math.hypot(a[0] - b[0], a[1] - b[1]) < Math.min(w, h) * 0.12) return false;
  }
  return true;
}

function polyArea(q) {
  let s = 0;
  for (let i = 0; i < q.length; i++) {
    const a = q[i];
    const b = q[(i + 1) % q.length];
    s += a[0] * b[1] - b[0] * a[1];
  }
  return s / 2;
}

/**
 * Find the page. Cheap on purpose: downscale, gradient, biggest edge blob,
 * extreme points. When it is not sure it returns an inset rectangle, which the
 * pharmacist can always drag — a wrong auto-crop that nobody can fix is worse
 * than an honest rectangle.
 */
export function detectQuad(source, width, height) {
  return detectQuadInfo(source, width, height).quad;
}

/** Same search, but it also says whether the answer is the page or a fallback. */
export function detectQuadInfo(source, width, height) {
  const W = 320;
  const scale = Math.min(1, W / width);
  const w = Math.max(32, Math.round(width * scale));
  const h = Math.max(32, Math.round(height * scale));
  const small = document.createElement('canvas');
  small.width = w; small.height = h;
  const sctx = small.getContext('2d', { willReadFrequently: true });
  sctx.drawImage(source, 0, 0, w, h);
  const data = sctx.getImageData(0, 0, w, h).data;
  const gray = toGray(data, w, h, 4);
  const mag = edges(gray, w, h);

  let sum = 0;
  for (let i = 0; i < mag.length; i++) sum += mag[i];
  const mean = sum / mag.length;
  let varSum = 0;
  for (let i = 0; i < mag.length; i++) varSum += (mag[i] - mean) ** 2;
  const std = Math.sqrt(varSum / mag.length);
  const threshold = Math.max(mean + 0.8 * std, 24);

  const mask = new Uint8Array(w * h);
  for (let i = 0; i < mag.length; i++) mask[i] = mag[i] > threshold ? 1 : 0;

  const blob = largestQuad(mask, w, h);
  let quad = null;
  if (blob && blob.count > w * h * 0.002 && blob.box[2] - blob.box[0] > w * 0.4) {
    quad = orderQuad(blob.pts).map(([x, y]) => [x / scale, y / scale]);
    if (!quadLooksReal(quad, width, height)) quad = null;
  }
  if (quad) {
    const area = Math.abs(polyArea(quad)) / (width * height);
    return { quad, fallback: false, area };
  }
  const ix = width * 0.06;
  const iy = height * 0.06;
  return {
    quad: [[ix, iy], [width - ix, iy], [width - ix, height - iy], [ix, height - iy]],
    fallback: true,
    area: (width - 2 * ix) * (height - 2 * iy) / (width * height),
  };
}

/* ------------------------------------------------------------------- warp */
function drawTriangle(ctx, img, s, d) {
  const denom = s[0][0] * (s[1][1] - s[2][1]) + s[1][0] * (s[2][1] - s[0][1]) + s[2][0] * (s[0][1] - s[1][1]);
  if (!denom) return;
  const a = (d[0].x * (s[1][1] - s[2][1]) + d[1].x * (s[2][1] - s[0][1]) + d[2].x * (s[0][1] - s[1][1])) / denom;
  const b = (d[0].y * (s[1][1] - s[2][1]) + d[1].y * (s[2][1] - s[0][1]) + d[2].y * (s[0][1] - s[1][1])) / denom;
  const c = (d[0].x * (s[2][0] - s[1][0]) + d[1].x * (s[0][0] - s[2][0]) + d[2].x * (s[1][0] - s[0][0])) / denom;
  const e = (d[0].y * (s[2][0] - s[1][0]) + d[1].y * (s[0][0] - s[2][0]) + d[2].y * (s[1][0] - s[0][0])) / denom;
  const f = d[0].x - a * s[0][0] - c * s[0][1];
  const g = d[0].y - b * s[0][0] - e * s[0][1];
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(d[0].x, d[0].y);
  ctx.lineTo(d[1].x, d[1].y);
  ctx.lineTo(d[2].x, d[2].y);
  ctx.closePath();
  ctx.clip();
  ctx.setTransform(a, b, c, e, f, g);
  ctx.drawImage(img, 0, 0);
  ctx.restore();
}

/** Flatten the quadrilateral to a rectangle (two affine triangles). */
export function warpToRect(source, quad, maxWidth = 2400) {
  const [tl, tr, br, bl] = quad;
  const widthTop = Math.hypot(tr[0] - tl[0], tr[1] - tl[1]);
  const widthBottom = Math.hypot(br[0] - bl[0], br[1] - bl[1]);
  const heightLeft = Math.hypot(bl[0] - tl[0], bl[1] - tl[1]);
  const heightRight = Math.hypot(br[0] - tr[0], br[1] - tr[1]);
  let w = Math.round(Math.max(widthTop, widthBottom));
  let h = Math.round(Math.max(heightLeft, heightRight));
  if (w < 8 || h < 8) return null;
  if (w > maxWidth) { h = Math.round((h * maxWidth) / w); w = maxWidth; }

  const out = document.createElement('canvas');
  out.width = w; out.height = h;
  const ctx = out.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);
  const d = [{ x: 0, y: 0 }, { x: w, y: 0 }, { x: w, y: h }, { x: 0, y: h }];
  drawTriangle(ctx, source, [tl, tr, br], [d[0], d[1], d[2]]);
  drawTriangle(ctx, source, [tl, br, bl], [d[0], d[2], d[3]]);
  return out;
}

/* -------------------------------------------------------------- enhancement */
/** Local-mean threshold: crisp black text on white, tolerant of uneven light. */
function adaptiveThreshold(gray, w, h, block = 21, c = 8) {
  const r = Math.max(3, Math.round(block / 2));
  const integral = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let rowSum = 0;
    for (let x = 0; x < w; x++) {
      rowSum += gray[y * w + x];
      integral[(y + 1) * (w + 1) + (x + 1)] = integral[y * (w + 1) + (x + 1)] + rowSum;
    }
  }
  const out = new Uint8ClampedArray(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - r);
    const y1 = Math.min(h - 1, y + r);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - r);
      const x1 = Math.min(w - 1, x + r);
      const area = (y1 - y0 + 1) * (x1 - x0 + 1);
      const sum = integral[(y1 + 1) * (w + 1) + (x1 + 1)]
        - integral[y0 * (w + 1) + (x1 + 1)]
        - integral[(y1 + 1) * (w + 1) + x0]
        + integral[y0 * (w + 1) + x0];
      const mean = sum / area;
      out[y * w + x] = gray[y * w + x] < mean - c ? 0 : 255;
    }
  }
  return out;
}

function inkRatio(binary) {
  let dark = 0;
  for (let i = 0; i < binary.length; i++) if (binary[i] === 0) dark++;
  return dark / binary.length;
}

/**
 * Clean the page up. 'bw' is the crisp page, 'gray' the gentler one; 'auto'
 * takes 'bw' when the ink coverage looks like text rather than a black frame.
 */
export function enhance(canvas, mode = 'auto') {
  const w = canvas.width;
  const h = canvas.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const img = ctx.getImageData(0, 0, w, h);
  let gray = toGray(img.data, w, h, 4);
  gray = stretch(gray, { lo: 0.02, hi: 0.985 });

  const binary = adaptiveThreshold(gray, w, h, 21, 8);
  const ink = inkRatio(binary);
  const useBw = mode === 'bw' || (mode === 'auto' && ink > 0.004 && ink < 0.35);
  const pixels = useBw ? binary : gray;

  const out = document.createElement('canvas');
  out.width = w; out.height = h;
  const octx = out.getContext('2d');
  const outData = octx.createImageData(w, h);
  for (let i = 0, p = 0; i < pixels.length; i++, p += 4) {
    const v = pixels[i];
    outData.data[p] = v; outData.data[p + 1] = v; outData.data[p + 2] = v; outData.data[p + 3] = 255;
  }
  octx.putImageData(outData, 0, 0);
  return { canvas: out, mode: useBw ? 'bw' : 'gray', ink };
}

/* ---------------------------------------------------------------------- ui */
const CORNER_LABELS = ['فوق يمين', 'فوق شمال', 'تحت شمال', 'تحت يمين'];

export function createScanner({ onPage, onError = () => {}, onClose = () => {} } = {}) {
  let overlay = null;
  let stream = null;
  let track = null;
  let torchOn = false;
  let frame = null; // captured source canvas
  let quad = null; // in frame pixels
  let view = { scale: 1, dx: 0, dy: 0 };
  let mode = 'auto';
  let pages = 0;
  let usedFallback = false;

  const el = (tag, cls, html) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (html !== undefined) n.innerHTML = html;
    return n;
  };

  function build() {
    overlay = el('div', 'scan-overlay');
    overlay.innerHTML = `
      <div class="scan-stage" id="scanStage">
        <video id="scanVideo" playsinline autoplay muted></video>
        <canvas id="scanCanvas" class="hidden"></canvas>
        <div id="scanHandles" class="scan-handles hidden"></div>
      </div>
      <div class="scan-top">
        <button id="scanClose" class="scan-icon" aria-label="إغلاق">✕</button>
        <button id="scanTorch" class="scan-icon hidden" aria-label="الفلاش">⚡</button>
      </div>
      <div class="scan-hint" id="scanHint">صوّر الفاتورة كاملة — الحدود هتتظبط لوحدها</div>
      <div class="scan-bar" id="scanBar">
        <button id="scanShutter" class="scan-shutter" aria-label="تصوير"><span></span></button>
      </div>
      <div class="scan-editbar hidden" id="scanEditBar">
        <div class="scan-modes" id="scanModes">
          <button class="scan-mode active" data-mode="auto">تلقائي</button>
          <button class="scan-mode" data-mode="bw">أبيض وأسود</button>
          <button class="scan-mode" data-mode="gray">رمادي</button>
        </div>
        <div class="scan-edit-actions">
          <button id="scanRedo" class="scan-btn ghost">إعادة التصوير</button>
          <button id="scanEditCorners" class="scan-btn ghost hidden">تعديل الحدود</button>
          <button id="scanUse" class="scan-btn primary">استخدم الصفحة</button>
        </div>
      </div>
      <div class="scan-donebar hidden" id="scanDoneBar">
        <div class="scan-done-text" id="scanDoneText"></div>
        <div class="scan-edit-actions">
          <button id="scanMore" class="scan-btn primary">صفحة تانية</button>
          <button id="scanFinish" class="scan-btn ghost">خلصت</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);

    overlay.querySelector('#scanClose').addEventListener('click', close);
    overlay.querySelector('#scanShutter').addEventListener('click', capture);
    overlay.querySelector('#scanRedo').addEventListener('click', retake);
    overlay.querySelector('#scanUse').addEventListener('click', usePage);
    overlay.querySelector('#scanEditCorners').addEventListener('click', showOriginal);
    overlay.querySelector('#scanMore').addEventListener('click', retake);
    overlay.querySelector('#scanFinish').addEventListener('click', close);
    overlay.querySelector('#scanTorch').addEventListener('click', toggleTorch);
    overlay.querySelector('#scanModes').addEventListener('click', (e) => {
      const b = e.target.closest('.scan-mode');
      if (!b) return;
      mode = b.dataset.mode;
      overlay.querySelectorAll('.scan-mode').forEach((x) => x.classList.toggle('active', x === b));
      showPreview();
    });
  }

  async function open() {
    if (overlay) return;
    build();
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 4096 },
          height: { ideal: 3072 },
        },
        audio: false,
      });
    } catch (err) {
      close();
      onError(err && err.name === 'NotAllowedError' ? 'رفضت إذن الكاميرا' : 'مقدرتش أفتح الكاميرا');
      return;
    }
    const video = overlay.querySelector('#scanVideo');
    video.srcObject = stream;
    await video.play().catch(() => {});
    track = stream.getVideoTracks()[0] || null;
    const caps = track && track.getCapabilities ? track.getCapabilities() : {};
    if (caps && caps.torch) overlay.querySelector('#scanTorch').classList.remove('hidden');
  }

  async function toggleTorch() {
    if (!track) return;
    try {
      torchOn = !torchOn;
      await track.applyConstraints({ advanced: [{ torch: torchOn }] });
      overlay.querySelector('#scanTorch').classList.toggle('on', torchOn);
    } catch { torchOn = false; }
  }

  function capture() {
    const video = overlay.querySelector('#scanVideo');
    if (!video.videoWidth) return;
    const c = document.createElement('canvas');
    c.width = video.videoWidth;
    c.height = video.videoHeight;
    c.getContext('2d').drawImage(video, 0, 0);
    frame = c;
    const det = detectQuadInfo(frame, c.width, c.height);
    quad = det.quad;
    usedFallback = det.fallback;
    overlay.querySelector('#scanBar').classList.add('hidden');
    overlay.querySelector('#scanEditBar').classList.remove('hidden');
    overlay.querySelector('#scanVideo').classList.add('hidden');
    overlay.querySelector('#scanCanvas').classList.remove('hidden');
    // show the page that was chosen, not the raw frame: a wrong crop has to be
    // visible before it is read, not discovered afterwards as an empty invoice
    showPreview();
    const hint = overlay.querySelector('#scanHint');
    hint.classList.remove('hidden');
    hint.textContent = det.fallback
      ? 'مقدرتش أحدد حدود الصفحة — دي الصورة كاملة، اسحب الأطراف لو محتاج'
      : 'الصفحة اتقصت لوحدها — «تعديل الحدود» لو مش مظبوطة';
  }

  function layout() {
    const canvas = overlay.querySelector('#scanCanvas');
    const stage = overlay.querySelector('#scanStage');
    const vw = stage.clientWidth;
    const vh = stage.clientHeight;
    const scale = Math.min(vw / frame.width, vh / frame.height);
    view = { scale, dx: (vw - frame.width * scale) / 2, dy: (vh - frame.height * scale) / 2 };
    canvas.width = Math.round(frame.width * scale);
    canvas.height = Math.round(frame.height * scale);
    canvas.style.width = `${canvas.width}px`;
    canvas.style.height = `${canvas.height}px`;
    canvas.style.left = `${view.dx}px`;
    canvas.style.top = `${view.dy}px`;
  }

  function showOriginal() {
    layout();
    const canvas = overlay.querySelector('#scanCanvas');
    const ctx = canvas.getContext('2d');
    ctx.drawImage(frame, 0, 0, canvas.width, canvas.height);
    overlay.querySelector('#scanEditCorners').classList.add('hidden');
    const handles = overlay.querySelector('#scanHandles');
    handles.classList.remove('hidden');
    handles.innerHTML = '';
    quad.forEach((p, i) => {
      const h = el('div', 'scan-handle');
      h.dataset.i = String(i);
      h.style.left = `${view.dx + p[0] * view.scale}px`;
      h.style.top = `${view.dy + p[1] * view.scale}px`;
      h.setAttribute('aria-label', CORNER_LABELS[i]);
      handles.appendChild(h);
      dragHandle(h, i);
    });
  }

  function dragHandle(node, index) {
    const handles = overlay.querySelector('#scanHandles');
    const move = (e) => {
      const rect = overlay.querySelector('#scanStage').getBoundingClientRect();
      const x = (e.clientX - rect.left - view.dx) / view.scale;
      const y = (e.clientY - rect.top - view.dy) / view.scale;
      quad[index] = [
        Math.max(0, Math.min(frame.width, x)),
        Math.max(0, Math.min(frame.height, y)),
      ];
      node.style.left = `${view.dx + quad[index][0] * view.scale}px`;
      node.style.top = `${view.dy + quad[index][1] * view.scale}px`;
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      handles.classList.add('hidden');
      showPreview();
    };
    node.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      node.setPointerCapture && node.setPointerCapture(e.pointerId);
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    });
  }

  function previewCanvas() {
    const warped = warpToRect(frame, quad, 1100);
    if (!warped) return null;
    return enhance(warped, mode).canvas;
  }

  function showPreview() {
    const result = previewCanvas();
    if (!result) { showOriginal(); return; }
    layout();
    const canvas = overlay.querySelector('#scanCanvas');
    canvas.getContext('2d').drawImage(result, 0, 0, canvas.width, canvas.height);
    overlay.querySelector('#scanHandles').classList.add('hidden');
    overlay.querySelector('#scanEditCorners').classList.remove('hidden');
  }

  function retake() {
    frame = null;
    quad = null;
    overlay.querySelector('#scanCanvas').classList.add('hidden');
    overlay.querySelector('#scanHandles').classList.add('hidden');
    overlay.querySelector('#scanVideo').classList.remove('hidden');
    overlay.querySelector('#scanEditBar').classList.add('hidden');
    overlay.querySelector('#scanDoneBar').classList.add('hidden');
    overlay.querySelector('#scanBar').classList.remove('hidden');
    overlay.querySelector('#scanHint').classList.remove('hidden');
    overlay.querySelector('#scanEditCorners').classList.add('hidden');
  }

  async function usePage() {
    if (!frame || !quad) return;
    const warped = warpToRect(frame, quad, 2400);
    if (!warped) return;
    const result = enhance(warped, mode);
    const blob = await new Promise((resolve) => result.canvas.toBlob(resolve, 'image/jpeg', 0.92));
    if (!blob) return;
    pages++;
    const stamp = new Date();
    const tag = `${stamp.getHours()}${String(stamp.getMinutes()).padStart(2, '0')}${String(stamp.getSeconds()).padStart(2, '0')}`;
    const name = `scan-${tag}-${pages}.jpg`;
    const file = new File([blob], name, { type: 'image/jpeg' });
    // keep the uncorrected frame too: if the crop turns out to be wrong, the
    // reader still gets a chance at the original instead of returning nothing
    let rawFile = null;
    try {
      const rawBlob = await new Promise((resolve) => frame.toBlob(resolve, 'image/jpeg', 0.9));
      if (rawBlob) rawFile = new File([rawBlob], `scan-raw-${tag}-${pages}.jpg`, { type: 'image/jpeg' });
    } catch {}
    onPage(file, { page: pages, mode: result.mode, rawFile, fallback: usedFallback });

    overlay.querySelector('#scanEditBar').classList.add('hidden');
    overlay.querySelector('#scanDoneBar').classList.remove('hidden');
    overlay.querySelector('#scanDoneText').textContent = `تمت الصفحة ${pages} — ${result.mode === 'bw' ? 'أبيض وأسود' : 'رمادي'}${usedFallback ? ' — من غير قص تلقائي' : ''}`;
  }

  function close() {
    if (stream) stream.getTracks().forEach((t) => t.stop());
    stream = null;
    track = null;
    if (overlay) overlay.remove();
    overlay = null;
    frame = null;
    quad = null;
    const done = pages;
    pages = 0;
    onClose(done);
  }

  return { open, close, get pages() { return pages; } };
}
