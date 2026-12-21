/**
 * Column roles for columns whose header label could not be read.
 *
 * The header is the primary source of truth, but OCR regularly loses a label
 * ("الخصم" often comes out as nothing at all). When that happens the column
 * still exists on the page, so it is found from the data and its role is
 * inferred from what its cells look like.
 */
import { normalizeForMatch, parseExpiry, repairNumberToken } from '../normalize.js';
import { UNIT_FORMS } from '../lexicon.js';

const hasArabic = (s) => /[\u0600-\u06FF]/.test(s);
const num = (t) => repairNumberToken(t).value;

/**
 * Cluster the x centres of non-Arabic cells into candidate columns.
 * Numeric columns are printed centred, so their cells form tight clusters even
 * when the label above them is missing.
 */
export function clusterNumericCells(words, { gapFactor = 1.6 } = {}) {
  const cells = words.filter((w) => !hasArabic(w.text) && /\d/.test(w.text));
  if (!cells.length) return [];
  const widths = cells.map((w) => w.bbox[2] - w.bbox[0]).sort((a, b) => a - b);
  const medW = widths[Math.floor(widths.length / 2)] || 40;
  const gap = Math.max(24, medW * gapFactor);
  const sorted = [...cells].sort((a, b) => (a.bbox[0] + a.bbox[2]) / 2 - (b.bbox[0] + b.bbox[2]) / 2);
  const clusters = [];
  let cur = [sorted[0]];
  const centre = (w) => (w.bbox[0] + w.bbox[2]) / 2;
  for (let i = 1; i < sorted.length; i++) {
    if (centre(sorted[i]) - centre(sorted[i - 1]) <= gap) cur.push(sorted[i]);
    else { clusters.push(cur); cur = [sorted[i]]; }
  }
  clusters.push(cur);
  return clusters
    .filter((c) => c.length >= 3)
    .map((c) => {
      const centres = c.map(centre).sort((a, b) => a - b);
      const med = centres[Math.floor(centres.length / 2)];
      return {
        center: med,
        x0: Math.min(...c.map((w) => w.bbox[0])),
        x1: Math.max(...c.map((w) => w.bbox[2])),
        words: c,
        tokens: c.map((w) => w.text),
      };
    });
}

const ratio = (tokens, fn) => (tokens.length ? tokens.filter(fn).length / tokens.length : 0);

/**
 * Score each candidate role for one column of cells.
 * Returns [{role, score, why}] sorted best first.
 */
export function scoreRoles(tokens, { rowCount = 0, priceMean = null, catalogCodes = null, order = null } = {}) {
  const toks = tokens.map((t) => String(t).trim()).filter(Boolean);
  if (!toks.length) return [];
  const nums = toks.map(num);
  const numeric = nums.filter((v) => v !== null);
  const numericRatio = numeric.length / toks.length;
  const values = numeric.map(Number);
  const mean = values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
  const zeroRatio = values.length ? values.filter((v) => v === 0).length / values.length : 0;
  const decimalRatio = ratio(numeric, (v) => String(v).includes('.'));
  const intRatio = ratio(numeric, (v) => !String(v).includes('.'));
  const dateRatio = ratio(toks, (t) => parseExpiry(t) !== null);
  const batchPrefix = ratio(toks, (t) => /^(lot|b|l)\s*-?\s*\d{3,6}$/i.test(t.replace(/\s/g, '')));
  const alnum = ratio(toks, (t) => /[A-Za-z]/.test(t) && /\d/.test(t));
  const arabic = ratio(toks, (t) => hasArabic(t));
  const avgLen = toks.reduce((s, t) => s + t.length, 0) / toks.length;
  const distinct = new Set(toks.map(normalizeForMatch)).size / toks.length;
  const inDiscountSet = ratio(numeric, (v) => Number(v) <= 100 && [0, 5, 10, 15, 20, 25, 30, 50].includes(Number(v)));
  const unitHits = ratio(toks, (t) => UNIT_FORMS.some((f) => normalizeForMatch(t).includes(normalizeForMatch(f))));
  const sequential = order && order.length === toks.length && order.every((v, i) => Number(v) === i + 1);
  const codeHits = catalogCodes ? ratio(toks, (t) => catalogCodes.has(t.toUpperCase().replace(/\s/g, ''))) : 0;

  const s = [];
  const add = (role, score, why) => { if (score > 0.02) s.push({ role, score: Math.min(1, score), why }); };

  add('expiry', dateRatio, `date-like ${(dateRatio * 100).toFixed(0)}%`);
  add('batch', batchPrefix * 0.95 + alnum * 0.25 + (avgLen >= 4 && avgLen <= 8 ? 0.1 : 0),
    `batch-prefix ${(batchPrefix * 100).toFixed(0)}%, alnum ${(alnum * 100).toFixed(0)}%`);
  add('code', codeHits * 0.9 + (alnum > 0.6 && arabic < 0.2 ? 0.45 : 0) + distinct * 0.15,
    `catalog hits ${(codeHits * 100).toFixed(0)}%, alnum ${(alnum * 100).toFixed(0)}%`);
  add('idx', sequential ? 0.9 : 0, 'sequential 1..n');
  add('discount', intRatio * inDiscountSet * 0.9, `integer ${(intRatio * 100).toFixed(0)}% in discount set`);
  add('bonus', intRatio * 0.5 + zeroRatio * 0.45, `zero-rate ${(zeroRatio * 100).toFixed(0)}%`);
  add('qty', intRatio * 0.75 + (mean >= 1 && mean <= 200 ? 0.2 : 0), `integers mean ${mean.toFixed(1)}`);
  add('price', decimalRatio * 0.8 + (mean > 0.5 && mean < 100000 ? 0.15 : 0), `decimals ${(decimalRatio * 100).toFixed(0)}%`);
  if (priceMean && mean > priceMean * 1.5) add('total', decimalRatio * 0.6 + 0.3, 'decimals above price mean');
  add('name', arabic * 0.7 + (avgLen > 8 ? 0.25 : 0), `arabic ${(arabic * 100).toFixed(0)}%, len ${avgLen.toFixed(0)}`);
  add('unit', unitHits * 0.8 + (arabic > 0.8 ? 0.15 : 0), `unit words ${(unitHits * 100).toFixed(0)}%`);
  return s.sort((a, b) => b.score - a.score);
}

