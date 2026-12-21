/**
 * The extraction pipeline: OCR document -> structured invoice rows.
 *
 * The engine only ever sees an OCR document ({words:[{text,conf,bbox}]}), never
 * an image, so swapping Tesseract for a cloud vision model means writing one
 * new provider and nothing else.
 */
import { stripControls } from '../normalize.js';
import { visualTokenToLogical, detectTokenReversal, similarity } from '../bidi.js';
import { ALL_LABELS, BOILERPLATE, UNIT_FORMS, TOTALS_WORDS, REVIEW_THRESHOLD } from '../lexicon.js';
import { buildLines, buildColumnModel, groupRecords, mergeRecordBuckets, refineColumnBoundaries } from './geometry.js';
import { findHeader } from './header.js';
import { clusterNumericCells, completeColumns, reconcileNameColumn } from './roles.js';
import { parseCell, unitFromName } from './fields.js';

export const FIELD_ROLES = ['name', 'code', 'qty', 'unit', 'price', 'discount', 'bonus', 'batch', 'expiry', 'total'];

const VOCAB = [...ALL_LABELS, ...BOILERPLATE, ...UNIT_FORMS];

function isTotalsLine(line) {
  if (line.words.length > 4) return false;
  return line.words.some((w) => TOTALS_WORDS.some((t) => similarity(w.text, t) >= 0.85));
}

/**
 * @param {{words:Array<{text:string,conf:number,bbox:number[]}>, width?:number, height?:number, engine?:object}} doc
 * @param {{catalog?:object, threshold?:number, debug?:boolean}} opts
 */
export function extractInvoice(doc, opts = {}) {
  const threshold = opts.threshold ?? REVIEW_THRESHOLD;
  const words = (doc.words || [])
    .map((w) => ({
      text: stripControls(w.text || '').trim(),
      conf: Number(w.conf) || 0,
      bbox: w.bbox.map(Number),
    }))
    .filter((w) => w.text && w.bbox.length === 4 && w.bbox[2] > w.bbox[0]);
  if (!words.length) throw new Error('OCR document contains no words');

  const pageWidth = doc.width || Math.max(...words.map((w) => w.bbox[2]));

  // 1. which order did the OCR engine emit Arabic in?
  const direction = detectTokenReversal(words.map((w) => w.text), VOCAB);
  const logical = direction.reversed
    ? words.map((w) => ({ ...w, text: visualTokenToLogical(w.text) }))
    : words;

  // 2. geometry: lines, then the header
  const lines = buildLines(logical);
  const header = findHeader(lines);

  const diagnostics = {
    wordCount: words.length,
    lineCount: lines.length,
    direction,
    headerFound: !!header,
    headerKind: header ? header.kind : null,
    headerLine: header ? header.lineIndex : null,
    orphanColumns: [],
    stopReason: null,
  };

  if (!header) {
    // No readable header: fall back to data-only column discovery.
    const clusters = clusterNumericCells(logical);
    const columns = completeColumns([], clusters, pageWidth);
    diagnostics.orphanColumns = columns.map((c) => ({ role: c.role, why: c.why }));
    const records = groupRecords(lines, columns, { stopPredicate: isTotalsLine });
    return {
      rows: buildRows(records, columns, threshold, opts),
      columns: columns.map(publicColumn),
      direction, diagnostics, meta: {},
    };
  }

  // 3. column model from the header, completed with inferred columns
  const headerCols = buildColumnModel(header.tokens, pageWidth);
  const bodyWords = logical.filter((w) => (w.bbox[1] + w.bbox[3]) / 2 > lines[header.lineIndex].y1);
  const clusters = clusterNumericCells(bodyWords);
  const catalogCodes = opts.catalog ? opts.catalog.codeSet : null;
  let columns = completeColumns(headerCols, clusters, pageWidth, { catalogCodes });
  const startIndex = header.lineIndex + (header.kind === 'pair' ? 2 : 1);
  columns = refineColumnBoundaries(columns, lines.slice(startIndex));
  // boundaries are re-cut once more, then the name column is settled last:
  // it is fitted to the run of product-name words, and a re-cut afterwards
  // would throw that fit away
  columns = refineColumnBoundaries(columns, lines.slice(startIndex));
  columns = reconcileNameColumn(columns, bodyWords);
  diagnostics.orphanColumns = columns
    .filter((c) => c.source === 'inferred')
    .map((c) => ({ role: c.role, center: Math.round(c.center), why: c.why }));

  // 4. records, then fields
  const records = groupRecords(lines, columns, {
    startIndex,
    stopPredicate: (line, li) => { const t = isTotalsLine(line); if (t) diagnostics.stopReason = 'totals_line'; return t; },
  });

  return {
    rows: buildRows(records, columns, threshold, opts),
    columns: columns.map(publicColumn),
    direction, diagnostics, meta: {},
  };
}

function publicColumn(c) {
  return {
    role: c.role, label: c.label, source: c.source,
    labelScore: Math.round((c.labelScore || 0) * 100) / 100,
    x0: Math.round(c.x0), x1: Math.round(c.x1),
    why: c.why || null,
  };
}

