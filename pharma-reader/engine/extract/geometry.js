/**
 * Turning a bag of word boxes into rows and columns. Nothing here reads the
 * text; it only uses coordinates, which is what makes the parser independent
 * of column order, column count and character separators.
 */

const cy = (w) => (w.bbox[1] + w.bbox[3]) / 2;
const h = (w) => Math.max(1, w.bbox[3] - w.bbox[1]);

function overlap1d(a0, a1, b0, b1) {
  return Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
}

/**
 * Group words into visual text lines by vertical overlap.
 * Two words share a line when their vertical extents overlap by at least
 * `minOverlap` of the shorter one, so a tall word and a short one still pair.
 */
export function buildLines(words, { minOverlap = 0.45 } = {}) {
  const sorted = [...words].sort((a, b) => cy(a) - cy(b) || a.bbox[0] - b.bbox[0]);
  const lines = [];
  for (const w of sorted) {
    let best = null, bestOv = 0;
    for (const ln of lines) {
      const ov = overlap1d(w.bbox[1], w.bbox[3], ln.y0, ln.y1) / Math.min(h(w), ln.y1 - ln.y0);
      if (ov > bestOv) { bestOv = ov; best = ln; }
    }
    if (best && bestOv >= minOverlap) {
      best.words.push(w);
      best.y0 = Math.min(best.y0, w.bbox[1]);
      best.y1 = Math.max(best.y1, w.bbox[3]);
    } else {
      lines.push({ words: [w], y0: w.bbox[1], y1: w.bbox[3] });
    }
  }
  for (const ln of lines) {
    ln.words.sort((a, b) => a.bbox[0] - b.bbox[0]);
    ln.cy = (ln.y0 + ln.y1) / 2;
    ln.x0 = Math.min(...ln.words.map((w) => w.bbox[0]));
    ln.x1 = Math.max(...ln.words.map((w) => w.bbox[2]));
  }
  lines.sort((a, b) => a.cy - b.cy);
  return lines;
}

export function medianWordHeight(words) {
  const hs = words.map(h).sort((a, b) => a - b);
  return hs.length ? hs[Math.floor(hs.length / 2)] : 0;
}

/**
 * Build the column model from header tokens that already carry a role.
 * Column boundaries sit halfway between neighbouring header label centres,
 * which is where the real column rule is on a printed table, and the outer
 * boundaries run to the page edges so no data word is dropped.
 */
export function buildColumnModel(headerTokens, pageWidth) {
  const byRole = new Map();
  for (const t of headerTokens) {
    const prev = byRole.get(t.role);
    // same role twice means a label was split ("Item" + "Code"): keep the
    // better score, and on a tie the longer, more specific label
    if (!prev || t.score > prev.score + 1e-9 ||
        (Math.abs(t.score - prev.score) < 1e-9 && (t.label || '').length > (prev.label || '').length)) {
      byRole.set(t.role, t);
    }
  }
  const cols = [...byRole.values()].sort((a, b) => a.center - b.center);
  if (!cols.length) return [];
  return cols.map((c, i) => {
    const prev = cols[i - 1], next = cols[i + 1];
    const x0 = prev ? (prev.center + c.center) / 2 : 0;
    const x1 = next ? (c.center + next.center) / 2 : pageWidth;
    return {
      role: c.role, label: c.label, labelScore: c.score,
      center: c.center, x0, x1, source: 'header',
    };
  });
}

/**
 * Refine column boundaries from the data.
 *
 * Splitting the page at the midpoint between two header labels is wrong
 * whenever neighbouring columns have different widths: a wide product-name
 * column next to a narrow unit column puts the midpoint far inside the name
 * text. Instead, for each pair of neighbouring columns, take the largest
 * horizontal gap that occurs between the two label centres on each row, and use
 * the median of those gap positions as the boundary. Column gutters are wider
 * than word spacing, so the largest gap is the real column rule.
 */
