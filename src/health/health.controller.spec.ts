import { HealthController } from './health.controller';
import {
  DatabaseService,
  publicKeyRetrievalAllowed,
} from '../database/database.service';

describe('HealthController', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it('reports not-configured, not a failure, when no database is set', async () => {
    delete process.env.DB_NAME;
    const controller = new HealthController(new DatabaseService());
    await expect(controller.get()).resolves.toEqual({
      status: 'ok',
      database: 'not-configured',
    });
  });

  it('reports unreachable without leaking why', async () => {
    process.env.DB_NAME = 'nope';
    process.env.DB_HOST = '127.0.0.1';
    process.env.DB_PORT = '1'; // nothing listens here
    const database = new DatabaseService();
    const body = await new HealthController(database).get();
    expect(body).toEqual({ status: 'ok', database: 'unreachable' });
    expect(JSON.stringify(body)).not.toMatch(/ECONNREFUSED|127\.0\.0\.1/);
    await database.onModuleDestroy();
  });
});

describe('publicKeyRetrievalAllowed', () => {
  it('is off unless asked for, and only ever honoured for this machine', () => {
    expect(publicKeyRetrievalAllowed('127.0.0.1', undefined)).toBe(false);
    expect(publicKeyRetrievalAllowed('127.0.0.1', '0')).toBe(false);
    expect(publicKeyRetrievalAllowed('127.0.0.1', '1')).toBe(true);
    expect(publicKeyRetrievalAllowed('LOCALHOST', '1')).toBe(true);
    expect(publicKeyRetrievalAllowed('db.example.com', '1')).toBe(false);
    expect(publicKeyRetrievalAllowed('10.0.0.5', '1')).toBe(false);
  });
});
