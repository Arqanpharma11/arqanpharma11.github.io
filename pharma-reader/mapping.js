/**
 * Item mapping — the distributor's code on the paper, the pharmacy system's
 * code on the shelf.
 *
 * Stored in IndexedDB (not localStorage: a real pharmacy has thousands of items
 * and this has to survive, be indexed and be exportable). A record is keyed by
 * the distributor code when the row has one, otherwise by the normalised Arabic
 * name, and every record carries both so a name-only row still resolves.
 *
 * Resolution is exact code, then exact normalised name, then a fuzzy candidate
 * that is only ever a suggestion the pharmacist confirms.
 */

const DB_NAME = 'pr.map.v1';
const DB_STORE = 'items';
const DB_INDEX_CODE = 'code';
const DB_INDEX_NORM = 'norm';

/** Strip what makes two Arabic names look different to a computer. */
export function normalizeName(input) {
  return String(input || '')
    .replace(/[\u064B-\u0652\u0670\u0640]/g, '') // tashkeel + tatweel
    .replace(/[\u0623\u0625\u0622\u0671]/g, '\u0627') // alef forms -> alef
    .replace(/\u0649/g, '\u064A') // alef maqsura -> ya
    .replace(/\u0626/g, '\u064A') // ya hamza -> ya
    .replace(/\u0624/g, '\u0648') // waw hamza -> waw
    .replace(/\u0629/g, '\u0647') // ta marbuta -> ha
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660)) // ٠-٩
    .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06F0)) // ۰-۹
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

const normCode = (code) => String(code || '').replace(/\s+/g, '').trim();

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') { reject(new Error('no_idb')); return; }
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(DB_STORE)) {
        const store = db.createObjectStore(DB_STORE, { keyPath: 'key' });
        store.createIndex(DB_INDEX_CODE, 'code', { unique: false });
        store.createIndex(DB_INDEX_NORM, 'norm', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('idb'));
  });
  return dbPromise;
}

function done(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/** Learn one item: the distributor code and/or name -> the system code. */
export async function putMapping({ code, name, systemCode, systemName = '', source = 'manual' }) {
  const c = normCode(code);
  const n = normalizeName(name);
  if (!c && !n) return null;
  if (!String(systemCode || '').trim()) return null;
  const db = await openDb();
  const tx = db.transaction(DB_STORE, 'readwrite');
  const store = tx.objectStore(DB_STORE);
  const key = c ? `c:${c}` : `n:${n}`;
  const existing = await new Promise((resolve) => {
    const r = store.get(key);
    r.onsuccess = () => resolve(r.result || null);
    r.onerror = () => resolve(null);
  });
  const record = {
    key,
    code: c,
    norm: n,
    name: String(name || '').trim(),
    systemCode: String(systemCode).trim(),
    systemName: String(systemName || '').trim(),
    source,
    updatedAt: Date.now(),
    hits: existing ? (existing.hits || 0) : 0,
  };
  store.put(record);
  await done(tx);
  return record;
}

export async function count() {
  try {
    const db = await openDb();
    const tx = db.transaction(DB_STORE, 'readonly');
    return await new Promise((resolve) => {
      const r = tx.objectStore(DB_STORE).count();
      r.onsuccess = () => resolve(r.result || 0);
      r.onerror = () => resolve(0);
    });
  } catch {
    return 0;
  }
}

export async function loadAll() {
  try {
    const db = await openDb();
    const tx = db.transaction(DB_STORE, 'readonly');
    const items = await new Promise((resolve) => {
      const r = tx.objectStore(DB_STORE).getAll();
      r.onsuccess = () => resolve(r.result || []);
      r.onerror = () => resolve([]);
    });
    const byCode = new Map();
    const byNorm = new Map();
    for (const it of items) {
      if (it.code) byCode.set(it.code, it);
      if (it.norm) byNorm.set(it.norm, it);
    }
    return { items, byCode, byNorm };
  } catch {
    return { items: [], byCode: new Map(), byNorm: new Map() };
  }
}

export async function clearAll() {
  try {
    const db = await openDb();
    const tx = db.transaction(DB_STORE, 'readwrite');
    tx.objectStore(DB_STORE).clear();
    await done(tx);
  } catch {}
}

/* ------------------------------------------------------------------ matching */
const tokens = (s) => s.split(' ').filter((t) => t.length > 1 || /^\d+$/.test(t));

function dice(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return a === b ? 1 : 0;
  const grams = new Map();
  for (let i = 0; i < a.length - 1; i++) {
    const g = a.slice(i, i + 2);
    grams.set(g, (grams.get(g) || 0) + 1);
  }
  let hits = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const g = b.slice(i, i + 2);
    const n = grams.get(g);
    if (n) { hits++; grams.set(g, n - 1); }
  }
  return (2 * hits) / (a.length - 1 + b.length - 1);
}

