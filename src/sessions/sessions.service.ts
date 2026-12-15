import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { apiError, noDatabase } from '../auth/auth.errors';
import type { AuthUser } from '../auth/auth.service';
import { isUuid } from '../common/ids';
import { DatabaseService } from '../database/database.service';

type Row = Record<string, unknown>;
const notFound = () => apiError(404, 'not-found', 'ไม่พบฉากนี้');

const toSession = (row: Row) => ({
  id: String(row.id),
  name: String(row.name),
  createdAt: Number(row.createdAt),
  updatedAt: Number(row.updatedAt),
  channels: Array.isArray(row.channels) ? (row.channels as unknown[]) : [],
  master: row.master ?? {},
});

const COLUMNS =
  'id, name, created_at AS createdAt, updated_at AS updatedAt, channels, master';

/** Saved desk scenes. `owner_id = ?` is in every statement, filled only from `user.id`. The server mints the id. */
@Injectable()
export class SessionsService {
  constructor(private readonly database: DatabaseService) {}

  private pool() {
    const pool = this.database.getPool();
    if (pool === null) throw noDatabase();
    return pool;
  }

  async list(user: AuthUser) {
    const [rows] = await this.pool().execute(
      `SELECT ${COLUMNS} FROM mixer_sessions WHERE owner_id = ? ORDER BY updated_at DESC`,
      [user.id],
    );
    return (rows as Row[]).map(toSession);
  }

  async findOne(user: AuthUser, id: string) {
    if (!isUuid(id)) throw notFound();
    const [rows] = await this.pool().execute(
      `SELECT ${COLUMNS} FROM mixer_sessions WHERE id = ? AND owner_id = ?`,
      [id, user.id],
    );
    const row = (rows as Row[])[0];
    if (row === undefined) throw notFound();
    return toSession(row);
  }

  async create(user: AuthUser, body: Record<string, unknown>) {
    const name =
      typeof body.name === 'string' ? body.name.trim().slice(0, 255) : '';
    if (name.length === 0) throw apiError(400, 'bad-name', 'ต้องตั้งชื่อฉาก');
    if (!Array.isArray(body.channels))
      throw apiError(400, 'bad-channels', 'channels ไม่ถูกต้อง');
    if (typeof body.master !== 'object' || body.master === null) {
      throw apiError(400, 'bad-master', 'master ไม่ถูกต้อง');
    }
    const id = randomUUID();
    const now = Date.now();
    await this.pool().execute(
      `INSERT INTO mixer_sessions (id, owner_id, name, created_at, updated_at, channels, master)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        user.id,
        name,
        now,
        now,
        JSON.stringify(body.channels),
        JSON.stringify(body.master),
      ],
    );
    return {
      id,
      name,
      createdAt: now,
      updatedAt: now,
      channels: body.channels,
      master: body.master,
    };
  }

  /** A partial update leaves untouched columns alone: a patch carrying only a name must not blank the desk. */
  async update(user: AuthUser, id: string, body: Record<string, unknown>) {
    if (!isUuid(id)) throw notFound();
    const sets: string[] = [];
    const values: Array<string | number> = [];
    if (typeof body.name === 'string') {
      sets.push('name = ?');
      values.push(body.name.trim().slice(0, 255));
    }
    if (Array.isArray(body.channels)) {
      sets.push('channels = ?');
      values.push(JSON.stringify(body.channels));
    }
    if (typeof body.master === 'object' && body.master !== null) {
      sets.push('master = ?');
      values.push(JSON.stringify(body.master));
    }
    if (sets.length === 0)
      throw apiError(400, 'empty-patch', 'ไม่มีอะไรให้แก้');

    sets.push('updated_at = ?');
    values.push(Date.now(), id, user.id);
    const [result] = await this.pool().execute(
      `UPDATE mixer_sessions SET ${sets.join(', ')} WHERE id = ? AND owner_id = ?`,
      values,
    );
    // affectedRows is 0 both when the id is not theirs and when it does not exist: the same 404.
    if ((result as { affectedRows?: number }).affectedRows === 0)
      throw notFound();
    return this.findOne(user, id);
  }

  async remove(user: AuthUser, id: string): Promise<void> {
    if (!isUuid(id)) throw notFound();
    const [result] = await this.pool().execute(
      'DELETE FROM mixer_sessions WHERE id = ? AND owner_id = ?',
      [id, user.id],
    );
    if ((result as { affectedRows?: number }).affectedRows === 0)
      throw notFound();
  }
}
