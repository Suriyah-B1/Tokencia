import { randomUUID } from 'crypto';

export const REQUEST_ID_HEADER = 'x-request-id';

const REQUEST_ID_RE = /^[a-zA-Z0-9_.-]{1,128}$/;

/** Returns a cleaned request id, or null if invalid. */
export function sanitizeRequestId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!REQUEST_ID_RE.test(trimmed)) return null;
  return trimmed;
}

export function generateRequestId(): string {
  return randomUUID();
}

/**
 * Fastify onRequest hook — install via `fastify.addHook('onRequest', requestIdHook)`.
 * Sets req.requestId and echoes x-request-id on the response. Accepts a client-
 * provided id if well-formed; otherwise generates a UUID.
 */
export function requestIdHook(req: any, reply: any, done: () => void): void {
  const incoming = sanitizeRequestId(req?.headers?.[REQUEST_ID_HEADER]);
  const requestId = incoming || generateRequestId();

  try {
    (req as any).requestId = requestId;
  } catch {
    // ignore — some Fastify versions make request read-only in weird cases
  }
  try {
    reply.header(REQUEST_ID_HEADER, requestId);
  } catch {
    // ignore
  }
  done();
}