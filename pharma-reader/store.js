/**
 * Local persistence. Everything lives on the device: there is no account and no
 * server, so a draft survives a reload but never leaves the phone.
 */
const LS_DRAFT = 'pr.draft.v1';
const LS_COLS = 'pr.columns.v1';

export function saveDraft(draft) {
  try {
    localStorage.setItem(LS_DRAFT, JSON.stringify(draft));
  } catch (e) {
    // a very large draft (many invoices) can exceed the quota; the app keeps
    // working in memory and the user is told exports are still available
    console.warn('draft not saved', e);
    return false;
  }
  return true;
}

export function loadDraft() {
  try {
    return JSON.parse(localStorage.getItem(LS_DRAFT) || 'null');
  } catch {
    return null;
  }
}

export function clearDraft() {
  localStorage.removeItem(LS_DRAFT);
}

const LS_SETTINGS = 'pr.settings.v1';

export function loadSettings() {
  try { return JSON.parse(localStorage.getItem(LS_SETTINGS) || 'null'); } catch { return null; }
}

export function saveSettings(settings) {
  try { localStorage.setItem(LS_SETTINGS, JSON.stringify(settings)); return true; } catch { return false; }
}

export function saveColumns(cols) {
  try { localStorage.setItem(LS_COLS, JSON.stringify(cols)); } catch {}
}

export function loadColumns() {
  try { return JSON.parse(localStorage.getItem(LS_COLS) || 'null'); } catch { return null; }
}
