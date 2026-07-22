// POST /uploads — issue presigned R2 PUT URLs so the client uploads base64
// attachments directly to R2 (D1). The Worker never sees the bytes here.

import type { AccountRow } from '../types';
import { ApiError, json, readJson } from '../lib/http';
import { assertMimeParamSafe } from '../lib/validate';
import { presignR2Url } from '../lib/sigv4';

export const MAX_ATTACHMENTS = 10; // Rule 3
export const MAX_TOTAL_B64 = 7 * 1024 * 1024; // 7 MB base64 combined (Rule 3)
const STORED_CONTENT_TYPE = 'text/plain'; // R2 stores raw base64 text

interface ReqAttachment {
  filename: string;
  contentType: string;
  size: number; // declared base64 byte length
}

export async function createUploads(
  req: Request,
  env: Env,
  account: AccountRow
): Promise<Response> {
  const body = await readJson<{ attachments?: unknown }>(req);
  const list = Array.isArray(body.attachments) ? (body.attachments as ReqAttachment[]) : [];
  if (list.length === 0) throw new ApiError('BAD_REQUEST', 'attachments[] required');
  if (list.length > MAX_ATTACHMENTS) {
    throw new ApiError('BAD_REQUEST', `max ${MAX_ATTACHMENTS} attachments`);
  }

  let total = 0;
  for (const a of list) {
    if (typeof a.size !== 'number' || a.size <= 0) throw new ApiError('BAD_REQUEST', 'invalid size');
    total += a.size;
  }
  if (total > MAX_TOTAL_B64) throw new ApiError('PAYLOAD_TOO_LARGE', 'combined base64 exceeds 7 MB');

  const uploadId = crypto.randomUUID();
  const uploads = await Promise.all(
    list.map(async (a, i) => {
      // Same guard /send applies, so a client can't get an upload URL for a
      // filename that will be rejected later (MIME header injection, C4).
      const filename = assertMimeParamSafe('filename', a.filename);
      const contentType = assertMimeParamSafe('contentType', a.contentType);
      const key = `att/${account.id}/${uploadId}/${i}`;
      const uploadUrl = await presignR2Url({
        accountId: env.R2_ACCOUNT_ID,
        bucket: env.R2_BUCKET,
        key,
        accessKeyId: env.R2_ACCESS_KEY_ID,
        secretAccessKey: env.R2_SECRET_ACCESS_KEY,
        contentType: STORED_CONTENT_TYPE,
        expiresIn: 900,
      });
      return { key, filename, contentType, uploadUrl };
    })
  );

  // Client must PUT with header: content-type: text/plain
  return json({ uploadId, storedContentType: STORED_CONTENT_TYPE, uploads }, 201);
}