export function similarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const ta = tokens(a);
  const tb = tokens(b);
  let shared = 0;
  const pool = new Map();
  for (const t of tb) pool.set(t, (pool.get(t) || 0) + 1);
  for (const t of ta) {
    const n = pool.get(t);
    if (n) { shared++; pool.set(t, n - 1); }
  }
  const jaccard = shared / Math.max(1, ta.length + tb.length - shared);
  return 0.65 * jaccard + 0.35 * dice(a, b);
}

/**
 * Best candidate above the threshold. A suggestion is never applied on its own:
 * the caller shows it and the pharmacist decides.
 */
export function suggest(norm, items, threshold = 0.72) {
  if (!norm || !items || !items.length) return null;
  let best = null;
  let bestScore = 0;
  for (const it of items) {
    if (!it.norm) continue;
    // cheap reject before the expensive comparison
    if (Math.abs(it.norm.length - norm.length) > Math.max(6, norm.length * 0.5)) continue;
    const score = similarity(norm, it.norm);
    if (score > bestScore) { bestScore = score; best = it; }
  }
  return best && bestScore >= threshold ? { item: best, score: bestScore } : null;
}

/* -------------------------------------------------------------------- import */
/** Guess the delimiter from the first line. */
export function detectDelimiter(text) {
  const line = String(text || '').split(/\r?\n/).find((l) => l.trim()) || '';
  const counts = { ',': 0, ';': 0, '\t': 0 };
  let quoted = false;
  for (const ch of line) {
    if (ch === '"') quoted = !quoted;
    if (!quoted && ch in counts) counts[ch]++;
  }
  const best = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  return best[1] > 0 ? best[0] : ',';
}

/** Minimal CSV parser: quotes, escaped quotes, CRLF, any delimiter. */
export function parseCsv(text, delimiter) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  const s = String(text || '').replace(/^\uFEFF/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"') {
        if (s[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"') { quoted = true; continue; }
    if (ch === delimiter) { row.push(cell); cell = ''; continue; }
    if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; continue; }
    if (ch === '\r') continue;
    cell += ch;
  }
  if (cell.length || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => String(c).trim() !== ''));
}

/** Which column is the name and which is the code? Any order, guessed. */
export function guessColumns(rows) {
  const sample = rows.slice(0, Math.min(rows.length, 12));
  const width = Math.max(...sample.map((r) => r.length));
  let nameIdx = 0;
  let codeIdx = 1;
  let bestName = -1;
  let bestCode = -1;
  for (let c = 0; c < width; c++) {
    let arabic = 0;
    let numeric = 0;
    for (const r of sample) {
      const v = String(r[c] || '').trim();
      if (!v) continue;
      if (/[\u0600-\u06FF]/.test(v)) arabic++;
      if (/^[A-Za-z0-9._-]+$/.test(v) && /\d/.test(v)) numeric++;
    }
    if (arabic > bestName) { bestName = arabic; nameIdx = c; }
    if (numeric > bestCode) { bestCode = numeric; codeIdx = c; }
  }
  if (codeIdx === nameIdx) codeIdx = nameIdx === 0 ? 1 : 0;
  return { nameIdx, codeIdx };
}

/**
 * Look at a file before committing it.
 *
 * A pharmacy's export is rarely clean: blank lines, a footer total, rows with a
 * name and no code, the same item twice. Importing that blind pollutes the
 * mapping with items that can never resolve, so the file is parsed, judged and
 * shown first — the pharmacist sees the first ten rows and what would be
 * skipped, and only then decides.
 */
