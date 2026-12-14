/** HTTP `Range` for audio: without a 206 an `<audio>` element cannot seek. */

/** `bytes=start-end`, either end optional. `null` when absent or unparseable. */
export function parseRange(
  header: string | undefined | null,
  size: number,
): { start: number; end: number } | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (match === null) return null;

  const [, rawStart, rawEnd] = match;
  if (rawStart === '' && rawEnd === '') return null;

  // A suffix range (`bytes=-500`) means the LAST n bytes. Getting this backwards serves the
  // head of the file under a 206 claiming the tail.
  if (rawStart === '') {
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }

  const start = Number(rawStart);
  if (!Number.isFinite(start) || start < 0 || start >= size) return null;

  const end = rawEnd === '' ? size - 1 : Math.min(Number(rawEnd), size - 1);
  if (!Number.isFinite(end) || end < start) return null;

  return { start, end };
}
