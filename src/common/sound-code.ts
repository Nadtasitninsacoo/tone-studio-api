/** Whether text looks like a sound code (`TS1-`/`TS2-`, path letter, payload, 7-char check). */
export function looksLikeSoundCode(text: string): boolean {
  return (
    /^\s*TS1-[WE]-[A-Za-z0-9_-]{20,}-[0-9a-z]{7}\s*$/.test(text) ||
    /^\s*TS2-[WE]-[A-Za-z0-9_-]{2,}-[0-9a-z]{7}\s*$/.test(text)
  );
}

/** Crockford base32 (no I, L, O, U): readable aloud and typable without a 1/I or 0/O mix-up. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const SHORT_CODE =
  /^\s*TS-([0-9A-HJKMNP-TV-Z]{4})-?([0-9A-HJKMNP-TV-Z]{4})\s*$/i;

/** Eight characters from the first 40 bits of a digest. */
export function shortIdFromDigest(digest: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of digest) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5 && out.length < 8) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    if (out.length >= 8) break;
    value &= (1 << bits) - 1;
  }
  return out;
}

export const formatShortCode = (id: string): string =>
  `TS-${id.slice(0, 4)}-${id.slice(4, 8)}`;

export function readShortCode(text: string): string | null {
  const m = SHORT_CODE.exec(text);
  return m ? `${m[1]}${m[2]}`.toUpperCase() : null;
}
