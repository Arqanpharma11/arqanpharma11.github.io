/**
 * Gemini vision provider.
 *
 * The difference from Tesseract is what it returns: not words and boxes but
 * structured lines. That means this provider feeds the review screen directly
 * and the geometry parser is bypassed entirely, which is why every line is
 * validated against a schema before it is allowed through.
 *
 * No key is ever bundled. The key comes from the pharmacist's settings field
 * and lives in localStorage on that device.
 */

/** Tried in order; the first that the API accepts wins. Google retires model
 *  names, and a 404 here must not take the whole reader down. */
export const MODEL_FALLBACKS = ['gemini-3.1-flash-lite', 'gemini-flash-latest', 'gemini-2.5-flash'];
export const DEFAULT_MODEL = MODEL_FALLBACKS[0];
export const ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models';

const PROMPT = `You are reading a photograph of an Arabic pharmaceutical invoice from an Egyptian distributor.
Return every product line you can see, in the order printed.

Rules:
- Read Arabic text as Arabic. Do not translate the Arabic name into the English field.
- name_ar is the product name exactly as printed, including strength and form.
- name_en is the international/English product name if the invoice shows one, otherwise "".
- quantity, unit_price, discount_percent, bonus are numbers. Use 0 for bonus when none.
- discount_percent is a percentage number (10 means 10%). If the invoice prints a discount amount instead, convert it to a percentage of the line value.
- expiry must be MM/YYYY. If the invoice prints a full date, use its month and year.
- code and batch are the printed codes, exactly, without spaces.
- Skip header rows, totals rows and anything that is not a product.
- If a value is not visible, use "" for text and 0 for numbers. Never invent values.`;

export const RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    lines: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name_ar: { type: 'string' },
          name_en: { type: 'string' },
          code: { type: 'string' },
          quantity: { type: 'number' },
          unit: { type: 'string' },
          unit_price: { type: 'number' },
          discount_percent: { type: 'number' },
          bonus: { type: 'number' },
          batch: { type: 'string' },
          expiry: { type: 'string' },
        },
        required: ['name_ar'],
      },
    },
    invoice_total: { type: 'number' },
  },
  required: ['lines'],
};

const num = (v, lo, hi) => {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? '').replace(/[^\d.\-]/g, ''));
  if (!isFinite(n)) return null;
  if (n < lo || n > hi) return null;
  return n;
};

function normaliseExpiry(raw) {
  const s = String(raw ?? '').replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 1632)).trim();
  if (!s) return null;
  const full = s.match(/(\d{1,2})\s*[\/.-]\s*(\d{1,2})\s*[\/.-]\s*(\d{2,4})/);
  if (full) {
    let y = parseInt(full[3], 10);
    if (full[3].length <= 2) y += 2000;
    const m = parseInt(full[2], 10);
    if (m >= 1 && m <= 12 && y >= 1990 && y <= 2100) return `${String(m).padStart(2, '0')}/${y}`;
  }
  const mm = s.match(/(\d{1,2})\s*[\/.-]\s*(\d{2,4})/);
  if (mm) {
    const m = parseInt(mm[1], 10);
    let y = parseInt(mm[2], 10);
    if (mm[2].length <= 2) y += 2000;
    if (m >= 1 && m <= 12 && y >= 1990 && y <= 2100) return `${String(m).padStart(2, '0')}/${y}`;
  }
  return null;
}

/**
 * Validate one line from the model against the schema.
 * A line that does not validate keeps whatever text it had and is flagged for
 * review, so a bad line is never silently accepted and never silently dropped.
 */
