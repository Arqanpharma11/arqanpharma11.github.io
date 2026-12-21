/**
 * Tesseract.js provider. Works unchanged in the browser and in Node: pass in a
 * Tesseract.js worker, get back the engine's OCR document.
 *
 * Browser:
 *   const worker = await Tesseract.createWorker('ara+eng', 1, { langPath: '/tessdata' });
 *   await worker.setParameters({ tessedit_pageseg_mode: '3' });
 *   const provider = makeTesseractProvider(worker);
 *
 * Node: see scripts/ocr_batch.mjs for the same call against tesseract.js v5.
 */
export function makeTesseractProvider(worker, meta = {}) {
  return {
    id: 'tesseract.js',
    name: 'Tesseract.js',
    version: meta.version || null,
    /**
     * @param {string|Blob|ImageData} image
     * @returns {Promise<{words:Array,width:number,height:number,engine:object}>}
     */
    async recognize(image) {
      const { data } = await worker.recognize(image, {}, { blocks: true });
      const words = [];
      for (const b of data.blocks || [])
        for (const p of b.paragraphs || [])
          for (const l of p.lines || [])
            for (const w of l.words || []) {
              const t = (w.text || '').trim();
              if (!t) continue;
              words.push({ text: t, conf: w.confidence, bbox: [w.bbox.x0, w.bbox.y0, w.bbox.x1, w.bbox.y1] });
            }
      return { words, width: data.width || null, height: data.height || null, engine: { id: this.id, version: this.version } };
    },
  };
}

/**
 * A provider that replays a stored OCR document. Useful for tests, for the
 * accuracy harness, and for reprocessing without paying for OCR again.
 */
export function makeReplayProvider(doc) {
  return {
    id: 'replay',
    name: 'stored OCR document',
    version: doc.engine ? doc.engine.version : null,
    async recognize() { return doc; },
  };
}