/**
 * Attach roles to orphan columns and return the complete, ordered column model.
 * Header-derived columns keep their role; orphan clusters take the best unused
 * role that is not already in the header.
 */
export function completeColumns(headerCols, orphanClusters, pageWidth, { catalogCodes = null } = {}) {
  const taken = new Set(headerCols.map((c) => c.role));
  const priceCol = headerCols.find((c) => c.role === 'price');
  // the header carries no cells, so take the mean from the data cluster that
  // sits closest to the price label
  let priceMean = null;
  if (priceCol && orphanClusters.length) {
    let best = null, bd = Infinity;
    for (const cl of orphanClusters) {
      const d = Math.abs(cl.center - priceCol.center);
      if (d < bd) { bd = d; best = cl; }
    }
    if (best) {
      const vals = best.tokens.map(num).filter(Boolean).map(Number);
      if (vals.length) priceMean = vals.reduce((a, b) => a + b, 0) / vals.length;
    }
  }

  const additions = [];
  for (const cl of orphanClusters) {
    if (headerCols.some((c) => Math.abs(c.center - cl.center) < (cl.x1 - cl.x0) * 0.8)) continue;
    // dosage numbers inside a product name ("نوفاكسيم 500 مجم") cluster tightly
    // and look exactly like a numeric column; they are not one
    // Dosage numbers inside a product name ("نوفاكسيم 500 مجم") cluster tightly
    // and look like a numeric column. Only short pure integers inside a text
    // column are treated that way: a real batch column carries codes like
    // B07511014 or 50143, which must not be discarded.
    const textCol = headerCols.find((c) => (c.role === 'name' || c.role === 'unit') &&
      cl.center > c.x0 && cl.center < c.x1);
    if (textCol && cl.tokens.length && cl.tokens.every((t) => /^\d{1,4}$/.test(String(t).trim()))) continue;
    const scores = scoreRoles(cl.tokens, { priceMean, catalogCodes, rowCount: cl.tokens.length });
    const pick = scores.find((s) => !taken.has(s.role));
    if (!pick) continue;
    taken.add(pick.role);
    additions.push({
      role: pick.role, label: '(inferred)', labelScore: pick.score,
      center: cl.center, source: 'inferred', why: pick.why, tokens: cl.tokens,
    });
  }
  const all = [...headerCols, ...additions].sort((a, b) => a.center - b.center);
  return all.map((c, i) => {
    const prev = all[i - 1], next = all[i + 1];
    return {
      ...c,
      x0: prev ? (prev.center + c.center) / 2 : 0,
      x1: next ? (c.center + next.center) / 2 : pageWidth,
    };
  });
}

/**
 * Find the product-name column by what is in it, and fit it to the text.
 *
 * Two things go wrong on a clean page. The header pass can miss the name label
 * ("المنتج" reads as "en") and invent a column that is not a field at all
 * ("et" reads as "Net"), so nothing holds the product names. And the column it
 * does produce is sized from a numeric cluster inside the names, so its edges
 * cut words off the product names themselves.
 *
 * Product names have a signature no other column has: they are words made of
 * letters. Codes and batches carry digits (TOB03, B17984), numbers are digits,
 * and a unit is a single short word. So count letter-words per column, let the
 * richest column be the name, and then fit it to the whole run of letter-words
 * it belongs to, stopping at any column that already holds a real field.
 */
function letterWords(words) {
  let n = 0;
  for (const w of words) {
    const t = (w.text || '').trim();
    if (!t) continue;
    const ar = (t.match(/[\u0600-\u06FF]/g) || []).length;
    const la = (t.match(/[A-Za-z]/g) || []).length;
    const di = (t.match(/\d/g) || []).length;
    if (ar >= 3) n++;
    else if (la >= 4 && di === 0) n++;
  }
  return n;
}

