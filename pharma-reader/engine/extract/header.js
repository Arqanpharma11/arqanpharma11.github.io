/**
 * Find the table header and learn which column is which.
 *
 * The header is found by scoring every line against the label lexicon, so it
 * works whether the header sits at the top of the page or after an address
 * block. Labels are matched fuzzily and as 1-3 word n-grams, because OCR
 * splits "اسم الصنف" into two tokens and mangles "التشغيلة".
 */
import { ROLE_LABELS } from '../lexicon.js';
import { similarity } from '../bidi.js';
import { normalizeForMatch } from '../normalize.js';

const LABEL_LIST = Object.entries(ROLE_LABELS).flatMap(([role, labels]) =>
  labels.map((label) => ({ role, label, norm: normalizeForMatch(label) }))
);

/**
 * Teach the parser a distributor's own header wording.
 *
 * Real invoices use labels no generic lexicon carries ("بوالص", "سعر الجمهور",
 * "صافي"). Each distributor's invoice template is stable, so a few learned
 * labels per template are enough to map its columns correctly.
 *
 * @param {Record<string,string[]>} map  role -> extra labels
 */
export function registerLabels(map) {
  for (const [role, labels] of Object.entries(map)) {
    for (const label of labels) {
      const norm = normalizeForMatch(label);
      if (!norm) continue;
      if (!LABEL_LIST.some((l) => l.role === role && l.norm === norm)) {
        LABEL_LIST.push({ role, label, norm });
      }
    }
  }
  return LABEL_LIST.length;
}

const MIN_LABEL_SCORE = 0.6;

/** All candidate (i..j token span -> role) matches for one line, scored. */
function candidateMatches(tokens) {
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    for (let n = 1; n <= 3 && i + n <= tokens.length; n++) {
      const span = tokens.slice(i, i + n);
      const text = span.map((t) => t.text).join(' ');
      const norm = normalizeForMatch(text);
      if (!norm) continue;
      let best = null;
      for (const l of LABEL_LIST) {
        const s = similarity(norm, l.norm);
        if (!best || s > best.score) best = { role: l.role, label: l.label, score: s };
      }
      if (best && best.score >= MIN_LABEL_SCORE) {
        out.push({ i, j: i + n - 1, ...best, text });
      }
    }
  }
  return out;
}

/**
 * Greedy non-overlapping assignment of label matches.
 * Higher score wins; on a tie the shorter span wins so "كود" does not swallow
 * "كود الصنف".
 */
function assignMatches(matches) {
  const used = new Set();
  const taken = [];
  // equal score -> longer span wins, so "Item Code" beats a bare "Item"
  for (const m of [...matches].sort((a, b) => b.score - a.score || (b.j - b.i) - (a.j - a.i))) {
    let free = true;
    for (let k = m.i; k <= m.j; k++) if (used.has(k)) { free = false; break; }
    if (!free) continue;
    for (let k = m.i; k <= m.j; k++) used.add(k);
    taken.push(m);
  }
  return taken;
}

/**
 * Merge a two-tier header. Real tables print "سعر" over "الجمهور" and
 * "إجمالي" over "القيمة"; a token on the lower line that sits under a token on
 * the upper line belongs to the same label, so the two are concatenated before
 * matching.
 */
export function stackHeaderTokens(upper, lower) {
  const out = upper.map((t) => ({ ...t }));
  for (const lo of lower) {
    const c = (lo.bbox[0] + lo.bbox[2]) / 2;
    const host = out.find((t) => c >= t.bbox[0] - 4 && c <= t.bbox[2] + 4);
    if (host) {
      host.text = `${host.text} ${lo.text}`;
      host.bbox = [Math.min(host.bbox[0], lo.bbox[0]), Math.min(host.bbox[1], lo.bbox[1]),
                   Math.max(host.bbox[2], lo.bbox[2]), Math.max(host.bbox[3], lo.bbox[3])];
    } else {
      out.push({ ...lo });
    }
  }
  return out.sort((a, b) => a.bbox[0] - b.bbox[0]);
}

/**
 * @param {Array} tokens line tokens (logical text already applied), sorted by x
 * @returns {{tokens: Array, roles: Set<string>, score: number, covered: number}}
 */
export function scoreHeaderTokens(tokens) {
  const matches = assignMatches(candidateMatches(tokens));
  const roles = new Set(matches.map((m) => m.role));
  const score = matches.reduce((s, m) => s + m.score, 0);
  const headerTokens = matches.map((m) => {
    const span = tokens.slice(m.i, m.j + 1);
    const x0 = Math.min(...span.map((t) => t.bbox[0]));
    const x1 = Math.max(...span.map((t) => t.bbox[2]));
    return {
      role: m.role, label: m.label, score: m.score, text: m.text,
      x0, x1, center: (x0 + x1) / 2,
      words: span.map((t) => t.word),
    };
  });
  return { tokens: headerTokens, roles, score, covered: matches.length };
}

/**
 * Locate the header line on the page.
 * Tries single lines and, when a table header is split over two lines, the
 * union of two adjacent lines.
 */
export function findHeader(lines, { maxScan = 0.55, minRoles = 3 } = {}) {
  const limit = Math.min(lines.length, Math.max(3, Math.floor(lines.length * maxScan)));
  const NUMERIC = /^\d+([.,]\d+)?$/;

  const evaluate = (words, idx, kind) => {
    const cand = words.map((w) => ({ ...w, word: w }));
    const sc = scoreHeaderTokens(cand);
    if (sc.roles.size < minRoles) return null;
    return { lineIndex: idx, kind, ...sc };
  };

  let bestSingle = null;
  for (let i = 0; i < limit; i++) {
    const r = evaluate(lines[i].words, i, 'single');
    if (!r) continue;
    if (!bestSingle || r.roles.size > bestSingle.roles.size ||
        (r.roles.size === bestSingle.roles.size && (r.covered > bestSingle.covered ||
        (r.covered === bestSingle.covered && r.score > bestSingle.score)))) {
      bestSingle = r;
    }
  }

  // A header split over two lines is only worth taking when it recovers labels
  // a single line could not, and the second line is not simply the first
  // product row.
  let bestPair = null;
  for (let i = 0; i + 1 < limit; i++) {
    const second = lines[i + 1].words;
    const numericTokens = second.filter((w) => NUMERIC.test(w.text)).length;
    if (numericTokens >= 2) continue;
    const gap = lines[i + 1].y0 - lines[i].y1;
    if (gap > (lines[i].y1 - lines[i].y0) * 1.6) continue;
    const merged = stackHeaderTokens(lines[i].words, second);
    const r = evaluate(merged, i, 'pair');
    if (!r) continue;
    const baseline = bestSingle ? bestSingle.roles.size : 0;
    if (r.roles.size < baseline + 1) continue;
    if (!bestPair || r.roles.size > bestPair.roles.size) bestPair = r;
  }

  return bestPair || bestSingle;
}
