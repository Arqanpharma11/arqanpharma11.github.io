/**
 * PDF pages as canvases.
 *
 * pdf.js is vendored under vendor/ (no CDN, works offline). Pages are opened
 * lazily: a document is parsed once, then each page is rendered right before
 * the reader takes it and released straight after, so a 20-page invoice never
 * holds more than one page worth of pixels in memory on a phone.
 *
 * A PDF is just more pages of the same invoice, never a replacement for the
 * previous one — and if the document is longer than the cap, the caller is told
 * the real page count so it can say what was skipped instead of pretending the
 * invoice is complete.
 */

export const MAX_PAGES = 20;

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
 * Open a PDF without rendering anything.
 * @returns {Promise<{numPages:number, maxPages:number, renderPage:(n:number)=>Promise<HTMLCanvasElement>, destroy:()=>void}>}
 */
export async function openPdf(file, { scale = 2, maxPages = MAX_PAGES } = {}) {
  const pdfjs = lib();
  if (!pdfjs) throw new Error('pdfjs_missing');
  const data = new Uint8Array(await file.arrayBuffer());
  const doc = await pdfjs.getDocument({ data, isEvalSupported: false, useSystemFonts: true }).promise;

  return {
    numPages: doc.numPages,
    maxPages,
    async renderPage(n) {
      const page = await doc.getPage(n);
      const viewport = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(viewport.width));
      canvas.height = Math.max(1, Math.round(viewport.height));
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport }).promise;
      page.cleanup();
      return canvas;
    },
    destroy() {
      try { doc.destroy(); } catch {}
    },
  };
}

/** Give the pixels back as soon as the page has been read. */
export function releaseCanvas(canvas) {
  if (!canvas) return;
  try {
    canvas.width = 0;
    canvas.height = 0;
  } catch {}
}

/** Convenience: every page at once. Only for small documents and tests. */
export async function pdfToPages(file, { scale = 2, maxPages = MAX_PAGES } = {}) {
  const pdf = await openPdf(file, { scale, maxPages });
  const out = [];
  try {
    const last = Math.min(pdf.numPages, maxPages);
    for (let n = 1; n <= last; n++) {
      out.push({ canvas: await pdf.renderPage(n), page: n, pages: pdf.numPages });
    }
  } finally {
    pdf.destroy();
  }
  return out;
}
