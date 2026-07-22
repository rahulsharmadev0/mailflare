// POST /downloads — Flow B. Presign a PUT so the client uploads the RAW file
// straight to R2, and return a long-lived presigned GET URL to embed in the
// email. Unlike /uploads (Flow A) there is no base64 requirement: the file is
// served by URL, never MIME-encoded, so no size cap beyond R2's own.
//
// Keys live under `dl/`, NOT `att/` — the bucket lifecycle rule expires `att/`
// after 2 days, which would break download links (PLAN.md I1).

import type { AccountRow } from '../types';
import { ApiError, json, readJson } from '../lib/http';
import { assertMimeParamSafe } from '../lib/validate';
import { presignR2Url } from '../lib/sigv4';

const MAX_DOWNLOAD_BYTES = 5 * 1024 * 1024 * 1024; // R2 single-PUT ceiling (5 GiB)
const UPLOAD_TTL = 900; // 15 min to complete the upload
// SigV4 query-auth caps presigned URL validity at 7 days.
const DOWNLOAD_TTL = 7 * 24 * 60 * 60;

interface ReqDownload {
  filename?: unknown;
  contentType?: unknown;
  size?: unknown;
}

// Keep the key path-safe; the filename is the last URL segment, so browsers use
// it as the saved filename.
function safeFilename(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '');
  return cleaned.length > 0 ? cleaned.slice(0, 120) : 'download';
}

export async function createDownload(
  req: Request,
  env: Env,
  account: AccountRow
): Promise<Response> {
  const body = await readJson<ReqDownload>(req);
  const filename = assertMimeParamSafe('filename', body.filename);
  const contentType = assertMimeParamSafe('contentType', body.contentType);
  if (typeof body.size !== 'number' || body.size <= 0 || body.size > MAX_DOWNLOAD_BYTES) {
    throw new ApiError('BAD_REQUEST', `size must be 1..${MAX_DOWNLOAD_BYTES} bytes`);
  }

  const key = `dl/${account.id}/${crypto.randomUUID()}/${safeFilename(filename)}`;
  const common = {
    accountId: env.R2_ACCOUNT_ID,
    bucket: env.R2_BUCKET,
    key,
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
  };

  const [uploadUrl, downloadUrl] = await Promise.all([
    presignR2Url({ ...common, method: 'PUT', contentType, expiresIn: UPLOAD_TTL }),
    presignR2Url({ ...common, method: 'GET', expiresIn: DOWNLOAD_TTL }),
  ]);

  return json(
    {
      key,
      filename,
      contentType,
      uploadUrl,
      downloadUrl,
      uploadExpiresIn: UPLOAD_TTL,
      downloadExpiresIn: DOWNLOAD_TTL,
    },
    201
  );
}
