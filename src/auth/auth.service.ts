import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { IncomingHttpHeaders } from 'node:http';
import { DatabaseService } from '../database/database.service';
import { apiError, noDatabase } from './auth.errors';
import { clientAddress } from './client-address';
import { LoginThrottle } from './login-throttle';
import {
  DUMMY_HASH,
  MAX_EMAIL_LENGTH,
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  hashPassword,
  verifyPassword,
} from './password';

export interface AuthUser {
  id: string;
  email: string;
  displayName: string;
}

export interface Session {
  token: string;
  expiresAt: number;
  user: AuthUser;
}

/** A show runs all night; a month is the right order of magnitude. */
export const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Constant-time including length: both sides are digested first. */
function secretsMatch(a: string, b: string): boolean {
  return timingSafeEqual(
    createHash('sha256').update(a).digest(),
    createHash('sha256').update(b).digest(),
  );
}

/** Shape only. The real test of an address is sending mail to it. */
function isEmail(value: string): boolean {
  return (
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) && value.length <= MAX_EMAIL_LENGTH
  );
}

/**
 * **This is the half that enforces.** A token the client attaches is a claim; what makes it
 * mean anything is this service resolving it before every handler that touches a row, and
 * every one of those queries carrying `owner_id`.
 *
 * Tokens are opaque random bytes stored only as SHA-256 (a dump of `api_tokens` is not a set
 * of live sessions, and deleting a row ends a session at once — which a JWT cannot do).
 */
@Injectable()
export class AuthService {
  private readonly throttle = new LoginThrottle();

  constructor(private readonly database: DatabaseService) {}

  private pool() {
    const pool = this.database.getPool();
    if (pool === null) throw noDatabase();
    return pool;
  }

  private async issue(
    userId: string,
  ): Promise<{ token: string; expiresAt: number }> {
    const token = randomBytes(32).toString('base64url');
    const now = Date.now();
    const expiresAt = now + TOKEN_TTL_MS;
    await this.pool().execute(
      'INSERT INTO api_tokens (token_hash, user_id, created_at, expires_at, last_used_at) VALUES (?, ?, ?, ?, ?)',
      [sha256(token), userId, now, expiresAt, now],
    );
    return { token, expiresAt };
  }

  async register(
    body: Record<string, unknown>,
    headers: IncomingHttpHeaders,
  ): Promise<Session> {
    const pool = this.pool();

    const required = process.env.SIGNUP_CODE?.trim();
    if (required) {
      const key = `signup|${clientAddress(headers)}`;
      const wait = this.throttle.check(key);
      if (wait > 0) throw this.tooMany(wait);
      const supplied =
        typeof body.signupCode === 'string' ? body.signupCode.trim() : '';
      if (!secretsMatch(required, supplied)) {
        this.throttle.fail(key);
        throw apiError(403, 'bad-signup-code', 'รหัสสมัครไม่ถูกต้อง');
      }
      this.throttle.succeed(key);
    }

    const email =
      typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const displayName =
      typeof body.displayName === 'string'
        ? body.displayName.trim().slice(0, 200)
        : '';

    if (!isEmail(email)) throw apiError(400, 'bad-email', 'อีเมลไม่ถูกต้อง');
    if (
      password.length < MIN_PASSWORD_LENGTH ||
      password.length > MAX_PASSWORD_LENGTH
    ) {
      throw apiError(
        400,
        'bad-password',
        `รหัสผ่านต้องยาว ${MIN_PASSWORD_LENGTH}–${MAX_PASSWORD_LENGTH} ตัวอักษร`,
      );
    }

    const id = randomUUID();
    const name = displayName || email.split('@')[0];
    try {
      await pool.execute(
        'INSERT INTO users (id, email, display_name, password_hash, created_at) VALUES (?, ?, ?, ?, ?)',
        [id, email, name, await hashPassword(password), Date.now()],
      );
    } catch (error) {
      // The unique index decides, not a SELECT first: two racing registrations would both
      // pass a check-then-insert.
      if ((error as { code?: string }).code === 'ER_DUP_ENTRY') {
        throw apiError(409, 'email-taken', 'อีเมลนี้มีบัญชีแล้ว');
      }
      throw error;
    }

    const issued = await this.issue(id);
    return { ...issued, user: { id, email, displayName: name } };
  }

