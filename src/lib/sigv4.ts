// Zero-dependency AWS SigV4 presigner for R2 (S3-compatible). Produces a
// query-authorized PUT URL so the client uploads base64 straight to R2 (D1).
// Region is always "auto" for R2.

const LF = String.fromCharCode(10);
const enc = new TextEncoder();

function hex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(msg: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', enc.encode(msg)));
}

async function hmac(key: ArrayBuffer | Uint8Array, msg: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  return crypto.subtle.sign('HMAC', k, enc.encode(msg));
}

// RFC 3986 encoding; when encodeSlash is false, '/' is preserved (path keys).
function uriEncode(str: string, encodeSlash = true): string {
  let out = '';
  for (const ch of str) {
    if (/[A-Za-z0-9\-._~]/.test(ch)) out += ch;
    else if (ch === '/' && !encodeSlash) out += ch;
    else {
      for (const byte of enc.encode(ch)) out += '%' + byte.toString(16).toUpperCase().padStart(2, '0');
    }
  }
  return out;
}

export interface PresignParams {
  accountId: string;
  bucket: string;
  key: string;
  accessKeyId: string;
  secretAccessKey: string;
  method?: string; // default PUT
  expiresIn?: number; // seconds, default 900
  contentType?: string; // pinned into signed headers if provided
}

export async function presignR2Url(p: PresignParams): Promise<string> {
  const method = p.method ?? 'PUT';
  const expires = p.expiresIn ?? 900;
  const host = `${p.accountId}.r2.cloudflarestorage.com`;
  const region = 'auto';
  const service = 's3';

  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, ''); // YYYYMMDDTHHMMSSZ
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/${region}/${service}/aws4_request`;

  // Signed headers: host always; content-type when pinned.
  const signedHeaderNames = p.contentType ? 'content-type;host' : 'host';
  const canonicalHeaders = p.contentType
    ? `content-type:${p.contentType}${LF}host:${host}${LF}`
    : `host:${host}${LF}`;

  const query: Record<string, string> = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${p.accessKeyId}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expires),
    'X-Amz-SignedHeaders': signedHeaderNames,
  };
  const canonicalQuery = Object.keys(query)
    .sort()
    .map((k) => `${uriEncode(k)}=${uriEncode(query[k]!)}`)
    .join('&');

  const canonicalUri = '/' + uriEncode(`${p.bucket}/${p.key}`, false);
  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaderNames,
    'UNSIGNED-PAYLOAD',
  ].join(LF);

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    await sha256Hex(canonicalRequest),
  ].join(LF);

  const kDate = await hmac(enc.encode('AWS4' + p.secretAccessKey), dateStamp);
  const kRegion = await hmac(kDate, region);
  const kService = await hmac(kRegion, service);
  const kSigning = await hmac(kService, 'aws4_request');
  const signature = hex(await hmac(kSigning, stringToSign));

  return `https://${host}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}
