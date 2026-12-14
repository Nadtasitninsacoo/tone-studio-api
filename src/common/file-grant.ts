import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Short-lived, per-file permission to stream a take, for the two places a header cannot go
 * (`<audio src>` and `<a download>`). Scoped to one recording, stateless (an HMAC), and
 * minted only on a request that carried the real token — the session token itself must never
 * be put in a URL (access logs, history, `Referer`).
 */
export const GRANT_TTL_MS = 2 * 60 * 60 * 1000;

let cachedSecret: Buffer | null = null;

/**
 * `AUTH_SECRET` when set; otherwise a random key per process, so grants stop working on
 * restart (a visible, harmless failure) rather than shipping a signing key in the repo.
 */
function secret(): Buffer {
  if (cachedSecret !== null) return cachedSecret;
  const configured = process.env.AUTH_SECRET?.trim();
  cachedSecret = configured ? Buffer.from(configured, 'utf8') : randomBytes(32);
  return cachedSecret;
}

export function signGrant(
  recordingId: string,
  now: number = Date.now(),
): string {
  const expiresAt = now + GRANT_TTL_MS;
  const mac = createHmac('sha256', secret())
    .update(`${recordingId}:${expiresAt}`)
    .digest('hex');
  return `${expiresAt}.${mac}`;
}

/** Constant-time on the MAC: `===` would leak its prefix through timing. */
export function verifyGrant(
  recordingId: string,
  grant: string | null | undefined,
  now: number = Date.now(),
): boolean {
  if (!grant) return false;
  const split = grant.indexOf('.');
  if (split < 0) return false;

  const expiresAt = Number(grant.slice(0, split));
  const supplied = grant.slice(split + 1);
  if (!Number.isFinite(expiresAt) || expiresAt <= now) return false;
  if (!/^[0-9a-f]{64}$/.test(supplied)) return false;

  const expected = createHmac('sha256', secret())
    .update(`${recordingId}:${expiresAt}`)
    .digest('hex');
  return timingSafeEqual(
    Buffer.from(supplied, 'hex'),
    Buffer.from(expected, 'hex'),
  );
}

/** Test seam. */
export function resetGrantSecret(): void {
  cachedSecret = null;
}
