/**
 * PDF pages as canvases.
 *
 * pdf.js is vendored under vendor/ (no CDN, works offline). Each page is
 * rendered at 2x so the reader sees roughly what a 300 dpi scan would give it,
 * and every page is returned as its own canvas — a PDF is just more pages of
 * the same invoice, never a replacement for the previous one.
 */

const MAX_PAGES = 20;

let configured = false;

function lib() {
  const l = typeof window !== 'undefined' ? window.pdfjsLib : null;
  if (!l) return null;
  if (!configured) {
    try {
      l.GlobalWorkerOptions.workerSrc = new URL('vendor/pdf.worker.min.js', import.meta.url).href;
    } catch {}
    configured = true;
  }
  return l;
}

export const pdfSupported = () => !!lib();

/**
 * @param {File|Blob} file
 * @returns {Promise<{canvas:HTMLCanvasElement,page:number,pages:number}[]>}
 */
export async function pdfToPages(file, { scale = 2, maxPages = MAX_PAGES } = {}) {
  const pdfjs = lib();
  if (!pdfjs) throw new Error('pdfjs_missing');
  const data = new Uint8Array(await file.arrayBuffer());
  const doc = await pdfjs.getDocument({ data, isEvalSupported: false, useSystemFonts: true }).promise;
  const total = doc.numPages;
  const last = Math.min(total, maxPages);
  const out = [];
  for (let n = 1; n <= last; n++) {
    const page = await doc.getPage(n);
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(viewport.width));
    canvas.height = Math.max(1, Math.round(viewport.height));
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport }).promise;
    out.push({ canvas, page: n, pages: total });
    page.cleanup();
  }
  try { doc.destroy(); } catch {}
  return out;
}
