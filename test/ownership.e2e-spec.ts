import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AppModule } from './../src/app.module';

/**
 * The report this service exists to answer: "ลบของกันได้ ก็แปลว่าระบบมันไม่แยกผู้ใช้".
 * Needs a REAL MySQL with the schema applied — a throwaway database, never the real one:
 *   DB_USER=root DB_PASSWORD=... DB_SCHEMA_NAME=tone_studio_test npm run db:schema
 *   TEST_DB_NAME=tone_studio_test DB_USER=... DB_PASSWORD=... npm run test:e2e
 * Without TEST_DB_NAME the whole suite is skipped (and says so in the summary).
 */
const run = process.env.TEST_DB_NAME ? describe : describe.skip;

run('ownership against a real database (e2e)', () => {
  let app: INestApplication<App>;
  let dir: string;
  const stamp = Date.now();
  const A = {
    email: `alice.${stamp}@example.test`,
    password: 'alice-password-1',
  };
  const B = { email: `bob.${stamp}@example.test`, password: 'bob-password-1' };
  let tokenA = '';
  let tokenB = '';
  const server = () => app.getHttpServer();
  const as = (t: string) => ({ Authorization: `Bearer ${t}` });

  // 12 bytes of a RIFF/WAVE header + payload: enough to pass the magic-byte check.
  const wav = Buffer.concat([
    Buffer.from('RIFF'),
    Buffer.alloc(4),
    Buffer.from('WAVE'),
    Buffer.alloc(2000, 7),
  ]);

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'tone-api-'));
    process.env.DB_NAME = process.env.TEST_DB_NAME;
    process.env.RECORDINGS_DIR = dir;
    delete process.env.SIGNUP_CODE;
    process.env.AUTH_SECRET = 'e2e-secret';
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();

    const a = await request(server())
      .post('/api/auth/register')
      .send(A)
      .expect(201);
    const b = await request(server())
      .post('/api/auth/register')
      .send(B)
      .expect(201);
    tokenA = (a.body as { token: string }).token;
    tokenB = (b.body as { token: string }).token;
  });

  afterAll(async () => {
    await request(server()).post('/api/auth/logout').set(as(tokenA));
    await request(server()).post('/api/auth/logout').set(as(tokenB));
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('refuses every data route without a token', async () => {
    for (const p of [
      '/api/recordings',
      '/api/sessions',
      '/api/scenes',
      '/api/presets',
    ]) {
      await request(server()).get(p).expect(401);
    }
  });

  it("alice's take is invisible to bob: not listed, not readable, not deletable — and still there afterwards", async () => {
    const up = await request(server())
      .post('/api/recordings')
      .set(as(tokenA))
      .field('name', 'alice take')
      .field('durationSec', '1')
      .attach('file', wav, 'x.wav')
      .expect(201);
    const id = (up.body as { id: string }).id;

    const listB = await request(server())
      .get('/api/recordings')
      .set(as(tokenB))
      .expect(200);
    expect(
      (listB.body as Array<{ id: string }>).map((r) => r.id),
    ).not.toContain(id);
    await request(server())
      .get(`/api/recordings/${id}`)
      .set(as(tokenB))
      .expect(404);
    await request(server())
      .delete(`/api/recordings/${id}`)
      .set(as(tokenB))
      .expect(404);
    await request(server())
      .get(`/api/recordings/${id}/file`)
      .set(as(tokenB))
      .expect(404);

    // the 404 must not have deleted it
    await request(server())
      .get(`/api/recordings/${id}`)
      .set(as(tokenA))
      .expect(200);

    // grant URL streams without a header, and answers Range with exactly the bytes asked for
    const meta = (
      await request(server()).get(`/api/recordings/${id}`).set(as(tokenA))
    ).body as {
      fileUrl: string;
    };
    const ranged = await request(server())
      .get(meta.fileUrl)
      .set('Range', 'bytes=0-9')
      .expect(206);
    expect(ranged.headers['content-range']).toBe(`bytes 0-9/${wav.length}`);
    await request(server())
      .get(`/api/recordings/${id}/file?g=bogus`)
      .expect(401);

    await request(server())
      .delete(`/api/recordings/${id}`)
      .set(as(tokenA))
      .expect(200);
    await request(server())
      .get(`/api/recordings/${id}`)
      .set(as(tokenA))
      .expect(404);
  });

  it('rejects a non-WAV upload', async () => {
    await request(server())
      .post('/api/recordings')
      .set(as(tokenA))
      .attach('file', Buffer.from('not a wav at all'), 'x.wav')
      .expect(400);
  });

  it('sessions and scenes are isolated in every verb', async () => {
    const s = await request(server())
      .post('/api/sessions')
      .set(as(tokenA))
      .send({ name: 'mix', channels: [], master: {} })
      .expect(201);
    const sid = (s.body as { id: string }).id;
    await request(server())
      .get(`/api/sessions/${sid}`)
      .set(as(tokenB))
      .expect(404);
    await request(server())
      .put(`/api/sessions/${sid}`)
      .set(as(tokenB))
      .send({ name: 'pwn' })
      .expect(404);
    await request(server())
      .delete(`/api/sessions/${sid}`)
      .set(as(tokenB))
      .expect(404);
    const after = await request(server())
      .get(`/api/sessions/${sid}`)
      .set(as(tokenA))
      .expect(200);
    expect((after.body as { name: string }).name).toBe('mix');
    await request(server())
      .delete(`/api/sessions/${sid}`)
      .set(as(tokenA))
      .expect(200);

    const data = {
      version: 1,
      desk: { channels: [], master: {} },
      rig: {},
      fx: {},
    };
    const sc = await request(server())
      .post('/api/scenes')
      .set(as(tokenA))
      .send({ name: 'sc', data })
      .expect(201);
    const cid = (sc.body as { id: string }).id;
    await request(server())
      .put(`/api/scenes/${cid}`)
      .set(as(tokenB))
      .send({ name: 'pwn' })
      .expect(404);
    await request(server())
      .delete(`/api/scenes/${cid}`)
      .set(as(tokenB))
      .expect(404);
    await request(server())
      .delete(`/api/scenes/${cid}`)
      .set(as(tokenA))
      .expect(204);
  });

  it('presets: isolated per account, same id under two accounts is two rows, an older write never wins', async () => {
    const preset = (name: string, updatedAt: number, gain = 1) => ({
      name,
      createdAt: 1000,
      updatedAt,
      settings: { gain },
    });
    const id = `amp-${stamp}-1`;
    await request(server())
      .put(`/api/presets/${id}`)
      .set(as(tokenA))
      .send(preset('alice live', 2000, 7))
      .expect(200);

    // bob sends the SAME id: with the id alone as the key this would have hit alice's row
    await request(server())
      .put(`/api/presets/${id}`)
      .set(as(tokenB))
      .send(preset('bob live', 5000, 9))
      .expect(200);
    const a = (
      await request(server()).get('/api/presets').set(as(tokenA)).expect(200)
    ).body as Array<{ id: string; name: string; settings: { gain: number } }>;
    const b = (
      await request(server()).get('/api/presets').set(as(tokenB)).expect(200)
    ).body as Array<{ id: string; name: string; settings: { gain: number } }>;
    expect(a.find((p) => p.id === id)).toMatchObject({
      name: 'alice live',
      settings: { gain: 7 },
    });
    expect(b.find((p) => p.id === id)).toMatchObject({
      name: 'bob live',
      settings: { gain: 9 },
    });
    expect(a.map((p) => p.name)).not.toContain('bob live');

    // an older edit arriving late must not overwrite a newer one; a newer one must
    await request(server())
      .put(`/api/presets/${id}`)
      .set(as(tokenA))
      .send(preset('stale', 1500, 1))
      .expect(200);
    const afterStale = (
      await request(server()).get('/api/presets').set(as(tokenA))
    ).body as Array<{ id: string; name: string; settings: { gain: number } }>;
    // the name AND the settings must both have survived the stale write
    expect(afterStale.find((p) => p.id === id)).toMatchObject({
      name: 'alice live',
      settings: { gain: 7 },
    });
    await request(server())
      .put(`/api/presets/${id}`)
      .set(as(tokenA))
      .send(preset('alice v2', 3000, 8))
      .expect(200);
    const afterNew = (
      await request(server()).get('/api/presets').set(as(tokenA))
    ).body as Array<{ id: string; name: string; settings: { gain: number } }>;
    expect(afterNew.find((p) => p.id === id)).toMatchObject({
      name: 'alice v2',
      settings: { gain: 8 },
    });

    // bob cannot delete alice's; and a delete of his own leaves hers
    await request(server())
      .delete(`/api/presets/amp-${stamp}-nope`)
      .set(as(tokenB))
      .expect(404);
    await request(server())
      .delete(`/api/presets/${id}`)
      .set(as(tokenB))
      .expect(204);
    const stillA = (await request(server()).get('/api/presets').set(as(tokenA)))
      .body as Array<{ id: string }>;
    expect(stillA.map((p) => p.id)).toContain(id);

    // validation
    await request(server())
      .put('/api/presets/bad%20id')
      .set(as(tokenA))
      .send(preset('x', 1))
      .expect(404);
    await request(server())
      .put(`/api/presets/${id}`)
      .set(as(tokenA))
      .send({ ...preset('x', 1), settings: [] })
      .expect(400);
    await request(server())
      .put(`/api/presets/${id}`)
      .set(as(tokenA))
      .send({ ...preset('   ', 1) })
      .expect(400);
    await request(server())
      .delete(`/api/presets/${id}`)
      .set(as(tokenA))
      .expect(204);
  });

  it('login works, a wrong password does not, and logout kills only that token', async () => {
    await request(server())
      .post('/api/auth/login')
      .send({ ...A, password: 'wrong-password' })
      .expect(401);
    const login = await request(server())
      .post('/api/auth/login')
      .send(A)
      .expect(200);
    const t2 = (login.body as { token: string }).token;
    await request(server()).get('/api/auth/me').set(as(t2)).expect(200);
    await request(server()).post('/api/auth/logout').set(as(t2)).expect(200);
    await request(server()).get('/api/auth/me').set(as(t2)).expect(401);
    await request(server()).get('/api/auth/me').set(as(tokenB)).expect(200); // the other session survives
  });
});