export function validateLine(raw) {
  const problems = [];
  const name = String(raw?.name_ar ?? '').trim();
  if (name.length < 2) problems.push('missing_name');

  const qty = num(raw?.quantity, 1, 9999);
  if (qty === null) problems.push('bad_quantity');
  const price = num(raw?.unit_price, 0.01, 1000000);
  if (price === null) problems.push('bad_price');
  const disc = raw?.discount_percent === undefined || raw?.discount_percent === null
    ? 0 : num(raw.discount_percent, 0, 100);
  if (disc === null) problems.push('bad_discount');
  const bonus = raw?.bonus === undefined || raw?.bonus === null ? 0 : num(raw.bonus, 0, 999);
  if (bonus === null) problems.push('bad_bonus');

  const expiry = normaliseExpiry(raw?.expiry);
  if (String(raw?.expiry ?? '').trim() && expiry === null) problems.push('bad_expiry');

  const confidence = problems.length ? 0.4 : 0.95;
  const clean = (v) => String(v ?? '').trim().slice(0, 120);

  return {
    ok: problems.length === 0,
    problems,
    row: {
      name: { value: name, confidence, flags: name.length < 2 ? ['missing'] : [] },
      nameEn: { value: clean(raw?.name_en), confidence, flags: [] },
      code: { value: clean(raw?.code), confidence, flags: [] },
      qty: { value: qty === null ? '' : String(qty), confidence, flags: qty === null ? ['unparsed_number'] : [] },
      unit: { value: clean(raw?.unit), confidence, flags: [] },
      price: { value: price === null ? '' : String(price), confidence, flags: price === null ? ['unparsed_number'] : [] },
      discount: { value: disc === null ? '' : String(disc), confidence, flags: disc === null ? ['out_of_range'] : [] },
      bonus: { value: bonus === null ? '' : String(bonus), confidence, flags: bonus === null ? ['out_of_range'] : [] },
      batch: { value: clean(raw?.batch), confidence, flags: [] },
      expiry: { value: expiry || clean(raw?.expiry), confidence: expiry ? 0.95 : 0.4, flags: expiry ? [] : ['unparsed_expiry'] },
    },
  };
}

/** Pull the JSON object out of a model response, tolerating stray prose. */
export function parseModelJson(text) {
  if (!text) return null;
  const trimmed = String(text).trim();
  try { return JSON.parse(trimmed); } catch {}
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(trimmed.slice(start, end + 1)); } catch {}
  }
  return null;
}

/** Downscale and re-encode so the upload stays small and the call stays fast. */
async function toInlineImage(file, maxWidth = 1600) {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, maxWidth / bmp.width);
  const w = Math.round(bmp.width * scale);
  const h = Math.round(bmp.height * scale);
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
  const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
  return { mime: 'image/jpeg', data: dataUrl.split(',')[1], width: w, height: h };
}

/**
 * Read one page with Gemini.
 * @returns {Promise<{rows:Array, invoiceTotal:number|null, meta:object}>}
 */
export async function extractWithGemini({ file, apiKey, model = DEFAULT_MODEL, fetchImpl = fetch }) {
  if (!apiKey) throw new Error('missing_key');
  const img = await toInlineImage(file);
  const body = {
    contents: [{
      parts: [
        { text: PROMPT },
        { inline_data: { mime_type: img.mime, data: img.data } },
      ],
    }],
    generationConfig: {
      temperature: 0,
      responseMimeType: 'application/json',
      responseSchema: RESPONSE_SCHEMA,
    },
  };

  const models = model === DEFAULT_MODEL ? MODEL_FALLBACKS : [model];
  let res = null;
  let usedModel = model;
  for (const m of models) {
    usedModel = m;
    res = await fetchImpl(`${ENDPOINT}/${m}:generateContent?key=${encodeURIComponent(apiKey)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    // only a missing model is worth retrying; a bad key or quota is not
    if (res.status !== 404) break;
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const err = new Error(`gemini_http_${res.status}`);
    err.status = res.status;
    err.detail = text.slice(0, 300);
    throw err;
  }

  const json = await res.json();
  const text = json?.candidates?.[0]?.content?.parts?.map((p) => p.text).join('') || '';
  const parsed = parseModelJson(text);
  if (!parsed || !Array.isArray(parsed.lines)) {
    const err = new Error('gemini_bad_json');
    err.detail = String(text).slice(0, 300);
    throw err;
  }

  const rows = [];
  let invalid = 0;
  for (const raw of parsed.lines) {
    const v = validateLine(raw);
    if (!v.ok) invalid++;
    rows.push(v.row);
  }
  return {
    rows,
    invoiceTotal: num(parsed.invoice_total, 0, 1e9),
    meta: { provider: 'gemini', model: usedModel, lines: parsed.lines.length, invalid, image: `${img.width}x${img.height}` },
  };
}