const wordsIn = (col, bodyWords) => bodyWords.filter((w) => {
  const cx = (w.bbox[0] + w.bbox[2]) / 2;
  return cx >= col.x0 && cx < col.x1;
});

const numericShare = (ws) => {
  if (!ws.length) return 1;
  return ws.filter((w) => /^[\d.,%/-]+$/.test((w.text || '').trim())).length / ws.length;
};

/** Roles that own a column in their own right, so the name may not swallow them. */
const FIELD_ROLES = new Set(['code', 'qty', 'price', 'discount', 'bonus', 'batch', 'expiry', 'unit', 'total', 'idx']);

export function reconcileNameColumn(columns, bodyWords) {
  if (!columns.length || !bodyWords.length) return columns;
  const out = columns.map((c) => ({ ...c }));
  const stats = out.map((c) => {
    const ws = wordsIn(c, bodyWords);
    return { col: c, letters: letterWords(ws), numeric: numericShare(ws), ws };
  });
  const best = stats.reduce((a, b) => (b.letters > a.letters ? b : a));

  let nameCol = out.find((c) => c.role === 'name');
  const nameStat = nameCol ? stats.find((st) => st.col === nameCol) : null;

  if (best.letters >= 3 && (!nameStat || nameStat.letters < best.letters * 0.6)) {
    if (nameCol) {
      const looksCode = nameStat.ws.length &&
        nameStat.ws.filter((w) => /^[A-Za-z0-9\-/.]{2,14}$/.test((w.text || '').trim())).length / nameStat.ws.length > 0.6;
      nameCol.role = looksCode && !out.some((c) => c.role === 'code') ? 'code' : 'ignored';
      nameCol.why = 'demoted: cells are not letters';
      nameCol = null;
    }
    if (best.numeric <= 0.5) {
      best.col.role = 'name';
      best.col.why = 'promoted: cells are letter-words';
      nameCol = best.col;
    }
  }
  if (!nameCol) return out;

  // Fit the column to the run of letter-words it sits in: a name that wraps, or
  // a wide word at the edge of the column, otherwise falls outside the cut.
  const heights = bodyWords.map((w) => w.bbox[3] - w.bbox[1]).sort((a, b) => a - b);
  const medH = heights.length ? heights[Math.floor(heights.length / 2)] : 20;
  const letters = bodyWords
    .filter((w) => letterWords([w]) > 0)
    .map((w) => ({ w, cx: (w.bbox[0] + w.bbox[2]) / 2 }))
    .sort((a, b) => a.cx - b.cx);

  const mid = (nameCol.x0 + nameCol.x1) / 2;
  let lo = nameCol.x0, hi = nameCol.x1;
  const seed = letters.filter((x) => x.cx >= nameCol.x0 - medH && x.cx <= nameCol.x1 + medH);
  if (seed.length) {
    lo = Math.min(...seed.map((x) => x.w.bbox[0]));
    hi = Math.max(...seed.map((x) => x.w.bbox[2]));
  }
  const maxGap = medH * 1.8;
  for (let pass = 0; pass < 6; pass++) {
    const before = letters.filter((x) => x.w.bbox[2] <= lo).pop();
    const after = letters.find((x) => x.w.bbox[0] >= hi);
    let grew = false;
    if (before && lo - before.w.bbox[2] <= maxGap) { lo = before.w.bbox[0]; grew = true; }
    if (after && after.w.bbox[0] - hi <= maxGap) { hi = after.w.bbox[2]; grew = true; }
    if (!grew) break;
  }
  // a column that already owns a field is a wall, not part of the name
  for (const c of out) {
    if (c === nameCol || !FIELD_ROLES.has(c.role)) continue;
    if (c.center <= mid) lo = Math.max(lo, c.center);
    else hi = Math.min(hi, c.center);
  }
  if (hi > lo) { nameCol.x0 = lo; nameCol.x1 = hi; }

  // a column whose centre sits inside the name text is a phantom built from
  // numbers pulled out of the names ("500" in "نوفاكسيم 500 مجم")
  const kept = out.filter((c) => c === nameCol || !(c.center > nameCol.x0 && c.center < nameCol.x1));
  // and a neighbour may not overlap the name: two columns sharing an edge would
  // each claim the same words, and the reader would lose one of the fields
  const idx = kept.indexOf(nameCol);
  if (idx > 0 && kept[idx - 1].x1 > nameCol.x0) {
    const cut = (kept[idx - 1].x1 + nameCol.x0) / 2;
    kept[idx - 1].x1 = cut;
    nameCol.x0 = cut;
  }
  if (idx >= 0 && idx + 1 < kept.length && kept[idx + 1].x0 < nameCol.x1) {
    const cut = (kept[idx + 1].x0 + nameCol.x1) / 2;
    nameCol.x1 = cut;
    kept[idx + 1].x0 = cut;
  }
  return kept;
}
