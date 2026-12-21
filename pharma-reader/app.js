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
import * as Invoices from './invoices.js';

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
  invoices: [],
  activeId: null,
  queue: { running: false },
  jobs: [],
  combinedId: null,
  columns: ['name', 'sysCode', 'code', 'qty', 'price', 'discount', 'bonus', 'batch', 'expiry'],
  format: 'csv',
  delimiter: ',',
  expanded: new Set(),
  license: null,
  settings: { apiKey: '', reader: 'auto', combine: false },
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

  // The batch survives a reload: each invoice was written down when it finished.
  const saved = await Invoices.loadInvoices();
  if (saved.length) {
    state.invoices = saved.map((inv) => ({
      ...inv,
      file: null,
      url: '',
      rows: (inv.rows || []).map(normalizeStoredRow).filter(Boolean),
      status: inv.status === 'reading' || inv.status === 'cloud-wait' ? 'queued' : inv.status,
    }));
    state.activeId = state.invoices[state.invoices.length - 1].id;
    // a combined invoice stays the one every later merge appends to, also
    // after a reload: find it by its own flag, not by a remembered id
    const combined = state.invoices.find((i) => i.combined);
    if (combined) state.combinedId = combined.id;
    bindActive();

    // put the files back and carry on where the queue stopped
    let resumable = 0;
    for (const inv of state.invoices) {
      if (inv.status !== 'queued') continue;
      const blob = await Invoices.loadBlob(inv.id);
      if (!blob) { inv.status = 'failed'; inv.note = 'الملف مش موجود بعد إعادة التحميل'; continue; }
      inv.file = new File([blob], inv.name, { type: blob.type || (isPdfFile({ name: inv.name, type: '' }) ? 'application/pdf' : 'image/jpeg') });
      inv.kind = /\.pdf$/i.test(inv.name) ? 'pdf' : 'image';
      resumable++;
    }
    if (resumable) setTimeout(() => pump(), 600);
  } else {
    const draft = Store.loadDraft();
    if (draft && Array.isArray(draft.rows) && draft.rows.length) {
      const rows = draft.rows.map(normalizeStoredRow).filter(Boolean);
      state.invoices = [{
        id: uid(), name: 'فاتورة محفوظة', kind: 'image', url: '', size: 0,
        status: 'review', rows, invoiceTotal: draft.invoiceTotal || '',
        reconciled: false, pages: 0, pagesRead: 0, skipped: 0, sent: false,
        sentName: '', waiting: false, needFolder: false, note: '', source: 'draft',
        createdAt: Date.now(),
      }];
      state.activeId = state.invoices[0].id;
      bindActive();
    }
  }
  const cols = Store.loadColumns();
  if (cols) state.columns = cols;
  const settings = Store.loadSettings();
  if (settings) state.settings = { ...state.settings, ...settings };

  // A setup link can carry the PC address too: ?pc=10.79.28.199:8787. It is
  // stored and stripped, so opening the link is the whole setup.
  try {
    const u = new URL(location.href);
    const hashParams = new URLSearchParams(u.hash.replace(/^#/, ''));
    const raw = u.searchParams.get('pc') || hashParams.get('pc');
    if (raw) {
      const addr = normalizePcAddr(raw);
      if (addr) savePcAddr(addr);
      u.searchParams.delete('pc');
      if (hashParams.has('pc')) {
        hashParams.delete('pc');
        const rest = hashParams.toString();
        u.hash = rest ? `#${rest}` : '';
      }
      history.replaceState(null, '', `${u.pathname}${u.search}${u.hash}`);
    }
  } catch {}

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
  await adoptPcLicense();
  await refreshLicense();
  registerServiceWorker();
  loadMappings().then(() => { resolveAllRows(); renderRows(); }).catch((err) => console.warn('mapping', err));
  if (state.settings.combine) {
    ensureCombinedInvoice();
    restoreJobs();
  }
  initWatch().catch((err) => console.warn('watch init', err));
  initSave().catch((err) => console.warn('save init', err));
  initPc().catch((err) => console.warn('pc init', err));
}

/**
 * «كود التفعيل»: the code this device is running on, so he can find it again
 * without digging. Read from storage as stored; not re-checked, not logged.
 */
function renderLicCode() {
  const row = $('#licCodeRow');
  if (!row) return;
  let code = '';
  try { code = localStorage.getItem('pr.license') || ''; } catch { code = ''; }
  row.classList.toggle('hidden', !code);
  const box = $('#licCodeValue');
  if (box) box.textContent = code ? `${code.slice(0, 22)}…${code.slice(-10)}` : '';
}

async function copyLicCode() {
  let code = '';
  try { code = localStorage.getItem('pr.license') || ''; } catch { code = ''; }
  if (!code) return;
  let ok = false;
  try { await navigator.clipboard.writeText(code); ok = true; } catch { ok = false; }
  if (!ok) {
    try {
      const ta = document.createElement('textarea');
      ta.value = code;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      ok = document.execCommand('copy');
      ta.remove();
    } catch { ok = false; }
  }
  showToast(ok ? 'اتنسخ كود التفعيل' : 'مقدرتش أنسخ — جرّب تاني');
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
  $('#combineToggle').addEventListener('change', (e) => {
    state.settings.combine = e.target.checked;
    Store.saveSettings(state.settings);
    if (state.settings.combine && !state.combinedId) ensureCombinedInvoice();
    renderInvoices();
    renderBatch();
    renderSettings();
  });
  $('#mergeBtn').addEventListener('click', mergeAllReadInvoices);
  $('#pcPushBtn').addEventListener('click', pcPush);
  $('#licCodeCopy').addEventListener('click', copyLicCode);
  $('#pcAddrSave').addEventListener('click', savePcAddrFromInput);
  $('#pcAddrInput').addEventListener('input', autoSavePcAddr);
  $('#pcAddrInput').addEventListener('blur', () => {
    // leaving the field with something in it stores it; leaving it empty says nothing
    const raw = ($('#pcAddrInput').value || '').trim();
    if (raw) savePcAddrFromInput();
    renderPcAddr();
  });
  $('#pcAddrInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); savePcAddrFromInput(); }
  });
  $('#itemsImportBtn').addEventListener('click', () => $('#itemsFile').click());
  $('#itemsFile').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (file) previewItemsCsv(file);
  });
  $('#itemsConfirm').addEventListener('click', commitItemsImport);
  $('#itemsCancel').addEventListener('click', () => {
    pendingImport = null;
    $('#itemsPreview').classList.add('hidden');
    setItemsLine('اتلغى الاستيراد');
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
  const sp = $('#sendPcBtn');
  if (sp) {
    let lan = false;
    try {
      lan = location.protocol === 'http:' && !!location.hostname
        && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1';
    } catch {}
    if (lan) {
      sp.classList.remove('hidden');
      sp.addEventListener('click', sendToPc);
    }
  }
  $('#resetBtn').addEventListener('click', resetAll);

  $('#invoiceTotal').addEventListener('input', (e) => {
    setInvoiceTotal(e.target.value);
    updateTotals();
    persist();
    scheduleSend();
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
  renderLicCode();
  renderPcAddr();
  const combine = $('#combineToggle');
  if (combine) combine.checked = !!state.settings.combine;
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

/** A file the folder watcher picked up: it joins the queue, no clicks. */
async function onWatchedFile(file) {
  const index = state.invoices.length;
  enqueueFiles([file], 'watch');
  const inv = state.invoices[index];
  setWatchLine(`وصل ${file.name} — في الطابور`, 'ok');
  showToast(`فاتورة جديدة: ${file.name}`);
  // wait for this one invoice, not the whole queue
  let guard = 0;
  while (inv && (inv.status === 'queued' || inv.status === 'reading') && guard++ < 900) {
    await new Promise((r) => setTimeout(r, 400));
  }
  if (!inv) return;
  if (inv.status === 'failed') setWatchLine(`${file.name}: ${inv.note || 'مقدرتش أقراها'}`, 'err');
  else setWatchLine(`${file.name}: ${inv.rows.length} سطر — ${STATUS_LABEL[inv.status]}${inv.sent ? ' — اتبعتت' : ''}`, 'ok');
  renderInvoices();
  renderReview();
  renderExport();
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
    setSaveLine('الفاتورات النظيفة بتتحفظ لوحدها في مجلد ready', 'ok');
    const inv0 = activeInvoice();
    if (inv0) maybeAutoSend(inv0).then(() => { renderInvoices(); renderBatch(); });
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
  if (ok) { const inv1 = activeInvoice(); if (inv1) maybeAutoSend(inv1).then(() => { renderInvoices(); renderBatch(); }); }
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
function buildInvoiceCsv(inv = activeInvoice()) {
  const rows = inv ? inv.rows : state.rows;
  const delim = state.delimiter === '\\t' ? '\t' : state.delimiter;
  const head = state.columns.map((k) => COLUMN_CHOICES.find((c) => c[0] === k)?.[1] || k);
  const lines = [head.map(csvCell).join(delim)];
  for (const row of rows) {
    lines.push(state.columns.map((k) => {
      if (k === 'total') return csvCell(lineTotal(row).toFixed(2));
      if (k === 'nameEn') return csvCell(row.fields.nameEn ? row.fields.nameEn.value : '');
      if (k === 'sysCode') return csvCell(row.sys ? row.sys.code : (row.fields.code ? row.fields.code.value : ''));
      return csvCell(row.fields[k] ? row.fields[k].value : '');
    }).join(delim));
  }

  let sum = 0;
  let incomplete = 0;
  for (const row of rows) {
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


function saveJobs() {
  try {
    localStorage.setItem('pr.jobs.v1', JSON.stringify(state.jobs.map((j) => ({ id: j.id, name: j.name, invoiceId: j.invoiceId, status: j.status }))));
  } catch {}
}

async function restoreJobs() {
  let saved = [];
  try { saved = JSON.parse(localStorage.getItem('pr.jobs.v1') || '[]'); } catch { saved = []; }
  if (!Array.isArray(saved) || !saved.length) return;
  let resumed = 0;
  for (const j of saved) {
    if (j.status !== 'queued') continue;
    const blob = await Invoices.loadBlob(`job:${j.id}`);
    if (!blob) continue;
    state.jobs.push({
      id: j.id,
      file: new File([blob], j.name, { type: blob.type || 'image/jpeg' }),
      name: j.name,
      invoiceId: j.invoiceId,
      status: 'queued',
      rows: 0,
    });
    resumed++;
  }
  if (resumed) setTimeout(() => pump(), 600);
}

/* ------------------------------------------------------- item catalogue (CSV) */
function setItemsLine(text, kind = '') {
  const el = $('#itemsLine');
  if (!el) return;
  el.textContent = text;
  el.className = 'set-line ' + (kind === 'err' ? 'bad' : kind === 'ok' ? 'ok-text' : '');
}

let pendingImport = null;

/** Parse the file and show it before anything is written. */
async function previewItemsCsv(file) {
  const panel = $('#itemsPreview');
  const table = $('#itemsPreviewTable');
  const meta = $('#itemsPreviewMeta');
  const confirm = $('#itemsConfirm');
  try {
    const text = await file.text();
    const delimiter = Mapping.detectDelimiter(text);
    const rows = Mapping.parseCsv(text, delimiter);
    if (rows.length < 2) {
      setItemsLine('الملف فاضي أو مش CSV مفهوم', 'err');
      panel.classList.add('hidden');
      return;
    }
    const { nameIdx, codeIdx } = Mapping.guessColumns(rows);
    const analysis = Mapping.analyzeRows(rows, { nameIdx, codeIdx });
    pendingImport = { analysis, fileName: file.name };

    const dName = { ',': 'فاصلة', ';': 'فاصلة منقوطة', '\t': 'تاب' }[delimiter] || delimiter;
    const header = rows[0] || [];
    meta.innerHTML = `<div><strong>${escapeHtml(file.name)}</strong> — ${ar(analysis.total)} سطر، الفاصل ${dName}</div>
      <div class="muted">عمود الاسم: «${escapeHtml(header[nameIdx] || '—')}» · عمود الكود: «${escapeHtml(header[codeIdx] || '—')}»</div>
      <div>${ar(analysis.items.length)} صنف هيتحمّل${analysis.skipped.length ? ` · ${ar(analysis.skipped.length)} سطر هيتخطى (${Object.entries(analysis.reasons).map(([r, n]) => `${escapeHtml(r)}: ${ar(n)}`).join(' · ')})` : ''}</div>`;

    table.innerHTML = '<tr><th>#</th><th>الاسم</th><th>الكود</th><th></th></tr>' + analysis.preview.map((r) => `
      <tr class="${r.bad ? 'bad' : ''}"><td>${ar(r.line)}</td><td>${escapeHtml(r.name || '—')}</td><td>${escapeHtml(r.code || '—')}</td>
      <td>${r.bad ? `<span class="preview-bad">${escapeHtml(r.reason)}</span>` : ''}</td></tr>`).join('');

    confirm.textContent = `استيراد ${ar(analysis.items.length)} صنف`;
    confirm.disabled = analysis.items.length === 0;
    panel.classList.remove('hidden');
    setItemsLine(analysis.items.length ? 'راجع أول ١٠ سطور وبعدين استورد' : 'مفيش صفوف صالحة في الملف', analysis.items.length ? '' : 'err');
  } catch (err) {
    console.warn('items preview', err);
    setItemsLine('تعذّر قراءة الملف', 'err');
  }
}

async function commitItemsImport() {
  if (!pendingImport) return;
  const { analysis } = pendingImport;
  const bar = $('#itemsProgress');
  const confirm = $('#itemsConfirm');
  confirm.disabled = true;
  try {
    const res = await Mapping.commitItems(analysis.items, {
      onProgress: ({ imported, total }) => {
        const pct = Math.round((imported / Math.max(1, total)) * 100);
        if (bar) bar.style.width = `${pct}%`;
        setItemsLine(`جاري الاستيراد… ${ar(imported)} من ${ar(total)}`);
      },
    });
    if (bar) bar.style.width = '100%';
    await loadMappings();
    resolveAllRows();
    renderRows();
    const skipped = analysis.skipped.length
      ? ` · اتخطى ${ar(analysis.skipped.length)} (${Object.entries(analysis.reasons).map(([r, n]) => `${escapeHtml(r)}: ${ar(n)}`).join(' · ')})`
      : '';
    setItemsLine(`اتحمّل ${ar(res.imported)} صنف${skipped}`, 'ok');
    showToast(`أصناف الصيدلية: ${ar(res.imported)} صنف`);
    $('#itemsPreview').classList.add('hidden');
    pendingImport = null;
  } catch (err) {
    console.warn('items import', err);
    setItemsLine('تعذّر استيراد الملف', 'err');
    confirm.disabled = false;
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
          enqueueFiles([file], 'camera');
          const inv = state.invoices[state.invoices.length - 1];
          if (inv && meta && meta.rawFile) inv.rawFile = meta.rawFile;
          renderReview();
          renderExport();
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

const STATUS_LABEL = {
  queued: 'في الانتظار',
  reading: 'قيد القراءة',
  'cloud-wait': 'مستنية دور السحابة',
  done: 'مقروءة',
  review: 'فيها مراجعة',
  incomplete: 'ناقصة',
  failed: 'تعذّرت',
};

const ar = (n) => String(n).replace(/[0-9]/g, (d) => '٠١٢٣٤٥٦٧٨٩'[Number(d)]);

/** One file, one invoice. Pages of a PDF stay together inside it. */
function makeInvoice(file, source) {
  const pdf = isPdfFile(file);
  return {
    id: uid(),
    file,
    kind: pdf ? 'pdf' : 'image',
    url: pdf ? '' : URL.createObjectURL(file),
    name: file.name || 'صورة',
    size: file.size,
    status: 'queued',
    rows: [],
    invoiceTotal: '',
    reconciled: false,
    pages: 0,
    pagesRead: 0,
    skipped: 0,
    sent: false,
    sentName: '',
    waiting: false,
    needFolder: false,
    note: '',
    source,
    createdAt: Date.now(),
  };
}

function activeInvoice() {
  return state.invoices.find((i) => i.id === state.activeId) || null;
}

function bindActive() {
  const inv = activeInvoice();
  state.rows = inv ? inv.rows : [];
  state.invoiceTotal = inv ? (inv.invoiceTotal || '') : '';
  state.reconciled = inv ? !!inv.reconciled : false;
}

function openInvoice(id, { goTo = 3 } = {}) {
  state.activeId = id;
  bindActive();
  state.acceptedOpen = false;
  state.map.filter = 'all';
  renderInvoices();
  renderReview();
  renderExport();
  if (goTo) go(goTo);
}

/** The single invoice every file appends to, when the setting is on. */
function ensureCombinedInvoice() {
  let inv = state.invoices.find((i) => i.id === state.combinedId || i.combined);
  if (inv) return inv;
  inv = makeInvoice(new File([], 'فاتورة مجمعة'), 'combined');
  inv.kind = 'image';
  inv.url = '';
  inv.name = 'فاتورة مجمعة';
  inv.combined = true;
  state.invoices.push(inv);
  state.combinedId = inv.id;
  state.activeId = inv.id;
  bindActive();
  Invoices.saveInvoice(inv);
  return inv;
}

/**
 * Invoices the merge button may take: anything already read, whether or not it
 * has gone to the pharmacy system. A file that is still queued, refused, or is
 * the combined invoice itself stays out.
 */
function mergeableInvoices() {
  return state.invoices.filter((i) => !i.combined && i.rows.length
    && i.status !== 'queued' && i.status !== 'reading' && i.status !== 'failed');
}

function setMergeLine(text) {
  const el = $('#mergeHint');
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('hidden', !text);
}

/** The manual path: it appears only when there is more than one invoice. */
function renderMergeBtn() {
  const btn = $('#mergeBtn');
  if (!btn) return;
  const ready = mergeableInvoices();
  const show = state.invoices.length > 1;
  btn.classList.toggle('hidden', !show);
  if (!show) return;
  btn.disabled = !ready.length;
  btn.textContent = ready.length > 1
    ? `اجمع الكل في فاتورة واحدة — ${ar(ready.length)} فواتير`
    : 'اجمع الكل في فاتورة واحدة';
}

/**
 * Two rows are the same line only when everything that identifies the stock
 * matches: the name (normalised for Arabic letter forms and diacritics), the
 * unit, the price, the discount, the batch and the expiry. A different batch or
 * expiry is a different batch on the shelf, so it stays a separate line.
 */
function rowIdentity(row) {
  const v = (k) => String((row.fields[k] && row.fields[k].value) || '').trim();
  const norm = (s) => s
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/\s+/g, ' ')
    .toLowerCase();
  const num = (s) => (Number(String(s).replace(/[^\d.-]/g, '')) || 0).toFixed(2);
  const name = norm(v('name'));
  if (!name) return '';
  return [name, norm(v('unit')), num(v('price')), num(v('discount')), norm(v('batch')), norm(v('expiry'))].join('|');
}

/**
 * Fold identical lines into one, summing the quantity. The amount of the whole
 * invoice must not move: if summing two quantities would change the money by
 * even a cent, the two lines stay apart instead.
 */
function coalesceRows(inv) {
  const keep = [];
  const byKey = new Map();
  let folded = 0;
  for (const row of inv.rows) {
    const valid = evaluateRow(row).valid;
    const key = valid ? rowIdentity(row) : '';
    if (!key) { keep.push(row); continue; }
    const first = byKey.get(key);
    if (!first) { byKey.set(key, row); keep.push(row); continue; }
    const q1 = Number(String(first.fields.qty.value).replace(/[^\d.-]/g, '')) || 0;
    const q2 = Number(String(row.fields.qty.value).replace(/[^\d.-]/g, '')) || 0;
    const before = evaluateRow(first).amount + evaluateRow(row).amount;
    // a printed line total is part of the row: the merged line carries the sum
    const printed = (Number(first.printedTotal) > 0 && Number(row.printedTotal) > 0)
      ? Number(first.printedTotal) + Number(row.printedTotal)
      : null;
    const probe = {
      ...first,
      printedTotal: printed,
      fields: { ...first.fields, qty: { value: String(q1 + q2), confidence: 1, flags: [] } },
    };
    if (Math.abs(evaluateRow(probe).amount - before) > 0.005) { keep.push(row); continue; }
    first.printedTotal = printed;
    first.fields.qty = { value: String(q1 + q2), confidence: first.fields.qty.confidence, flags: first.fields.qty.flags };
    const names = new Set([
      ...(Array.isArray(first.sources) ? first.sources : (first.source && first.source.name ? [first.source.name] : [])),
      ...(Array.isArray(row.sources) ? row.sources : (row.source && row.source.name ? [row.source.name] : [])),
    ]);
    first.sources = [...names];
    first.mergedCount = (first.mergedCount || 1) + (row.mergedCount || 1);
    folded += 1;
  }
  inv.rows = keep;
  // cumulative: a later merge that folds nothing must not erase the note that
  // lines were folded earlier
  inv.foldedLines = (inv.foldedLines || 0) + folded;
  return folded;
}

/**
 * «اجمع الكل في فاتورة واحدة» — for files that were already read, not only
 * while reading. Everything read and not yet sent becomes one invoice: rows
 * keep the file each one came from, and the printed total is the sum of the
 * files' own totals, only when every one of them had one. Refused, still-queued
 * and already-sent invoices stay where they are. Pressing it again after more
 * files merges only what is new into the same invoice, so no row is counted
 * twice and no second combined invoice appears.
 */
async function mergeAllReadInvoices() {
  const sources = mergeableInvoices();
  if (!sources.length) {
    setMergeLine('مفيش فواتير مقروءة تتجمع');
    renderInvoices();
    return;
  }
  const target = ensureCombinedInvoice();
  target.mergedFrom = Array.isArray(target.mergedFrom) ? target.mergedFrom : [];
  let mergedNow = 0;
  for (const inv of sources) {
    if (target.mergedFrom.some((m) => m.id === inv.id)) continue;
    for (const row of inv.rows) target.rows.push(row);
    target.mergedFrom.push({
      id: inv.id,
      name: inv.name,
      rows: inv.rows.length,
      printedTotal: inv.invoiceTotal || '',
      skipped: inv.skipped || 0,
    });
    mergedNow++;
  }
  if (!mergedNow) {
    setMergeLine(`كل الفواتير متجمعة خلاص — ${ar(target.rows.length)} سطر`);
    renderInvoices();
    return;
  }
  coalesceRows(target);
  const files = target.mergedFrom;
  const num = (v) => Number(String(v || '').replace(/[^\d.-]/g, ''));
  const everyPrinted = files.length > 0 && files.every((m) => m.printedTotal && isFinite(num(m.printedTotal)));
  // no invented totals: one file without a printed total leaves the sum blank
  target.invoiceTotal = everyPrinted ? files.reduce((s, m) => s + num(m.printedTotal), 0).toFixed(2) : '';
  target.skipped = files.reduce((s, m) => s + (m.skipped || 0), 0);
  target.name = `فاتورة مجمعة — ${ar(files.length)} ملف`;
  // Some of these rows may already have been pasted into the pharmacy system as
  // their own invoices. Sending the whole set again would post them twice, so a
  // merge that touches anything already sent waits for a human instead.
  const alreadyInSystem = target.sent || sources.some((i) => i.sent);
  target.sent = false;
  target.sentName = '';
  state.combinedId = target.id;
  state.activeId = target.id;
  bindActive();
  resolveAllRows();
  computeReconciled(target);
  target.status = jobStatusOf(target);
  await Invoices.saveInvoice(target);
  for (const inv of sources) {
    state.invoices = state.invoices.filter((x) => x.id !== inv.id);
    await Invoices.deleteInvoice(inv.id);
    await Invoices.deleteBlob(inv.id);
  }
  renderInvoices();
  renderReview();
  renderExport();
  const howMany = mergedNow === 1 ? 'فاتورة واحدة' : `${ar(mergedNow)} فواتير`;
  const folded = target.foldedLines ? ` · اتجمعت ${ar(target.foldedLines)} سطور مكررة` : '';
  if (alreadyInSystem) {
    target.waiting = true;
    target.needFolder = false;
    await Invoices.saveInvoice(target);
    renderInvoices();
    setMergeLine(`اتجمعت ${howMany} — ${ar(target.rows.length)} سطر${folded} · جزء منها كان اتبعت للسيستم قبل كده، فمش هتتبعت لوحدها`);
  } else {
    await maybeAutoSend(target);
    setMergeLine(`اتجمعت ${howMany} في فاتورة واحدة — ${ar(target.rows.length)} سطر${folded}${target.sent ? ' · اتبعتت مرة واحدة' : ''}`);
  }
}

function jobStatusOf(inv) {
  if (!inv.rows.length) return 'failed';
  if (inv.skipped) return 'incomplete';
  if (inv.rows.some((r) => !r.auto)) return 'review';
  if (inv.rows.some((r) => !evaluateRow(r).valid)) return 'incomplete';
  return 'done';
}

/** One file, read straight into the combined invoice. */
async function processJob(job) {
  const target = state.invoices.find((i) => i.id === job.invoiceId) || ensureCombinedInvoice();
  const before = target.rows.length;
  target.status = 'reading';
  target.note = `بقرأ ${job.name}`;
  renderInvoices();
  renderBatch();
  renderRead();
  try {
    if (isPdfFile(job.file)) await readPdfInvoice(target, job.file, job.name);
    else await readSingleFile(target, job.file, job.name);
    const added = target.rows.length - before;
    job.rows = added;
    job.status = added ? 'done' : 'failed';
  } catch (err) {
    console.error(err);
    job.status = 'failed';
    job.note = 'تعذّرت القراءة';
    target.note = job.note;
  }
  coalesceRows(target);
  resolveAllRows();
  computeReconciled(target);
  target.status = jobStatusOf(target);
  target.name = state.jobs.length > 1 ? `فاتورة مجمعة — ${state.jobs.length} ملف` : 'فاتورة مجمعة';
  await Invoices.saveInvoice(target);
  Invoices.deleteBlob(`job:${job.id}`);
  await maybeAutoSend(target);
  if (target.id === state.activeId) { state.rows = target.rows; renderReview(); renderExport(); }
  renderInvoices();
  renderBatch();
  renderRead();
}

/** Files from anywhere — picker, camera, watched folder — join one queue. */
function enqueueFiles(files, source = 'picker') {
  const list = [...files].filter(Boolean);
  if (!list.length) return;
  if (state.settings.combine) {
    const target = ensureCombinedInvoice();
    for (const file of list) {
      const job = { id: uid(), file, name: file.name || 'ملف', invoiceId: target.id, status: 'queued', rows: 0, source };
      state.jobs.push(job);
      Invoices.saveBlob(`job:${job.id}`, file);
      saveJobs();
    }
    renderInvoices();
    renderBatch();
    pump();
    return;
  }
  for (const file of list) {
    const inv = makeInvoice(file, source);
    state.invoices.push(inv);
    // written down before it is read: a reload must not lose a queued invoice
    Invoices.saveInvoice(inv);
    Invoices.saveBlob(inv.id, file);
  }
  if (!state.activeId || !activeInvoice()) {
    state.activeId = state.invoices[0].id;
    bindActive();
  }
  renderInvoices();
  renderBatch();
  pump();
}

function addFiles(files) {
  enqueueFiles(files, 'picker');
}

function renderInvoices() {
  const list = $('#invoiceList');
  if (!state.invoices.length) {
    list.innerHTML = '';
    $('#readBtn').disabled = true;
    $('#addHint').textContent = 'لا توجد فواتير بعد';
    renderMergeBtn();
    renderWatchStrip();
    renderBatch();
    return;
  }

  list.innerHTML = state.invoices.map((inv, i) => {
    const thumb = inv.kind === 'pdf'
      ? '<div class="invoice-thumb doc-thumb">PDF</div>'
      : (inv.url
        ? `<img class="invoice-thumb" src="${inv.url}" alt="">`
        : '<div class="invoice-thumb doc-thumb">IMG</div>');
    const active = inv.id === state.activeId ? ' active' : '';
    const bits = [];
    // a refused invoice has to say why on the card: a red chip alone is a dead end
    if (inv.status === 'failed' && inv.note) bits.push(inv.note);
    if (inv.kind === 'pdf' && inv.pages) bits.push(`${inv.pages} صفحة${inv.skipped ? ` — ${inv.skipped} مش مقروءة` : ''}`);
    if (inv.rows.length) bits.push(`${inv.rows.length} سطر`);
    if (inv.foldedLines) bits.push(`اتجمعت ${ar(inv.foldedLines)} سطور مكررة`);
    if (inv.sent) bits.push(`اتبعتت ✓`);
    if (!bits.length) bits.push(`${(inv.size / 1024).toFixed(0)} ك.ب`);
    const wait = inv.waiting && !inv.sent
      ? `<span class="send-wait">${inv.needFolder ? 'مستنية مجلد الحفظ' : 'مستنية مراجعة'}</span>`
      : '';
    return `<div class="invoice-item${active}" data-id="${inv.id}">
      ${thumb}
      <div class="invoice-meta">
        <div class="invoice-name">${i + 1}. ${escapeHtml(inv.name)}</div>
        <div class="invoice-size${inv.status === 'failed' ? ' failed-reason' : ''}">${bits.join(' · ')}</div>
      </div>
      ${wait}
      <span class="status-chip ${inv.status}">${STATUS_LABEL[inv.status] || inv.status}</span>
      <button class="icon-btn" data-act="remove" aria-label="حذف">✕</button>
    </div>`;
  }).join('');

  list.querySelectorAll('.invoice-item').forEach((node) => {
    node.addEventListener('click', (e) => {
      if (e.target.closest('[data-act="remove"]')) return;
      openInvoice(node.dataset.id);
    });
  });
  list.querySelectorAll('[data-act="remove"]').forEach((b) => {
    b.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = e.target.closest('.invoice-item').dataset.id;
      state.invoices = state.invoices.filter((x) => x.id !== id);
      if (state.activeId === id) { state.activeId = state.invoices[0] ? state.invoices[0].id : null; bindActive(); }
      await Invoices.deleteInvoice(id);
      await Invoices.deleteBlob(id);
      renderInvoices();
      renderReview();
      renderExport();
    });
  });

  $('#readBtn').disabled = !state.invoices.some((i) => i.status === 'queued');
  $('#addHint').textContent = `${ar(state.invoices.length)} فاتورة — اضغط على أي فاتورة لمراجعتها`;
  renderMergeBtn();
  renderWatchStrip();
  renderBatch();
}

/** «٥ من ٣٠» plus the file being read right now. */
function renderBatch() {
  const bar = $('#batchBar');
  if (!bar) return;
  const combine = !!state.settings.combine;
  const total = combine ? state.jobs.length : state.invoices.length;
  const finished = combine
    ? state.jobs.filter((j) => j.status !== 'queued').length
    : state.invoices.filter((i) => i.status !== 'queued' && i.status !== 'reading').length;
  const current = combine
    ? state.jobs.find((j) => j.status === 'reading') || state.jobs.find((j) => j.status === 'queued')
    : state.invoices.find((i) => i.status === 'reading');
  if (!total || (!current && !state.queue.running)) {
    bar.classList.add('hidden');
    return;
  }
  bar.classList.remove('hidden');
  const pct = total ? Math.round((finished / total) * 100) : 0;
  const sent = state.invoices.filter((i) => i.sent).length;
  const waiting = state.invoices.filter((i) => i.waiting && !i.sent).length;
  const noFolder = state.invoices.some((i) => i.needFolder && !i.sent);
  bar.innerHTML = `<div class="batch-line">
      <strong>${ar(finished)} من ${ar(total)}</strong>
      <span>${current ? `بقرأ ${escapeHtml(current.name)}` : 'خلصت الدفعة'}</span>
    </div>
    <div class="progress"><div class="progress-bar" style="width:${pct}%"></div></div>
    <div class="batch-sub">${sent ? `اتبعتت ${ar(sent)} للسيستم · ` : ''}${waiting ? `${ar(waiting)} ${noFolder ? 'مستنية مجلد الحفظ' : 'مستنية مراجعة'}` : ''}</div>`;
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
  const el = $('#progressLabel');
  if (el) el.textContent = `${ar(pct)}٪`;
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

/* The queue: one file at a time, never two readers at once. */
async function pump() {
  if (state.queue.running) return;
  state.queue.running = true;
  renderBatch();
  try {
    for (;;) {
      if (state.settings.combine) {
        const job = state.jobs.find((j) => j.status === 'queued');
        if (!job) break;
        await processJob(job);
        await new Promise((resolve) => setTimeout(resolve, 0));
        continue;
      }
      const next = state.invoices.find((i) => i.status === 'queued');
      if (!next) break;
      await processInvoice(next);
      // let the phone paint between invoices
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  } finally {
    state.queue.running = false;
    renderInvoices();
    renderBatch();
    renderRead();
    if (state.activeId) { renderReview(); renderExport(); }
    const refused = state.invoices.filter((i) => i.refused && !i.refusedToast);
    if (refused.length) {
      refused.forEach((i) => { i.refusedToast = true; });
      showToast(refused.length === 1 ? refused[0].refused : `${ar(refused.length)} صور اترفضت — ${refused[0].refused}`);
    }
  }
}

async function processInvoice(inv) {
  inv.status = 'reading';
  inv.note = '';
  renderInvoices();
  renderBatch();
  try {
    if (inv.kind === 'pdf') await readPdfInvoice(inv);
    else await readSingleFile(inv);
    // A scanned page that read as nothing may be a bad crop: try the raw frame
    // before telling the pharmacist the invoice is empty.
    if (!inv.rows.length && inv.rawFile) {
      const before = inv.rows.length;
      await readSource({ src: inv.rawFile, page: 0, pages: 0, name: inv.name }, inv);
      if (inv.rows.length > before) {
        inv.note = 'حدود الصفحة كانت غلط — اتقرأت الصورة الأصلية';
        inv.usedRaw = true;
      }
    }
    inv.status = statusOf(inv);
  } catch (err) {
    console.error(err);
    inv.status = 'failed';
    inv.note = err && err.message === 'pdfjs_missing' ? 'قارئ PDF مش محمّل'
      : err && err.message === 'empty_pdf' ? 'الملف فاضي'
        : 'تعذّرت القراءة';
  }
  resolveAllRows();
  computeReconciled(inv);
  await Invoices.saveInvoice(inv);
  Invoices.deleteBlob(inv.id); // the page is read; the pixels are not needed
  await maybeAutoSend(inv);
  if (inv.id === state.activeId) {
    state.rows = inv.rows;
    state.invoiceTotal = inv.invoiceTotal || '';
    renderReview();
    renderExport();
  }
  renderInvoices();
  renderBatch();
  renderRead();
}

function statusOf(inv) {
  if (inv.refused) return 'failed';
  if (!inv.rows.length) return 'failed';
  if (inv.skipped) return 'incomplete';
  if (inv.rows.some((r) => !r.auto)) return 'review';
  if (inv.rows.some((r) => !evaluateRow(r).valid)) return 'incomplete';
  return 'done';
}

async function readSingleFile(inv, file = inv.file, label = inv.name) {
  await readSource({ src: file, page: 0, pages: 0, name: label }, inv);
  if (inv.id === state.activeId) { renderRows(); updateTotals(); }
}

/** Pages of one PDF are one invoice; each page is rendered, read, released. */
async function readPdfInvoice(inv, file = inv.file, label = inv.name) {
  if (!pdfSupported()) throw new Error('pdfjs_missing');
  const pdf = await openPdf(file);
  inv.pages = (inv.pages || 0) + pdf.numPages;
  inv.pagesRead = 0;
  inv.skipped = Math.max(0, pdf.numPages - Math.min(pdf.numPages, pdf.maxPages));
  try {
    const last = Math.min(pdf.numPages, pdf.maxPages);
    if (!last) throw new Error('empty_pdf');
    for (let n = 1; n <= last; n++) {
      const canvas = await pdf.renderPage(n);
      try {
        await readSource({ src: canvas, page: n, pages: pdf.numPages, name: label }, inv);
      } finally {
        releaseCanvas(canvas);
      }
      inv.pagesRead = n;
      if (inv.id === state.activeId) { renderRows(); updateTotals(); }
      renderBatch();
    }
  } finally {
    pdf.destroy();
  }
  if (inv.skipped) inv.note = `اتقرأ ${inv.pagesRead} من ${inv.pages} صفحة`;
}

/* ------------------------------------------------------- cloud pacing */
const CLOUD_GAP_MS = 2000; // Google's free tier punishes a tight loop with 429
const CLOUD_WAITS = [5000, 15000, 45000];
let cloudLast = 0;
let cloudChain = Promise.resolve();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One request in flight, at least two seconds apart. */
function pacedCloud(file) {
  const run = async () => {
    const gap = CLOUD_GAP_MS - (Date.now() - cloudLast);
    if (gap > 0) await sleep(gap);
    cloudLast = Date.now();
    return extractWithGemini({ file, apiKey: state.settings.apiKey });
  };
  const p = cloudChain.then(run, run);
  cloudChain = p.then(() => {}, () => {});
  return p;
}

/** A 429 is a wait, not a failure — and so is a 503 or a dead network. */
function isTransient(err) {
  if (!err) return false;
  const status = err.status;
  if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) return true;
  if (err.name === 'TypeError' || err.name === 'AbortError' || err.name === 'TimeoutError') return true;
  return false;
}

async function cloudWait(inv, ms, err) {
  inv.status = 'cloud-wait';
  const reason = err && err.status === 429 ? 'حد طلبات السحابة' : 'السحابة مش متجاوبة';
  const started = Date.now();
  while (Date.now() - started < ms) {
    const left = Math.max(0, Math.ceil((ms - (Date.now() - started)) / 1000));
    inv.note = `${reason} — مستنية ${ar(left)} ثانية`;
    renderInvoices();
    renderBatch();
    renderRead();
    await sleep(500);
  }
  inv.status = 'reading';
  inv.note = '';
}

/** Read one page with the cloud, waiting out the rate limit instead of dying. */
async function cloudRead(source, inv) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await pacedCloud(source.src);
    } catch (err) {
      if (!isTransient(err) || attempt >= CLOUD_WAITS.length) throw err;
      console.warn(`cloud ${err.status || err.name} — waiting ${CLOUD_WAITS[attempt]}ms`);
      await cloudWait(inv, CLOUD_WAITS[attempt], err);
    }
  }
}

/** One page: cloud first when it is allowed, local otherwise. */
async function readSource(source, inv) {
  const push = (row) => { inv.rows.push(row); };
  if (cloudEnabled()) {
    try {
      const res = await cloudRead(source, inv);
      for (const r of res.rows) push(rowFromStructured(r, source));
      if (res.invoiceTotal && inv.combined) {
        const sum = Number(String(inv.invoiceTotal || '0').replace(/[^\d.]/g, '')) + Number(res.invoiceTotal);
        inv.invoiceTotal = sum.toFixed(2);
        if (inv.id === state.activeId) {
          state.invoiceTotal = inv.invoiceTotal;
          const el = $('#invoiceTotal');
          if (el) el.value = inv.invoiceTotal;
        }
      } else if (!inv.invoiceTotal && res.invoiceTotal) {
        inv.invoiceTotal = String(res.invoiceTotal);
        if (inv.id === state.activeId) {
          state.invoiceTotal = inv.invoiceTotal;
          const el = $('#invoiceTotal');
          if (el) el.value = inv.invoiceTotal;
        }
      }
      inv.pass = 'gemini';
      if (!res.rows.length) inv.note = 'السحابة مالقيتش سطور';
      return res.rows.length;
    } catch (err) {
      console.warn('cloud read failed', err);
      inv.note = err && err.status === 429
        ? 'السحابة رفضت ٣ مرات (حد الاستخدام) — اقرأت الصفحة بالمحلي'
        : cloudErrorText(err);
      inv.cloudFallback = true;
    }
  }
  const worker = await getWorker();
  const res = await readOne(worker, source.src);
  if (res.refused) {
    // the rows stay out of the invoice, the review list and the export
    inv.refused = res.refused;
    inv.note = res.refused;
    inv.pass = 'refused';
    return 0;
  }
  for (const r of res.out.rows) push(toRow(r, source));
  inv.pass = res.pass;
  if (!inv.invoiceTotal && res.out && res.out.invoiceTotal) {
    inv.invoiceTotal = String(res.out.invoiceTotal);
    if (inv.id === state.activeId) state.invoiceTotal = inv.invoiceTotal;
  }
  return res.out.rows.length;
}

/** Start the queue for everything waiting. */
async function readAll() {
  if (!state.invoices.some((i) => i.status === 'queued')) return;
  go(2);
  $('#toReviewBtn').classList.add('hidden');
  await pump();
  $('#toReviewBtn').classList.remove('hidden');
  if (!state.rows.length && state.invoices.some((i) => i.rows.length)) {
    const first = state.invoices.find((i) => i.rows.length);
    if (first) openInvoice(first.id, { goTo: 0 });
  }
}

/** Sum, completeness and the printed total for one invoice. */
function computeReconciled(inv) {
  let sum = 0;
  let incomplete = 0;
  for (const row of inv.rows) {
    const e = evaluateRow(row);
    if (e.valid) sum += e.amount;
    else incomplete++;
  }
  const printed = Number(String(inv.invoiceTotal || '').replace(/[^\d.-]/g, ''));
  inv.sum = sum;
  inv.incomplete = incomplete;
  inv.reconciled = isReconciled(sum, inv.invoiceTotal, {
    complete: incomplete === 0 && inv.rows.length > 0 && !inv.skipped,
    rowCount: inv.rows.length,
  });
  if (inv.id === state.activeId) state.reconciled = inv.reconciled;
  return inv.reconciled;
}

/**
 * The rule: an invoice goes to the pharmacy system by itself only when every
 * row was auto-accepted and the lines add up to the printed total. Anything
 * with an exception waits for him.
 */
async function maybeAutoSend(inv) {
  const allAuto = inv.rows.length > 0 && inv.rows.every((r) => r.auto);
  const complete = inv.rows.length > 0 && inv.rows.every((r) => evaluateRow(r).valid);
  const clean = allAuto && complete && !inv.skipped && computeReconciled(inv);
  if (!clean) {
    inv.waiting = inv.rows.length > 0;
    inv.needFolder = false;
    return false;
  }
  // Served from the pharmacy PC over the network: no folder to pick, the
  // invoice goes straight to that PC instead.
  let lanMode = false;
  try {
    lanMode = location.protocol === 'http:' && !!location.hostname
      && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1';
  } catch {}
  if (!lanMode && (!state.save.on || !outbox().ready)) {
    inv.waiting = true;
    inv.needFolder = true;
    return false;
  }
  try {
    const res = await outbox().write(buildInvoiceCsv(inv), Save.invoiceFileName(new Date(inv.createdAt || Date.now()), state.supplier || ''), { subfolder: 'ready', key: inv.id });
    if (res.ok) {
      inv.sent = true;
      inv.waiting = false;
      inv.needFolder = false;
      inv.sentName = `ready/${res.name}`;
      await Invoices.saveInvoice(inv);
      setSaveLine(`اتبعتت ${inv.name} — ${res.name}`, 'ok');
      renderInvoices();
      renderBatch();
      return true;
    }
  } catch (err) {
    console.warn('auto send failed', err);
    inv.waiting = true;
    setSaveLine('تعذّر الإرسال للمجلد', 'err');
  }
  return false;
}

let sendTimer = null;
function scheduleSend() {
  clearTimeout(sendTimer);
  sendTimer = setTimeout(() => {
    const inv = activeInvoice();
    if (inv) maybeAutoSend(inv).then(() => { renderInvoices(); renderBatch(); });
  }, 900);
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

const SMALL_IMAGE = 'الصورة صغيرة — قرّب الكاميرا';

/** Median height of the words the reader actually found, in pixels. */
function medianGlyphHeight(words) {
  const heights = words
    .map((w) => (w.bbox ? w.bbox[3] - w.bbox[1] : 0))
    .filter((h) => h > 0)
    .sort((a, b) => a - b);
  if (!heights.length) return 0;
  return heights[Math.floor(heights.length / 2)];
}

/** True when not one row carries a product name — a table read as numbers. */
const noProductNames = (out) => out.rows.length > 0
  && out.rows.every((r) => !String((r.fields && r.fields.name && r.fields.name.value) || '').trim());

/**
 * Read one page. The raw pass is tried first and the conditioned pass only
 * when the raw read failed: measured on the accuracy ladder, flat-fielding a
 * clean scan costs accuracy, while it is the only thing that rescues a shadowed
 * or badly lit photo. So conditioning is a fallback, not a default.
 */
async function readOne(worker, file) {
  const raw = await imageToCanvas(file);
  const doc1 = await ocrCanvas(worker, raw);

  // Refuse a page the local reader cannot actually see, instead of handing the
  // pharmacist a table of guesses. The cloud reader is never gated like this:
  // it read 19 rows on the same file.
  const glyph = medianGlyphHeight(doc1.words);
  if (glyph < 20) {
    return { refused: SMALL_IMAGE, out: { rows: [], diagnostics: {} }, words: doc1.words.length, pass: 'refused' };
  }

  const out1 = extractInvoice(doc1, { catalog: state.catalog });
  if (usable(out1, doc1.words)) return { out: out1, words: doc1.words.length, pass: 'raw' };

  const { canvas } = await preprocess(file);
  const doc2 = await ocrCanvas(worker, canvas);
  const out2 = extractInvoice(doc2, { catalog: state.catalog });

  // A conditioned pass that finds no header and not a single product name is
  // not a reading, it is a table of numbers.
  if (!out2.diagnostics.headerFound && noProductNames(out2)) {
    return { refused: 'الصورة مش واضحة — صوّرها تاني بإضاءة أحسن', out: { rows: [], diagnostics: {} }, words: doc2.words.length, pass: 'refused' };
  }

  const better = (out2.rows.length > out1.rows.length) ||
    (out2.diagnostics.headerFound && !out1.diagnostics.headerFound);
  return better
    ? { out: out2, words: doc2.words.length, pass: 'conditioned' }
    : { out: out1, words: doc1.words.length, pass: 'raw' };
}

function renderRead() {
  const list = $('#readList');
  if (!state.invoices.length) {
    list.innerHTML = '';
    $('#progressBar').style.width = '0%';
    $('#progressLabel').textContent = '٠٪';
    return;
  }
  list.innerHTML = state.invoices.map((inv, i) => {
    const cls = inv.status === 'done' ? 'done' : inv.status === 'failed' ? 'failed' : '';
    const stat = STATUS_LABEL[inv.status] || inv.status;
    const detail = inv.rows.length ? ` · ${inv.rows.length} سطر` : (inv.note ? ` · ${inv.note}` : '');
    return `<div class="read-item ${cls}"><span class="dot"></span>
      <span>${i + 1}. ${escapeHtml(inv.name)}</span><span class="stat">${stat}${detail}</span></div>`;
  }).join('');
  const finished = state.invoices.filter((i) => i.status !== 'queued' && i.status !== 'reading').length;
  const pct = state.invoices.length ? Math.round((finished / state.invoices.length) * 100) : 0;
  $('#progressBar').style.width = `${pct}%`;
  $('#progressLabel').textContent = `${ar(pct)}٪`;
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
  if (!src) return '';
  const bits = [];
  if (src.page) bits.push(`ص ${src.page}${src.pages ? `/${src.pages}` : ''}`);
  // in a combined invoice every row has to say which file it came from
  const active = state.invoices.find((i) => i.id === state.activeId);
  const showFile = state.settings.combine || (active && active.combined);
  const files = Array.isArray(row.sources) && row.sources.length
    ? row.sources
    : (src.name ? [src.name] : []);
  const chips = [];
  if (bits.length) chips.push(`<span class="page-chip" title="${escapeAttr(src.name || '')}">${escapeHtml(bits.join(' · '))}</span>`);
  // a folded line keeps the chip of every file it came from
  if (showFile) {
    for (const f of files) {
      const label = String(f).replace(/\.[a-z0-9]+$/i, '').slice(0, 18);
      chips.push(`<span class="page-chip" title="${escapeAttr(String(f))}">${escapeHtml(label)}</span>`);
    }
  }
  if (!chips.length) return '';
  return chips.join(' ');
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
  const inv = activeInvoice();
  if (inv) {
    inv.invoiceTotal = state.invoiceTotal || '';
    computeReconciled(inv);
    state.reconciled = inv.reconciled;
  } else {
    state.reconciled = isReconciled(sum, state.invoiceTotal, {
      complete: incomplete === 0 && state.rows.length > 0,
      rowCount: state.rows.length,
    });
  }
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
  const inv = activeInvoice();
  if (inv) return inv.skipped || 0;
  return 0;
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
  const total = activeInvoice() ? (activeInvoice().pages || 0) : 0;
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
  // Served by the PC: nothing to do here, the send button is the real one.
  // Served from anywhere else with an address stored: the invoice goes to the
  // PC through the popup, and the clipboard is not touched.
  if (!onLanPage()) {
    if (!state.rows.length) { showToast('لا توجد سطور'); return; }
    if (savedPcAddr() && sendToPcViaPopup(activeInvoice())) return;
    showToast('مفيش عنوان كمبيوتر — اكتبه في الإعدادات');
    showPcAddrCard();
    return;
  }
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
  if (ok && !onPcPage()) {
    // the clipboard is this device's; the PC never sees it
    showToast(onLanPage()
      ? 'اتنسخ على الموبايل بس — للكمبيوتر دوس «ابعت للكمبيوتر»'
      : 'اتنسخ على الموبايل — الكمبيوتر مش هيشوفه كده');
    return;
  }
  showToast(ok ? `اتنسخ للسيستم — ${state.rows.length} سطر` : 'مقدرتش أنسخ — جرّب تاني');
}

/* ---------------------------------------------------- the pharmacy PC */
/**
 * The same app.js runs on github.io, on the phone over the LAN, and on the PC
 * itself. Only the last one is the screen where the invoice should appear, and
 * only a page served over http can reach the PC's own routes.
 */
function onPcPage() {
  try {
    if (location.protocol !== 'http:') return false;
    return ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  } catch { return false; }
}

function onLanPage() {
  try {
    if (location.protocol !== 'http:') return false;
    const h = location.hostname;
    return ['localhost', '127.0.0.1', '[::1]'].includes(h)
      || /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h);
  } catch { return false; }
}

/**
 * The pharmacy's licence lives on the PC, in license.txt next to the server.
 * A phone that opens the PC's address takes the code from there instead of
 * being asked to type it — but it still has to verify like any other code:
 * coming from the server proves nothing about the signature.
 */
async function adoptPcLicense() {
  // The PC's own page opens too (run.cmd starts it), so it takes the code the
  // same way: nobody types one, on the PC or on the phone.
  if (!onLanPage()) return;
  try { if (localStorage.getItem('pr.license')) return; } catch { return; }
  try {
    const res = await fetch('/license', { cache: 'no-store' });
    if (!res.ok) return;
    const code = (await res.text()).trim();
    if (!code) return;
    const check = await Lic.verifyCode(code);
    if (!check.ok) return;
    Lic.saveCode(code);
  } catch {}
}

/** What the PC's own server says about itself. Null when there is no PC. */
async function pcInfo() {
  if (!onLanPage()) return null;
  try {
    const res = await fetch('/api/address', { cache: 'no-store' });
    if (!res.ok) return null;
    return await res.json();
  } catch { return null; }
}

function pcSetLine(text, kind = '') {
  const el = $('#pcLine');
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('err', kind === 'err');
}

/** The PC's own address, in large text, on the PC's own screen. */
function showPcBanner(info) {
  const box = $('#pcBanner');
  if (!box) return;
  const addr = (info && info.addresses && info.addresses[0]) || '';
  $('#pcBannerAddr').textContent = addr || 'مفيش عنوان شبكة على الكمبيوتر';
  $('#pcBannerSub').textContent = addr
    ? 'افتح العنوان ده على الموبايل من نفس الشبكة. بعدها «ابعت للكمبيوتر» هيوصل هنا على طول.'
    : 'وصّل الكمبيوتر بالشبكة، أو شغّل USB tethering من الموبايل، وبعدها شغّل run.cmd تاني.';
  box.classList.remove('hidden');
}

const pcPanel = { invoices: [], sel: 0, timer: null };

function pcWhen(iso) {
  try {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleString('ar-EG', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' });
  } catch { return ''; }
}

function pcTable(inv) {
  const rows = (inv.rows || []).map((r) => {
    const chip = r.file ? `<span class="pc-chip">${escapeHtml(r.file)}</span>` : '';
    return `<tr>
      <td>${escapeHtml(r.name || '')}${chip}</td>
      <td class="num">${escapeHtml(r.qty || '')}</td>
      <td class="num">${escapeHtml(r.price || '')}</td>
      <td class="num">${escapeHtml(r.total || '')}</td>
    </tr>`;
  }).join('');
  return `<div class="pc-table-wrap"><table class="pc-table">
      <thead><tr><th>اسم الصنف</th><th>الكمية</th><th>السعر</th><th>الإجمالي</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>`;
}

function renderPcPanel() {
  const panel = $('#pcPanel');
  if (!panel) return;
  const list = pcPanel.invoices;
  const inv = list[pcPanel.sel] || null;
  $('#pcCount').textContent = list.length ? `${ar(list.length)} فاتورة` : '';
  if (!inv) {
    $('#pcNewest').innerHTML = '<p class="tiny muted center">لسه مفيش فاتورة وصلت من الموبايل.</p>';
    $('#pcOlder').innerHTML = '';
    $('#pcPushBtn').disabled = true;
    return;
  }
  const when = pcWhen(inv.time);
  $('#pcNewest').innerHTML = `
    <div class="pc-file">
      <span class="pc-file-name">${escapeHtml(inv.file || '')}</span>
      <span class="pc-file-time">${escapeHtml(when)}</span>
    </div>
    ${pcTable(inv)}
    <div class="pc-total"><span>إجمالي الفاتورة</span><strong>${inv.total ? escapeHtml(inv.total) : '—'}</strong></div>`;
  const older = list.slice(1);
  $('#pcOlder').innerHTML = older.length
    ? older.map((o, i) => `<button data-i="${i + 1}" class="${pcPanel.sel === i + 1 ? 'on' : ''}">${escapeHtml(o.file || '')} · ${escapeHtml(o.total || '—')}</button>`).join('')
    : '';
  $('#pcOlder').querySelectorAll('[data-i]').forEach((b) => {
    b.addEventListener('click', () => { pcPanel.sel = Number(b.dataset.i); renderPcPanel(); });
  });
  const btn = $('#pcPushBtn');
  btn.disabled = !!inv.pushed;
  btn.textContent = inv.pushed ? 'اتبعتت للنظام ✓' : 'ابعت للنظام';
}

async function pcRefresh() {
  try {
    const res = await fetch('/api/received', { cache: 'no-store' });
    if (!res.ok) { $('#pcPanel').classList.add('hidden'); return; }
    const data = await res.json();
    // PowerShell's ConvertTo-Json hands back a bare object for one element
    const asList = (v) => (Array.isArray(v) ? v : (v ? [v] : []));
    const list = asList(data.invoices).map((o) => ({
      ...o,
      rows: asList(o && o.rows),
    }));
    const firstTime = list[0] ? `${list[0].file}|${list[0].pushed}` : '';
    const hadFirst = pcPanel.invoices[0] ? `${pcPanel.invoices[0].file}|${pcPanel.invoices[0].pushed}` : '';
    pcPanel.invoices = list;
    if (firstTime !== hadFirst) pcPanel.sel = 0;
    if (pcPanel.sel >= list.length) pcPanel.sel = 0;
    $('#pcPanel').classList.remove('hidden');
    renderPcPanel();
  } catch {
    $('#pcPanel').classList.add('hidden');
  }
}

/** Shown only on the PC's own screen; on the phone it stays out of the way. */
function startPcPanel() {
  if (!onPcPage() || !$('#pcPanel')) return;
  pcRefresh();
  if (pcPanel.timer) clearInterval(pcPanel.timer);
  pcPanel.timer = setInterval(pcRefresh, 3000);
  // a hidden tab has its timers throttled, so look again the moment it is seen
  document.addEventListener('visibilitychange', () => { if (!document.hidden) pcRefresh(); });
  window.addEventListener('focus', () => pcRefresh());
}

async function pcPush() {
  const inv = pcPanel.invoices[pcPanel.sel];
  if (!inv || inv.pushed) return;
  try {
    const res = await fetch('/api/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file: inv.file }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.ok) {
      inv.pushed = true;
      renderPcPanel();
      pcSetLine('اتبعتت للنظام — الواتشر هيلزقها في سيستم الصيدلية', 'ok');
    } else {
      pcSetLine(data.error || 'مقدرتش أبعت — الواتشر شغال؟', 'err');
    }
  } catch {
    pcSetLine('مش لاقي السيرفر', 'err');
  }
}

async function initPc() {
  if (!onLanPage()) return;
  const info = await pcInfo();
  if (!info) return;
  state.pc = state.pc || {};
  state.pc.on = true;
  state.pc.api = Number(info.api) || 0;
  if (!onPcPage()) return;
  showPcBanner(info);
  startPcPanel();
}

/**
 * «عنوان الكمبيوتر»: typed once, stored, shown back normalised. The app posts
 * to it through a small popup page on the PC, because a page served over https
 * cannot fetch an http address but may navigate to one.
 */
const PC_ADDR_KEY = 'pr.pcaddr';

function savedPcAddr() {
  try { return localStorage.getItem(PC_ADDR_KEY) || ''; } catch { return ''; }
}

function savePcAddr(addr) {
  try { localStorage.setItem(PC_ADDR_KEY, addr); } catch {}
}

/**
 * Reads the address out of whatever the keyboard produced. An Arabic keyboard
 * types «٫» for the dot and «٬» or «،» for separators, so nothing here depends
 * on punctuation: every digit form is mapped to ASCII, then the digits are read
 * in runs — four runs are the address, a fifth is the port.
 */
function normalizePcAddr(raw) {
  const text = String(raw || '');
  // every Unicode decimal digit, whatever the keyboard, becomes ASCII: Number()
  // does not read Arabic-Indic digits, so find the block's zero and subtract
  const isDigit = (cp) => /\p{Nd}/u.test(String.fromCodePoint(cp));
  let norm = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp >= 48 && cp <= 57) { norm += ch; continue; }
    if (!isDigit(cp)) { norm += ch; continue; }
    let zero = cp;
    while (zero > 0 && isDigit(zero - 1)) zero--;
    norm += String(cp - zero);
  }
  const runs = norm.match(/\d+/g) || [];
  // one unbroken run of digits is not four groups, and guessing where the dots
  // go would store an address he never typed. Refuse it and show what arrived.

  const tailPath = (() => {
    const m = norm.match(/\/([A-Za-z0-9_\-/]*)\s*$/);
    if (!m) return '';
    const p = m[1].replace(/^\/+/, '').replace(/\/+$/, '');
    return p ? `/${p}/` : '';
  })();

  if (runs.length >= 4) {
    const octets = runs.slice(0, 4);
    let port = '8787';
    if (runs.length >= 5 && runs[4].length >= 2 && runs[4].length <= 5) {
      port = runs[4];
    } else if (runs[3].length > 3) {
      // the port was typed straight onto the last octet: 10.79.28.1998787
      const last = runs[3];
      const p = last.slice(-4);
      const octet = last.slice(0, -4);
      if (octet.length >= 1 && octet.length <= 3) {
        octets[3] = octet;
        port = p;
      }
    }
    const host = octets.map((o) => String(Number(o))).join('.');
    if (!host || host.split('.').length !== 4) return '';
    return `http://${host}:${port}${tailPath}`;
  }

  // a named host, not an address: pharmacy-pc:8787 — and only when it looks
  // like a name (a dot, a dash or an explicit port), never a stray mixture
  const named = norm.replace(/[^0-9A-Za-z.:\/_-]/g, '');
  const looksNamed = /[A-Za-z]/.test(named) && /[.:-]/.test(named.split('/')[0]);
  if (named && looksNamed) {
    let s2 = named;
    if (!/^https?:\/\//i.test(s2)) s2 = `http://${s2}`;
    let u;
    try { u = new URL(s2); } catch { return ''; }
    if (!u.hostname) return '';
    if (!u.port) u.port = '8787';
    if (!u.pathname.endsWith('/')) u.pathname = `${u.pathname}/`;
    return u.href;
  }
  return '';
}

/** Every non-ASCII character as U+XXXX, so a screenshot names the character. */
function escapeNonAscii(text) {
  let out = '';
  for (const ch of String(text)) {
    const cp = ch.codePointAt(0);
    out += (cp > 0x7e || cp < 0x20) ? `U+${cp.toString(16).toUpperCase().padStart(4, '0')}` : ch;
  }
  return out;
}

function pcAddrLine(text, kind = '', echo = '') {
  const el = $('#pcAddrLine');
  if (el) {
    el.textContent = text || '';
    el.classList.toggle('err', kind === 'err');
  }
  const raw = $('#pcAddrEcho');
  if (raw) raw.textContent = echo || '';
}

function renderPcAddr() {
  const input = $('#pcAddrInput');
  if (!input) return;
  const saved = savedPcAddr();
  if (document.activeElement !== input) input.value = saved ? saved.replace(/^https?:\/\//, '').replace(/\/$/, '') : '';
  pcAddrLine(saved ? 'العنوان المحفوظ' : 'مفيش عنوان محفوظ — الفاتورة تروح للكمبيوتر بعد ما تكتبه', '', saved);
}

/**
 * It saves as he types: the moment what is in the field parses, it is stored and
 * the line under it says what was stored. The button is reassurance, not the
 * only way in — a big «حفظ» belonging to another card sits right above it.
 */
let pcAddrTimer = null;

function autoSavePcAddr() {
  clearTimeout(pcAddrTimer);
  pcAddrTimer = setTimeout(() => {
    const raw = ($('#pcAddrInput').value || '').trim();
    if (!raw) return; // nothing typed yet: no message at all
    const url = normalizePcAddr(raw);
    if (!url) { pcAddrLine('العنوان مش مفهوم — راجعه', 'err', escapeNonAscii(raw)); return; }
    if (url === savedPcAddr()) { pcAddrLine('العنوان المحفوظ', '', url); return; }
    savePcAddr(url);
    pcAddrLine('اتحفظ', '', url);
  }, 500);
}

function savePcAddrFromInput() {
  const raw = ($('#pcAddrInput').value || '').trim();
  // an empty field is not a bad address: it is an empty field, and the message
  // has to say that, because a placeholder can look like a filled value
  if (!raw) {
    pcAddrLine('اكتب عنوان الكمبيوتر الأول', 'err');
    const input = $('#pcAddrInput');
    if (input) input.focus();
    return '';
  }
  const url = normalizePcAddr(raw);
  if (!url) {
    pcAddrLine('العنوان مش مفهوم — راجعه', 'err', escapeNonAscii(raw));
    return '';
  }
  savePcAddr(url);
  renderPcAddr();
  // the URL goes on its own left-to-right line, never inside an Arabic sentence
  pcAddrLine('اتحفظ', '', url);
  return url;
}

/** base64url of the UTF-8 bytes: safe in a fragment, no escaping to get wrong. */
function b64urlOf(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * The invoice goes to the PC through a popup page served by the PC itself: the
 * payload rides in the fragment, which no server ever sees, and the popup POSTs
 * it to /upload on its own origin. Only its word counts as success.
 */
function pcPayload(inv) {
  return {
    file: Save.invoiceFileName(new Date(inv && inv.createdAt ? inv.createdAt : Date.now()), state.supplier || ''),
    sentAt: new Date().toISOString(),
    total: pcTotal(inv),
    rows: pcRows(inv),
    csv: pcCsv(inv),
  };
}

function sendToPcViaPopup(inv) {
  const base = savedPcAddr();
  if (!base) return false;
  let url;
  try { url = new URL('recv', base).href; } catch { return false; }
  let payload = '';
  try { payload = b64urlOf(JSON.stringify(pcPayload(inv))); } catch { return false; }
  const popup = window.open(`${url}#${payload}`, 'prrecv', 'width=420,height=300');
  if (!popup) {
    showToast('المتصفح منع النافذة — اسمح بالنوافذ المنبثقة وجرب تاني');
    return true;
  }
  const started = Date.now();
  const done = (ok, detail) => {
    window.removeEventListener('message', onMsg);
    clearInterval(guard);
    if (ok) showToast(`اتبعتت للكمبيوتر — ${state.rows.length} سطر`);
    else showToast(detail || 'الكمبيوتر مردّش — اتأكد من العنوان');
  };
  const onMsg = (e) => {
    if (!e.data || e.data.type !== 'pr-recv') return;
    done(!!e.data.ok, e.data.error);
    try { popup.close(); } catch {}
  };
  window.addEventListener('message', onMsg);
  const guard = setInterval(() => {
    if (Date.now() - started > 15000) done(false, 'مفيش رد من الكمبيوتر — اتأكد إن العنوان صح وإنه شغال');
  }, 1000);
  return true;
}

/* One place to type the address, and it is in settings. */
function showPcAddrCard() {
  const sheet = $('#settingsSheet');
  if (!sheet) return;
  sheet.classList.remove('hidden');
  renderSettings();
  const input = $('#pcAddrInput');
  if (input) { input.focus(); input.select(); }
}



/** Rows only, comma-delimited: the watcher pastes every line it reads. */
function pcCsv(inv) {
  const rows = inv ? inv.rows : state.rows;
  return rows.map((row) => state.columns.map((k) => {
    if (k === 'total') return csvCell(lineTotal(row).toFixed(2));
    if (k === 'nameEn') return csvCell(row.fields.nameEn ? row.fields.nameEn.value : '');
    if (k === 'sysCode') return csvCell(row.sys ? row.sys.code : (row.fields.code ? row.fields.code.value : ''));
    return csvCell(row.fields[k] ? row.fields[k].value : '');
  }).join(',')).join('\r\n');
}

function pcRows(inv) {
  const rows = inv ? inv.rows : state.rows;
  const v = (row, k) => (row.fields[k] && row.fields[k].value !== undefined ? String(row.fields[k].value) : '');
  return rows.map((row) => ({
    name: v(row, 'name'),
    code: row.sys ? row.sys.code : v(row, 'code'),
    qty: v(row, 'qty'),
    unit: v(row, 'unit'),
    price: v(row, 'price'),
    discount: v(row, 'discount'),
    bonus: v(row, 'bonus'),
    batch: v(row, 'batch'),
    expiry: v(row, 'expiry'),
    total: lineTotal(row).toFixed(2),
    file: row.source && row.source.name ? String(row.source.name).replace(/\.[a-z0-9]+$/i, '').slice(0, 24) : '',
  }));
}

/** No invented total: one incomplete line and the PC shows a dash. */
function pcTotal(inv) {
  const rows = inv ? inv.rows : state.rows;
  if (!rows.length) return '';
  let sum = 0;
  for (const row of rows) {
    const e = evaluateRow(row);
    if (!e.valid) return '';
    sum += e.amount;
  }
  return sum.toFixed(2);
}

/**
 * One button: the invoice goes to the pharmacy PC over the local network, and
 * that PC pastes it into the stock program. Shown only when the app is served
 * from the PC (http from a LAN address), not when it runs on the PC itself.
 */
async function sendToPc() {
  if (!state.rows.length) { showToast('لا توجد سطور'); return; }
  const inv = activeInvoice();
  const csv = pcCsv(inv);
  try {
    const info = await pcInfo();
    if (info && Number(info.api) >= 2) {
      const res = await fetch('/upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(pcPayload(inv)),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok) {
        showToast('وصلت للكمبيوتر — هتلاقيها على شاشته');
      } else {
        showToast('الكمبيوتر مش مستجيب');
      }
      return;
    }
    const res = await fetch('/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'text/csv;charset=utf-8' },
      body: csv,
    });
    showToast(res.ok ? `اتبعتت للكمبيوتر — ${state.rows.length} سطر` : 'الكمبيوتر مش مستجيب');
  } catch {
    showToast('مش لاقي الكمبيوتر — اتأكد إنك على نفس الشبكة');
  }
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
  const inv = activeInvoice();
  if (inv) {
    inv.invoiceTotal = state.invoiceTotal || '';
    computeReconciled(inv);
    inv.status = statusOf(inv);
    Invoices.saveInvoice(inv);
    scheduleSend();
  }
  Store.saveDraft({
    rows: state.rows,
    invoiceTotal: state.invoiceTotal,
    savedAt: new Date().toISOString(),
  });
}

function resetAll() {
  if (!confirm('تبدأ فاتورة جديدة؟ السطور الحالية هتتمسح.')) return;
  state.invoices = [];
  state.jobs = [];
  state.combinedId = null;
  state.activeId = null;
  state.rows = [];
  state.invoiceTotal = '';
  outbox().resetAll(); // a new batch is a new set of files
  Store.clearDraft();
  Invoices.clearInvoices();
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