export function analyzeRows(rows, { nameIdx, codeIdx, hasHeader = true } = {}) {
  const body = hasHeader ? rows.slice(1) : rows;
  const items = [];
  const skipped = [];
  const seenCodes = new Set();
  const status = new Map(); // line -> reason it will be skipped

  body.forEach((r, i) => {
    const name = String(r[nameIdx] || '').trim();
    const code = String(r[codeIdx] || '').trim();
    const line = i + (hasHeader ? 2 : 1);
    if (!name && !code) { skipped.push({ line, name, code, reason: 'سطر فاضي' }); status.set(line, 'سطر فاضي'); return; }
    if (!code) { skipped.push({ line, name, code, reason: 'من غير كود' }); status.set(line, 'من غير كود'); return; }
    if (seenCodes.has(code)) { skipped.push({ line, name, code, reason: 'كود مكرر' }); status.set(line, 'كود مكرر'); return; }
    seenCodes.add(code);
    items.push({ name, code, norm: normalizeName(name), line, noName: !name });
  });

  const reasons = {};
  for (const s of skipped) reasons[s.reason] = (reasons[s.reason] || 0) + 1;

  return {
    items,
    skipped,
    reasons,
    total: body.length,
    // the preview has to agree with what will actually happen
    preview: body.slice(0, 10).map((r, i) => {
      const line = i + (hasHeader ? 2 : 1);
      const name = String(r[nameIdx] || '').trim();
      const code = String(r[codeIdx] || '').trim();
      const reason = status.get(line) || '';
      return { line, name, code, bad: !!reason, reason };
    }),
  };
}

/** Commit what was previewed, in chunks, so the page keeps breathing. */
export async function commitItems(items, { onProgress = () => {} } = {}) {
  const chunk = 400;
  let imported = 0;
  const db = await openDb();
  for (let start = 0; start < items.length; start += chunk) {
    const slice = items.slice(start, start + chunk);
    const tx = db.transaction(DB_STORE, 'readwrite');
    const store = tx.objectStore(DB_STORE);
    for (const it of slice) {
      store.put({
        key: `c:${it.code}`,
        code: it.code,
        norm: it.norm,
        name: it.name,
        systemCode: it.code,
        systemName: it.name,
        source: 'import',
        updatedAt: Date.now(),
        hits: 0,
      });
      imported++;
    }
    await done(tx);
    onProgress({ imported, total: items.length });
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return { imported };
}

/** Kept for callers that want the whole thing in one call. */
export async function importRows(rows, opts = {}) {
  const analysis = analyzeRows(rows, opts);
  const res = await commitItems(analysis.items, opts);
  return { imported: res.imported, skipped: analysis.skipped.length, total: analysis.total };
}

/* ------------------------------------------------------------- backup / move */
export async function exportMapping() {
  const { items } = await loadAll();
  return {
    app: 'pharma-reader',
    kind: 'item-mapping',
    version: 1,
    exportedAt: new Date().toISOString(),
    count: items.length,
    items: items.map((it) => ({
      code: it.code || '',
      name: it.name || '',
      systemCode: it.systemCode || '',
      systemName: it.systemName || '',
      source: it.source || 'manual',
      updatedAt: it.updatedAt || null,
    })),
  };
}

export async function importMapping(data) {
  const list = Array.isArray(data) ? data : (data && data.items) || [];
  const db = await openDb();
  let n = 0;
  const chunk = 400;
  for (let start = 0; start < list.length; start += chunk) {
    const tx = db.transaction(DB_STORE, 'readwrite');
    const store = tx.objectStore(DB_STORE);
    for (const it of list.slice(start, start + chunk)) {
      const code = normCode(it.code);
      const nrm = normalizeName(it.name);
      if (!code && !nrm) continue;
      store.put({
        key: code ? `c:${code}` : `n:${nrm}`,
        code,
        norm: nrm,
        name: String(it.name || '').trim(),
        systemCode: String(it.systemCode || '').trim(),
        systemName: String(it.systemName || '').trim(),
        source: it.source || 'import',
        updatedAt: it.updatedAt || Date.now(),
        hits: it.hits || 0,
      });
      n++;
    }
    await done(tx);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return n;
}
