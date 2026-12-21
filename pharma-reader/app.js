import { extractInvoice } from './engine/index.js';
import { createCatalog } from './engine/catalog/index.js';
import { toGray, flatField, stretch, estimateSkew } from './engine/preprocess/core.js';
import { extractWithGemini, DEFAULT_MODEL } from './engine/ocr/gemini.js';
import * as Lic from './license.js';
import * as Store from './store.js';

/* ------------------------------------------------------------------ state */
const FIELDS = [
  { key: 'name', label: 'اسم الصنف', type: 'text', wide: true },
  { key: 'qty', label: 'الكمية', type: 'num' },
  { key: 'price', label: 'السعر', type: 'num' },
  { key: 'discount', label: 'الخصم %', type: 'num' },
  { key: 'bonus', label: 'البونص', type: 'num', extra: true },
  { key: 'batch', label: 'التشغيلة', type: 'text', extra: true },
  { key: 'expiry', label: 'الصلاحية', type: 'text', extra: true },
  { key: 'code', label: 'الكود', type: 'text', extra: true },
  { key: 'unit', label: 'الوحدة', type: 'text', extra: true },
];

const COLUMN_CHOICES = [
  ['name', 'اسم الصنف'], ['nameEn', 'الاسم بالإنجليزية'], ['code', 'الكود'], ['qty', 'الكمية'],
  ['unit', 'الوحدة'], ['price', 'السعر'], ['discount', 'الخصم'], ['bonus', 'البونص'],
  ['batch', 'التشغيلة'], ['expiry', 'الصلاحية'], ['total', 'إجمالي السطر'],
];

// Hard limits. Nothing outside these may reach the running total: a single
// garbage multiply is what turned a bad scan into a total of -970,862,643,222,979.80.
const LIMITS = {
  qty: [1, 9999],
  price: [0.01, 1000000],
  discount: [0, 100],
  totalCap: 1000000000,
};