  async login(
    body: Record<string, unknown>,
    headers: IncomingHttpHeaders,
  ): Promise<Session> {
    const pool = this.pool();

    const email =
      typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const raw = typeof body.password === 'string' ? body.password : '';
    // An over-long password is simply wrong; scrypt is never handed it.
    const password = raw.length > MAX_PASSWORD_LENGTH ? '' : raw;

    // Email and address together: email alone lets one attacker lock every account out.
    const key = `${email}|${clientAddress(headers)}`;
    const wait = this.throttle.check(key);
    if (wait > 0) throw this.tooMany(wait);

    const [rows] = await pool.execute(
      'SELECT id, email, display_name AS displayName, password_hash AS passwordHash FROM users WHERE email = ?',
      [email],
    );
    const row = (rows as Array<Record<string, unknown>>)[0];

    const ok = await verifyPassword(
      password,
      row ? String(row.passwordHash) : DUMMY_HASH,
    );
    if (!ok || row === undefined) {
      this.throttle.fail(key);
      // One message for every reason, so this cannot be used to ask whether an address has an account.
      throw apiError(401, 'bad-credentials', 'อีเมลหรือรหัสผ่านไม่ถูกต้อง');
    }
    this.throttle.succeed(key);

    const issued = await this.issue(String(row.id));
    return {
      ...issued,
      user: {
        id: String(row.id),
        email: String(row.email),
        displayName: typeof row.displayName === 'string' ? row.displayName : '',
      },
    };
  }

  /** Always succeeds: a client clearing its session must not be blocked by an error it cannot act on. */
  async logout(token: string | null): Promise<void> {
    const pool = this.database.getPool();
    if (pool === null || token === null) return;
    await pool.execute('DELETE FROM api_tokens WHERE token_hash = ?', [
      sha256(token),
    ]);
  }

  /** The user a token belongs to, or `null`. Expired rows are deleted on sight. */
  async userFromToken(token: string | null): Promise<AuthUser | null> {
    const pool = this.database.getPool();
    if (pool === null || token === null) return null;

    const hash = sha256(token);
    const [rows] = await pool.execute(
      `SELECT t.expires_at AS expiresAt, u.id AS id, u.email AS email, u.display_name AS displayName
         FROM api_tokens t JOIN users u ON u.id = t.user_id
        WHERE t.token_hash = ?`,
      [hash],
    );
    const row = (rows as Array<Record<string, unknown>>)[0];
    if (row === undefined) return null;

    const expiresAt = Number(row.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      await pool.execute('DELETE FROM api_tokens WHERE token_hash = ?', [hash]);
      return null;
    }

    // Best-effort: a failed touch must not fail an otherwise good request.
    void pool
      .execute('UPDATE api_tokens SET last_used_at = ? WHERE token_hash = ?', [
        Date.now(),
        hash,
      ])
      .catch(() => {});

    return {
      id: String(row.id),
      email: String(row.email),
      displayName: typeof row.displayName === 'string' ? row.displayName : '',
    };
  }

  private tooMany(waitMs: number) {
    return apiError(
      429,
      'too-many-attempts',
      `ลองใหม่อีกครั้งใน ${Math.ceil(waitMs / 1000)} วินาที`,
      {
        retryAfterMs: waitMs,
      },
    );
  }
}

/** Only the `Authorization` header — never a query parameter, which would put a live credential in logs and `Referer`. */
export function bearerFrom(headers: IncomingHttpHeaders): string | null {
  const header = headers.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match === null ? null : match[1];
}
