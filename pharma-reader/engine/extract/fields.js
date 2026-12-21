/**
 * Turning the words that landed in one column of one row into a typed field
 * with a confidence. Every repair is recorded so a low score is explainable.
 */
import { repairNumberToken, parseExpiry, normalizeForMatch } from '../normalize.js';
import { visualTokenToLogical, hasArabic } from '../bidi.js';
import { UNIT_FORMS } from '../lexicon.js';

export function orderTokens(tokens, dir) {
  return [...tokens].sort((a, b) => (dir === 'rtl' ? b.bbox[0] - a.bbox[0] : a.bbox[0] - b.bbox[0]));
}

/**
 * Join a row's words back into one string, deciding spaces from the pixel gap
 * rather than from the OCR output. Tesseract splits one Arabic word into two
 * tokens far more often than it invents a space, so a tight gap means "same
 * word" and must not become a space.
 */
export function joinWithSpacing(tokens, dir, reversed) {
  const ordered = orderTokens(tokens, dir);
  let out = '';
  let prev = null;
  for (const t of ordered) {
    const txt = reversed ? visualTokenToLogical(t.text) : t.text;
    if (!out) { out = txt; prev = t; continue; }
    const gap = dir === 'rtl' ? prev.bbox[0] - t.bbox[2] : t.bbox[0] - prev.bbox[2];
    const height = Math.max(1, t.bbox[3] - t.bbox[1]);
    out += (gap < height * 0.22 ? '' : ' ') + txt;
    prev = t;
  }
  return out;
}

const meanConf = (tokens) =>
  tokens.length ? tokens.reduce((s, t) => s + (Number(t.conf) || 0), 0) / tokens.length / 100 : 0;

const clamp = (x) => Math.max(0, Math.min(1, x));

function result(value, confidence, flags = [], extra = {}) {
  return { value, confidence: Math.round(clamp(confidence) * 1000) / 1000, flags, ...extra };
}

const INT_RE = /^\d{1,6}$/;
const DEC_RE = /^\d{1,7}(\.\d{1,2})?$/;

/**
 * @param {string} role
 * @param {Array} tokens words that landed in this cell
 * @param {{dir:string, reversed:boolean, nameText?:string}} ctx
 */
export function parseCell(role, tokens, ctx = {}) {
  const base = meanConf(tokens);
  // Direction is decided per cell, not per row: a row of mostly numbers would
  // otherwise look Latin and its Arabic name would be joined backwards.
  const dir = tokens.some((t) => hasArabic(t.text)) ? 'rtl' : 'ltr';
  const raw = joinWithSpacing(tokens, dir, ctx.reversed);

  if (!tokens.length) {
    if (role === 'bonus' || role === 'discount') {
      // a blank discount/bonus column means zero on every Egyptian invoice
      return result(role === 'bonus' ? 0 : 0, 0.85, ['inferred_blank'], { raw: '' });
    }
    return result(null, 0, ['missing'], { raw: '' });
  }

  if (role === 'name') {
    const arabic = (raw.match(/[\u0600-\u06FF]/g) || []).length / Math.max(1, raw.length);
    const quality = raw.length >= 4 && arabic > 0.4 ? 1 : raw.length >= 3 ? 0.7 : 0.45;
    return result(raw.replace(/\s+/g, ' ').trim(), base * quality, [], { raw });
  }

  if (role === 'unit') {
    const hit = UNIT_FORMS.find((f) => normalizeForMatch(raw).includes(normalizeForMatch(f)));
    return result(hit || raw.trim(), base * (hit ? 1 : 0.6), hit ? [] : ['unverified_unit'], { raw });
  }

  if (role === 'code' || role === 'batch') {
    const clean = raw.replace(/\s+/g, '').replace(/[^\w\-\/\.]/g, '');
    const re = role === 'code' ? /^[A-Za-z0-9\-\/\.]{2,14}$/ : /^[A-Za-z0-9\-\/]{3,12}$/;
    const ok = re.test(clean);
    const flags = ok ? [] : ['suspicious_format'];
    return result(clean || null, base * (ok ? 1 : 0.6), flags, { raw });
  }

  if (role === 'expiry') {
    const parsed = parseExpiry(raw);
    if (parsed) return result(parsed.iso, base, [], { raw, month: parsed.month, year: parsed.year });
    const digits = (raw.match(/\d/g) || []).length;
    return result(raw.trim() || null, base * (digits >= 4 ? 0.45 : 0.3), ['unparsed_expiry'], { raw });
  }

  if (role === 'idx' || role === 'total' || role === 'qty' || role === 'price' || role === 'discount' || role === 'bonus') {
    const { value, repairs } = repairNumberToken(raw);
    const flags = repairs.length ? ['repaired'] : [];
    let conf = base * (repairs.length ? 0.8 : 1);
    if (value === null) {
      // last resort: pull the digits out of a messy token, but trust it less
      const digits = raw.replace(/[^\d.]/g, '');
      if (digits && /\d/.test(digits)) {
        return result(digits, base * 0.5, [...flags, 'extracted_digits'], { raw });
      }
      return result(null, 0, [...flags, 'unparsed_number'], { raw });
    }
    if (role === 'qty' || role === 'bonus' || role === 'idx') {
      if (!INT_RE.test(value)) { flags.push('not_integer'); conf *= 0.7; }
      const n = Number(value);
      if (role === 'qty' && (n < 1 || n > 9999)) { flags.push('out_of_range'); conf *= 0.5; }
      if (role === 'bonus' && (n < 0 || n > 999)) { flags.push('out_of_range'); conf *= 0.5; }
      return result(value, conf, flags, { raw });
    }
    if (!DEC_RE.test(value)) { flags.push('bad_decimal'); conf *= 0.7; }
    const n = Number(value);
    if (role === 'price' && (n <= 0 || n > 1e6)) { flags.push('out_of_range'); conf *= 0.5; }
    if (role === 'discount' && (n < 0 || n > 100)) { flags.push('out_of_range'); conf *= 0.5; }
    return result(value, conf, flags, { raw });
  }

  return result(raw.trim() || null, base, ['unknown_role'], { raw });
}

/** Derive the dispensing unit from the product name when no unit column exists. */
export function unitFromName(name) {
  if (!name) return null;
  const norm = normalizeForMatch(name);
  let best = null;
  for (const form of UNIT_FORMS) {
    const f = normalizeForMatch(form);
    const idx = norm.lastIndexOf(f);
    if (idx >= 0 && (!best || idx > best.idx)) best = { form, idx };
  }
  return best ? best.form : null;
}
