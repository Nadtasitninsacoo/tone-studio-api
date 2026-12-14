/**
 * The wire shape of one saved amp preset, and the only place it is validated.
 *
 * Validation is **shape and size only**. What the numbers inside `settings` mean (and their ranges) is the
 * web app's: it runs every preset through `clampAmp` before use, and a second opinion here would drift from
 * it. What this must prevent is the server storing something unbounded or something that is not an object.
 */

/** Client-minted ids look like `amp-1700000000000-123456`; allowlist, never sanitise. */
export const PRESET_ID = /^[A-Za-z0-9_-]{1,64}$/;
export const MAX_PRESET_BYTES = 64 * 1024;
/** Per account. A picker stops being a picker long before this; it exists so a loop cannot fill a table. */
export const MAX_PRESETS_PER_OWNER = 200;
/** A clock this far ahead is a broken clock, not an edit. It must not win every merge forever. */
export const MAX_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;

export interface PresetInput {
  name: string;
  createdAt: number;
  updatedAt: number;
  settings: Record<string, unknown>;
}

export type PresetRead =
  | { ok: true; value: PresetInput }
  | { ok: false; error: string; message: string };

const bad = (error: string, message: string): PresetRead => ({
  ok: false,
  error,
  message,
});

export function readPresetBody(
  raw: unknown,
  now: number = Date.now(),
): PresetRead {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return bad('bad-body', 'อ่านคำขอไม่ได้');
  }
  const body = raw as Record<string, unknown>;

  const name =
    typeof body.name === 'string' ? body.name.trim().slice(0, 100) : '';
  if (name === '') return bad('bad-name', 'ต้องตั้งชื่อ preset');

  const settings = body.settings;
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    return bad('bad-settings', 'settings ไม่ถูกต้อง');
  }
  if (Buffer.byteLength(JSON.stringify(settings)) > MAX_PRESET_BYTES) {
    return bad('too-large', 'preset ใหญ่เกินกำหนด');
  }

  const createdAt = Number(body.createdAt);
  const updatedAt = Number(body.updatedAt ?? body.createdAt);
  if (
    !Number.isFinite(createdAt) ||
    !Number.isFinite(updatedAt) ||
    createdAt < 0 ||
    updatedAt < 0
  ) {
    return bad('bad-time', 'เวลาไม่ถูกต้อง');
  }

  return {
    ok: true,
    value: {
      name,
      createdAt: Math.min(createdAt, now + MAX_CLOCK_SKEW_MS),
      updatedAt: Math.min(updatedAt, now + MAX_CLOCK_SKEW_MS),
      settings: settings as Record<string, unknown>,
    },
  };
}
