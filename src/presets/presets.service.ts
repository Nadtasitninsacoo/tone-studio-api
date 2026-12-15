import { Injectable } from '@nestjs/common';
import { apiError, noDatabase } from '../auth/auth.errors';
import type { AuthUser } from '../auth/auth.service';
import { DatabaseService } from '../database/database.service';
import { MAX_PRESETS_PER_OWNER, PRESET_ID, readPresetBody } from './preset';

type Row = Record<string, unknown>;
const notFound = () => apiError(404, 'not-found', 'ไม่พบ preset นี้');
const checkId = (id: string) => {
  if (!PRESET_ID.test(id)) throw notFound();
};

/**
 * `owner_id = ?` is in every statement, filled only from the authenticated user, and the key is
 * `(owner_id, id)`: the same client-minted id under two accounts is two rows.
 */
@Injectable()
export class PresetsService {
  constructor(private readonly database: DatabaseService) {}

  private pool() {
    const pool = this.database.getPool();
    if (pool === null) throw noDatabase();
    return pool;
  }

  async list(user: AuthUser) {
    const [rows] = await this.pool().execute(
      `SELECT id, name, created_at AS createdAt, updated_at AS updatedAt, data
         FROM presets WHERE owner_id = ? ORDER BY created_at ASC`,
      [user.id],
    );
    return (rows as Row[]).map((row) => ({
      id: String(row.id),
      name: String(row.name),
      createdAt: Number(row.createdAt),
      updatedAt: Number(row.updatedAt),
      settings:
        typeof row.data === 'string'
          ? (JSON.parse(row.data) as unknown)
          : row.data,
    }));
  }

  /**
   * Create or update — and **an older write never overwrites a newer one**. Two devices (or one device
   * retrying) can deliver the same preset in either order; last-edit-wins is decided here by `updated_at`,
   * not by arrival order. `updated_at` is assigned last in the UPDATE list because MySQL evaluates the
   * assignments left to right and the earlier ones compare against the old value.
   */
  async upsert(user: AuthUser, id: string, body: unknown): Promise<void> {
    checkId(id);
    const read = readPresetBody(body);
    if (!read.ok) throw apiError(400, read.error, read.message);
    const { name, createdAt, updatedAt, settings } = read.value;
    const pool = this.pool();

    const [exists] = await pool.execute(
      'SELECT 1 FROM presets WHERE owner_id = ? AND id = ?',
      [user.id, id],
    );
    if ((exists as Row[]).length === 0) {
      const [count] = await pool.execute(
        'SELECT COUNT(*) AS n FROM presets WHERE owner_id = ?',
        [user.id],
      );
      if (Number((count as Row[])[0].n) >= MAX_PRESETS_PER_OWNER) {
        throw apiError(409, 'too-many', 'preset เต็มแล้ว ลบอันเก่าก่อน');
      }
    }

    await pool.execute(
      `INSERT INTO presets (owner_id, id, name, created_at, updated_at, data)
       VALUES (?, ?, ?, ?, ?, ?) AS incoming
       ON DUPLICATE KEY UPDATE
         name       = IF(incoming.updated_at >= presets.updated_at, incoming.name, presets.name),
         created_at = IF(incoming.updated_at >= presets.updated_at, incoming.created_at, presets.created_at),
         data       = IF(incoming.updated_at >= presets.updated_at, incoming.data, presets.data),
         updated_at = GREATEST(incoming.updated_at, presets.updated_at)`,
      [user.id, id, name, createdAt, updatedAt, JSON.stringify(settings)],
    );
  }

  async remove(user: AuthUser, id: string): Promise<void> {
    checkId(id);
    const [result] = await this.pool().execute(
      'DELETE FROM presets WHERE owner_id = ? AND id = ?',
      [user.id, id],
    );
    if ((result as { affectedRows?: number }).affectedRows === 0)
      throw notFound();
  }
}
