import { DUMMY_HASH, hashPassword, verifyPassword } from './password';
import {
  LoginThrottle,
  FREE_ATTEMPTS,
  MAX_DELAY_MS,
  RESET_AFTER_MS,
} from './login-throttle';
import { bearerFrom } from './auth.service';
import { clientAddress } from './client-address';

describe('password', () => {
  it('round-trips and rejects a wrong password', async () => {
    const stored = await hashPassword('correct horse');
    expect(stored.startsWith('scrypt$16384$8$1$')).toBe(true);
    expect(await verifyPassword('correct horse', stored)).toBe(true);
    expect(await verifyPassword('correct horsf', stored)).toBe(false);
  });

  it('is total on malformed or hostile rows', async () => {
    expect(await verifyPassword('x', 'not-a-hash')).toBe(false);
    expect(await verifyPassword('x', 'bcrypt$1$2$3$aa$bb')).toBe(false);
    // asks for ~2^30 scrypt memory: must be refused, not attempted
    expect(await verifyPassword('x', 'scrypt$1073741824$8$1$aa$bb')).toBe(
      false,
    );
    expect(await verifyPassword('x', DUMMY_HASH)).toBe(false);
  });
});

describe('LoginThrottle', () => {
  it('charges nothing for the free attempts, then doubles, then caps', () => {
    const t = new LoginThrottle();
    const now = 1_000_000;
    for (let i = 0; i < FREE_ATTEMPTS; i++) t.fail('k', now);
    expect(t.check('k', now)).toBe(0);
    t.fail('k', now);
    expect(t.check('k', now)).toBe(1000);
    t.fail('k', now);
    expect(t.check('k', now)).toBe(2000);
    for (let i = 0; i < 30; i++) t.fail('k', now);
    expect(t.check('k', now)).toBe(MAX_DELAY_MS);
  });

  it('forgets after a quiet period and on success', () => {
    const t = new LoginThrottle();
    for (let i = 0; i < 6; i++) t.fail('k', 0);
    expect(t.check('k', RESET_AFTER_MS)).toBe(0);
    t.fail('k', 0);
    t.succeed('k');
    expect(t.check('k', 0)).toBe(0);
  });
});

describe('bearerFrom', () => {
  it('reads only a well-formed Authorization header', () => {
    expect(bearerFrom({ authorization: 'Bearer abc123' })).toBe('abc123');
    expect(bearerFrom({ authorization: 'bearer abc123' })).toBe('abc123');
    expect(bearerFrom({ authorization: 'Basic abc' })).toBeNull();
    expect(bearerFrom({ authorization: 'Bearer a b' })).toBeNull();
    expect(bearerFrom({})).toBeNull();
  });
});

describe('clientAddress', () => {
  afterEach(() => delete process.env.TRUST_PROXY);
  it('ignores a spoofed X-Forwarded-For unless a proxy is trusted', () => {
    const h = { 'x-forwarded-for': '9.9.9.9' };
    expect(clientAddress(h)).toBe('local');
    process.env.TRUST_PROXY = '1';
    expect(clientAddress(h)).toBe('9.9.9.9');
  });
});
