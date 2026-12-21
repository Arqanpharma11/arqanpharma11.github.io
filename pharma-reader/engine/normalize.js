/**
 * Text normalisation shared by the parser and the catalog matcher.
 * Everything here is deterministic and unit-testable.
 */

const BIDI_CONTROLS = /[\u200B-\u200F\u061C\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const TASHKEEL = /[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED]/g;
const ARABIC_INDIC = /[\u0660-\u0669\u06F0-\u06F9]/g;

/** Remove invisible bidi marks, zero-width chars and BOM. */
export function stripControls(s) {
  return String(s ?? '').replace(BIDI_CONTROLS, '');
}

/** Arabic-Indic and Eastern-Arabic digits -> ASCII digits. */
export function toAsciiDigits(s) {
  return String(s ?? '').replace(ARABIC_INDIC, (c) => {
    const code = c.charCodeAt(0);
    return String(code >= 0x06f0 ? code - 0x06f0 : code - 0x0660);
  });
}

/**
 * Normalise Arabic for *comparison only* (never for display).
 * Unifies alef/ya/ta-marbuta forms, drops tashkeel and tatweel.
 */
export function normalizeArabic(s) {
  return stripControls(s)
    .replace(TASHKEEL, '')
    .replace(/\u0640/g, '')
    .replace(/[\u0623\u0625\u0622\u0671]/g, '\u0627') // أ إ آ ٱ -> ا
    .replace(/\u0649/g, '\u064A') // ى -> ي
    .replace(/\u0626/g, '\u064A') // ئ -> ي
    .replace(/\u0624/g, '\u0648') // ؤ -> و
    .replace(/\u0629/g, '\u0647') // ة -> ه
    .replace(/[\u066B\u066C\u060C\u061B]/g, ' ') // Arabic decimal/thousands/comma/semicolon
    .replace(/\u066A/g, '%');
}

/** Full normalisation used for fuzzy matching: also ASCII digits + lowercase. */
export function normalizeForMatch(s) {
  return toAsciiDigits(normalizeArabic(s))
    .replace(/[\u0600-\u0605\u06DD\u070F]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s.%/+-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Arabic/Latin letters only, used for name similarity. */
export function lettersOnly(s) {
  return normalizeForMatch(s).replace(/[^\p{L}\s]/gu, '').replace(/\s+/g, ' ').trim();
}

/**
 * Repair the digit confusions OCR makes on numeric cells.
 * Returns { value, repairs } so the parser can lower confidence honestly.
 */
export function repairNumberToken(raw) {
  let s = toAsciiDigits(stripControls(raw)).trim();
  const repairs = [];
  if (!s) return { value: null, repairs };
  // Arabic decimal separator and stray spaces inside numbers
  s = s.replace(/\s+/g, '');
  s = s.replace(/[\u066B,]/g, '.');
  // A token shaped like a code (B2345, LOT4162) is not a broken number: leave
  // it alone so the code and batch parsers keep it intact.
  if (/^[A-Za-z]{1,4}\d{3,}$/.test(s)) return { value: null, repairs };
  // common letter/digit confusions, only inside a token that is mostly digits
  const letters = (s.match(/[A-Za-z]/g) || []).length;
  const digits = (s.match(/\d/g) || []).length;
  if (digits > 0 && letters > 0 && letters <= Math.max(2, Math.ceil(digits / 2))) {
    const map = { O: '0', o: '0', D: '0', Q: '0', I: '1', l: '1', '|': '1', '!': '1',
                  S: '5', s: '5', B: '8', Z: '2', z: '2', g: '9', A: '4', T: '7' };
    const fixed = s.replace(/[OoDQIl|!SsBZzgAT]/g, (c) => {
      if (map[c]) { repairs.push(c + '->' + map[c]); return map[c]; }
      return c;
    });
    if ((fixed.match(/[A-Za-z]/g) || []).length === 0) s = fixed;
  }
  // a lone leading/trailing separator is noise
  s = s.replace(/^[.\-]+|[.\-]+$/g, '');
  if (!/^\d+(\.\d+)?$/.test(s)) return { value: null, repairs };
  return { value: s, repairs };
}

/** Compare two numbers as strings with a tolerance. */
export function numberEquals(a, b, tol = 0.005) {
  const x = parseFloat(String(a).replace(/,/g, ''));
  const y = parseFloat(String(b).replace(/,/g, ''));
  if (!isFinite(x) || !isFinite(y)) return false;
  return Math.abs(x - y) <= tol;
}

/** MM/YY or MM/YYYY -> { month, year, iso } with century inference. */
export function parseExpiry(raw) {
  const s = toAsciiDigits(stripControls(raw)).replace(/[\s.]/g, '/').replace(/-/g, '/');
  // Three groups is a full date: Egyptian invoices print expiry as DD/MM/YYYY,
  // so the month and year are the last two components.
  const full = s.match(/(\d{1,2})\s*\/\s*(\d{1,2})\s*\/\s*(\d{2,4})/);
  if (full) {
    const month = parseInt(full[2], 10);
    let year = parseInt(full[3], 10);
    if (full[3].length <= 2) year += year < 70 ? 2000 : 1900;
    if (month >= 1 && month <= 12 && year >= 1990 && year <= 2100) {
      return { month, year, iso: `${year}-${String(month).padStart(2, '0')}` };
    }
  }
  const m = s.match(/(\d{1,2})\s*\/\s*(\d{2,4})/);
  if (!m) return null;
  let month = parseInt(m[1], 10);
  let year = parseInt(m[2], 10);
  if (m[2].length <= 2) year += year < 70 ? 2000 : 1900;
  if (month > 12 && parseInt(m[2], 10) <= 12) {
    const t = month; month = year % 100 <= 12 ? year % 100 : month; // swapped form YY/MM
    if (month > 12) { month = parseInt(m[2], 10); }
    year = t;
  }
  if (month < 1 || month > 12) return null;
  if (year < 1990 || year > 2100) return null;
  return { month, year, iso: `${year}-${String(month).padStart(2, '0')}` };
}