export function refineColumnBoundaries(columns, bodyLines, { minGapFactor = 0.45 } = {}) {
  if (columns.length < 2 || !bodyLines.length) return columns;
  const heights = bodyLines.flatMap((l) => l.words.map((w) => w.bbox[3] - w.bbox[1])).sort((a, b) => a - b);
  const medH = heights.length ? heights[Math.floor(heights.length / 2)] : 20;
  const minGap = medH * minGapFactor;
  const out = columns.map((c) => ({ ...c }));

  for (let i = 0; i + 1 < out.length; i++) {
    const L = out[i], R = out[i + 1];
    const mids = [];
    for (const line of bodyLines) {
      const ws = [...line.words].sort((a, b) => a.bbox[0] - b.bbox[0]);
      let best = null;
      for (let k = 0; k + 1 < ws.length; k++) {
        const a = ws[k], b = ws[k + 1];
        const mid = (a.bbox[2] + b.bbox[0]) / 2;
        if (mid <= L.center || mid >= R.center) continue;
        const gap = b.bbox[0] - a.bbox[2];
        if (gap < minGap) continue;
        if (!best || gap > best.gap) best = { gap, mid };
      }
      if (best) mids.push(best.mid);
    }
    if (mids.length >= 2) {
      mids.sort((a, b) => a - b);
      const boundary = mids[Math.floor(mids.length / 2)];
      L.x1 = boundary;
      R.x0 = boundary;
    }
  }
  return out;
}

/** Which column a word belongs to: containing band, else nearest centre. */
export function columnForWord(word, columns) {
  const c = (word.bbox[0] + word.bbox[2]) / 2;
  for (let i = 0; i < columns.length; i++) {
    const col = columns[i];
    if (c >= col.x0 && c < col.x1) return i;
  }
  let best = 0, bd = Infinity;
  columns.forEach((col, i) => {
    const d = Math.abs(c - col.center);
    if (d < bd) { bd = d; best = i; }
  });
  return best;
}

/** Group words into columns for one line: Map(colIndex -> words[]) */
export function bucketLine(line, columns) {
  const buckets = new Map();
  for (const w of line.words) {
    const i = columnForWord(w, columns);
    if (!buckets.has(i)) buckets.set(i, []);
    buckets.get(i).push(w);
  }
  return buckets;
}

/** Roles whose presence marks a line as a real data row rather than a wrap. */
export const ANCHOR_ROLES = ['code', 'qty', 'price', 'discount', 'bonus', 'batch', 'expiry', 'total', 'idx'];

/**
 * Merge text lines into records. A wrapped product name produces a second
 * line with words only in the name column; those lines are appended to the
 * record above instead of becoming their own row.
 */
export function groupRecords(lines, columns, { startIndex = 0, stopPredicate = null } = {}) {
  const records = [];
  const anchorIdx = new Set(columns.map((c, i) => (ANCHOR_ROLES.includes(c.role) ? i : -1)).filter((i) => i >= 0));
  const nameIdx = new Set(columns.map((c, i) => (c.role === 'name' ? i : -1)).filter((i) => i >= 0));

  for (let li = startIndex; li < lines.length; li++) {
    const line = lines[li];
    if (stopPredicate && stopPredicate(line, li)) break;
    const buckets = bucketLine(line, columns);
    const hasAnchor = [...buckets.keys()].some((i) => anchorIdx.has(i));
    const hasName = [...buckets.keys()].some((i) => nameIdx.has(i));
    if (!hasAnchor) {
      if (hasName && records.length) {
        records[records.length - 1].lines.push(line);
        records[records.length - 1].buckets.push(buckets);
        continue;
      }
      continue;
    }
    records.push({ lines: [line], buckets: [buckets] });
  }
  return records;
}

/** Merge the per-line buckets of one record into one bucket per column. */
export function mergeRecordBuckets(record) {
  const merged = new Map();
  for (const b of record.buckets) {
    for (const [i, words] of b) {
      if (!merged.has(i)) merged.set(i, []);
      merged.get(i).push(...words);
    }
  }
  for (const [i, ws] of merged) ws.sort((a, b) => a.bbox[0] - b.bbox[0]);
  return merged;
}
