/**
 * Auto-decisions.
 *
 * The pharmacist should only see the lines that need him. A line is accepted
 * without review when all four of these hold:
 *   1. the item name is there,
 *   2. every numeric field is inside its hard limit,
 *   3. the amount came from the printed line total or from a clean computation
 *      (no repaired, invented or out-of-range digits anywhere in the row),
 *   4. the reader was confident about the fields the amount depends on.
 * Anything else is an exception and goes to the review list.
 */

export const LIMITS = {
  qty: [1, 9999],
  price: [0.01, 1000000],
  discount: [0, 100],
  bonus: [0, 9999],
  totalCap: 1000000000,
};

/** Flags that mean "a value is there but it may be wrong" — these always go to
 *  review. Plain absence ('missing', 'inferred_blank') is handled by the rules
 *  below, because an empty optional cell is normal on a real invoice. */
const ERROR_FLAGS = new Set([
  'unparsed_number',
  'unparsed_expiry',
  'out_of_range',
  'repaired',
  'extracted_digits',
  'suspicious_format',
]);

const MIN_CONF = 0.85;
const AMOUNT_FIELDS = ['qty', 'price', 'discount'];

const toNum = (s) => {
  const t = String(s ?? '').trim();
  if (t === '') return NaN;
  const n = Number(t.replace(/,/g, ''));
  return isFinite(n) ? n : NaN;
};

/** @returns {{auto:boolean, reasons:string[], amount:number}} */
export function classifyRow(row) {
  const reasons = [];
  const f = (row && row.fields) || {};
  const val = (k) => String((f[k] && f[k].value) ?? '').trim();
  const conf = (k) => (f[k] && typeof f[k].confidence === 'number' ? f[k].confidence : 0);
  const flags = (k) => (f[k] && Array.isArray(f[k].flags) ? f[k].flags : []);

  if (row && row.manual) return { auto: true, reasons: [], amount: rowAmount(row) };

  // 1 — the name is present
  if (val('name').length < 2) reasons.push('name');

  // 2 — every numeric field is inside its limit
  const q = toNum(val('qty'));
  const p = toNum(val('price'));
  const d = val('discount') === '' ? 0 : toNum(val('discount'));
  const b = val('bonus') === '' ? 0 : toNum(val('bonus'));
  if (!(q >= LIMITS.qty[0] && q <= LIMITS.qty[1])) reasons.push('qty');
  if (!(p >= LIMITS.price[0] && p <= LIMITS.price[1])) reasons.push('price');
  if (!(d >= LIMITS.discount[0] && d <= LIMITS.discount[1])) reasons.push('discount');
  if (val('bonus') !== '' && !(b >= LIMITS.bonus[0] && b <= LIMITS.bonus[1])) reasons.push('bonus');

  // 3 — the amount is grounded: printed on the paper, or computed from clean numbers
  const printed = Number(row && row.printedTotal);
  const hasPrinted = isFinite(printed) && printed > 0 && printed <= LIMITS.totalCap;
  const computed = isFinite(q) && isFinite(p) && isFinite(d) && q > 0 && p > 0;
  const amount = hasPrinted ? printed : computed ? q * p * (1 - d / 100) : 0;
  if (!(amount > 0 && amount <= LIMITS.totalCap)) reasons.push('amount');

  // a number that had to be repaired, or that was pulled out of a mixed cell,
  // is not a clean computation even if it now looks in range
  const dirtyAmount = AMOUNT_FIELDS.filter((k) => flags(k).some((x) => ERROR_FLAGS.has(x)));
  if (dirtyAmount.length) reasons.push('flags');

  // 4 — confidence on the fields the amount depends on
  const weak = ['name', ...AMOUNT_FIELDS].filter((k) => conf(k) < MIN_CONF);
  if (weak.length) reasons.push('confidence');

  // any other cell that holds a value the reader doubted (a broken expiry, a
  // suspicious code) also sends the row to review
  const dirtyOther = Object.keys(f).some(
    (k) => !AMOUNT_FIELDS.includes(k) && k !== 'name' && String(f[k].value ?? '') !== ''
      && (f[k].flags || []).some((x) => ERROR_FLAGS.has(x)),
  );
  if (dirtyOther) reasons.push('flags');

  return { auto: reasons.length === 0, reasons, amount };
}

/** The amount a row contributes, using the same rules the review screen uses. */
export function rowAmount(row) {
  const f = (row && row.fields) || {};
  const q = toNum(String(f.qty && f.qty.value));
  const p = toNum(String(f.price && f.price.value));
  const d = String((f.discount && f.discount.value) ?? '').trim() === '' ? 0 : toNum(String(f.discount.value));
  const printed = Number(row && row.printedTotal);
  if (isFinite(printed) && printed > 0 && printed <= LIMITS.totalCap) return printed;
  if (!isFinite(q) || !isFinite(p) || !isFinite(d)) return 0;
  return q * p * (1 - d / 100);
}

/** True when the printed invoice total is known and the lines add up to it. */
export function isReconciled(sum, printedTotal, { complete = true, rowCount = 0 } = {}) {
  const printed = Number(String(printedTotal ?? '').replace(/[^\d.-]/g, ''));
  if (!complete || rowCount === 0) return false;
  if (!isFinite(printed) || printed <= 0) return false;
  return Math.abs(sum - printed) < 0.02;
}
