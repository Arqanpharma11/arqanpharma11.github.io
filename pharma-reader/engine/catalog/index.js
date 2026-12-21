/**
 * Fuzzy catalog matching.
 *
 * The point is not to be clever; it is that a pharmacist should never have to
 * type a product code. OCR mangles a trade name, the matcher proposes the two
 * or three codes it could be, and the pharmacist confirms with one tap. The
 * matcher never auto-accepts: `needsConfirmation` is always true.
 */
import { normalizeForMatch, lettersOnly } from '../normalize.js';
import { similarity } from '../bidi.js';

function trigrams(s) {
  const t = ` ${s} `;
  const out = new Set();
  for (let i = 0; i < t.length - 2; i++) out.add(t.slice(i, i + 3));
  return out;
}

function trigramCosine(a, b) {
  const A = trigrams(a), B = trigrams(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter++;
  return inter / Math.sqrt(A.size * B.size);
}

function tokenJaccard(a, b) {
  const A = new Set(a.split(' ').filter(Boolean));
  const B = new Set(b.split(' ').filter(Boolean));
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / (A.size + B.size - inter);
}

/** The dose in "أموكسيسيلين 500 مجم" is the number that identifies the product. */
function doseTokens(s) {
  return new Set((s.match(/\d+(?:\.\d+)?/g) || []).map(String));
}

export function createCatalog(products) {
  const items = products.map((p, i) => {
    const name = typeof p === 'string' ? p : p.name;
    const code = typeof p === 'string' ? `SKU${i + 1}` : p.code;
    return {
      ...((typeof p === 'object' && p) || {}),
      name, code,
      norm: normalizeForMatch(name),
      letters: lettersOnly(name),
      dose: doseTokens(normalizeForMatch(name)),
    };
  });
  const codeSet = new Set(items.map((i) => String(i.code).toUpperCase()));

  function scoreItem(query, item, code) {
    const q = normalizeForMatch(query);
    const qLetters = lettersOnly(query);
    if (!q) return 0;
    if (code && String(code).toUpperCase() === String(item.code).toUpperCase()) return 1;
    const charSim = similarity(q, item.norm);
    const letterSim = similarity(qLetters, item.letters);
    const jac = tokenJaccard(q, item.norm);
    const tri = trigramCosine(q, item.norm);
    let s = 0.34 * charSim + 0.26 * letterSim + 0.16 * jac + 0.24 * tri;
    const qd = doseTokens(q);
    if (qd.size && item.dose.size) {
      let hits = 0;
      for (const d of qd) if (item.dose.has(d)) hits++;
      if (hits === 0) s *= 0.72;            // wrong strength is a different product
      else s = Math.min(1, s + 0.04 * hits);
    }
    return s;
  }

  /**
   * @param {string} name OCR name as extracted
   * @param {{code?:string|null, limit?:number}} opts
   */
  function suggest(name, { code = null, limit = 3 } = {}) {
    const scored = items
      .map((item) => ({ item, score: scoreItem(name, item, code) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(({ item, score }) => ({
        code: item.code,
        name: item.name,
        score: Math.round(score * 1000) / 1000,
      }));
    const best = scored[0] || null;
    return {
      best: best && best.score >= 0.55 ? best : null,
      alternatives: scored.slice(1).filter((s) => s.score >= 0.45),
      needsConfirmation: true,
      confident: !!(best && best.score >= 0.86),
    };
  }

  return { items, codeSet, suggest, size: items.length };
}
