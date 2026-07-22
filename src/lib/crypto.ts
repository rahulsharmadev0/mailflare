// Crypto helpers (WebCrypto only — no deps).
//  - SMTP passwords: AES-256-GCM, key from env.ENCRYPTION_KEY (base64, 32 bytes)
//  - API tokens: high-entropy, returned once, stored as SHA-256 hash + short prefix

const enc = new TextEncoder();

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function importAesKey(keyB64: string): Promise<CryptoKey> {
  const raw = b64ToBytes(keyB64);
  if (raw.length !== 32) throw new Error('ENCRYPTION_KEY must be 32 bytes (base64)');
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export interface EncryptedField {
  ciphertext: Uint8Array; // GCM output incl. auth tag
  iv: Uint8Array; // 12-byte nonce
}

export async function encryptSecret(plaintext: string, keyB64: string): Promise<EncryptedField> {
  const key = await importAesKey(keyB64);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(plaintext));
  return { ciphertext: new Uint8Array(ct), iv };
}

export async function decryptSecret(
  ciphertext: Uint8Array,
  iv: Uint8Array,
  keyB64: string
): Promise<string> {
  const key = await importAesKey(keyB64);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
  return new TextDecoder().decode(pt);
}

export interface IssuedToken {
  token: string; // return to caller ONCE
  prefix: string; // stored for lookup/display
  hash: string; // stored (sha-256 hex)
}

export async function issueToken(): Promise<IssuedToken> {
  const rand = crypto.getRandomValues(new Uint8Array(24)); // 192 bits
  const body = bytesToB64(rand).replace(/[+/=]/g, (c) => ({ '+': 'x', '/': 'y', '=': '' }[c]!));
  const token = `mf_live_${body}`;
  return { token, prefix: token.slice(0, 14), hash: await sha256Hex(token) };
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(input));
  return bytesToHex(new Uint8Array(digest));
}

// Constant-time-ish compare for hex strings of equal length.
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export { bytesToB64, b64ToBytes };
