import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { apiError, noDatabase } from '../auth/auth.errors';
import type { AuthUser } from '../auth/auth.service';
import { isUuid } from '../common/ids';
import { readSceneData } from '../common/scene';
import { DatabaseService } from '../database/database.service';

type Row = Record<string, unknown>;
const notFound = () => apiError(404, 'not-found', 'ไม่พบซีนนี้');

const toScene = (row: Row) => ({
  id: String(row.id),
  name: String(row.name),
  createdAt: Number(row.createdAt),
  updatedAt: Number(row.updatedAt),
  data:
    typeof row.data === 'string' ? (JSON.parse(row.data) as unknown) : row.data,
});

/** Whole-system scenes, per owner. `GET` lists with data: a scene is tens of KB and recall is one press. */
@Injectable()
export class ScenesService {
  constructor(private readonly database: DatabaseService) {}

  private pool() {
    const pool = this.database.getPool();
    if (pool === null) throw noDatabase();
    return pool;
  }

  async list(user: AuthUser) {
    const [rows] = await this.pool().execute(
      `SELECT id, name, created_at AS createdAt, updated_at AS updatedAt, data
         FROM scenes WHERE owner_id = ? ORDER BY updated_at DESC`,
      [user.id],
    );
    return (rows as Row[]).map(toScene);
  }

  async create(user: AuthUser, body: Record<string, unknown>) {
    const name =
      typeof body.name === 'string' ? body.name.trim().slice(0, 100) : '';
    if (!name) throw apiError(400, 'bad-name', 'ต้องตั้งชื่อซีน');
    const data = readSceneData(body.data);
    if (!data) throw apiError(400, 'bad-data', 'ข้อมูลซีนไม่ถูกต้อง');
    const id = randomUUID();
    const now = Date.now();
    await this.pool().execute(
      'INSERT INTO scenes (id, owner_id, name, created_at, updated_at, data) VALUES (?, ?, ?, ?, ?, ?)',
      [id, user.id, name, now, now, JSON.stringify(data)],
    );
    return { id, name, createdAt: now, updatedAt: now, data };
  }

  async update(user: AuthUser, id: string, body: Record<string, unknown>) {
    if (!isUuid(id)) throw notFound();
    const name =
      typeof body.name === 'string' ? body.name.trim().slice(0, 100) : null;
    const data = body.data === undefined ? null : readSceneData(body.data);
    if (body.data !== undefined && !data)
      throw apiError(400, 'bad-data', 'ข้อมูลซีนไม่ถูกต้อง');
    if (name === '') throw apiError(400, 'bad-name', 'ต้องตั้งชื่อซีน');
    const now = Date.now();
    const [result] = await this.pool().execute(
      `UPDATE scenes SET name = COALESCE(?, name), data = COALESCE(?, data), updated_at = ?
        WHERE id = ? AND owner_id = ?`,
      [name, data ? JSON.stringify(data) : null, now, id, user.id],
    );
    if ((result as { affectedRows?: number }).affectedRows === 0)
      throw notFound();
    return { ok: true, updatedAt: now };
  }

  async remove(user: AuthUser, id: string): Promise<void> {
    if (!isUuid(id)) throw notFound();
    const [result] = await this.pool().execute(
      'DELETE FROM scenes WHERE id = ? AND owner_id = ?',
      [id, user.id],
    );
    if ((result as { affectedRows?: number }).affectedRows === 0)
      throw notFound();
  }
}
