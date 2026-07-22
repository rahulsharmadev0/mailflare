// Tiny typed JSON HTTP helpers + stable error codes.

export type ErrorCode =
  | 'BAD_REQUEST'
  | 'UNAUTHORIZED'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'PAYLOAD_TOO_LARGE'
  | 'RATE_LIMITED'
  | 'ATTACHMENT_NOT_BASE64'
  | 'VALIDATION_FAILED'
  | 'SMTP_AUTH_FAILED'
  | 'INTERNAL';

const STATUS: Record<ErrorCode, number> = {
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  NOT_FOUND: 404,
  CONFLICT: 409,
  PAYLOAD_TOO_LARGE: 413,
  RATE_LIMITED: 429,
  ATTACHMENT_NOT_BASE64: 400,
  VALIDATION_FAILED: 422,
  SMTP_AUTH_FAILED: 502,
  INTERNAL: 500,
};

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

export function fail(code: ErrorCode, message: string, extra?: Record<string, unknown>): Response {
  return json({ error: code, message, ...extra }, STATUS[code]);
}

export class ApiError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly extra?: Record<string, unknown>
  ) {
    super(message);
  }
  toResponse(): Response {
    return fail(this.code, this.message, this.extra);
  }
}

export async function readJson<T>(req: Request, maxBytes = 256 * 1024): Promise<T> {
  const len = Number(req.headers.get('content-length') ?? 0);
  if (len > maxBytes) throw new ApiError('PAYLOAD_TOO_LARGE', `body exceeds ${maxBytes} bytes`);
  try {
    return (await req.json()) as T;
  } catch {
    throw new ApiError('BAD_REQUEST', 'invalid JSON body');
  }
}
