import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AuthGuard } from '../src/auth/auth.guard';
import { AuthService } from '../src/auth/auth.service';
import { DatabaseService } from '../src/database/database.service';
import { NotchController } from '../src/notch/notch.controller';
import { NotchService } from '../src/notch/notch.service';

interface Reply {
  method?: string;
  coveredDb?: number;
  totalDb?: number;
  notches?: unknown[];
  uncovered?: number[];
  error?: string;
  message?: unknown;
}
const reply = (res: { body: unknown }) => res.body as Reply;

const body = {
  peaks: [
    { hz: 1000, severityDb: 10 },
    { hz: 1010, severityDb: 8 },
    { hz: 2000, severityDb: 6 },
    { hz: 4000, severityDb: 5 },
  ],
  maxNotches: 2,
};

describe('POST /api/notch/solve (no database needed)', () => {
  describe('with the guard let through', () => {
    let app: INestApplication<App>;
    beforeAll(async () => {
      const moduleRef = await Test.createTestingModule({
        controllers: [NotchController],
        providers: [NotchService],
      })
        .overrideGuard(AuthGuard)
        .useValue({ canActivate: () => true })
        .compile();
      app = moduleRef.createNestApplication();
      await app.init();
    });
    afterAll(() => app.close());

    it('answers a good request over real HTTP with the plan', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/notch/solve')
        .send(body)
        .expect(200);
      expect(reply(res).method).toBe('exact');
      expect(reply(res).coveredDb).toBe(24);
      expect(reply(res).totalDb).toBe(29);
      expect(reply(res).notches).toHaveLength(2);
      expect(reply(res).uncovered).toEqual([3]);
    });

    it('refuses a bad body with the { error, message } shape the web app reads', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/notch/solve')
        .send({ ...body, maxNotches: 99 })
        .expect(400);
      expect(reply(res).error).toBe('bad-max-notches');
      expect(typeof reply(res).message).toBe('string');
    });

    it('refuses an empty body and a body that is not JSON-shaped', async () => {
      await request(app.getHttpServer())
        .post('/api/notch/solve')
        .send({})
        .expect(400);
      await request(app.getHttpServer())
        .post('/api/notch/solve')
        .set('Content-Type', 'application/json')
        .send('not json')
        .expect(400);
    });
  });

  describe('behind the real guard', () => {
    let app: INestApplication<App>;
    beforeAll(async () => {
      const moduleRef = await Test.createTestingModule({
        controllers: [NotchController],
        providers: [
          NotchService,
          AuthGuard,
          { provide: AuthService, useValue: { userFromToken: () => null } },
          { provide: DatabaseService, useValue: { isConfigured: () => true } },
        ],
      }).compile();
      app = moduleRef.createNestApplication();
      await app.init();
    });
    afterAll(() => app.close());

    it('is not reachable without a signed-in user', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/notch/solve')
        .send(body)
        .expect(401);
      expect(reply(res).error).toBe('unauthorized');
    });
  });
});
