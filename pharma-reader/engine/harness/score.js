/**
 * Accuracy scoring. This is the number we report, so it is deliberately
 * unforgiving:
 *   - the denominator is the number of TRUE rows, so a missed row counts as
 *     wrong for every one of its fields;
 *   - a field left empty is wrong, not "not attempted";
 *   - text must match after normalisation, numbers must match numerically.
 * A separate, clearly-labelled "close" metric reports near misses, but it is
 * never the headline number.
 */
import { normalizeForMatch, numberEquals, parseExpiry } from '../normalize.js';
import { similarity } from '../bidi.js';

export const SCORED_FIELDS = ['name', 'code', 'qty', 'price', 'discount', 'bonus', 'batch', 'expiry', 'unit'];

const normText = (s) => (s === null || s === undefined ? '' : normalizeForMatch(String(s)));
const normCode = (s) => (s === null || s === undefined ? '' : String(s).toUpperCase().replace(/[\s\-_.]/g, ''));

export function fieldMatches(field, truth, pred) {
  if (pred === null || pred === undefined || pred === '') return { ok: false, close: false };
  switch (field) {
    case 'name': {
      const a = normText(truth), b = normText(pred);
      return { ok: a === b, close: similarity(a, b) >= 0.9 };
    }
    case 'code':
    case 'batch': {
      const a = normCode(truth), b = normCode(pred);
      return { ok: a === b && a !== '', close: similarity(a, b) >= 0.9 };
    }
    case 'expiry': {
      const t = parseExpiry(truth);
      const p = /^\d{4}-\d{2}$/.test(String(pred)) ? { iso: String(pred) } : parseExpiry(pred);
      if (!t || !p) return { ok: false, close: false };
      return { ok: t.iso === p.iso, close: t.iso === p.iso };
    }
    case 'unit': {
      const a = normText(truth), b = normText(pred);
      return { ok: a === b && a !== '', close: similarity(a, b) >= 0.85 };
    }
    default: {
      const a = Number(truth), b = Number(pred);
      if (!isFinite(a) || !isFinite(b)) return { ok: false, close: false };
      return { ok: numberEquals(a, b), close: numberEquals(a, b) };
    }
  }
}

/** Pair truth rows with predicted rows. Code first, then name, then position. */
export function alignRows(truthRows, predRows) {
  const pairs = [];
  const usedPred = new Set();
  const usedTruth = new Set();

  const tryPair = (scoreFn) => {
    const cands = [];
    truthRows.forEach((t, ti) => {
      if (usedTruth.has(ti)) return;
      predRows.forEach((p, pi) => {
        if (usedPred.has(pi)) return;
        const s = scoreFn(t, p, ti, pi);
        if (s > 0) cands.push({ ti, pi, s });
      });
    });
    cands.sort((a, b) => b.s - a.s);
    for (const c of cands) {
      if (usedTruth.has(c.ti) || usedPred.has(c.pi)) continue;
      usedTruth.add(c.ti); usedPred.add(c.pi);
      pairs.push({ ti: c.ti, pi: c.pi });
    }
  };

  tryPair((t, p) => {
    const a = normCode(t.code), b = normCode(p.fields.code && p.fields.code.value);
    return a && b && a === b ? 2 : 0;
  });
  tryPair((t, p) => {
    const s = similarity(normText(t.name), normText(p.fields.name && p.fields.name.value));
    return s >= 0.85 ? 1 + s : 0;
  });
  // positional fallback, only for rows still unmatched on both sides
  const restT = truthRows.map((_, i) => i).filter((i) => !usedTruth.has(i));
  const restP = predRows.map((_, i) => i).filter((i) => !usedPred.has(i));
  for (let k = 0; k < Math.min(restT.length, restP.length); k++) {
    pairs.push({ ti: restT[k], pi: restP[k] });
    usedTruth.add(restT[k]); usedPred.add(restP[k]);
  }
  pairs.sort((a, b) => a.ti - b.ti);
  return { pairs, unmatchedTruth: [...usedTruth].length === truthRows.length ? [] : truthRows.map((_, i) => i).filter((i) => !usedTruth.has(i)), unmatchedPred: predRows.map((_, i) => i).filter((i) => !usedPred.has(i)) };
}

