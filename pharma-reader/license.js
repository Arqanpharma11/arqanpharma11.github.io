/**
 * Offline licence checking. No server, no network call.
 *
 * A licence code is  PR1.<base64url(payload)>.<base64url(signature)>
 * signed with ECDSA P-256 by the admin page, whose private key never leaves the
 * machine that holds it. The app only carries the public key, so it can verify a
 * code but can never mint one.
 */

// Public half of keys/private-key.json. Safe to ship.
const PUBLIC_JWK = {
  key_ops: ['verify'],
  ext: true,
  kty: 'EC',
  x: '5CNPl8HRHZ0E12jnfX6K3bhNt3LL2pGyHSwCATAM-Vs',
  y: '9tRYknLgY02o5FHuzbz4f4uXsQ2-Z3jc8_1Xc3UL5yk',
  crv: 'P-256',
};

const PREFIX = 'PR1';
const CLOCK_TOLERANCE_MS = 24 * 60 * 60 * 1000; // a day of slack for timezone and manual clock changes
const LS_CODE = 'pr.license';
const LS_LAST_SEEN = 'pr.lastSeen';

function b64urlToBytes(s) {
  const pad = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : '';
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function todayLocal(now) {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

let keyPromise = null;
function publicKey() {
  if (!keyPromise) {
    keyPromise = crypto.subtle.importKey(
      'jwk', PUBLIC_JWK, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']
    );
  }
  return keyPromise;
}

/**
 * Verify a licence code's signature and shape. Does not look at the clock.
 * @returns {Promise<{ok:boolean, payload?:object, reason?:string}>}
 */
export async function verifyCode(code) {
  const clean = String(code || '').replace(/\s+/g, '');
  if (!clean) return { ok: false, reason: 'empty' };
  const parts = clean.split('.');
  if (parts.length !== 3 || parts[0] !== PREFIX) return { ok: false, reason: 'format' };

  let payloadBytes, sig;
  try {
    payloadBytes = b64urlToBytes(parts[1]);
    sig = b64urlToBytes(parts[2]);
  } catch {
    return { ok: false, reason: 'format' };
  }

  let valid = false;
  try {
    valid = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' }, await publicKey(), sig, payloadBytes
    );
  } catch {
    return { ok: false, reason: 'crypto' };
  }
  if (!valid) return { ok: false, reason: 'signature' };

  let payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(payloadBytes));
  } catch {
    return { ok: false, reason: 'format' };
  }
  if (!payload || typeof payload.expires !== 'string' || !payload.pharmacy) {
    return { ok: false, reason: 'payload' };
  }
  return { ok: true, payload };
}

/**
 * Clock rollback guard.
 * A licence is only as good as the clock, so the app remembers the latest time
 * it has ever seen. If the device clock goes backwards past that by more than a
 * day, the app refuses to run instead of trusting the new date.
 */
export function checkClock(now = Date.now()) {
  const last = Number(localStorage.getItem(LS_LAST_SEEN) || 0);
  const rolledBack = last > 0 && now < last - CLOCK_TOLERANCE_MS;
  if (!rolledBack && now > last) localStorage.setItem(LS_LAST_SEEN, String(now));
  return { rolledBack, effectiveNow: Math.max(now, last), lastSeen: last };
}

/** Full state used at launch and on every step change. */
export async function licenseState(now = Date.now()) {
  const clock = checkClock(now);
  const code = localStorage.getItem(LS_CODE);
  if (!code) return { status: 'none', clock };
  const res = await verifyCode(code);
  if (!res.ok) return { status: 'invalid', reason: res.reason, clock };
  const expires = res.payload.expires;
  const today = todayLocal(clock.effectiveNow);
  const msLeft = new Date(`${expires}T23:59:59`).getTime() - clock.effectiveNow;
  const daysLeft = Math.ceil(msLeft / 86400000);
  if (clock.rolledBack) return { status: 'clock', payload: res.payload, daysLeft, clock };
  if (today > expires) return { status: 'expired', payload: res.payload, daysLeft, clock };
  return { status: 'valid', payload: res.payload, daysLeft, clock };
}

export function saveCode(code) {
  localStorage.setItem(LS_CODE, String(code).replace(/\s+/g, ''));
}

export function storedCode() {
  return localStorage.getItem(LS_CODE) || '';
}

export const PLAN_LABELS = { monthly: 'شهري', quarterly: 'ربع سنوي', yearly: 'سنوي', trial: 'تجريبي' };
