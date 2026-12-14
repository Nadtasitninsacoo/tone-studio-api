import { randomUUID } from 'node:crypto';
import { createReadStream, mkdirSync } from 'node:fs';
import { open, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { Injectable } from '@nestjs/common';
import { apiError, noDatabase } from '../auth/auth.errors';
import type { AuthUser } from '../auth/auth.service';
import { signGrant } from '../common/file-grant';
import { isUuid } from '../common/ids';
import { DatabaseService } from '../database/database.service';

/** About 25 minutes of 48 kHz stereo lossless. The file is written to disk by multer, not buffered. */
export const MAX_UPLOAD_BYTES = 512 * 1024 * 1024;

/** Where take audio lives. Not in MySQL: a lossless take is ~345 MB an hour. */
export function recordingsRoot(): string {
  return path.resolve(
    process.cwd(),
    process.env.RECORDINGS_DIR?.trim() || 'data/recordings',
  );
}

export function ensureRecordingsRoot(): string {
  const root = recordingsRoot();
  mkdirSync(root, { recursive: true });
  return root;
}

export const newRecordingFilename = (): string => `${randomUUID()}.wav`;

const notFound = () => apiError(404, 'not-found', 'ไม่พบเทคนี้');

const META_COLUMNS = `id, name, created_at AS createdAt, duration_sec AS durationSec,
  size_bytes AS sizeBytes, sample_rate AS sampleRate, channels,
  peak_db AS peakDb, device_label AS deviceLabel`;

type Row = Record<string, unknown>;

/** Row → the wire shape, with playback URLs already granted (the elements that use them cannot send a header). */
function toMeta(row: Row) {
  const id = String(row.id);
  const grant = signGrant(id);
  return {
    id,
    name: String(row.name),
    createdAt: Number(row.createdAt),
    durationSec: Number(row.durationSec),
    sizeBytes: Number(row.sizeBytes),
    sampleRate: Number(row.sampleRate),
    channels: Number(row.channels),
    peakDb: Number(row.peakDb),
    deviceLabel: typeof row.deviceLabel === 'string' ? row.deviceLabel : '',
    fileUrl: `/api/recordings/${id}/file?g=${grant}`,
    downloadUrl: `/api/recordings/${id}/file?g=${grant}&download=1`,
  };
}

/**
 * **`owner_id = ?` is in the WHERE clause of every statement, and `user.id` is the only thing
 * that may fill it** — never an id from the request. A miss and a not-yours are the same 404,
 * so the API cannot be asked whether an id exists on the server.
 */
@Injectable()
export class RecordingsService {
  constructor(private readonly database: DatabaseService) {}

  private pool() {
    const pool = this.database.getPool();
    if (pool === null) throw noDatabase();
    return pool;
  }

  async list(user: AuthUser) {
    const [rows] = await this.pool().execute(
      `SELECT ${META_COLUMNS} FROM recordings WHERE owner_id = ? ORDER BY created_at DESC`,
      [user.id],
    );
    return (rows as Row[]).map(toMeta);
  }

  async findOne(user: AuthUser, id: string) {
    if (!isUuid(id)) throw notFound();
    const [rows] = await this.pool().execute(
      `SELECT ${META_COLUMNS}, peaks FROM recordings WHERE id = ? AND owner_id = ?`,
      [id, user.id],
    );
    const row = (rows as Row[])[0];
    if (row === undefined) throw notFound();
    return {
      ...toMeta(row),
      peaks: Array.isArray(row.peaks) ? (row.peaks as unknown[]) : [],
    };
  }

  /** `file` was already written to disk by multer under a name of ours, never the client's. */
  async create(
    user: AuthUser,
    file: Express.Multer.File | undefined,
    fields: Record<string, unknown>,
  ) {
    const pool = this.pool();
    if (!file) throw apiError(400, 'no-file', 'ไม่มีไฟล์เสียง');

    const discard = () => unlink(file.path).catch(() => {});

    // Allowlist, not trust: the first 12 bytes of a WAV are `RIFF`, a size, then `WAVE`.
    if (!(await looksLikeWav(file.path))) {
      await discard();
      throw apiError(400, 'not-wav', 'ไฟล์ไม่ใช่ WAV');
    }

    const text = (key: string, fallback = '') =>
      typeof fields[key] === 'string' ? fields[key] : fallback;
    const num = (key: string, fallback: number) => {
      const value = Number(fields[key]);
      return Number.isFinite(value) ? value : fallback;
    };

    // A malformed envelope is dropped, not rejected: it is a drawing, and the take is still worth keeping.
    let peaks: number[] = [];
    try {
      const parsed: unknown = JSON.parse(text('peaks', '[]'));
      if (Array.isArray(parsed))
        peaks = parsed.filter((n): n is number => Number.isFinite(n));
    } catch {
      peaks = [];
    }

    const id = path.basename(file.filename, '.wav');
    const row = {
      id,
      name: text('name', 'take').slice(0, 255),
      createdAt: num('createdAt', Date.now()),
      durationSec: num('durationSec', 0),
      sizeBytes: file.size,
      sampleRate: num('sampleRate', 48000),
      channels: num('channels', 2),
      // -Infinity is not valid JSON and would arrive as null; the client substitutes a finite floor, this is the backstop.
      peakDb: num('peakDb', -200),
      deviceLabel: text('deviceLabel').slice(0, 255),
    };

    try {
      await pool.execute(
        `INSERT INTO recordings
           (id, owner_id, name, created_at, duration_sec, size_bytes, sample_rate, channels,
            peak_db, device_label, peaks, file_path)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          row.id,
          user.id,
          row.name,
          row.createdAt,
          row.durationSec,
          row.sizeBytes,
          row.sampleRate,
          row.channels,
          row.peakDb,
          row.deviceLabel,
          JSON.stringify(peaks),
          file.filename,
        ],
      );
    } catch (error) {
      await discard(); // an unreferenced file is harmless, but there is no reason to keep it
      throw error;
    }
    return { ...toMeta(row), peaks };
  }

  async remove(user: AuthUser, id: string): Promise<void> {
    if (!isUuid(id)) throw notFound();
    const pool = this.pool();
    const [rows] = await pool.execute(
      'SELECT file_path AS filePath FROM recordings WHERE id = ? AND owner_id = ?',
      [id, user.id],
    );
    const row = (rows as Row[])[0];
    if (row === undefined) throw notFound();

    await pool.execute('DELETE FROM recordings WHERE id = ? AND owner_id = ?', [
      id,
      user.id,
    ]);
    // Row first, file second: the other order can leave a row pointing at nothing (a broken take);
    // this can at worst leave a file nothing references (disk space, not a lie).
    await unlink(this.pathOf(row.filePath)).catch(() => {});
  }

  /**
   * The audio's path. `grantOk` means a valid grant for this id was presented (it was minted on a
   * request that carried the real token); otherwise the owner condition goes in the statement.
   */
  async fileFor(id: string, owner: AuthUser | null, grantOk: boolean) {
    if (!isUuid(id)) throw notFound();
    const pool = this.pool();
    const [rows] =
      grantOk || owner === null
        ? await pool.execute(
            'SELECT name, file_path AS filePath FROM recordings WHERE id = ?',
            [id],
          )
        : await pool.execute(
            'SELECT name, file_path AS filePath FROM recordings WHERE id = ? AND owner_id = ?',
            [id, owner.id],
          );
    const row = (rows as Row[])[0];
    if (row === undefined) throw notFound();

    const absolute = this.pathOf(row.filePath);
    let size: number;
    try {
      size = (await stat(absolute)).size;
    } catch {
      // The row exists and the file does not: 410, not 404 — the row is the evidence it was once here.
      throw apiError(410, 'file-missing', 'แถวข้อมูลยังอยู่ แต่ไฟล์เสียงหายไป');
    }
    return {
      name: String(row.name),
      size,
      stream: (range?: { start: number; end: number }) =>
        createReadStream(absolute, range),
    };
  }

  /**
   * Always resolved **inside** the recordings root, from the basename only. The stored value comes
   * from our own database, but "cannot contain a traversal today" is a property of the other file.
   * (Taking only the basename also lets rows written by the old web app — `data/recordings/x.wav` — resolve.)
   */
  private pathOf(stored: unknown): string {
    const root = recordingsRoot();
    const absolute = path.join(root, path.basename(String(stored)));
    if (!absolute.startsWith(root + path.sep)) throw notFound();
    return absolute;
  }
}

async function looksLikeWav(file: string): Promise<boolean> {
  const handle = await open(file, 'r');
  try {
    const head = Buffer.alloc(12);
    const { bytesRead } = await handle.read(head, 0, 12, 0);
    return (
      bytesRead === 12 &&
      head.toString('ascii', 0, 4) === 'RIFF' &&
      head.toString('ascii', 8, 12) === 'WAVE'
    );
  } finally {
    await handle.close();
  }
}
