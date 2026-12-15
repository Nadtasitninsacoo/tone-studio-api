import {
  MAX_CLOCK_SKEW_MS,
  MAX_PRESET_BYTES,
  PRESET_ID,
  readPresetBody,
} from './preset';

const good = {
  name: 'Live',
  createdAt: 1000,
  updatedAt: 2000,
  settings: { gain: 1 },
};

describe('PRESET_ID', () => {
  it('accepts what the client mints and nothing that can name a path or inject', () => {
    for (const id of ['amp-1700000000000-123456', 'a', 'A_b-9'])
      expect(PRESET_ID.test(id)).toBe(true);
    for (const id of ['', '../x', 'a b', "x'--", 'a/b', 'x'.repeat(65), 'ไทย'])
      expect(PRESET_ID.test(id)).toBe(false);
  });
});

describe('readPresetBody', () => {
  it('reads a good body and trims the name', () => {
    const r = readPresetBody({ ...good, name: '  Live  ' });
    expect(r.ok && r.value.name).toBe('Live');
  });
  it('refuses a body that is not an object, a missing name, and settings that are not an object', () => {
    for (const b of [
      null,
      'x',
      1,
      [],
      { ...good, name: '   ' },
      { ...good, name: 5 },
      { ...good, settings: null },
      { ...good, settings: [] },
      { ...good, settings: 'x' },
    ]) {
      expect(readPresetBody(b).ok).toBe(false);
    }
  });
  it('refuses bad times and oversized settings', () => {
    expect(readPresetBody({ ...good, createdAt: 'x' }).ok).toBe(false);
    expect(readPresetBody({ ...good, updatedAt: -1 }).ok).toBe(false);
    expect(readPresetBody({ ...good, updatedAt: Infinity }).ok).toBe(false);
    const big = { ...good, settings: { blob: 'x'.repeat(MAX_PRESET_BYTES) } };
    const r = readPresetBody(big);
    expect(!r.ok && r.error).toBe('too-large');
  });
  it('treats updatedAt as createdAt when absent', () => {
    const r = readPresetBody({ name: 'a', createdAt: 5, settings: {} });
    expect(r.ok && r.value.updatedAt).toBe(5);
  });
  it('caps a clock that is far in the future, so a broken clock cannot win every merge forever', () => {
    const now = 1_000_000;
    const r = readPresetBody(
      { ...good, createdAt: now * 1000, updatedAt: now * 1000 },
      now,
    );
    expect(r.ok && r.value.updatedAt).toBe(now + MAX_CLOCK_SKEW_MS);
  });
});