function buildRows(records, columns, threshold, opts) {
  const rows = [];
  // A field only earns a review flag if its column exists on this template.
  // His wholesale invoice has no product-code column at all, so flagging every
  // row for a missing code would train the pharmacist to ignore the flags.
  const hasColumn = new Set(columns.map((c) => c.role));
  for (const rec of records) {
    const merged = mergeRecordBuckets(rec);
    const cells = {};
    for (const [i, tokens] of merged) {
      const col = columns[i];
      if (!col) continue;
      if (!cells[col.role]) cells[col.role] = [];
      cells[col.role].push(...tokens);
    }
    // A product row must yield at least two real values. This drops the
    // totals block and the footer, which otherwise parse into a phantom row.
    const probe = {};
    for (const r of ['code', 'qty', 'price', 'batch', 'expiry', 'total']) {
      if (!cells[r] || !cells[r].length) continue;
      probe[r] = parseCell(r, cells[r], { reversed: false }).value;
    }
    const strongFields = Object.values(probe).filter((v) => v !== null && v !== undefined && v !== '').length;
    // a line carrying only a line total is kept: it belongs to a neighbouring
    // row (some templates print the total above its own row) and is attached
    // in attachOffsetTotals
    const totalOnly = strongFields === 1 && probe.total != null;
    if (strongFields < 2 && !totalOnly) continue;

    const fields = {};
    for (const role of FIELD_ROLES) {
      const tokens = cells[role] || [];
      if (role === 'unit') {
        const nameField = parseCell('name', cells.name || [], { reversed: false });
        const fromName = unitFromName(nameField.value);
        if (fromName) {
          fields.unit = { value: fromName, confidence: Math.min(0.95, nameField.confidence), flags: ['from_name'] };
        } else if (tokens.length) {
          fields.unit = parseCell('unit', tokens, { reversed: false });
        } else {
          fields.unit = { value: null, confidence: 0, flags: ['missing'] };
        }
        continue;
      }
      fields[role] = parseCell(role, tokens, { reversed: false });
    }

    const notes = crossCheckTotals(fields, cells);
    const reviewFields = FIELD_ROLES.filter((r) => {
      const f = fields[r];
      const columnExists = hasColumn.has(r);
      if (!f) return columnExists;
      if (!columnExists) return false;
      if (['name', 'code', 'qty', 'price'].includes(r) && f.value === null) return true;
      return f.confidence < threshold;
    });

    const required = ['name', 'code', 'qty', 'price'].filter((r) => fields[r]);
    const confidence = required.length
      ? Math.min(...required.map((r) => fields[r].confidence))
      : 0;

    const row = {
      fields,
      confidence: Math.round(confidence * 1000) / 1000,
      needsReview: reviewFields.length > 0,
      reviewFields,
      notes,
    };

    if (opts.catalog) {
      const suggestion = opts.catalog.suggest(fields.name ? fields.name.value : '', {
        code: fields.code ? fields.code.value : null,
      });
      row.catalog = suggestion;
    }
    rows.push(row);
  }
  return attachOffsetTotals(rows, threshold);
}

/**
 * Some templates print a row's total on the visual line above its own numbers
 * (his wholesale invoice does exactly this). Such a line yields a record with
 * nothing but a total; give that total to the neighbouring product row instead
 * of letting it become a row of its own.
 */
function attachOffsetTotals(rows, threshold) {
  const meaningful = (r) => ['name', 'code', 'qty', 'price', 'batch', 'expiry']
    .some((f) => r.fields[f] && r.fields[f].value !== null);
  const orphan = new Set();
  rows.forEach((r, i) => {
    if (!meaningful(r) && r.fields.total && r.fields.total.value !== null) orphan.add(i);
  });
  if (!orphan.size) return rows;

  for (const i of [...orphan]) {
    const total = rows[i].fields.total;
    const order = [];
    for (let k = i + 1; k < rows.length; k++) if (!orphan.has(k)) { order.push(k); break; }
    for (let k = i - 1; k >= 0; k--) if (!orphan.has(k)) { order.push(k); break; }
    const target = order.find((k) => !rows[k].fields.total || rows[k].fields.total.value === null);
    if (target === undefined) continue;
    rows[target].fields.total = total;
  }
  const kept = rows.filter((r, i) => !orphan.has(i));
  for (const r of kept) {
    r.reviewFields = FIELD_ROLES.filter((f) => {
      const fld = r.fields[f];
      if (!fld) return false;
      if (['name', 'code', 'qty', 'price'].includes(f) && fld.value === null) return true;
      return fld.confidence < threshold;
    });
    r.needsReview = r.reviewFields.length > 0;
  }
  return kept;
}

/**
 * qty x price x (1 - discount) should equal the printed line total.
 * A match raises confidence in the three fields that produced it; a mismatch
 * lowers it. This is the cheapest accuracy signal available on a real invoice.
 */
function crossCheckTotals(fields, cells) {
  const notes = [];
  const q = Number(fields.qty && fields.qty.value);
  const p = Number(fields.price && fields.price.value);
  const d = Number(fields.discount && fields.discount.value) || 0;
  const t = Number(fields.total && fields.total.value);
  if (!isFinite(q) || !isFinite(p) || !isFinite(t) || t <= 0) return notes;
  const expected = q * p * (1 - d / 100);
  const diff = Math.abs(expected - t);
  const tol = Math.max(0.03, t * 0.01);
  if (diff <= tol) {
    for (const r of ['qty', 'price', 'discount']) {
      if (fields[r] && fields[r].value !== null) {
        fields[r].confidence = Math.min(1, fields[r].confidence + 0.08);
        fields[r].flags.push('total_verified');
      }
    }
    notes.push('total_verified');
  } else {
    for (const r of ['qty', 'price', 'discount']) {
      if (fields[r] && fields[r].value !== null) fields[r].confidence *= 0.9;
    }
    notes.push('total_mismatch');
  }
  return notes;
}