const state = {
  step: 1,
  images: [],
  rows: [],
  invoiceTotal: '',
  columns: ['name', 'code', 'qty', 'price', 'discount', 'bonus', 'batch', 'expiry'],
  format: 'csv',
  delimiter: ',',
  expanded: new Set(),
  license: null,
  settings: { apiKey: '', reader: 'auto' },
  catalog: null,
  worker: null,
  busy: false,
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];
const money = (n) => (Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const uid = () => Math.random().toString(36).slice(2, 9);

/* ------------------------------------------------------------------ boot */
async function boot() {
  try {
    const cat = await fetch('data/catalog.json').then((r) => r.json());
    state.catalog = createCatalog(cat.items || []);
  } catch {
    state.catalog = createCatalog([]);
  }

  const draft = Store.loadDraft();
  if (draft && Array.isArray(draft.rows)) {
    // A draft written by an older build can be missing fields this build
    // expects; fill them in rather than letting the review screen throw.
    state.rows = draft.rows.map(normalizeStoredRow).filter(Boolean);
    state.invoiceTotal = draft.invoiceTotal || '';
  }
  const cols = Store.loadColumns();
  if (cols) state.columns = cols;
  const settings = Store.loadSettings();
  if (settings) state.settings = { ...state.settings, ...settings };

  // A setup link can carry the key in its fragment (#k=...). A fragment is never
  // sent to the server, so the key stays out of the published app; it is saved
  // on this device and stripped from the address bar.
  try {
    const m = /[#&]k=([^&]+)/.exec(location.hash || '');
    if (m) {
      const k = decodeURIComponent(m[1]).trim();
      if (k) {
        state.settings.apiKey = k;
        Store.saveSettings(state.settings);
        history.replaceState(null, '', location.pathname + location.search);
      }
    }
  } catch {}

  wireUi();
  await refreshLicense();
}

async function refreshLicense() {
  const st = await Lic.licenseState();
  state.license = st;
  const gate = $('#gate');
  const app = $('#app');

  // Only a valid licence opens the app. Expired and rolled-back clocks lock it
  // to the gate, which still offers an export of whatever is already saved.
  if (st.status === 'valid') {
    gate.classList.add('hidden');
    app.classList.remove('hidden');
    renderLicChip();
    renderAll();
  } else {
    gate.classList.remove('hidden');
    app.classList.add('hidden');
    showGate(st);
  }
}

function showGate(st) {
  const title = $('#gateTitle');
  const body = $('#gateBody');
  const err = $('#gateError');
  const exportBtn = $('#gateExportBtn');
  $('#licenseInput').value = Lic.storedCode();

  const msgs = {
    none: ['تفعيل النسخة', 'الصق كود الترخيص الذي وصلك من الموزّع لتفعيل التطبيق على هذا الجهاز.'],
    invalid: ['كود غير صالح', 'الكود غير صالح على هذا الجهاز. تأكد إنك نسخته كامل.'],
    expired: ['انتهى الترخيص', 'الاشتراك انتهى. تقدر تصدّر اللي عندك، وللتجديد تواصل مع الموزّع.'],
    clock: ['تاريخ الجهاز غير مضبوط', 'تاريخ الجهاز رجع لورا. اضبط التاريخ تلقائيًا ثم افتح التطبيق تاني.'],
  };
  const [t, b] = msgs[st.status] || msgs.none;
  title.textContent = t;
  body.textContent = b;

  if (st.status === 'expired' && st.payload) {
    body.textContent = `اشتراك ${st.payload.pharmacy} انتهى في ${st.payload.expires}. تقدر تصدّر بياناتك، والتجديد عبر الموزّع.`;
  }
  if (st.status === 'invalid') {
    const reasons = {
      signature: 'التوقيع الرقمي لا يطابق هذا التطبيق.',
      format: 'صيغة الكود غير صحيحة.',
      payload: 'بيانات الكود ناقصة.',
      crypto: 'المتصفح لا يدعم التحقق من التوقيع.',
    };
    err.textContent = reasons[st.reason] || 'تعذّر التحقق من الكود.';
    err.classList.remove('hidden');
  } else {
    err.classList.add('hidden');
  }
  exportBtn.classList.toggle('hidden', !(state.rows && state.rows.length));
}

/* ------------------------------------------------------------------ ui wiring */
function wireUi() {
  $('#activateBtn').addEventListener('click', async () => {
    const code = $('#licenseInput').value;
    const res = await Lic.verifyCode(code);
    if (!res.ok) {
      $('#gateError').textContent = 'الكود غير صالح. تأكد إنك نسخته كامل من غير مسافات زيادة.';
      $('#gateError').classList.remove('hidden');
      return;
    }
    Lic.saveCode(code);
    await refreshLicense();
  });

  $('#gateExportBtn').addEventListener('click', () => download());

  $('#licChip').addEventListener('click', () => {
    const st = state.license;
    if (!st || !st.payload) return;
    const left = st.daysLeft;
    showToast(`${st.payload.pharmacy} — باقي ${left} يوم`);
  });

  $('#settingsBtn').addEventListener('click', openSettings);
  $('#closeSettings').addEventListener('click', () => $('#settingsSheet').classList.add('hidden'));
  $('#settingsSheet').addEventListener('click', (e) => {
    if (e.target.id === 'settingsSheet') $('#settingsSheet').classList.add('hidden');
  });
  $('#readerSeg').addEventListener('click', (e) => {
    const b = e.target.closest('.seg-btn');
    if (!b) return;
    state.settings.reader = b.dataset.reader;
    renderSettings();
  });
  $('#saveSettings').addEventListener('click', () => {
    state.settings.apiKey = $('#apiKey').value.trim();
    Store.saveSettings(state.settings);
    setSettingsMsg('تم الحفظ', true);
  });
  $('#testKey').addEventListener('click', testKey);

  $('#addBtn').addEventListener('click', () => $('#fileInput').click());
  $('#fileInput').addEventListener('change', (e) => addFiles([...e.target.files]));
  $('#readBtn').addEventListener('click', () => readAll());
  $('#toReviewBtn').addEventListener('click', () => go(3));
  $('#toExportBtn').addEventListener('click', () => go(4));
  $('#addRowBtn').addEventListener('click', () => { addManualRow(); renderRows(); });
  $('#expandAllBtn').addEventListener('click', () => {
    const all = $$('.row-card').every((c) => c.dataset.expanded === '1');
    state.expanded = all ? new Set() : new Set(state.rows.map((r) => r.id));
    renderRows();
    $('#expandAllBtn').textContent = all ? 'إظهار كل الحقول' : 'إخفاء الحقول الزيادة';
  });
  $('#downloadBtn').addEventListener('click', () => download());
  $('#resetBtn').addEventListener('click', resetAll);

  $('#invoiceTotal').addEventListener('input', (e) => {
    state.invoiceTotal = e.target.value;
    updateTotals();
    persist();
  });

  $$('.tab').forEach((t) => t.addEventListener('click', () => go(Number(t.dataset.goto))));

  $('#formatSeg').addEventListener('click', (e) => {
    const b = e.target.closest('.seg-btn');
    if (!b) return;
    state.format = b.dataset.format;
    $$('#formatSeg .seg-btn').forEach((x) => x.classList.toggle('active', x === b));
    renderExport();
  });
  $('#delimiter').addEventListener('change', (e) => { state.delimiter = e.target.value; });

  $('#rowsList').addEventListener('input', onFieldInput);
  $('#rowsList').addEventListener('click', onRowClick);
  $('#rowsList').addEventListener('keydown', onRowKey);
}

/* ------------------------------------------------------------------ settings */
function openSettings() {
  $('#apiKey').value = state.settings.apiKey || '';
  setSettingsMsg('');
  renderSettings();
  $('#settingsSheet').classList.remove('hidden');
}

function renderSettings() {
  const reader = state.settings.reader || 'auto';
  $$('#readerSeg .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.reader === reader));
  $('#apiKey').placeholder = state.settings.apiKey
    ? 'المفتاح محفوظ — الصق مفتاح جديد لتغييره' : 'AIza...';
}

function setSettingsMsg(text, ok = false) {
  const el = $('#settingsMsg');
  el.textContent = text;
  el.className = 'tiny ' + (text ? (ok ? 'settings-ok' : 'settings-bad') : '');
}

async function testKey() {
  const key = $('#apiKey').value.trim() || state.settings.apiKey;
  if (!key) { setSettingsMsg('الصق المفتاح الأول'); return; }
  setSettingsMsg('بجرّب…');
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key)}`);
    if (res.ok) setSettingsMsg('المفتاح شغال', true);
    else if (res.status === 400 || res.status === 403) setSettingsMsg('المفتاح غير صحيح');
    else setSettingsMsg(`رد غير متوقع من جوجل (${res.status})`);
  } catch {
    setSettingsMsg('مش قادر يوصل للإنترنت');
  }
}

const cloudEnabled = () =>
  state.settings.reader !== 'local' && !!state.settings.apiKey && navigator.onLine;

function cloudErrorText(err) {
  const status = err && err.status;
  if (status === 400 || status === 403) return 'المفتاح غير صحيح — رجعت للقارئ المحلي';
  if (status === 429) return 'تجاوز حد الاستخدام — رجعت للقارئ المحلي';
  if (err && err.message === 'gemini_bad_json') return 'رد السحابة غير مفهوم — رجعت للقارئ المحلي';
  return 'تعذّر الاتصال بالسحابة — رجعت للقارئ المحلي';
}

/** Turn one validated cloud line into a review row. */
function rowFromStructured(fields) {
  const out = {};
  for (const f of FIELDS) {
    const src = fields[f.key] || { value: '', confidence: 0, flags: ['missing'] };
    out[f.key] = { value: String(src.value ?? ''), confidence: src.confidence, flags: src.flags || [] };
  }
  out.nameEn = { value: String((fields.nameEn && fields.nameEn.value) || ''), confidence: 1, flags: [] };
  const reviewFields = FIELDS.filter((f) => {
    const fld = out[f.key];
    if (!fld.value && f.extra) return false;
    if (!fld.value && ['name', 'qty', 'price'].includes(f.key)) return true;
    return fld.confidence < 0.75 || (fld.flags || []).length > 0;
  }).map((f) => f.key);
  return {
    id: uid(),
    fields: out,
    printedTotal: typeof fields.printedTotal === 'number' ? fields.printedTotal : null,
    needsReview: reviewFields.length > 0,
    reviewFields,
    catalog: state.catalog ? state.catalog.suggest(out.name.value, { code: out.code.value || null }) : null,
  };
}

/* ------------------------------------------------------------------ step 1 */
function addFiles(files) {
  for (const file of files) {
    if (!file.type.startsWith('image/')) continue;
    state.images.push({
      id: uid(), file, url: URL.createObjectURL(file),
      name: file.name || 'صورة', size: file.size, status: 'queued', words: 0, rows: 0,
    });
  }
  renderInvoices();
}

function renderInvoices() {
  const list = $('#invoiceList');
  list.innerHTML = state.images.map((im) => `
    <div class="invoice-item" data-id="${im.id}">
      <img class="invoice-thumb" src="${im.url}" alt="">
      <div class="invoice-meta">
        <div class="invoice-name">${escapeHtml(im.name)}</div>
        <div class="invoice-size">${(im.size / 1024).toFixed(0)} ك.ب${im.status === 'done' ? ` — ${im.rows} سطر` : ''}</div>
      </div>
      <button class="icon-btn" data-act="remove" aria-label="حذف">✕</button>
    </div>`).join('');

  list.querySelectorAll('[data-act="remove"]').forEach((b) => {
    b.addEventListener('click', (e) => {
      const id = e.target.closest('.invoice-item').dataset.id;
      state.images = state.images.filter((x) => x.id !== id);
      renderInvoices();
    });
  });

  const n = state.images.length;
  $('#readBtn').disabled = n === 0;
  $('#addHint').textContent = n ? `${n} صورة جاهزة` : 'لا توجد صور بعد';
}

/* ------------------------------------------------------------------ step 2 */
async function getWorker() {
  if (state.worker) return state.worker;
  const base = new URL('.', location.href).href;
  const worker = await Tesseract.createWorker('ara+eng', 1, {
    workerPath: `${base}vendor/worker.min.js`,
    corePath: `${base}vendor`,
    langPath: `${base}vendor/tessdata`,
    gzip: false,
    workerBlobURL: false,
    logger: (m) => { if (m.status === 'recognizing text') setProgressLabel(m.progress); },
  });
  await worker.setParameters({ tessedit_pageseg_mode: '3' });
  state.worker = worker;
  return worker;
}

function setProgressLabel(p) {
  const pct = Math.round((p || 0) * 100);
  $('#progressLabel').textContent = `${pct}٪`;
}

async function imageToCanvas(file, maxWidth = 2400) {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, maxWidth / bmp.width);
  const w = Math.round(bmp.width * scale);
  const h = Math.round(bmp.height * scale);
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  canvas.getContext('2d', { willReadFrequently: true }).drawImage(bmp, 0, 0, w, h);
  return canvas;
}

async function preprocess(file) {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(3, Math.max(1, 1600 / bmp.width));
  const w = Math.round(bmp.width * scale);
  const h = Math.round(bmp.height * scale);
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0, w, h);

  const img = ctx.getImageData(0, 0, w, h);
  let gray = toGray(img.data, w, h, 4);
  gray = flatField(gray, w, h, { radius: 0.02, target: 245 });
  gray = stretch(gray, { lo: 0.02, hi: 0.985 });
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    const v = Math.max(0, Math.min(255, gray[i] | 0));
    img.data[p] = v; img.data[p + 1] = v; img.data[p + 2] = v; img.data[p + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);

  const skew = estimateSkew(gray, w, h);
  if (Math.abs(skew) >= 0.4) {
    const rot = document.createElement('canvas');
    rot.width = w; rot.height = h;
    const r = rot.getContext('2d');
    r.fillStyle = '#fff'; r.fillRect(0, 0, w, h);
    r.translate(w / 2, h / 2);
    r.rotate((-skew * Math.PI) / 180);
    r.drawImage(canvas, -w / 2, -h / 2);
    return { canvas: rot, skew };
  }
  return { canvas, skew };
}

async function readAll() {
  if (state.busy || !state.images.length) return;
  state.busy = true;
  go(2);
  $('#toReviewBtn').classList.add('hidden');
  renderRead();

  try {
    let worker = null;
    const localWorker = async () => { if (!worker) worker = await getWorker(); return worker; };
    const useCloud = cloudEnabled();
    let done = 0;
    for (const im of state.images) {
      im.status = 'reading';
      renderRead();
      try {
        let usedCloud = false;
        if (useCloud) {
          try {
            const res = await extractWithGemini({ file: im.file, apiKey: state.settings.apiKey });
            for (const r of res.rows) state.rows.push(rowFromStructured(r));
            im.rows = res.rows.length;
            im.words = res.meta.lines;
            im.pass = 'gemini';
            if (!state.invoiceTotal && res.invoiceTotal) {
              state.invoiceTotal = String(res.invoiceTotal);
              $('#invoiceTotal').value = state.invoiceTotal;
            }
            im.status = res.rows.length ? 'done' : 'failed';
            if (!res.rows.length) im.note = 'السحابة مالقيتش سطور';
            usedCloud = true;
          } catch (err) {
            console.warn('cloud read failed', err);
            im.note = cloudErrorText(err);
          }
        }
        if (!usedCloud) {
          const res = await readOne(await localWorker(), im.file);
          im.words = res.words;
          im.rows = res.out.rows.length;
          im.pass = res.pass;
          for (const r of res.out.rows) state.rows.push(toRow(r));
          im.status = res.out.rows.length ? 'done' : 'failed';
          if (!res.out.rows.length) im.note = 'مالقاش سطور — جرّب صورة أوضح';
        }
      } catch (err) {
        console.error(err);
        im.status = 'failed';
        im.note = 'تعذّرت القراءة';
      }
      done++;
      $('#progressBar').style.width = `${Math.round((done / state.images.length) * 100)}%`;
      renderRead();
    }
    persist();
    $('#toReviewBtn').classList.remove('hidden');
    if (!state.rows.length) showToast('مالقاش سطور — جرّب صورة أوضح');
  } finally {
    state.busy = false;
    renderReview();
    renderExport();
  }
}

async function ocrCanvas(worker, canvas) {
  const { data } = await worker.recognize(canvas, {}, { blocks: true });
  const words = [];
  for (const b of data.blocks || [])
    for (const p of b.paragraphs || [])
      for (const l of p.lines || [])
        for (const w of l.words || []) {
          const t = (w.text || '').trim();
          if (!t) continue;
          words.push({ text: t, conf: w.confidence, bbox: [w.bbox.x0, w.bbox.y0, w.bbox.x1, w.bbox.y1] });
        }
  return { words, width: canvas.width, height: canvas.height };
}

const usable = (out, words) => out.diagnostics.headerFound && out.rows.length >= 2 && words.length >= 60;

/**
 * Read one page. The raw pass is tried first and the conditioned pass only
 * when the raw read failed: measured on the accuracy ladder, flat-fielding a
 * clean scan costs accuracy, while it is the only thing that rescues a shadowed
 * or badly lit photo. So conditioning is a fallback, not a default.
 */
async function readOne(worker, file) {
  const raw = await imageToCanvas(file);
  const doc1 = await ocrCanvas(worker, raw);
  const out1 = extractInvoice(doc1, { catalog: state.catalog });
  if (usable(out1, doc1.words)) return { out: out1, words: doc1.words.length, pass: 'raw' };

  const { canvas } = await preprocess(file);
  const doc2 = await ocrCanvas(worker, canvas);
  const out2 = extractInvoice(doc2, { catalog: state.catalog });
  const better = (out2.rows.length > out1.rows.length) ||
    (out2.diagnostics.headerFound && !out1.diagnostics.headerFound);
  return better
    ? { out: out2, words: doc2.words.length, pass: 'conditioned' }
    : { out: out1, words: doc1.words.length, pass: 'raw' };
}

function renderRead() {
  const list = $('#readList');
  list.innerHTML = state.images.map((im) => {
    const cls = im.status === 'done' ? 'done' : im.status === 'failed' ? 'failed' : '';
    const stat = im.status === 'queued' ? 'في الانتظار'
      : im.status === 'reading' ? 'جاري القراءة…'
      : im.status === 'failed' ? (im.note || 'فشلت')
      : `${im.pass === 'gemini' ? 'سحابي' : 'محلي'} · ${im.rows} سطر`;
    return `<div class="read-item ${cls}"><span class="dot"></span>
      <span>${escapeHtml(im.name)}</span><span class="stat">${stat}</span></div>`;
  }).join('');
  const doneCount = state.images.filter((i) => i.status === 'done' || i.status === 'failed').length;
  const pct = state.images.length ? Math.round((doneCount / state.images.length) * 100) : 0;
  $('#progressBar').style.width = `${pct}%`;
  $('#progressLabel').textContent = `${pct}٪`;
}

/* ------------------------------------------------------------------ rows */
function toRow(r) {
  const fields = {};
  for (const f of FIELDS) {
    const src = r.fields[f.key];
    fields[f.key] = src
      ? { value: src.value === null ? '' : String(src.value), confidence: src.confidence, flags: src.flags || [] }
      : { value: '', confidence: 0, flags: ['missing'] };
  }
  fields.nameEn = { value: '', confidence: 1, flags: [] };
  return {
    id: uid(),
    fields,
    needsReview: r.needsReview,
    reviewFields: r.reviewFields || [],
    catalog: r.catalog || null,
  };
}

/** Make a stored row safe to render, whatever shape it was saved in. */
function normalizeStoredRow(row) {
  if (!row || typeof row !== 'object') return null;
  const fields = {};
  for (const f of FIELDS) {
    const src = (row.fields && row.fields[f.key]) || {};
    fields[f.key] = {
      value: src.value === null || src.value === undefined ? '' : String(src.value),
      confidence: typeof src.confidence === 'number' ? src.confidence : 1,
      flags: Array.isArray(src.flags) ? src.flags : [],
    };
  }
  return {
    id: row.id || uid(),
    fields,
    printedTotal: typeof row.printedTotal === 'number' ? row.printedTotal : null,
    needsReview: !!row.needsReview,
    reviewFields: Array.isArray(row.reviewFields) ? row.reviewFields : [],
    catalog: row.catalog || null,
  };
}

function addManualRow() {
  const fields = {};
  for (const f of FIELDS) fields[f.key] = { value: '', confidence: 1, flags: [] };
  state.rows.push({ id: uid(), fields, needsReview: false, reviewFields: [], catalog: null, manual: true });
  persist();
}

function fieldReason(field) {
  const f = field.flags || [];
  if (f.includes('missing')) return ['الحقل فاضي — القارئ ما لقاهوش', 'err'];
  if (f.includes('unparsed_number')) return ['القيمة الرقمية غير مفهومة', 'err'];
  if (f.includes('unparsed_expiry')) return ['التاريخ غير مفهوم — اكتبه بالشكل 12/2027', 'err'];
  if (f.includes('out_of_range')) return ['الرقم خارج المدى المتوقع', 'err'];
  if (f.includes('repaired')) return ['اتصلحت أحرف في الرقم أثناء القراءة — راجعه', 'warn'];
  if (f.includes('extracted_digits')) return ['استخرجت أرقام من خانة مخلوطة — راجعها', 'warn'];
  if (f.includes('suspicious_format')) return ['شكل الكود غير معتاد', 'warn'];
  if (f.includes('inferred_blank')) return ['الخانة فاضية في الفاتورة — اتحسبت صفر', 'warn'];
  if (f.includes('from_name')) return ['الوحدة مستخرجة من اسم الصنف', 'warn'];
  if (field.confidence < 0.75) return [`ثقة القراءة منخفضة (${Math.round(field.confidence * 100)}٪)`, 'warn'];
  return null;
}

function confClass(field) {
  if (field.confidence >= 0.85) return '';
  if (field.confidence >= 0.7) return 'warn';
  return 'err';
}

function renderRows() {
  const list = $('#rowsList');
  if (!state.rows.length) {
    list.innerHTML = `<div class="card"><div class="kv"><span>لا توجد سطور بعد — اقرأ فاتورة أو أضف سطر يدوي.</span></div></div>`;
    $('#reviewCount').textContent = '٠ سطر';
    return;
  }
  list.innerHTML = state.rows.map((row, i) => {
    const expanded = state.expanded.has(row.id);
    const flagged = row.reviewFields.filter((f) => f !== 'unit').length;
    const visible = FIELDS.filter((f) => !f.extra || expanded || (row.fields[f.key] && row.fields[f.key].value));
    const body = visible.map((f) => {
      const field = row.fields[f.key];
      const reason = fieldReason(field);
      const showWhy = expanded && reason;
      const input = `<input class="input ${f.type === 'num' ? 'num' : ''} ${confClass(field)}"
          data-row="${row.id}" data-f="${f.key}" data-num="${f.type === 'num' ? 1 : 0}"
          value="${escapeAttr(field.value)}" ${f.type === 'num' ? 'inputmode="decimal"' : ''}
          placeholder="">`;
      const why = showWhy ? `<div class="field-why ${reason[1] === 'err' ? 'err' : ''}">${reason[0]}</div>` : '';
      return `<div class="field" data-wide="${f.wide ? 1 : 0}">
        <label class="field-label">${f.label}</label>${input}${why}</div>`;
    });

    // name first, then numeric groups, then the extras
    const nameField = body.shift();
    const groups = [];
    for (let k = 0; k < body.length; k += 3) groups.push(body.slice(k, k + 3));

    const cat = row.catalog && row.catalog.best
      ? `<button class="cat-chip" data-act="accept-cat">${escapeHtml(row.catalog.best.name)} <span class="code">${escapeHtml(row.catalog.best.code)}</span></button>`
      : '';

    return `<div class="row-card ${flagged ? 'flagged' : ''}" data-id="${row.id}" data-expanded="${expanded ? 1 : 0}">
      <div class="row-head">
        <span class="row-no">${i + 1}</span>
        <span class="row-title">${escapeHtml(row.fields.name.value || row.fields.code.value || 'سطر بدون اسم')}</span>
        ${flagged ? `<span class="row-flag">${flagged} حقل للمراجعة</span>` : ''}
        <button class="icon-btn" data-act="del" aria-label="حذف السطر">🗑</button>
      </div>
      <div class="row-body">
        ${nameField}
        ${cat}
        ${groups.map((g) => `<div class="grid3">${g.join('')}</div>`).join('')}
      </div>
    </div>`;
  }).join('');

  const flaggedTotal = state.rows.filter((r) => r.needsReview).length;
  $('#reviewCount').textContent = `${state.rows.length} سطر${flaggedTotal ? ` · ${flaggedTotal} يحتاج مراجعة` : ''}`;
  updateTotals();
}

/**
 * Decide whether a row may contribute to the running total.
 * A row counts only if it has a name and every number is inside its limit;
 * anything else is "incomplete" and the total says so instead of printing a
 * number that looks like a bug.
 */
function evaluateRow(row) {
  const name = String(row.fields.name.value || '').trim();
  const qtyRaw = String(row.fields.qty.value ?? '').trim();
  const priceRaw = String(row.fields.price.value ?? '').trim();
  const discRaw = String(row.fields.discount.value ?? '').trim();
  const q = qtyRaw === '' ? NaN : Number(qtyRaw);
  const p = priceRaw === '' ? NaN : Number(priceRaw);
  const d = discRaw === '' ? 0 : Number(discRaw);
  const problems = [];
  if (name.length < 2) problems.push('no_name');
  if (!isFinite(q) || q < LIMITS.qty[0] || q > LIMITS.qty[1]) problems.push('qty');
  if (!isFinite(p) || p < LIMITS.price[0] || p > LIMITS.price[1]) problems.push('price');
  if (!isFinite(d) || d < LIMITS.discount[0] || d > LIMITS.discount[1]) problems.push('discount');
  const printed = Number(row.printedTotal);
  const hasPrinted = isFinite(printed) && printed > 0 && printed <= LIMITS.totalCap;
  const amount = problems.length ? 0 : (hasPrinted ? printed : q * p * (1 - d / 100));
  return { amount, valid: problems.length === 0 && amount <= LIMITS.totalCap, problems, hasPrinted };
}

function lineTotal(row) {
  return evaluateRow(row).amount;
}

function updateTotals() {
  let sum = 0, validRows = 0, incomplete = 0;
  for (const row of state.rows) {
    const e = evaluateRow(row);
    if (e.valid) { sum += e.amount; validRows++; } else incomplete++;
  }
  const delta = $('#sumDelta');
  const printed = Number(String(state.invoiceTotal).replace(/[^\d.]/g, ''));

  if (incomplete > 0) {
    // never print a number here: with incomplete lines any sum is a guess
    $('#sumLines').textContent = '—';
    delta.className = 'sum-delta bad';
    delta.textContent = `المجموع غير مكتمل — ${incomplete} من ${state.rows.length} سطر ناقص أو غير صالح`;
  } else if (!state.rows.length) {
    $('#sumLines').textContent = '0.00';
    delta.className = 'sum-delta';
    delta.textContent = 'لا توجد سطور';
  } else {
    $('#sumLines').textContent = money(sum);
    if (!state.invoiceTotal || !isFinite(printed) || printed === 0) {
      delta.className = 'sum-delta';
      delta.textContent = 'اكتب إجمالي الفاتورة للمطابقة';
    } else if (printed < 0) {
      delta.className = 'sum-delta bad';
      delta.textContent = 'إجمالي الفاتورة لا يكون سالبًا';
    } else {
      const diff = sum - printed;
      if (Math.abs(diff) < 0.02) {
        delta.className = 'sum-delta ok';
        delta.textContent = 'المجموع مطابق لإجمالي الفاتورة ✓';
      } else {
        delta.className = 'sum-delta bad';
        delta.textContent = `فرق ${money(Math.abs(diff))} ${diff > 0 ? '(المجموع أكبر)' : '(المجموع أقل)'}`;
      }
    }
  }

  const flagged = state.rows.filter((r) => r.needsReview).length;
  $('#expRows').textContent = state.rows.length;
  $('#expTotal').textContent = incomplete > 0 ? 'غير مكتمل' : money(sum);
  $('#expReview').textContent = flagged;
}

function onFieldInput(e) {
  const input = e.target.closest('.input');
  if (!input) return;
  if (input.dataset.num === '1') {
    // keep a numeric field numeric; pasted or OCR'd text has no business here
    const cleaned = input.value.replace(/[^\d.]/g, '').replace(/(\..*)\./g, '$1');
    if (cleaned !== input.value) input.value = cleaned;
  }
  const row = state.rows.find((r) => r.id === input.dataset.row);
  if (!row) return;
  const key = input.dataset.f;
  row.fields[key] = { value: input.value, confidence: 1, flags: [] };
  row.reviewFields = row.reviewFields.filter((f) => f !== key);
  row.needsReview = row.reviewFields.length > 0;
  const card = input.closest('.row-card');
  if (key === 'name') card.querySelector('.row-title').textContent = input.value || 'سطر بدون اسم';
  input.classList.remove('warn', 'err');
  updateTotals();
  persist();
}

function onRowClick(e) {
  const del = e.target.closest('[data-act="del"]');
  if (del) {
    const id = del.closest('.row-card').dataset.id;
    state.rows = state.rows.filter((r) => r.id !== id);
    renderRows(); persist();
    return;
  }
  const cat = e.target.closest('[data-act="accept-cat"]');
  if (cat) {
    const card = cat.closest('.row-card');
    const row = state.rows.find((r) => r.id === card.dataset.id);
    if (row && row.catalog && row.catalog.best) {
      row.fields.code.value = row.catalog.best.code;
      row.fields.code.confidence = 1;
      row.fields.code.flags = [];
      row.reviewFields = row.reviewFields.filter((f) => f !== 'code');
      row.needsReview = row.reviewFields.length > 0;
      renderRows(); persist();
      showToast('تم اعتماد الكود');
    }
  }
}

function onRowKey(e) {
  if (e.key !== 'Enter') return;
  const input = e.target.closest('.input');
  if (!input) return;
  e.preventDefault();
  const inputs = $$('.rows-list .input');
  const i = inputs.indexOf(input);
  const next = inputs[i + 1];
  if (next) { next.focus(); next.select && next.select(); }
  else input.blur();
}

/* ------------------------------------------------------------------ step 4 */
function renderExport() {
  const picker = $('#columnPicker');
  const hasEn = state.rows.some((r) => r.fields.nameEn && r.fields.nameEn.value);
  const choices = COLUMN_CHOICES.filter(([k]) => k !== 'nameEn' || hasEn);
  picker.innerHTML = choices.map(([k, label]) =>
    `<button class="chip ${state.columns.includes(k) ? 'on' : ''}" data-col="${k}">${label}</button>`).join('');
  picker.querySelectorAll('[data-col]').forEach((b) => {
    b.addEventListener('click', () => {
      const k = b.dataset.col;
      state.columns = state.columns.includes(k)
        ? state.columns.filter((x) => x !== k)
        : [...state.columns, k];
      Store.saveColumns(state.columns);
      renderExport();
    });
  });
  $$('#formatSeg .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.format === state.format));
  $('#delimiter').value = state.delimiter;
  updateTotals();
}

function csvCell(v) {
  const s = String(v ?? '');
  return /[",;\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function buildCsv() {
  const delim = state.delimiter === '\\t' ? '\t' : state.delimiter;
  const head = state.columns.map((k) => COLUMN_CHOICES.find((c) => c[0] === k)?.[1] || k);
  const lines = [head.map(csvCell).join(delim)];
  for (const row of state.rows) {
    lines.push(state.columns.map((k) => {
      if (k === 'total') return csvCell(lineTotal(row).toFixed(2));
      if (k === 'nameEn') return csvCell(row.fields.nameEn ? row.fields.nameEn.value : '');
      return csvCell(row.fields[k] ? row.fields[k].value : '');
    }).join(delim));
  }
  return '\uFEFF' + lines.join('\r\n');
}

function buildJson() {
  return JSON.stringify({
    exportedAt: new Date().toISOString(),
    pharmacy: state.license?.payload?.pharmacy || null,
    invoiceTotal: state.invoiceTotal || null,
    sumOfLines: state.rows.reduce((s, r) => s + lineTotal(r), 0),
    rows: state.rows.map((r) => {
      const o = {};
      for (const [k, v] of Object.entries(r.fields)) o[k] = v.value;
      o.lineTotal = lineTotal(r).toFixed(2);
      o.needsReview = r.needsReview;
      return o;
    }),
  }, null, 2);
}

function download() {
  if (!state.rows.length) { showToast('لا توجد سطور للتصدير'); return; }
  const isCsv = state.format === 'csv';
  const body = isCsv ? buildCsv() : buildJson();
  const blob = new Blob([body], { type: isCsv ? 'text/csv;charset=utf-8' : 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  a.download = `pharma-reader-${stamp}.${isCsv ? 'csv' : 'json'}`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  showToast('تم تنزيل الملف');
}

/* ------------------------------------------------------------------ misc */
function go(step) {
  state.step = step;
  $$('.step').forEach((s) => s.classList.toggle('active', Number(s.dataset.step) === step));
  $$('.tab').forEach((t) => t.classList.toggle('active', Number(t.dataset.goto) === step));
  if (step === 3) renderReview();
  if (step === 4) renderExport();
  window.scrollTo({ top: 0 });
}

function renderReview() {
  renderRows();
  $('#invoiceTotal').value = state.invoiceTotal || '';
  updateTotals();
}

function renderAll() {
  renderInvoices();
  renderRead();
  renderReview();
  renderExport();
  go(state.step || 1);
}

function renderLicChip() {
  const chip = $('#licChip');
  const st = state.license;
  if (!st || !st.payload) { chip.textContent = 'غير مفعّل'; chip.classList.add('warn'); return; }
  const d = st.daysLeft;
  chip.textContent = d > 0 ? `متبقي ${d} يوم` : 'منتهي';
  chip.classList.toggle('warn', d <= 7);
}

function persist() {
  Store.saveDraft({
    rows: state.rows,
    invoiceTotal: state.invoiceTotal,
    savedAt: new Date().toISOString(),
  });
}

function resetAll() {
  if (!confirm('تبدأ فاتورة جديدة؟ السطور الحالية هتتمسح.')) return;
  state.images = [];
  state.rows = [];
  state.invoiceTotal = '';
  Store.clearDraft();
  renderAll();
  go(1);
}

let toastTimer = null;
function showToast(msg) {
  const old = document.querySelector('.toast');
  if (old) old.remove();
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  document.body.appendChild(el);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.remove(), 2600);
}

const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const escapeAttr = (s) => escapeHtml(s).replace(/`/g, '&#96;');

boot();
