/**
 * Automatic output — the other half of the watched folder.
 *
 * The pharmacist picks an output folder once. From then on every finished
 * invoice is written into it as one CSV file, by itself: one invoice, one file,
 * named for the day and the supplier when we know it, with a numeric suffix
 * instead of ever overwriting yesterday's file.
 *
 * Pages of the same invoice keep landing in the same file. Starting a new
 * invoice starts a new file.
 */

import { supported as pickerSupported } from './watch.js';

const DB_NAME = 'pr.save.v1';
const DB_STORE = 'handles';
const KEY = 'outbox';
const LS_ON = 'pr.save.on.v1';

export const saveSupported = () => pickerSupported();

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') { reject(new Error('no_idb')); return; }
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(DB_STORE)) db.createObjectStore(DB_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('idb'));
  });
}

async function put(value) {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const r = db.transaction(DB_STORE, 'readwrite').objectStore(DB_STORE).put(value, KEY);
    r.onsuccess = () => resolve();
    r.onerror = () => reject(r.error);
  });
  db.close();
}

async function get() {
  try {
    const db = await openDb();
    const value = await new Promise((resolve, reject) => {
      const r = db.transaction(DB_STORE, 'readonly').objectStore(DB_STORE).get(KEY);
      r.onsuccess = () => resolve(r.result || null);
      r.onerror = () => reject(r.error);
    });
    db.close();
    return value;
  } catch {
    return null;
  }
}

export const saveOutboxHandle = (h) => put(h);
export const loadOutboxHandle = () => get();

export const outboxEnabled = () => {
  try { return localStorage.getItem(LS_ON) === '1'; } catch { return false; }
};
export const setOutboxEnabled = (on) => {
  try { localStorage.setItem(LS_ON, on ? '1' : '0'); } catch {}
};

async function permission(handle, request = false) {
  const opts = { mode: 'readwrite' };
  try {
    let state = await handle.queryPermission(opts);
    if (state === 'granted') return true;
    if (state === 'prompt' && request) state = await handle.requestPermission(opts);
    return state === 'granted';
  } catch {
    return false;
  }
}

/** Arabic-safe: no path separators, no control characters, no double dashes. */
export function safeName(text, fallback = 'فاتورة') {
  const cleaned = String(text || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  return cleaned || fallback;
}

export function invoiceFileName(date = new Date(), supplier = '') {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const day = `${y}-${m}-${d}`;
  const who = supplier ? `-${safeName(supplier, '')}` : '';
  return safeName(`فاتورة-${day}${who}`);
}

export function createWriter({ onStatus = () => {} } = {}) {
  let dir = null;
  let fileHandle = null;
  let fileName = '';
  let writes = 0;

  const say = (line, kind) => { try { onStatus(line, kind); } catch {} };

  async function pick() {
    if (!saveSupported()) throw new Error('unsupported');
    const handle = await window.showDirectoryPicker({ id: 'pr-invoice-out', mode: 'readwrite' });
    dir = handle;
    try { await saveOutboxHandle(handle); } catch {}
    setOutboxEnabled(true);
    return handle;
  }

  async function attach(handle, { requestPermission = false } = {}) {
    dir = handle;
    const ok = await permission(handle, requestPermission);
    if (!ok) { say('محتاج إذن الكتابة في مجلد الحفظ', 'warn'); return false; }
    return true;
  }

  /** A new invoice starts a new file, even in the same folder. */
  function reset() {
    fileHandle = null;
    fileName = '';
  }

  async function uniqueName(base) {
    for (let i = 0; i < 500; i++) {
      const candidate = i === 0 ? `${base}.csv` : `${base}-${i}.csv`;
      try {
        await dir.getFileHandle(candidate); // exists -> try the next one
      } catch {
        return candidate;
      }
    }
    return `${base}-${Date.now()}.csv`;
  }

  async function write(csv, base) {
    if (!dir) return { ok: false, reason: 'no_folder' };
    if (!fileHandle) {
      fileName = await uniqueName(base);
      fileHandle = await dir.getFileHandle(fileName, { create: true });
    }
    const writable = await fileHandle.createWritable();
    await writable.write(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    await writable.close();
    writes++;
    return { ok: true, name: fileName, writes };
  }

  return {
    pick,
    attach,
    reset,
    write,
    get ready() { return !!dir; },
    get handle() { return dir; },
    get name() { return dir ? dir.name : ''; },
    get file() { return fileName; },
  };
}
