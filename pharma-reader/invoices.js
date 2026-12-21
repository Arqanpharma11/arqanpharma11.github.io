/**
 * The batch, on the device.
 *
 * Thirty invoices can land at once, so each one is its own record: read it,
 * write it down, move on. A crash on invoice 22 must not take the first 21 with
 * it, which is why every finished invoice is stored the moment it is finished
 * rather than at the end of the run.
 *
 * Files themselves are not stored (a File cannot be serialised and the pixels
 * are gone once the page is read); what is stored is everything the pharmacist
 * needs: the rows, the printed total, the status, whether it was sent.
 */

const DB_NAME = 'pr.invoices.v1';
const DB_STORE = 'invoices';

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') { reject(new Error('no_idb')); return; }
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(DB_STORE)) {
        db.createObjectStore(DB_STORE, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('idb'));
  });
  return dbPromise;
}

function done(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/** Only plain data crosses into IndexedDB. */
function plain(inv) {
  return {
    id: inv.id,
    name: inv.name,
    kind: inv.kind,
    status: inv.status,
    rows: inv.rows || [],
    invoiceTotal: inv.invoiceTotal || '',
    reconciled: !!inv.reconciled,
    pages: inv.pages || 0,
    pagesRead: inv.pagesRead || 0,
    skipped: inv.skipped || 0,
    sent: !!inv.sent,
    sentName: inv.sentName || '',
    waiting: !!inv.waiting,
    needFolder: !!inv.needFolder,
    note: inv.note || '',
    source: inv.source || '',
    createdAt: inv.createdAt || Date.now(),
    updatedAt: Date.now(),
  };
}

export async function saveInvoice(inv) {
  try {
    const db = await openDb();
    const tx = db.transaction(DB_STORE, 'readwrite');
    tx.objectStore(DB_STORE).put(plain(inv));
    await done(tx);
    return true;
  } catch {
    return false;
  }
}

export async function loadInvoices() {
  try {
    const db = await openDb();
    const tx = db.transaction(DB_STORE, 'readonly');
    const list = await new Promise((resolve) => {
      const r = tx.objectStore(DB_STORE).getAll();
      r.onsuccess = () => resolve(r.result || []);
      r.onerror = () => resolve([]);
    });
    return list.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  } catch {
    return [];
  }
}

export async function deleteInvoice(id) {
  try {
    const db = await openDb();
    const tx = db.transaction(DB_STORE, 'readwrite');
    tx.objectStore(DB_STORE).delete(id);
    await done(tx);
  } catch {}
}

export async function clearInvoices() {
  try {
    const db = await openDb();
    const tx = db.transaction(DB_STORE, 'readwrite');
    tx.objectStore(DB_STORE).clear();
    await done(tx);
  } catch {}
}
