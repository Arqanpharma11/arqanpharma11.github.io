import { extractInvoice } from './engine/index.js';
import { createCatalog } from './engine/catalog/index.js';
import { toGray, flatField, stretch, estimateSkew } from './engine/preprocess/core.js';
import { extractWithGemini, DEFAULT_MODEL } from './engine/ocr/gemini.js';
import * as Lic from './license.js';
import * as Store from './store.js';
import * as Watch from './watch.js';
import { openPdf, releaseCanvas, pdfSupported } from './pdfpages.js';
import { classifyRow, isReconciled, LIMITS } from './decide.js';
import { createScanner, cameraAvailable } from './scanner.js';
import * as Save from './save.js';
import * as Mapping from './mapping.js';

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
  ['name', 'اسم الصنف'], ['sysCode', 'كود السيستم'], ['nameEn', 'الاسم بالإنجليزية'], ['code', 'الكود'], ['qty', 'الكمية'],
  ['unit', 'الوحدة'], ['price', 'السعر'], ['discount', 'الخصم'], ['bonus', 'البونص'],
  ['batch', 'التشغيلة'], ['expiry', 'الصلاحية'], ['total', 'إجمالي السطر'],
];

// Hard limits live in decide.js, next to the auto-accept rules that use them.
// Nothing outside them may reach the running total: a single garbage multiply is
// what turned a bad scan into a total of -970,862,643,222,979.80.

const state = {
  step: 1,
  images: [],
  rows: [],
  invoiceTotal: '',
  columns: ['name', 'sysCode', 'code', 'qty', 'price', 'discount', 'bonus', 'batch', 'expiry'],
  format: 'csv',
  delimiter: ',',
  expanded: new Set(),
  license: null,
  settings: { apiKey: '', reader: 'auto' },
  catalog: null,
  worker: null,
  busy: false,
  reconciled: false,
  acceptedOpen: false,
  regroup: false,
  watch: { available: false, on: false, name: '', count: 0, line: '', kind: '' },
  save: { available: false, on: false, name: '', line: '', kind: '', file: '' },
  map: { ready: false, items: [], byCode: new Map(), byNorm: new Map(), filter: 'all' },
  install: { canPrompt: false, installed: false, ios: false },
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
  initInstall();
  await refreshLicense();
  registerServiceWorker();
  loadMappings().then(() => { resolveAllRows(); renderRows(); }).catch((err) => console.warn('mapping', err));
  initWatch().catch((err) => console.warn('watch init', err));
  initSave().catch((err) => console.warn('save init', err));
}

