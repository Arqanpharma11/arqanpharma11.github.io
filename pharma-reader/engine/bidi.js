/**
 * Tesseract does not reliably tell you which order it emitted Arabic in.
 * On some pages it returns logical order (letters and words as written); on
 * others it returns visual order (the mirror image, as pixels are laid out).
 * The parser cannot assume either, so it scores both hypotheses against a
 * known vocabulary and picks one per document.
 *
 * Word order inside a line is not used for scoring, because column assignment
 * is geometric. Reading direction (RTL vs LTR) is derived from the script.
 */
import { normalizeForMatch, stripControls } from './normalize.js';

const ARABIC_CHAR = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;

export function hasArabic(s) {
  return ARABIC_CHAR.test(s);
}

export function arabicRatio(s) {
  const chars = [...stripControls(s)].filter((c) => !/\s/.test(c));
  if (!chars.length) return 0;
  return chars.filter((c) => ARABIC_CHAR.test(c)).length / chars.length;
}

/** Split a token into runs of one script class. */
export function splitRuns(token) {
  const runs = [];
  for (const ch of [...token]) {
    const kind = ARABIC_CHAR.test(ch) ? 'ar' : /[0-9]/.test(ch) ? 'digit' : 'other';
    const last = runs[runs.length - 1];
    if (last && last.kind === kind) last.text += ch;
    else runs.push({ kind, text: ch });
  }
  return runs;
}

/**
 * Convert one visual-order token back to logical order.
 * Tokens with no Arabic are returned untouched: a Latin code or a plain number
 * is laid out left-to-right even on an Arabic page, so reversing it would
 * corrupt it. That is the bug a naive whole-line reverse introduces.
 */
export function visualTokenToLogical(token) {
  if (!hasArabic(token)) return token;
  const runs = splitRuns(token);
  return runs
    .slice()
    .reverse()
    .map((r) => (r.kind === 'ar' ? [...r.text].reverse().join('') : r.text))
    .join('');
}

/** Levenshtein distance, used for fuzzy vocabulary scoring. */
export function levenshtein(a, b) {
  a = [...a]; b = [...b];
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

export function similarity(a, b) {
  const x = normalizeForMatch(a), y = normalizeForMatch(b);
  if (!x && !y) return 1;
  if (!x || !y) return 0;
  if (x === y) return 1;
  return 1 - levenshtein(x, y) / Math.max(x.length, y.length);
}

/** Best fuzzy score of a token against a list of vocabulary entries. */
function vocabScore(token, vocab) {
  const t = normalizeForMatch(token);
  if (!t) return 0;
  if (vocab.has(t)) return 1;
  if (t.length < 3) return 0;
  let best = 0;
  for (const v of vocab) {
    if (Math.abs(v.length - t.length) > 3) continue;
    const s = similarity(t, v);
    if (s > best) best = s;
    if (best === 1) break;
  }
  return best >= 0.82 ? 0.5 : 0;
}

/**
 * Decide whether this document's tokens came out mirrored.
 * @param {string[]} tokens every OCR token on the page
 * @param {Iterable<string>} vocabulary known words (headers, units, invoice boilerplate)
 */
export function detectTokenReversal(tokens, vocabulary) {
  const vocab = new Set([...vocabulary].map(normalizeForMatch).filter(Boolean));
  let logical = 0, mirrored = 0;
  for (const t of tokens) {
    const raw = stripControls(t);
    if (!raw) continue;
    logical += vocabScore(raw, vocab);
    mirrored += vocabScore(visualTokenToLogical(raw), vocab);
  }
  const reversed = mirrored > logical * 1.15 && mirrored > 0;
  return {
    reversed,
    scores: { logical: Math.round(logical * 100) / 100, mirrored: Math.round(mirrored * 100) / 100 },
  };
}

/** Reading direction for laying out a row of words. */
export function readingDirection(words) {
  const text = words.map((w) => w.text).join(' ');
  return arabicRatio(text) > 0.25 ? 'rtl' : 'ltr';
}
