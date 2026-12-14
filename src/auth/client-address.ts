import type { IncomingHttpHeaders } from 'node:http';

/**
 * Who is calling, for throttling. `X-Forwarded-For` is trusted only when `TRUST_PROXY=1`
 * says a proxy overwrites it; otherwise every caller is one key, so a spoofed header cannot
 * buy a fresh counter per request.
 */
export function clientAddress(headers: IncomingHttpHeaders): string {
  if (process.env.TRUST_PROXY?.trim() !== '1') return 'local';
  const forwarded = headers['x-forwarded-for'];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)
    ?.split(',')[0]
    ?.trim();
  const real = headers['x-real-ip'];
  return first || (Array.isArray(real) ? real[0] : real)?.trim() || 'local';
}