export function scoreDocument(truth, pred) {
  const truthRows = truth.rows || [];
  const predRows = pred.rows || [];
  const { pairs, unmatchedTruth, unmatchedPred } = alignRows(truthRows, predRows);
  const perField = {};
  for (const f of SCORED_FIELDS) perField[f] = { correct: 0, wrong: 0, empty: 0, close: 0, failures: [] };

  let rowsAllCorrect = 0;
  const catalog = { withSuggestion: 0, top1Correct: 0, confident: 0, confidentCorrect: 0, none: 0 };
  let autoAccepted = 0;
  let autoAcceptedCorrect = 0;
  const confBuckets = [
    { lo: 0, hi: 0.5, n: 0, ok: 0 },
    { lo: 0.5, hi: 0.7, n: 0, ok: 0 },
    { lo: 0.7, hi: 0.85, n: 0, ok: 0 },
    { lo: 0.85, hi: 0.95, n: 0, ok: 0 },
    { lo: 0.95, hi: 1.01, n: 0, ok: 0 },
  ];

  for (const { ti, pi } of pairs) {
    const t = truthRows[ti], p = predRows[pi];
    let allOk = true;
    for (const f of SCORED_FIELDS) {
      if (t[f] === undefined) continue;
      const predVal = p.fields[f] ? p.fields[f].value : null;
      const { ok, close } = fieldMatches(f, t[f], predVal);
      const slot = perField[f];
      if (ok) slot.correct++;
      else {
        if (predVal === null || predVal === undefined || predVal === '') slot.empty++;
        else slot.wrong++;
        allOk = false;
        if (slot.failures.length < 40) {
          slot.failures.push({ invoice: truth.invoice_id, row: ti, truth: String(t[f]), pred: predVal === null ? null : String(predVal), confidence: p.fields[f] ? p.fields[f].confidence : 0 });
        }
      }
      if (close && !ok) slot.close++;
    }
    if (allOk) rowsAllCorrect++;
    // catalog: did the top suggestion carry the right product code?
    if (p.catalog) {
      const best = p.catalog.best;
      if (!best) catalog.none++;
      else {
        catalog.withSuggestion++;
        const hit = normCode(best.code) === normCode(t.code);
        if (hit) catalog.top1Correct++;
        if (p.catalog.confident) { catalog.confident++; if (hit) catalog.confidentCorrect++; }
      }
    }
    const accepted = !p.needsReview;
    if (accepted) {
      autoAccepted++;
      if (allOk) autoAcceptedCorrect++;
    }
    const c = p.confidence || 0;
    const b = confBuckets.find((x) => c >= x.lo && c < x.hi);
    if (b) { b.n++; if (allOk) b.ok++; }
  }

  const n = truthRows.length;
  return {
    invoice: truth.invoice_id,
    level: truth.level,
    truthRows: n,
    predRows: predRows.length,
    matched: pairs.length,
    missedRows: unmatchedTruth.length,
    spuriousRows: unmatchedPred.length,
    rowAccuracy: n ? rowsAllCorrect / n : 0,
    autoAcceptedRows: autoAccepted,
    autoAcceptedAccuracy: autoAccepted ? autoAcceptedCorrect / autoAccepted : null,
    autoAcceptCoverage: n ? autoAccepted / n : 0,
    perField,
    catalog,
    confBuckets,
  };
}

/** Merge per-document results for one degradation level. */
export function aggregate(docs, totalTruthRows = null) {
  const out = { docs: docs.length, truthRows: 0, predRows: 0, matched: 0, missedRows: 0, spuriousRows: 0, rowsAllCorrect: 0, autoAccepted: 0, autoAcceptedCorrect: 0, catalog: { withSuggestion: 0, top1Correct: 0, confident: 0, confidentCorrect: 0, none: 0 }, perField: {} };
  for (const f of SCORED_FIELDS) out.perField[f] = { correct: 0, wrong: 0, empty: 0, close: 0, failures: [] };
  const buckets = new Map();
  for (const d of docs) {
    out.truthRows += d.truthRows;
    out.predRows += d.predRows;
    out.matched += d.matched;
    out.missedRows += d.missedRows;
    out.spuriousRows += d.spuriousRows;
    out.rowsAllCorrect += Math.round(d.rowAccuracy * d.truthRows);
    out.autoAccepted += d.autoAcceptedRows;
    out.autoAcceptedCorrect += d.autoAcceptedAccuracy === null ? 0 : Math.round(d.autoAcceptedAccuracy * d.autoAcceptedRows);
    if (d.catalog) for (const k of Object.keys(out.catalog)) out.catalog[k] += d.catalog[k] || 0;
    for (const f of SCORED_FIELDS) {
      const src = d.perField[f], dst = out.perField[f];
      dst.correct += src.correct; dst.wrong += src.wrong; dst.empty += src.empty; dst.close += src.close;
      for (const x of src.failures) if (dst.failures.length < 12) dst.failures.push(x);
    }
    for (const b of d.confBuckets) {
      const key = `${b.lo}-${b.hi}`;
      if (!buckets.has(key)) buckets.set(key, { lo: b.lo, hi: b.hi, n: 0, ok: 0 });
      const dst = buckets.get(key); dst.n += b.n; dst.ok += b.ok;
    }
  }
  const denom = totalTruthRows || out.truthRows;
  out.rowAccuracy = denom ? out.rowsAllCorrect / denom : 0;
  out.autoAcceptCoverage = denom ? out.autoAccepted / denom : 0;
  out.autoAcceptedAccuracy = out.autoAccepted ? out.autoAcceptedCorrect / out.autoAccepted : null;
  const cat = out.catalog;
  cat.top1Accuracy = denom ? cat.top1Correct / denom : null;
  cat.confidentAccuracy = cat.confident ? cat.confidentCorrect / cat.confident : null;
  cat.coverage = denom ? cat.withSuggestion / denom : null;
  for (const f of SCORED_FIELDS) {
    const s = out.perField[f];
    s.accuracy = denom ? s.correct / denom : 0;
    s.precision = s.correct + s.wrong ? s.correct / (s.correct + s.wrong) : null;
    s.emptyRate = denom ? s.empty / denom : 0;
    s.wrongRate = denom ? s.wrong / denom : 0;
    s.closeAccuracy = denom ? (s.correct + s.close) / denom : 0;
  }
  out.confBuckets = [...buckets.values()].sort((a, b) => a.lo - b.lo)
    .map((b) => ({ ...b, accuracy: b.n ? b.ok / b.n : null }));
  return out;
}