/** The installed app has to open with no network, so the shell is cached. */
function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  const secure = location.protocol === 'https:'
    || ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  if (!secure) return;
  navigator.serviceWorker.register('sw.js').catch((err) => console.warn('sw', err));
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
  $('#watchPickBtn').addEventListener('click', pickWatchFolder);
  $('#savePickBtn').addEventListener('click', pickSaveFolder);
  $('#saveToggle').addEventListener('change', (e) => toggleSave(e.target.checked));
  $('#watchToggle').addEventListener('change', (e) => toggleWatch(e.target.checked));
  $('#installBtn').addEventListener('click', doInstall);
  $('#itemsImportBtn').addEventListener('click', () => $('#itemsFile').click());
  $('#itemsFile').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (file) importItemsCsv(file);
  });
  $('#mapExportBtn').addEventListener('click', exportMappingFile);
  $('#mapImportBtn').addEventListener('click', () => $('#mapFile').click());
  $('#mapFile').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (file) importMappingFile(file);
  });
  initCamera();
  $('#fileInput').addEventListener('change', (e) => {
    addFiles([...e.target.files]);
    // reset so picking the same file again after a new invoice still fires
    e.target.value = '';
  });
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
  $('#copyBtnReview').addEventListener('click', copyForSystem);
  $('#copyBtnExport').addEventListener('click', copyForSystem);
  $('#resetBtn').addEventListener('click', resetAll);

  $('#invoiceTotal').addEventListener('input', (e) => {
    state.invoiceTotal = e.target.value;
    updateTotals();
    persist();
    scheduleWrite();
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
  $('#rowsList').addEventListener('focusout', (e) => {
    const input = e.target.closest && e.target.closest('.input');
    if (input && input.dataset.f === 'sysCode') {
      const row = state.rows.find((r) => r.id === input.dataset.row);
      if (row && input.value.trim() && (!row.sys || row.sys.code !== input.value.trim())) {
        learnMapping(row).then(() => { renderRows(); persist(); });
        state.regroup = false;
        return;
      }
    }
    if (!state.regroup) return;
    state.regroup = false;
    setTimeout(() => { renderRows(); persist(); }, 0);
  });
  $('#mapFilter').addEventListener('click', () => {
    state.map.filter = state.map.filter === 'unmapped' ? 'all' : 'unmapped';
    renderRows();
  });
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

/* ------------------------------------------------------------------ mapping */
const rowCode = (row) => String((row.fields.code && row.fields.code.value) || '').trim();
const rowName = (row) => String((row.fields.name && row.fields.name.value) || '').trim();

async function loadMappings() {
  const { items, byCode, byNorm } = await Mapping.loadAll();
  state.map.items = items;
  state.map.byCode = byCode;
  state.map.byNorm = byNorm;
  state.map.ready = true;
  renderMapStats();
}

/** code first, then the normalised name, then a suggestion the user confirms. */
function resolveRow(row) {
  const code = rowCode(row);
  const norm = Mapping.normalizeName(rowName(row));
  let hit = code ? state.map.byCode.get(code) : null;
  if (!hit && norm) hit = state.map.byNorm.get(norm);
  if (hit) {
    row.sys = { code: hit.systemCode, name: hit.systemName || '', source: 'exact' };
    row.sysSuggest = null;
  } else {
    row.sys = null;
    row.sysSuggest = norm ? Mapping.suggest(norm, state.map.items) : null;
  }
  return row;
}

function resolveAllRows() {
  for (const row of state.rows) resolveRow(row);
  renderMapStats();
}

function renderMapStats() {
  const el = $('#mapStats');
  if (el) {
    const mapped = state.rows.filter((r) => r.sys).length;
    el.textContent = state.map.items.length
      ? `${state.map.items.length} صنف في الدليل · ${mapped} من ${state.rows.length} سطر مرتبط`
      : 'مفيش أصناف بعد — استورد ملف برنامج الصيدلية';
  }
  const count = $('#mapCount');
  if (count) {
    const mapped = state.rows.filter((r) => r.sys).length;
    count.textContent = state.rows.length ? `${mapped} مرتبط · ${state.rows.length - mapped} غير مرتبط` : '';
  }
}

async function learnMapping(row) {
  const value = String((row.fields.sysCode && row.fields.sysCode.value) || '').trim();
  if (!value) return;
  const record = await Mapping.putMapping({
    code: rowCode(row),
    name: rowName(row),
    systemCode: value,
    systemName: rowName(row),
    source: 'manual',
  });
  if (!record) return;
  if (record.code) state.map.byCode.set(record.code, record);
  if (record.norm) state.map.byNorm.set(record.norm, record);
  state.map.items = [...state.map.items.filter((it) => it.key !== record.key), record];
  row.sys = { code: record.systemCode, name: record.systemName, source: 'manual' };
  row.sysSuggest = null;
  row.fields.sysCode = { value: record.systemCode, confidence: 1, flags: [] };
  renderMapStats();
  showToast(`اتربط ${rowName(row) || 'الصنف'} بكود ${record.systemCode}`);
}

/** Re-run the auto-accept rules on a row after it changes. */
function applyDecision(row) {
  const d = classifyRow(row);
  row.auto = d.auto;
  row.autoReasons = d.reasons;
  return row;
}

/** Turn one validated cloud line into a review row. */
function rowFromStructured(fields, source) {
  const out = {};
  for (const f of FIELDS) {
    const src = fields[f.key] || { value: '', confidence: 0, flags: ['missing'] };
    out[f.key] = { value: String(src.value ?? ''), confidence: src.confidence, flags: src.flags || [] };
  }
  out.nameEn = { value: String((fields.nameEn && fields.nameEn.value) || ''), confidence: 1, flags: [] };
  // Point the pharmacist at the field that is actually wrong. The provider
  // lowers confidence on the whole row when one value fails validation, and
  // flagging every cell of that row hides the one that needs the attention.
  const flagged = FIELDS.filter((f) => (out[f.key].flags || []).some((x) => x !== 'missing')).map((f) => f.key);
  const reviewFields = (flagged.length ? flagged : FIELDS.filter((f) => {
    const fld = out[f.key];
    if (!fld.value && f.extra) return false;
    if (!fld.value && ['name', 'qty', 'price'].includes(f.key)) return true;
    return fld.confidence < 0.75 || (fld.flags || []).length > 0;
  }).map((f) => f.key)).filter((k, i, a) => a.indexOf(k) === i);
  return applyDecision({
    id: uid(),
    fields: out,
    printedTotal: typeof fields.printedTotal === 'number' ? fields.printedTotal : null,
    needsReview: reviewFields.length > 0,
    reviewFields,
    source: source || null,
    catalog: state.catalog ? state.catalog.suggest(out.name.value, { code: out.code.value || null }) : null,
  });
}

/* ------------------------------------------------------- folder watch (desktop) */
let watcher = null;

function watchWatcher() {
  if (watcher) return watcher;
  watcher = Watch.createWatcher({
    onFile: onWatchedFile,
    onStatus: (line, kind) => setWatchLine(line, kind),
    onCount: (n) => { state.watch.count = n; renderWatch(); renderWatchStrip(); },
  });
  return watcher;
}

function setWatchLine(line, kind = '') {
  state.watch.line = line || '';
  state.watch.kind = kind || '';
  renderWatch();
  renderWatchStrip();
}

function renderWatch() {
  const card = $('#watchCard');
  if (!card) return;
  if (!Watch.supported()) { card.classList.add('hidden'); return; }
  card.classList.remove('hidden');
  $('#watchName').textContent = state.watch.name || 'لم يتم اختيار مجلد';
  $('#watchName').classList.toggle('muted', !state.watch.name);
  $('#watchToggle').checked = !!state.watch.on;
  $('#watchCount').textContent = state.watch.count ? `${state.watch.count} ملف في الجلسة` : '0 ملف في الجلسة';
  const line = $('#watchLine');
  line.textContent = state.watch.line || (state.watch.on ? 'بيراقب المجلد كل ثانيتين' : '');
  line.className = 'set-line ' + (state.watch.kind === 'err' ? 'bad' : state.watch.kind === 'warn' ? 'warn' : '');
  $('#watchPickBtn').textContent = state.watch.name ? 'تغيير' : 'اختار مجلد';
}

function renderWatchStrip() {
  const strip = $('#watchStrip');
  if (!strip) return;
  const show = state.watch.on && Watch.supported();
  strip.classList.toggle('hidden', !show);
  if (!show) return;
  strip.innerHTML = `<span class="dot-live"></span><span>مراقبة «${escapeHtml(state.watch.name)}» — ${state.watch.count} ملف</span>`;
}

async function pickWatchFolder() {
  try {
    const w = watchWatcher();
    const handle = await w.pick();
    state.watch.name = handle.name || '';
    state.watch.on = true;
    renderWatch();
    const ok = await w.start();
    state.watch.on = ok;
    setWatchLine(ok ? 'بيراقب المجلد كل ثانيتين' : 'محتاج إذن الوصول للمجلد', ok ? 'ok' : 'warn');
  } catch (err) {
    if (err && err.name === 'AbortError') return; // the pharmacist closed the picker
    console.warn('watch pick failed', err);
    setWatchLine('مقدرتش أفتح المجلد — جرّب تاني', 'err');
  }
  renderWatch();
  renderWatchStrip();
}

async function toggleWatch(on) {
  const w = watchWatcher();
  if (!on) {
    w.stop();
    state.watch.on = false;
    Watch.saveEnabled(false);
    setWatchLine('المراقبة متوقفة');
    return;
  }
  if (!w.handle) { await pickWatchFolder(); return; }
  const ok = await w.start(); // inside the toggle's click, so the permission prompt is allowed
  state.watch.on = ok;
  Watch.saveEnabled(ok);
  setWatchLine(ok ? 'بيراقب المجلد كل ثانيتين' : 'محتاج إذن الوصول للمجلد', ok ? 'ok' : 'warn');
}

async function initWatch() {
  state.watch.available = Watch.supported();
  renderWatch();
  if (!state.watch.available) return;
  let handle = null;
  try { handle = await Watch.loadHandle(); } catch {}
  if (!handle) return;
  state.watch.name = handle.name || '';
  renderWatch();
  if (!Watch.loadEnabled()) return;
  const ok = await watchWatcher().attach(handle);
  state.watch.on = ok;
  setWatchLine(ok ? 'بيراقب المجلد كل ثانيتين' : 'اضغط المراقبة لتجديد إذن المجلد', ok ? 'ok' : 'warn');
}

/** A file the folder watcher picked up: read it now, no clicks. */
async function onWatchedFile(file) {
  const im = pushImage(file, { watched: true });
  renderInvoices();
  setWatchLine(`وصل ${file.name} — بقرأ…`, 'ok');
  showToast(`فاتورة جديدة: ${file.name}`);
  await enqueueRead(im);
  if (im.status === 'done') setWatchLine(`${file.name}: ${im.rows} سطر`, 'ok');
  else setWatchLine(`${file.name}: ${im.note || 'مقدرتش أقراها'}`, 'err');
  renderReview();
  renderExport();
  persist();
}

/* ------------------------------------------------------- automatic output */
let writer = null;
let writeTimer = null;

function outbox() {
  if (writer) return writer;
  writer = Save.createWriter({ onStatus: (line, kind) => setSaveLine(line, kind) });
  return writer;
}

function setSaveLine(line, kind = '') {
  state.save.line = line || '';
  state.save.kind = kind || '';
  renderSave();
}

function renderSave() {
  const card = $('#saveCard');
  if (!card) return;
  if (!Save.saveSupported()) { card.classList.add('hidden'); return; }
  card.classList.remove('hidden');
  $('#saveName').textContent = state.save.name || 'لم يتم اختيار مجلد';
  $('#saveName').classList.toggle('muted', !state.save.name);
  $('#saveToggle').checked = !!state.save.on;
  const line = $('#saveLine');
  line.textContent = state.save.line || '';
  line.className = 'set-line ' + (state.save.kind === 'err' ? 'bad' : state.save.kind === 'warn' ? 'warn' : '');
  $('#savePickBtn').textContent = state.save.name ? 'تغيير' : 'اختار مجلد';
}

async function pickSaveFolder() {
  try {
    const w = outbox();
    const handle = await w.pick();
    state.save.name = handle.name || '';
    state.save.on = true;
    renderSave();
    setSaveLine('الفاتورة بتتحفظ لوحدها بعد القراءة', 'ok');
    scheduleWrite(0);
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    console.warn('save pick failed', err);
    setSaveLine('مقدرتش أفتح المجلد — جرّب تاني', 'err');
  }
}

async function toggleSave(on) {
  const w = outbox();
  if (!on) {
    state.save.on = false;
    Save.setOutboxEnabled(false);
    setSaveLine('الحفظ التلقائي متوقف');
    return;
  }
  if (!w.ready) { await pickSaveFolder(); return; }
  const ok = await w.attach(w.handle, { requestPermission: true });
  state.save.on = ok;
  Save.setOutboxEnabled(ok);
  setSaveLine(ok ? 'الفاتورة بتتحفظ لوحدها بعد القراءة' : 'محتاج إذن الكتابة في المجلد', ok ? 'ok' : 'warn');
  if (ok) scheduleWrite(0);
}

async function initSave() {
  state.save.available = Save.saveSupported();
  renderSave();
  if (!state.save.available) return;
  let handle = null;
  try { handle = await Save.loadOutboxHandle(); } catch {}
  if (!handle) return;
  state.save.name = handle.name || '';
  renderSave();
  if (!Save.outboxEnabled()) return;
  const ok = await outbox().attach(handle);
  state.save.on = ok;
  setSaveLine(ok ? 'الفاتورة بتتحفظ لوحدها بعد القراءة' : 'اضغط الحفظ لتجديد إذن المجلد', ok ? 'ok' : 'warn');
}

/** The file that lands in the folder: the chosen columns, one row per item,
 *  and a totals row that never invents a number. */
function buildInvoiceCsv() {
  const delim = state.delimiter === '\\t' ? '\t' : state.delimiter;
  const head = state.columns.map((k) => COLUMN_CHOICES.find((c) => c[0] === k)?.[1] || k);
  const lines = [head.map(csvCell).join(delim)];
  for (const row of state.rows) {
    lines.push(state.columns.map((k) => {
      if (k === 'total') return csvCell(lineTotal(row).toFixed(2));
      if (k === 'nameEn') return csvCell(row.fields.nameEn ? row.fields.nameEn.value : '');
      if (k === 'sysCode') return csvCell(row.sys ? row.sys.code : (row.fields.code ? row.fields.code.value : ''));
      return csvCell(row.fields[k] ? row.fields[k].value : '');
    }).join(delim));
  }

  let sum = 0;
  let incomplete = 0;
  for (const row of state.rows) {
    const e = evaluateRow(row);
    if (e.valid) sum += e.amount;
    else incomplete++;
  }
  // The totals row carries its own label, and the number sits next to it —
  // never under a column heading that means something else, and never invented
  // when a line is incomplete.
  const cells = state.columns.map(() => '');
  while (cells.length < 2) cells.push('');
  cells[0] = 'الإجمالي';
  cells[1] = incomplete === 0 ? sum.toFixed(2) : `غير مكتمل — ${incomplete} سطر ناقص`;
  lines.push(cells.map(csvCell).join(delim));
  return '\uFEFF' + lines.join('\r\n');
}

function scheduleWrite(delay = 700) {
  clearTimeout(writeTimer);
  writeTimer = setTimeout(() => { writeInvoiceNow(); }, delay);
}

async function writeInvoiceNow() {
  if (!state.save.on || !outbox().ready) return;
  if (!state.rows.length) return; // never write an empty invoice
  const base = Save.invoiceFileName(new Date(), state.supplier || '');
  try {
    const res = await outbox().write(buildInvoiceCsv(), base);
    if (res.ok) {
      state.save.file = res.name;
      setSaveLine(`اتحفظت: ${res.name}`, 'ok');
    }
  } catch (err) {
    console.warn('auto write failed', err);
    setSaveLine('تعذّر الحفظ في المجلد', 'err');
  }
}

/* ------------------------------------------------------- item catalogue (CSV) */
function setItemsLine(text, kind = '') {
  const el = $('#itemsLine');
  if (!el) return;
  el.textContent = text;
  el.className = 'set-line ' + (kind === 'err' ? 'bad' : kind === 'ok' ? 'ok-text' : '');
}

async function importItemsCsv(file) {
  try {
    setItemsLine('بقرأ الملف…');
    const text = await file.text();
    const delimiter = Mapping.detectDelimiter(text);
    const rows = Mapping.parseCsv(text, delimiter);
    if (rows.length < 2) { setItemsLine('الملف فاضي أو مش CSV مفهوم', 'err'); return; }
    const { nameIdx, codeIdx } = Mapping.guessColumns(rows);
    const bar = $('#itemsProgress');
    const res = await Mapping.importRows(rows, {
      nameIdx, codeIdx,
      onProgress: ({ imported, total }) => {
        const pct = Math.round((imported / Math.max(1, total)) * 100);
        if (bar) bar.style.width = `${pct}%`;
        setItemsLine(`جاري الاستيراد… ${imported} من ${total}`);
      },
    });
    if (bar) bar.style.width = '100%';
    await loadMappings();
    resolveAllRows();
    renderRows();
    setItemsLine(`اتحمّل ${res.imported} صنف من الملف (${res.skipped} سطر اتخطى)`, 'ok');
    showToast(`أصناف الصيدلية: ${res.imported} صنف`);
  } catch (err) {
    console.warn('items import', err);
    setItemsLine('تعذّر استيراد الملف', 'err');
  }
}

async function exportMappingFile() {
  const data = await Mapping.exportMapping();
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `pharma-reader-mapping-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  showToast(`اتصدّر ربط ${data.count} صنف`);
}

async function importMappingFile(file) {
  try {
    const data = JSON.parse(await file.text());
    const n = await Mapping.importMapping(data);
    await loadMappings();
    resolveAllRows();
    renderRows();
    setItemsLine(`اتحمّل ربط ${n} صنف من الملف`, 'ok');
    showToast(`ربط الأصناف: ${n}`);
  } catch (err) {
    console.warn('mapping import', err);
    setItemsLine('ملف الربط مش مفهوم', 'err');
  }
}

/* ------------------------------------------------------------------ camera */
let scanner = null;

function initCamera() {
  const btn = $('#cameraBtn');
  if (!btn) return;
  if (!cameraAvailable()) { btn.classList.add('hidden'); return; }
  btn.classList.remove('hidden');
  btn.addEventListener('click', () => {
    if (!scanner) {
      scanner = createScanner({
        onPage: async (file, meta) => {
          const im = pushImage(file, { scanned: true });
          im.scanPage = meta && meta.page;
          renderInvoices();
          await enqueueRead(im);
          renderReview();
          renderExport();
          persist();
        },
        onError: (msg) => {
          showToast(`${msg} — استخدم «أضف صورة فاتورة»`);
          const input = $('#fileInput');
          if (input) input.click();
        },
      });
    }
    scanner.open();
  });
}

/* --------------------------------------------------------------- install as an app */
let installPrompt = null;

function isStandalone() {
  return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches)
    || navigator.standalone === true;
}

function initInstall() {
  state.install.installed = isStandalone();
  state.install.ios = /iPad|iPhone|iPod/.test(navigator.userAgent)
    || (/Macintosh/.test(navigator.userAgent) && (navigator.maxTouchPoints || 0) > 1);
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    installPrompt = e;
    state.install.canPrompt = true;
    renderInstall();
  });
  window.addEventListener('appinstalled', () => {
    state.install.installed = true;
    installPrompt = null;
    renderInstall();
  });
  try {
    const mq = window.matchMedia('(display-mode: standalone)');
    if (mq.addEventListener) mq.addEventListener('change', () => { state.install.installed = isStandalone(); renderInstall(); });
  } catch {}
  renderInstall();
}

function renderInstall() {
  const card = $('#installCard');
  if (!card) return;
  if (state.install.installed) { card.classList.add('hidden'); return; }
  card.classList.remove('hidden');
  const btn = $('#installBtn');
  const hint = $('#installHint');
  if (state.install.ios) {
    btn.classList.add('hidden');
    hint.textContent = 'من سفاري: اضغط زر المشاركة ⬆ ثم «إضافة إلى الشاشة الرئيسية».';
    return;
  }
  if (state.install.canPrompt) {
    btn.classList.remove('hidden');
    hint.textContent = 'يثبت على الجهاز ويفتح من غير إنترنت.';
  } else {
    btn.classList.add('hidden');
    hint.textContent = 'من قائمة المتصفح ⋮ اختار «تثبيت التطبيق».';
  }
}

async function doInstall() {
  if (!installPrompt) return;
  installPrompt.prompt();
  try {
    const choice = await installPrompt.userChoice;
    if (choice && choice.outcome === 'accepted') state.install.installed = true;
  } catch {}
  installPrompt = null;
  state.install.canPrompt = false;
  renderInstall();
}

/* ------------------------------------------------------------------ step 1 */
const isPdfFile = (file) => (file.type === 'application/pdf') || /\.pdf$/i.test(file.name || '');

/** Every page, from every path (picker, camera, watched folder), enters here. */
function pushImage(file, extra = {}) {
  const pdf = isPdfFile(file);
  const im = {
    id: uid(),
    file,
    kind: pdf ? 'pdf' : 'image',
    url: pdf ? '' : URL.createObjectURL(file),
    name: file.name || 'صورة',
    size: file.size,
    status: 'queued',
    words: 0,
    rows: 0,
    pages: 0,
    pass: '',
    note: '',
    ...extra,
  };
  state.images.push(im);
  return im;
}

function addFiles(files) {
  for (const file of files) {
    if (!file) continue;
    if (!isPdfFile(file) && !(file.type || '').startsWith('image/')) continue;
    pushImage(file);
  }
  renderInvoices();
}

function renderInvoices() {
  const list = $('#invoiceList');
  list.innerHTML = state.images.map((im) => {
    const thumb = im.kind === 'pdf'
      ? '<div class="invoice-thumb doc-thumb">PDF</div>'
      : `<img class="invoice-thumb" src="${im.url}" alt="">`;
    const extra = im.kind === 'pdf' && im.pages
      ? ` · ${im.pages} صفحة${im.skipped ? ` — ${im.skipped} مش مقروءة` : ''}`
      : '';
    return `
    <div class="invoice-item" data-id="${im.id}">
      ${thumb}
      <div class="invoice-meta">
        <div class="invoice-name">${escapeHtml(im.name)}</div>
        <div class="invoice-size">${(im.size / 1024).toFixed(0)} ك.ب${extra}${im.status === 'done' ? ` — ${im.rows} سطر` : ''}</div>
      </div>
      <button class="icon-btn" data-act="remove" aria-label="حذف">✕</button>
    </div>`;
  }).join('');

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
  renderWatchStrip();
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

/* One page at a time, whoever asked for it: the read button, the watched
   folder, or the camera. Two readers running at once would fight over the
   single Tesseract worker. */
let readChain = Promise.resolve();

function enqueueRead(im) {
  readChain = readChain.then(() => readImageEntry(im)).catch((err) => console.warn('read queue', err));
  return readChain;
}

async function readAll() {
  if (!state.images.length) return;
  const pending = state.images.filter((im) => im.status !== 'done' && im.status !== 'reading');
  if (!pending.length) { go(2); $('#toReviewBtn').classList.remove('hidden'); return; }
  state.busy = true;
  go(2);
  $('#toReviewBtn').classList.add('hidden');
  renderRead();
  try {
    for (const im of pending) await enqueueRead(im);
  } finally {
    state.busy = false;
    persist();
    renderReview();
    renderExport();
    $('#toReviewBtn').classList.remove('hidden');
    if (!state.rows.length) showToast('مالقاش سطور — جرّب صورة أوضح');
    scheduleWrite();
  }
}

/** Read one file (or one PDF) into the invoice. */
async function readImageEntry(im) {
  if (!im || im.status === 'reading' || im.status === 'done') return;
  im.status = 'reading';
  im.note = '';
  renderRead();
  try {
    let added = 0;
    if (im.kind === 'pdf') {
      if (!pdfSupported()) throw new Error('pdfjs_missing');
      const pdf = await openPdf(im.file);
      // the real page count, not the number of pages we are going to read
      im.pages = pdf.numPages;
      im.pagesRead = 0;
      im.skipped = Math.max(0, pdf.numPages - Math.min(pdf.numPages, pdf.maxPages));
      try {
        const last = Math.min(pdf.numPages, pdf.maxPages);
        if (!last) throw new Error('empty_pdf');
        for (let n = 1; n <= last; n++) {
          // one page in memory at a time: render, read, release
          const canvas = await pdf.renderPage(n);
          try {
            added += await readSource({ src: canvas, page: n, pages: pdf.numPages, name: im.name }, im);
          } finally {
            releaseCanvas(canvas);
          }
          im.pagesRead = n;
          renderRead();
          renderRows();
          updateTotals();
        }
      } finally {
        pdf.destroy();
      }
      if (im.skipped) im.note = `اتقرأ ${im.pagesRead} من ${im.pages} صفحة`;
    } else {
      added += await readSource({ src: im.file, page: 0, pages: 0, name: im.name }, im);
      renderRead();
      renderRows();
      updateTotals();
    }
    im.rows = added;
    resolveAllRows();
    im.status = added ? 'done' : 'failed';
    if (!added && !im.note) im.note = 'مالقاش سطور — جرّب صورة أوضح';
    if (added) scheduleWrite();
  } catch (err) {
    console.error(err);
    im.status = 'failed';
    im.note = err && err.message === 'pdfjs_missing' ? 'قارئ PDF مش محمّل'
      : err && err.message === 'empty_pdf' ? 'الملف فاضي'
        : 'تعذّرت القراءة';
  }
  renderRead();
  renderInvoices();
  persist();
}

/** One page: cloud first when it is allowed, local otherwise. */
async function readSource(source, im) {
  if (cloudEnabled()) {
    try {
      const res = await extractWithGemini({ file: source.src, apiKey: state.settings.apiKey });
      for (const r of res.rows) state.rows.push(rowFromStructured(r, source));
      if (!state.invoiceTotal && res.invoiceTotal) {
        state.invoiceTotal = String(res.invoiceTotal);
        $('#invoiceTotal').value = state.invoiceTotal;
      }
      im.pass = 'gemini';
      im.words = (im.words || 0) + (res.meta.lines || 0);
      if (!res.rows.length) im.note = 'السحابة مالقيتش سطور';
      return res.rows.length;
    } catch (err) {
      console.warn('cloud read failed', err);
      im.note = cloudErrorText(err);
    }
  }
  const worker = await getWorker();
  const res = await readOne(worker, source.src);
  for (const r of res.out.rows) state.rows.push(toRow(r, source));
  im.pass = res.pass;
  im.words = (im.words || 0) + res.words;
  if (!state.invoiceTotal && res.out && res.out.invoiceTotal) {
    state.invoiceTotal = String(res.out.invoiceTotal);
    $('#invoiceTotal').value = state.invoiceTotal;
  }
  return res.out.rows.length;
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
function toRow(r, source) {
  const fields = {};
  for (const f of FIELDS) {
    const src = r.fields[f.key];
    fields[f.key] = src
      ? { value: src.value === null ? '' : String(src.value), confidence: src.confidence, flags: src.flags || [] }
      : { value: '', confidence: 0, flags: ['missing'] };
  }
  fields.nameEn = { value: '', confidence: 1, flags: [] };
  return applyDecision({
    id: uid(),
    fields,
    printedTotal: typeof r.printedTotal === 'number' ? r.printedTotal : null,
    needsReview: r.needsReview,
    reviewFields: r.reviewFields || [],
    source: source || null,
    catalog: r.catalog || null,
  });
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
  return applyDecision({
    id: row.id || uid(),
    fields,
    printedTotal: typeof row.printedTotal === 'number' ? row.printedTotal : null,
    needsReview: !!row.needsReview,
    reviewFields: Array.isArray(row.reviewFields) ? row.reviewFields : [],
    source: row.source || null,
    catalog: row.catalog || null,
  });
}

function addManualRow() {
  const fields = {};
  for (const f of FIELDS) fields[f.key] = { value: '', confidence: 1, flags: [] };
  state.rows.push(applyDecision({ id: uid(), fields, needsReview: false, reviewFields: [], catalog: null, manual: true }));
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

function rowPageChip(row) {
  const src = row.source;
  if (!src || !src.page) return '';
  const total = src.pages ? `/${src.pages}` : '';
  return `<span class="page-chip" title="${escapeAttr(src.name || '')}">ص ${src.page}${total}</span>`;
}

function rowCard(row, i) {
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

  const badge = row.auto
    ? '<span class="row-ok">مقبول</span>'
    : `<span class="row-flag">${flagged} حقل للمراجعة</span>`;

  const sysBadge = row.sys
    ? `<span class="sys-badge">مرتبط ${escapeHtml(row.sys.code)}</span>`
    : (row.sysSuggest
      ? `<button class="sys-suggest" data-act="accept-sys">مقترح ${escapeHtml(row.sysSuggest.item.systemCode)}</button>`
      : '<span class="sys-badge none">غير مرتبط</span>');

  const sysField = `<div class="field sys-field" data-wide="0">
      <label class="field-label">كود السيستم</label>
      <input class="input num ${row.sys ? 'ok' : ''}" data-row="${row.id}" data-f="sysCode"
        value="${escapeAttr(row.sys ? row.sys.code : '')}" inputmode="numeric" placeholder="—">
    </div>`;

  return `<div class="row-card ${row.auto ? 'accepted' : 'flagged'}" data-id="${row.id}" data-auto="${row.auto ? 1 : 0}" data-expanded="${expanded ? 1 : 0}">
    <div class="row-head">
      <span class="row-no">${i + 1}</span>
      <span class="row-title">${escapeHtml(row.fields.name.value || row.fields.code.value || 'سطر بدون اسم')}</span>
      ${rowPageChip(row)}
      ${sysBadge}
      ${badge}
      <button class="icon-btn" data-act="del" aria-label="حذف السطر">🗑</button>
    </div>
    <div class="row-body">
      ${nameField}
      ${sysField}
      ${cat}
      ${groups.map((g) => `<div class="grid3">${g.join('')}</div>`).join('')}
    </div>
  </div>`;
}

/** One plain sentence about what the app decided, never an empty screen. */
function renderDecisionBanner(exceptions, total) {
  const el = $('#decisionBanner');
  if (!el) return;
  if (!total) {
    el.className = 'decision-banner hidden';
    el.innerHTML = '';
    return;
  }
  if (!exceptions) {
    el.className = 'decision-banner ok';
    el.innerHTML = `<strong>كل السطور مقبولة — مفيش حاجة محتاجة مراجعة</strong>
      <span>${total} سطر اتقروا كاملين واتطابقوا مع الحدود. راجع الإجمالي وصدّر.</span>`;
  } else {
    el.className = 'decision-banner warn';
    el.innerHTML = `<strong>${exceptions} سطر محتاج مراجعة</strong>
      <span>من ${total} سطر. الباقي اتقبل تلقائيًا ومخفي تحت «مقبولة».</span>`;
  }
}

function renderRows() {
  const list = $('#rowsList');
  if (!state.rows.length) {
    list.innerHTML = `<div class="card"><div class="kv"><span>لا توجد سطور بعد — اقرأ فاتورة أو أضف سطر يدوي.</span></div></div>`;
    $('#reviewCount').textContent = '٠ سطر';
    renderDecisionBanner(0, 0);
    renderTruncation();
    return;
  }

  const entries = state.rows
    .map((r, i) => ({ r, i }))
    .filter(({ r }) => (state.map.filter === 'unmapped' ? !r.sys : true));
  const exceptions = [];
  const accepted = [];
  entries.forEach(({ r, i }) => (r.auto ? accepted : exceptions).push({ r, i }));

  const parts = [];
  if (!entries.length) {
    parts.push(`<div class="card"><div class="kv"><span>كل السطور مرتبطة بكود السيستم ✓</span></div></div>`);
  }
  if (exceptions.length) {
    parts.push(`<div class="group-label">تحتاج مراجعة (${exceptions.length})</div>`);
    parts.push(exceptions.map(({ r, i }) => rowCard(r, i)).join(''));
  }
  if (accepted.length) {
    parts.push(`<div class="accepted-group ${state.acceptedOpen ? 'open' : ''}">
      <button class="accepted-head" id="acceptedToggle" aria-expanded="${state.acceptedOpen ? 'true' : 'false'}">
        <span class="accepted-count">مقبولة ${accepted.length}</span>
        <span class="accepted-sub">اتقبلت تلقائيًا</span>
        <span class="accepted-chev">${state.acceptedOpen ? '▲' : '▼'}</span>
      </button>
      <div class="accepted-body">${accepted.map(({ r, i }) => rowCard(r, i)).join('')}</div>
    </div>`);
  }
  list.innerHTML = parts.join('');

  const toggle = $('#acceptedToggle');
  if (toggle) {
    toggle.addEventListener('click', () => {
      state.acceptedOpen = !state.acceptedOpen;
      renderRows();
    });
  }

  $('#reviewCount').textContent = `${state.rows.length} سطر${exceptions.length ? ` · ${exceptions.length} للمراجعة` : ' · كلها مقبولة'}`;
  renderDecisionBanner(exceptions.length, state.rows.length);
  renderTruncation();
  renderMapStats();
  const filterBtn = $('#mapFilter');
  if (filterBtn) {
    const unmapped = state.rows.filter((r) => !r.sys).length;
    filterBtn.textContent = state.map.filter === 'unmapped' ? 'إظهار الكل' : `غير مرتبط (${unmapped})`;
    filterBtn.classList.toggle('on', state.map.filter === 'unmapped');
  }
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
      if (Math.abs(diff) < 0.02 && skippedPages() > 0) {
        delta.className = 'sum-delta bad';
        delta.textContent = 'مطابق للسطور المقروءة بس — الفاتورة ناقصة صفحة أو أكتر';
      } else if (Math.abs(diff) < 0.02) {
        delta.className = 'sum-delta ok';
        delta.textContent = 'المجموع مطابق لإجمالي الفاتورة ✓';
      } else {
        delta.className = 'sum-delta bad';
        delta.textContent = `فرق ${money(Math.abs(diff))} ${diff > 0 ? '(المجموع أكبر)' : '(المجموع أقل)'}`;
      }
    }
  }

  // The invoice is reconciled the moment its lines add up to the total printed
  // on the paper. Incomplete lines can never reconcile, however close they look.
  const exceptions = state.rows.filter((r) => !r.auto).length;
  state.reconciled = isReconciled(sum, state.invoiceTotal, {
    complete: incomplete === 0 && state.rows.length > 0 && skippedPages() === 0,
    rowCount: state.rows.length,
  });
  const chip = $('#reconChip');
  if (chip) {
    chip.classList.toggle('hidden', !state.reconciled);
    chip.textContent = 'مطابقة تلقائية ✓';
  }
  $('#expRows').textContent = state.rows.length;
  $('#expTotal').textContent = incomplete > 0 ? 'غير مكتمل' : money(sum);
  $('#expReview').textContent = exceptions;
  const expRecon = $('#expRecon');
  if (expRecon) {
    expRecon.textContent = state.reconciled ? 'مطابق ✓'
      : (skippedPages() > 0 ? 'الفاتورة ناقصة' : incomplete > 0 ? 'غير مكتمل' : 'غير مطابق');
    expRecon.className = state.reconciled ? 'ok-text' : '';
  }
  const expPages = $('#expPages');
  if (expPages) {
    const missing = skippedPages();
    expPages.textContent = missing ? `${missing} صفحة مش مقروءة` : '—';
    expPages.className = missing ? 'bad-text' : '';
  }
}

/** Pages of a PDF that the cap left out. Never hidden, never rounded away. */
function skippedPages() {
  return state.images.reduce((n, im) => n + (im.kind === 'pdf' ? (im.skipped || 0) : 0), 0);
}

function renderTruncation() {
  const el = $('#truncBanner');
  if (!el) return;
  const missing = skippedPages();
  if (!missing) {
    el.className = 'decision-banner hidden';
    el.innerHTML = '';
    return;
  }
  const total = state.images.filter((im) => im.kind === 'pdf').reduce((n, im) => n + (im.pages || 0), 0);
  const read = Math.max(0, total - missing);
  el.className = 'decision-banner bad';
  el.innerHTML = `<strong>الفاتورة ناقصة — اتقرت ${read} من ${total} صفحة</strong>
    <span>${missing} صفحة زيادة من الملف مش داخلة الحساب. الفاتورة مش هتتقفل كمطابقة، فإما تقسم الملف أو تراجعها بنفسك.</span>`;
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
  if (key === 'sysCode') {
    row.fields.sysCode = { value: input.value, confidence: 1, flags: [] };
    if (input.value.trim().length >= 1) state.regroup = true;
    return;
  }
  row.fields[key] = { value: input.value, confidence: 1, flags: [] };
  row.reviewFields = row.reviewFields.filter((f) => f !== key);
  row.needsReview = row.reviewFields.length > 0;
  const wasAuto = row.auto;
  applyDecision(row);
  if (row.auto !== wasAuto) state.regroup = true;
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
  const sug = e.target.closest('[data-act="accept-sys"]');
  if (sug) {
    const card = sug.closest('.row-card');
    const row = state.rows.find((r) => r.id === card.dataset.id);
    if (row && row.sysSuggest) {
      row.fields.sysCode = { value: row.sysSuggest.item.systemCode, confidence: 1, flags: [] };
      learnMapping(row).then(() => { renderRows(); persist(); });
    }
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
      applyDecision(row);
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
      if (k === 'sysCode') return csvCell(row.sys ? row.sys.code : (row.fields.code ? row.fields.code.value : ''));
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
    reconciled: !!state.reconciled,
    pagesSkipped: skippedPages(),
    sumOfLines: state.rows.reduce((s, r) => s + lineTotal(r), 0),
    rows: state.rows.map((r) => {
      const o = {};
      for (const [k, v] of Object.entries(r.fields)) o[k] = v.value;
      o.lineTotal = lineTotal(r).toFixed(2);
      o.needsReview = r.needsReview;
      o.autoAccepted = !!r.auto;
      o.systemCode = r.sys ? r.sys.code : '';
      if (r.source && r.source.page) o.page = r.source.page;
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

/* --------------------------------------------------------------- clipboard */
const CLIP_COLUMNS = ['code', 'qty', 'unit', 'price', 'discount', 'batch', 'expiry'];

/** Tabs and newlines inside a cell would break the paste, so they go. */
function clipCell(value) {
  return String(value ?? '').replace(/[\t\r\n]+/g, ' ').trim();
}

/** The invoice as a block of tab-separated rows: one line item per row,
 *  ready to paste into any grid — no integration, no automation. */
function buildClipboardTsv() {
  return state.rows.map((row) => {
    const code = clipCell(row.fields.code ? row.fields.code.value : '');
    // the pharmacy system's own code when we know it; the distributor's code
    // when we do not, so a paste never loses the link back to the paper
    const sys = clipCell(row.sys ? row.sys.code : code);
    const cells = [clipCell(row.fields.name ? row.fields.name.value : ''), sys,
      ...CLIP_COLUMNS.map((k) => clipCell(row.fields[k] ? row.fields[k].value : ''))];
    cells.push(lineTotal(row).toFixed(2));
    return cells.join('\t');
  }).join('\r\n');
}

async function copyForSystem() {
  if (!state.rows.length) { showToast('لا توجد سطور للنسخ'); return; }
  const text = buildClipboardTsv();
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch {
    // older browsers and some permissions: fall back to a hidden textarea
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      ok = document.execCommand('copy');
      ta.remove();
    } catch { ok = false; }
  }
  showToast(ok ? `اتنسخ للسيستم — ${state.rows.length} سطر` : 'مقدرتش أنسخ — جرّب تاني');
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
  outbox().reset(); // a new invoice is a new file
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
