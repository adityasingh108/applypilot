// ApplyPilot — core/crypto.js
// Passphrase-based encryption for the credentials vault: PBKDF2 (150,000
// iterations, SHA-256) key derivation + AES-256-GCM authenticated encryption.
// Base64 helpers are hand-rolled so the module runs anywhere. Pure logic
// module: no chrome.*, no DOM. Uses globalThis.crypto (WebCrypto — available
// in Node 19+, service workers and panel pages) for getRandomValues/subtle.

const UTF8 = new TextEncoder();
const B64_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

const PBKDF2_ITERATIONS = 150000;

// ---------------------------------------------------------------------------
// Base64 helpers (byte-exact, no btoa/atob dependency)
// ---------------------------------------------------------------------------

/** Uint8Array -> base64 string (with '=' padding). */
function bytesToB64(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : null;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : null;
    out += B64_ALPHABET[b0 >> 2];
    out += B64_ALPHABET[((b0 & 3) << 4) | ((b1 === null ? 0 : b1) >> 4)];
    out += b1 === null ? '=' : B64_ALPHABET[((b1 & 15) << 2) | ((b2 === null ? 0 : b2) >> 6)];
    out += b2 === null ? '=' : B64_ALPHABET[b2 & 63];
  }
  return out;
}

/** base64 string -> Uint8Array. Tolerates whitespace and missing padding. */
function b64ToBytes(b64) {
  const clean = String(b64 ?? '').replace(/[^A-Za-z0-9+/]/g, '');
  const pad = clean.length % 4 === 0 ? 0 : 4 - (clean.length % 4);
  const s = clean + '='.repeat(pad);
  const idx = (ch) => (ch === '=' ? 0 : B64_ALPHABET.indexOf(ch));
  const out = [];
  for (let i = 0; i < s.length; i += 4) {
    const n = (idx(s[i]) << 18) | (idx(s[i + 1]) << 12) | (idx(s[i + 2]) << 6) | idx(s[i + 3]);
    out.push((n >> 16) & 255);
    if (s[i + 2] !== '=') out.push((n >> 8) & 255);
    if (s[i + 3] !== '=') out.push(n & 255);
  }
  return new Uint8Array(out);
}

/** n cryptographically random bytes via WebCrypto. */
function randomBytes(n) {
  const b = new Uint8Array(n);
  globalThis.crypto.getRandomValues(b);
  return b;
}

/**
 * n random bytes, base64-encoded (string length ~ 4/3 * n).
 * @param {number} n byte count (default 16)
 * @returns {string}
 */
export function randomB64(n) {
  const count = Math.max(1, Math.min(Number(n) || 16, 1024));
  return bytesToB64(randomBytes(count));
}

// ---------------------------------------------------------------------------
// Key derivation + encrypt/decrypt
// ---------------------------------------------------------------------------

/** Derive an AES-256-GCM key from passphrase + salt via PBKDF2-SHA-256. */
async function deriveKey(passphrase, saltBytes) {
  const subtle = globalThis.crypto.subtle;
  const base = await subtle.importKey(
    'raw',
    UTF8.encode(String(passphrase ?? '')),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return subtle.deriveKey(
    { name: 'PBKDF2', salt: saltBytes, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * Encrypt any JSON-serializable object with a passphrase.
 * @param {object} obj data to encrypt
 * @param {string} passphrase user passphrase
 * @returns {Promise<{salt:string, iv:string, ct:string}>} base64 fields
 */
export async function encryptJson(obj, passphrase) {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = await deriveKey(passphrase, salt);
  const ct = await globalThis.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    UTF8.encode(JSON.stringify(obj ?? null))
  );
  return {
    salt: bytesToB64(salt),
    iv: bytesToB64(iv),
    ct: bytesToB64(new Uint8Array(ct))
  };
}

/**
 * Decrypt a {salt, iv, ct} payload back into an object.
 * @param {{salt:string, iv:string, ct:string}} payload from encryptJson
 * @param {string} passphrase user passphrase
 * @returns {Promise<object>}
 * @throws {Error} "wrong passphrase" when authentication fails (wrong
 *   passphrase or tampered payload — WebCrypto raises a DOMException).
 */
export async function decryptJson(payload, passphrase) {
  let plaintext;
  try {
    const key = await deriveKey(passphrase, b64ToBytes(payload?.salt));
    plaintext = await globalThis.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: b64ToBytes(payload?.iv) },
      key,
      b64ToBytes(payload?.ct)
    );
  } catch (err) {
    // Wrong passphrase / corrupted payload: DOMException (OperationError).
    throw new Error('wrong passphrase');
  }
  return JSON.parse(new TextDecoder().decode(plaintext));
}
