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

/* --- the licence on a page the browser does not trust ---------------------
 * crypto.subtle is only exposed on https and localhost. The phone opens the
 * pharmacy PC's address, http://192.168.x.x:8787, which is neither — so the
 * browser hides it and the code could never be activated on the phone, which
 * is exactly the screen that has to work. Same maths, in plain BigInt:
 * ECDSA P-256 verify over SHA-256, P1363 signature (r||s, 32 bytes each).
 */
const P256 = {
  p: 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn,
  a: 0xffffffff00000001000000000000000000000000fffffffffffffffffffffffcn,
  n: 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n,
  gx: 0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296n,
  gy: 0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5n,
};

const pmod = (x, m) => { const r = x % m; return r >= 0n ? r : r + m; };

function pmodInv(a, m) {
  let [or, r] = [pmod(a, m), m];
  let [os, s] = [1n, 0n];
  while (r !== 0n) {
    const q = or / r;
    [or, r] = [r, or - q * r];
    [os, s] = [s, os - q * s];
  }
  if (or !== 1n) return null;
  return pmod(os, m);
}

function pAdd(P, Q) {
  if (!P) return Q;
  if (!Q) return P;
  if (P.x === Q.x) {
    if (pmod(P.y + Q.y, P256.p) === 0n) return null;
    return pDbl(P);
  }
  const d = pmodInv(pmod(Q.x - P.x, P256.p), P256.p);
  if (d === null) return null;
  const l = pmod((Q.y - P.y) * d, P256.p);
  const x = pmod(l * l - P.x - Q.x, P256.p);
  return { x, y: pmod(l * (P.x - x) - P.y, P256.p) };
}

function pDbl(P) {
  if (!P || P.y === 0n) return null;
  const d = pmodInv(pmod(2n * P.y, P256.p), P256.p);
  if (d === null) return null;
  const l = pmod((3n * P.x * P.x + P256.a) * d, P256.p);
  const x = pmod(l * l - 2n * P.x, P256.p);
  return { x, y: pmod(l * (P.x - x) - P.y, P256.p) };
}

function pMul(k, P) {
  let R = null;
  let Q = P;
  let e = k;
  while (e > 0n) {
    if (e & 1n) R = pAdd(R, Q);
    Q = pDbl(Q);
    e >>= 1n;
  }
  return R;
}

function bytesToBig(b) {
  let n = 0n;
  for (const v of b) n = (n << 8n) | BigInt(v);
  return n;
}

/* SHA-256, so the fallback needs nothing from the platform either. */
const SHA_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function sha256(bytes) {
  const H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const len = bytes.length;
  const withPad = new Uint8Array((((len + 9) >> 6) + 1) << 6);
  withPad.set(bytes);
  withPad[len] = 0x80;
  const bits = len * 8;
  const dv = new DataView(withPad.buffer);
  dv.setUint32(withPad.length - 4, bits >>> 0);
  dv.setUint32(withPad.length - 8, Math.floor(bits / 4294967296));

  const w = new Uint32Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < withPad.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
  }
  const out = new Uint8Array(32);
  const odv = new DataView(out.buffer);
  H.forEach((v, i) => odv.setUint32(i * 4, v));
  return out;
}

function verifyRaw(payloadBytes, sig) {
  if (!sig || sig.length !== 64) return false;
  const r = bytesToBig(sig.slice(0, 32));
  const s = bytesToBig(sig.slice(32));
  const { n, p, gx, gy } = P256;
  if (r <= 0n || r >= n || s <= 0n || s >= n) return false;
  const z = bytesToBig(sha256(payloadBytes));
  const w = pmodInv(s, n);
  if (w === null) return false;
  const u1 = pmod(z * w, n);
  const u2 = pmod(r * w, n);
  const Q = { x: bytesToBig(b64urlToBytes(PUBLIC_JWK.x)), y: bytesToBig(b64urlToBytes(PUBLIC_JWK.y)) };
  const X = pAdd(pMul(u1, { x: gx, y: gy }), pMul(u2, Q));
  if (!X) return false;
  return pmod(X.x, n) === r;
}

/** True when this page can use the browser's own crypto (https, localhost). */
export function hasSubtle() {
  return typeof crypto !== 'undefined' && !!crypto.subtle && typeof crypto.subtle.verify === 'function';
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

  // The browser's own crypto when the page is https or localhost; the plain
  // BigInt check when it is not, which is the phone opening the PC's address.
  let valid = false;
  if (hasSubtle()) {
    try {
      valid = await crypto.subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' }, await publicKey(), sig, payloadBytes
      );
    } catch {
      valid = verifyRaw(payloadBytes, sig);
    }
  } else {
    valid = verifyRaw(payloadBytes, sig);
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
