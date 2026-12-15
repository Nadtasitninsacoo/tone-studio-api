import { createHash } from 'node:crypto';
import {
  GRANT_TTL_MS,
  resetGrantSecret,
  signGrant,
  verifyGrant,
} from './file-grant';
import { parseRange } from './http-range';
import { isUuid } from './ids';
import { readSceneData } from './scene';
import {
  formatShortCode,
  looksLikeSoundCode,
  readShortCode,
  shortIdFromDigest,
} from './sound-code';

describe('parseRange', () => {
  it('reads open, closed and suffix ranges', () => {
    expect(parseRange('bytes=0-99', 1000)).toEqual({ start: 0, end: 99 });
    expect(parseRange('bytes=500-', 1000)).toEqual({ start: 500, end: 999 });
    // a suffix is the LAST n bytes, not the first n
    expect(parseRange('bytes=-100', 1000)).toEqual({ start: 900, end: 999 });
    expect(parseRange('bytes=900-5000', 1000)).toEqual({
      start: 900,
      end: 999,
    });
  });
  it('refuses nonsense', () => {
    for (const h of [
      undefined,
      null,
      '',
      'bytes=-',
      'bytes=2000-',
      'bytes=9-3',
      'items=0-1',
      'bytes=0-1,5-6',
    ]) {
      expect(parseRange(h as string | undefined, 1000)).toBeNull();
    }
  });
});

describe('file grant', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const other = '22222222-2222-4222-8222-222222222222';
  beforeEach(() => {
    process.env.AUTH_SECRET = 'test-secret';
    resetGrantSecret();
  });
  afterAll(() => {
    delete process.env.AUTH_SECRET;
    resetGrantSecret();
  });

  it('verifies for its own recording only, and expires', () => {
    const now = 1_000_000;
    const grant = signGrant(id, now);
    expect(verifyGrant(id, grant, now + 1)).toBe(true);
    expect(verifyGrant(other, grant, now + 1)).toBe(false); // scoped to one take
    expect(verifyGrant(id, grant, now + GRANT_TTL_MS + 1)).toBe(false);
  });
  it('rejects tampering and junk', () => {
    const grant = signGrant(id, 1000);
    const [exp, mac] = grant.split('.');
    expect(verifyGrant(id, `${Number(exp) + 99999}.${mac}`, 1001)).toBe(false);
    expect(verifyGrant(id, `${exp}.${'0'.repeat(64)}`, 1001)).toBe(false);
    for (const g of [null, undefined, '', 'x', '1.zz', `${exp}.`])
      expect(verifyGrant(id, g, 1001)).toBe(false);
  });
  it('a different server key invalidates grants', () => {
    const grant = signGrant(id, 1000);
    process.env.AUTH_SECRET = 'another-secret';
    resetGrantSecret();
    expect(verifyGrant(id, grant, 1001)).toBe(false);
  });
});

describe('ids and scenes', () => {
  it('accepts UUIDs only', () => {
    expect(isUuid('11111111-1111-4111-8111-111111111111')).toBe(true);
    for (const v of ['', '../etc/passwd', '1', "x' OR 1=1 --"])
      expect(isUuid(v)).toBe(false);
  });
  it('readSceneData is total', () => {
    const ok = {
      version: 1,
      desk: { channels: [], master: {} },
      rig: {},
      fx: {},
    };
    expect(readSceneData(ok)).not.toBeNull();
    for (const v of [
      null,
      1,
      'x',
      {},
      { ...ok, version: 2 },
      { ...ok, desk: {} },
    ]) {
      expect(readSceneData(v)).toBeNull();
    }
  });
});

describe('short sound codes', () => {
  it('is deterministic, eight characters, and round-trips through the printed form', () => {
    const id = shortIdFromDigest(
      createHash('sha256').update('TS2-W-abc-1234567').digest(),
    );
    expect(id).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/);
    expect(
      shortIdFromDigest(
        createHash('sha256').update('TS2-W-abc-1234567').digest(),
      ),
    ).toBe(id);
    expect(readShortCode(formatShortCode(id))).toBe(id);
    expect(
      readShortCode(formatShortCode(id).toLowerCase().replace('-', '')),
    ).toBeNull(); // missing TS- dash form
    expect(readShortCode('nope')).toBeNull();
  });
  it('recognises full codes by shape', () => {
    expect(looksLikeSoundCode('TS2-W-abc-1234567')).toBe(true);
    expect(looksLikeSoundCode('hello')).toBe(false);
  });
});
