import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from './../src/app.module';

/** Without a database there are no accounts: every auth route says so with 503, never 500. */
describe('auth with no database (e2e)', () => {
  let app: INestApplication<App>;
  const saved = process.env.DB_NAME;

  beforeAll(async () => {
    delete process.env.DB_NAME;
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });
  afterAll(async () => {
    if (saved !== undefined) process.env.DB_NAME = saved;
    await app.close();
  });

  it.each([
    ['post', '/api/auth/register'],
    ['post', '/api/auth/login'],
    ['get', '/api/auth/me'],
  ] as const)('%s %s -> 503 no-database', async (method, path) => {
    const res = await request(app.getHttpServer())[method](path).send({});
    expect(res.status).toBe(503);
    expect((res.body as { error: string }).error).toBe('no-database');
  });

  it('logout always answers 200', async () => {
    await request(app.getHttpServer())
      .post('/api/auth/logout')
      .set('Authorization', 'Bearer never-valid')
      .expect(200, { ok: true });
  });
});
