/**
 * Folder watch — the honest version of "the USB invoice lands by itself".
 *
 * A browser cannot open a raw USB device. What it can do, on desktop Chromium
 * only, is hold a folder the pharmacist picks once: the File System Access API
 * hands back a directory handle, the handle is stored in IndexedDB, and on the
 * next launch the same folder is reopened (permission re-checked) and polled.
 *
 * Whatever the scanner or the stick writes into that folder is picked up here:
 * a file has to stop growing for one poll before it is read, and a filename is
 * never processed twice.
 */

const DB_NAME = 'pr.watch.v1';
const DB_STORE = 'handles';
const HANDLE_KEY = 'inbox';
const LS_SEEN = 'pr.watch.seen.v1';
const LS_ON = 'pr.watch.on.v1';
const SEEN_CAP = 800;

export const POLL_MS = 2000;

const IMAGE_EXT = ['jpg', 'jpeg', 'png', 'webp', 'bmp', 'gif', 'heic', 'heif', 'tif', 'tiff'];
const SKIP_PREFIX = ['.', '~$'];
const SKIP_SUFFIX = ['.tmp', '.crdownload', '.part', '.download'];

export const extOf = (name) => {
  const m = /\.([a-z0-9]+)$/i.exec(String(name || ''));
  return m ? m[1].toLowerCase() : '';
};

export const isPdfName = (name) => extOf(name) === 'pdf';

/** Is this a file the reader can take? */
export function isCandidate(name) {
  const n = String(name || '');
  if (!n) return false;
  if (SKIP_PREFIX.some((p) => n.startsWith(p))) return false;
  if (SKIP_SUFFIX.some((s) => n.toLowerCase().endsWith(s))) return false;
  const ext = extOf(n);
  return ext === 'pdf' || IMAGE_EXT.includes(ext);
}

/** Chrome desktop only: the picker simply does not exist on iOS or Android. */
export function supported() {
  return typeof window !== 'undefined'
    && typeof window.showDirectoryPicker === 'function'
    && window.isSecureContext === true
    && !isMobile();
}

export function isMobile() {
  const ua = (navigator.userAgent || '');
  if (/Android|iPhone|iPad|iPod|Mobile|Windows Phone/i.test(ua)) return true;
  // iPadOS reports itself as a Mac; a Mac has no touch screen
  if (/Macintosh/.test(ua) && (navigator.maxTouchPoints || 0) > 1) return true;
  return false;
}

/* ---------------------------------------------------------------- IndexedDB */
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

function tx(db, mode) {
  return db.transaction(DB_STORE, mode).objectStore(DB_STORE);
}

export async function saveHandle(handle) {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const r = tx(db, 'readwrite').put(handle, HANDLE_KEY);
    r.onsuccess = () => resolve();
    r.onerror = () => reject(r.error);
  });
  db.close();
}

export async function loadHandle() {
  try {
    const db = await openDb();
    const value = await new Promise((resolve, reject) => {
      const r = tx(db, 'readonly').get(HANDLE_KEY);
      r.onsuccess = () => resolve(r.result || null);
      r.onerror = () => reject(r.error);
    });
    db.close();
    return value;
  } catch {
    return null;
  }
}

export async function clearHandle() {
  try {
    const db = await openDb();
    await new Promise((resolve) => {
      const r = tx(db, 'readwrite').delete(HANDLE_KEY);
      r.onsuccess = () => resolve();
      r.onerror = () => resolve();
    });
    db.close();
  } catch {}
}

/* ------------------------------------------------------------- seen / on-off */
export function loadSeen() {
  try {
    const arr = JSON.parse(localStorage.getItem(LS_SEEN) || '[]');
    return new Set(Array.isArray(arr) ? arr : []);
  } catch { return new Set(); }
}

export function saveSeen(set) {
  try {
    const arr = [...set];
    localStorage.setItem(LS_SEEN, JSON.stringify(arr.slice(Math.max(0, arr.length - SEEN_CAP))));
  } catch {}
}

export const loadEnabled = () => {
  try { return localStorage.getItem(LS_ON) === '1'; } catch { return false; }
};
export const saveEnabled = (on) => {
  try { localStorage.setItem(LS_ON, on ? '1' : '0'); } catch {}
};

/** Read permission, optionally asking for it (needs a user gesture). */
export async function ensurePermission(handle, request = false) {
  const opts = { mode: 'read' };
  try {
    let state = await handle.queryPermission(opts);
    if (state === 'granted') return true;
    if (state === 'prompt' && request) state = await handle.requestPermission(opts);
    return state === 'granted';
  } catch {
    return false;
  }
}

/* -------------------------------------------------------------- the watcher */
/**
 * @param {(file: File) => Promise<void>} onFile  called once per new, settled file
 * @param {(line: string, kind?: 'ok'|'warn'|'err') => void} onStatus  one clear UI line
 * @param {(count: number) => void} onCount  files picked up this session
 */
export function createWatcher({ onFile, onStatus = () => {}, onCount = () => {} }) {
  let handle = null;
  let running = false;
  let timer = null;
  let busy = false;
  let sessionCount = 0;
  const seen = loadSeen();
  const pending = new Map(); // name -> last observed size

  const say = (line, kind) => { try { onStatus(line, kind); } catch {} };
  const bump = () => { try { onCount(sessionCount); } catch {} };

  async function pick() {
    if (!supported()) throw new Error('unsupported');
    const h = await window.showDirectoryPicker({ id: 'pr-invoice-inbox', mode: 'read' });
    handle = h;
    await saveHandle(h);
    saveEnabled(true);
    return h;
  }

  async function attach(h, { requestPermission = false } = {}) {
    handle = h;
    const ok = await ensurePermission(h, requestPermission);
    if (!ok) { say('محتاج إذن الوصول للمجلد', 'warn'); return false; }
    running = true;
    loop();
    return true;
  }

  function loop() {
    clearTimeout(timer);
    if (!running) return;
    timer = setTimeout(async () => {
      try { await poll(); } catch (err) { say('تعذّر قراءة المجلد — راجع الإذن', 'err'); }
      loop();
    }, POLL_MS);
  }

  async function poll() {
    if (!running || !handle || busy) return;
    const entries = [];
    for await (const entry of handle.values()) entries.push(entry);
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      if (busy || !running) return;
      if (entry.kind !== 'file' || !isCandidate(entry.name)) continue;
      if (seen.has(entry.name)) continue;

      let file;
      try { file = await entry.getFile(); } catch { continue; }
      if (!file || !file.size) continue; // still being created

      const last = pending.get(entry.name);
      if (last === undefined || last !== file.size) {
        pending.set(entry.name, file.size); // wait one more poll for the size to settle
        continue;
      }
      pending.delete(entry.name);

      busy = true;
      seen.add(entry.name);
      saveSeen(seen);
      sessionCount++;
      bump();
      try {
        await onFile(file);
      } catch (err) {
        console.warn('watch read failed', entry.name, err);
        say(`تعذّرت قراءة ${entry.name}`, 'err');
      } finally {
        busy = false;
      }
    }
  }

  return {
    pick,
    attach,
    async start() {
      if (!handle) return false;
      return attach(handle);
    },
    stop() {
      running = false;
      clearTimeout(timer);
      timer = null;
    },
    get running() { return running; },
    get handle() { return handle; },
    get name() { return handle ? handle.name : ''; },
    get count() { return sessionCount; },
    get seenCount() { return seen.size; },
    /** test seam: drop a name from the dedupe set */
    forget(name) { seen.delete(name); saveSeen(seen); },
  };
}
