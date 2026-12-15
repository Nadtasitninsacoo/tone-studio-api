import { Test } from '@nestjs/testing';
import type { ExecutionContext, INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AuthGuard } from '../src/auth/auth.guard';
import { AuthService } from '../src/auth/auth.service';
import { DatabaseService } from '../src/database/database.service';
import { NotchController } from '../src/notch/notch.controller';
import { NotchService } from '../src/notch/notch.service';
import { QuantumNotchService } from '../src/notch/quantum.service';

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
        providers: [NotchService, QuantumNotchService],
      })
        .overrideGuard(AuthGuard)
        .useValue({
          canActivate: (context: ExecutionContext) => {
            // What the real guard does after it has checked a token: attach the user.
            context.switchToHttp().getRequest<{ user?: unknown }>().user = {
              id: 'tester',
              email: 't@x',
              displayName: 'T',
            };
            return true;
          },
        })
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

    it('reports whether IBM is configured without revealing anything about it', async () => {
      const saved = { ...process.env };
      delete process.env.IBM_QUANTUM_API_KEY;
      delete process.env.IBM_QUANTUM_CRN;
      try {
        const res = await request(app.getHttpServer())
          .get('/api/notch/status')
          .expect(200);
        expect(res.body).toEqual({
          quantum: { configured: false, maxQubits: 10 },
        });
        process.env.IBM_QUANTUM_API_KEY = 'a-secret-key-value';
        process.env.IBM_QUANTUM_CRN =
          'crn:v1:bluemix:public:quantum-computing:us-east:a/x:y::';
        const on = await request(app.getHttpServer())
          .get('/api/notch/status')
          .expect(200);
        expect(on.body).toEqual({
          quantum: { configured: true, maxQubits: 10 },
        });
        expect(JSON.stringify(on.body)).not.toContain('a-secret-key-value');
      } finally {
        process.env = saved;
      }
    });

    it('answers a quantum request with 501 and a plain reason when IBM is not set up', async () => {
      const saved = { ...process.env };
      delete process.env.IBM_QUANTUM_API_KEY;
      try {
        const res = await request(app.getHttpServer())
          .post('/api/notch/quantum')
          .send(body)
          .expect(501);
        expect(reply(res).error).toBe('quantum-not-configured');
      } finally {
        process.env = saved;
      }
    });

    it('answers a malformed or unknown job id with 404, never a lookup', async () => {
      await request(app.getHttpServer())
        .get('/api/notch/quantum/..%2Fetc')
        .expect(404);
      await request(app.getHttpServer())
        .get('/api/notch/quantum/unknownjob')
        .expect(404);
      await request(app.getHttpServer())
        .delete('/api/notch/quantum/unknownjob')
        .expect(404);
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
          QuantumNotchService,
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
