/**
 * Public surface of the Pharma Reader extraction engine.
 *
 * The engine is engine-agnostic: it consumes an OCR document
 *   { words: [{ text, conf, bbox: [x0,y0,x1,y1] }], width?, height? }
 * and returns invoice rows. Tesseract.js is one provider; a cloud vision model
 * only has to produce the same document shape.
 */
export { extractInvoice, FIELD_ROLES } from './extract/pipeline.js';
export { createCatalog } from './catalog/index.js';
export { scoreDocument, aggregate, SCORED_FIELDS, fieldMatches, alignRows } from './harness/score.js';
export { buildLines, buildColumnModel, refineColumnBoundaries, groupRecords } from './extract/geometry.js';
export { findHeader, registerLabels } from './extract/header.js';
export { clusterNumericCells, scoreRoles, completeColumns } from './extract/roles.js';
export { parseCell, unitFromName, joinWithSpacing } from './extract/fields.js';
export { detectTokenReversal, visualTokenToLogical, similarity } from './bidi.js';
export { normalizeArabic, normalizeForMatch, parseExpiry, repairNumberToken } from './normalize.js';
export { toGray, flatField, stretch, estimateSkew, upscale } from './preprocess/core.js';
export { ROLE_LABELS, UNIT_FORMS, REVIEW_THRESHOLD } from './lexicon.js';
