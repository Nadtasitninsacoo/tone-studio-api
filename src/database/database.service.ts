import { Injectable, OnModuleDestroy } from '@nestjs/common';
import mysql from 'mysql2/promise';

/**
 * `caching_sha2_password` (MySQL 8's default) needs the server's RSA key on a first connection
 * without TLS, and fetching it over an untrusted network lets someone substitute their own and
 * recover the password — so the driver refuses by default. On the same machine (loopback) there
 * is no such path, so `DB_ALLOW_PUBLIC_KEY_RETRIEVAL=1` is honoured **only** when the host is
 * local; for any other host it is ignored and the safe refusal stands (use TLS there).
 */
export function publicKeyRetrievalAllowed(
  host: string,
  flag: string | undefined = process.env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL,
): boolean {
  if (flag?.trim() !== '1') return false;
  return ['127.0.0.1', 'localhost', '::1'].includes(host.trim().toLowerCase());
}

export type DatabaseState = 'not-configured' | 'ok' | 'unreachable';

/**
 * The MySQL pool, and the only place this service opens one.
 *
 * - **Optional by design.** With no `DB_NAME` there is no pool and `getPool()` returns `null`,
 *   so a caller can answer 503 with a reason instead of crashing. An unconfigured database is
 *   a capability that is absent, not a fault.
 * - **Read inside the accessor, never at module scope.** Credentials come from `process.env`
 *   when the pool is first needed, so importing this file (tests, a build) never connects.
 * - **One pool, created lazily**, because concurrent requests sharing one connection can
 *   interleave a transaction with someone else's query.
 * - **Use a database user that owns only this schema** (no CREATE/DROP/ALTER on other
 *   databases), so a bug in a handler cannot reach past it.
 */
@Injectable()
export class DatabaseService implements OnModuleDestroy {
  private pool: mysql.Pool | null = null;

  isConfigured(): boolean {
    return Boolean(process.env.DB_NAME?.trim());
  }

  getPool(): mysql.Pool | null {
    if (!this.isConfigured()) return null;
    if (this.pool) return this.pool;

    const host = process.env.DB_HOST?.trim() || '127.0.0.1';
    this.pool = mysql.createPool({
      host,
      allowPublicKeyRetrieval: publicKeyRetrievalAllowed(host),
      port: Number(process.env.DB_PORT ?? 3306),
      user: process.env.DB_USER?.trim() || 'root',
      password: process.env.DB_PASSWORD ?? '',
      database: process.env.DB_NAME!.trim(),
      waitForConnections: true,
      connectionLimit: Number(process.env.DB_POOL_SIZE ?? 10),
      // Fail a request rather than queue it behind a database that stopped answering.
      queueLimit: 50,
      connectTimeout: 3000,
      maxIdle: 2,
      idleTimeout: 60_000,
      timezone: 'Z',
      charset: 'utf8mb4',
    });
    return this.pool;
  }

  /** `not-configured` is a state, not a failure; `unreachable` never carries the reason. */
  async check(): Promise<DatabaseState> {
    const pool = this.getPool();
    if (!pool) return 'not-configured';
    try {
      await pool.query('SELECT 1');
      return 'ok';
    } catch {
      return 'unreachable';
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.pool) {
      await this.pool.end();
      this.pool = null;
    }
  }
}
