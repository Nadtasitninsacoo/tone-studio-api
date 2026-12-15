import type { AuthUser } from '../auth/auth.service';
import type { BackendConfig, BackendInfo, IbmQuantumClient } from './ibm';
import { IbmError } from './ibm';
import { QuantumNotchService, JOB_TTL_MS } from './quantum.service';

const alice: AuthUser = { id: 'alice', email: 'a@x', displayName: 'A' };
const bob: AuthUser = { id: 'bob', email: 'b@x', displayName: 'B' };

// Neighbours overlap only: 1000/1010 and 2000/2012; 4000 is alone.
const body = {
  peaks: [
    { hz: 1000, severityDb: 10 },
    { hz: 1010, severityDb: 8 },
    { hz: 2000, severityDb: 6 },
    { hz: 2012, severityDb: 4 },
    { hz: 4000, severityDb: 5 },
  ],
  maxNotches: 3,
};

const line = (n: number) => Array.from({ length: n - 1 }, (_, i) => [i, i + 1]);
const goodConfig = (name: string): BackendConfig => ({
  name,
  basisGates: ['cz', 'rz', 'sx', 'rx', 'id', 'x'],
  couplingMap: line(20),
  qubits: 20,
  maxShots: 100000,
});

interface Fake {
  backends: BackendInfo[];
  configs: Record<string, BackendConfig>;
  submitted: { backend: string; qasm: string; shots: number }[];
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  results: unknown;
  cancelled: string[];
  fail?: Error;
}

function setup(overrides: Partial<Fake> = {}) {
  const fake: Fake = {
    backends: [
      { name: 'busy', online: true, qubits: 156, queue: 50 },
      { name: 'quiet', online: true, qubits: 156, queue: 2 },
      { name: 'off', online: false, qubits: 156, queue: 0 },
    ],
    configs: { busy: goodConfig('busy'), quiet: goodConfig('quiet') },
    submitted: [],
    status: 'queued',
    results: null,
    cancelled: [],
    ...overrides,
  };
  const client = {
    listBackends: () => Promise.resolve(fake.backends),
    backendConfig: (name: string) => {
      if (fake.fail) return Promise.reject(fake.fail);
      return Promise.resolve(fake.configs[name]);
    },
    submitSampler: (backend: string, qasm: string, shots: number) => {
      fake.submitted.push({ backend, qasm, shots });
      return Promise.resolve(`job${fake.submitted.length}`);
    },
    jobStatus: () => Promise.resolve({ status: fake.status, reason: null }),
    jobResults: () => Promise.resolve(fake.results),
    cancel: (id: string) => {
      fake.cancelled.push(id);
      return Promise.resolve();
    },
  } as unknown as IbmQuantumClient;
  const service = new QuantumNotchService();
  service.clientFactory = () => client;
  return { service, fake };
}

const saved = { ...process.env };
beforeEach(() => {
  process.env.IBM_QUANTUM_API_KEY = 'test-key-0123456789';
  process.env.IBM_QUANTUM_CRN =
    'crn:v1:bluemix:public:quantum-computing:us-east:a/x:y::';
  delete process.env.IBM_QUANTUM_BACKEND;
});
afterEach(() => {
  process.env = { ...saved };
});

const status = (e: unknown) => (e as { getStatus(): number }).getStatus();
const code = (e: unknown) =>
  (e as { getResponse(): { error: string } }).getResponse().error;

describe('status', () => {
  it('says only whether IBM is configured', () => {
    const { service } = setup();
    expect(service.status()).toEqual({ configured: true, maxQubits: 10 });
    delete process.env.IBM_QUANTUM_API_KEY;
    expect(service.status().configured).toBe(false);
  });
});

describe('start', () => {
  it('is a clear 501 when the credentials are not set', async () => {
    const { service } = setup();
    delete process.env.IBM_QUANTUM_CRN;
    const e = await service.start(alice, body).catch((x: unknown) => x);
    expect(status(e)).toBe(501);
    expect(code(e)).toBe('quantum-not-configured');
  });

  it('picks the least busy online backend, builds a circuit on a coupled chain and submits it', async () => {
    const { service, fake } = setup();
    const r = await service.start(alice, body);
    expect(r.backend).toBe('quiet');
    expect(r.physical).toHaveLength(5);
    for (let k = 0; k + 1 < 5; k++) {
      expect(Math.abs(r.physical[k] - r.physical[k + 1])).toBe(1);
    }
    expect(fake.submitted).toHaveLength(1);
    expect(fake.submitted[0].qasm).toContain('bit[5] c;');
    expect(fake.submitted[0].shots).toBe(500);
    expect(Number.isFinite(r.angles.gamma)).toBe(true);
  });

  it('honours a named backend', async () => {
    process.env.IBM_QUANTUM_BACKEND = 'busy';
    const { service } = setup();
    expect((await service.start(alice, body)).backend).toBe('busy');
  });

  it('skips a backend without the gates the circuit needs, and fails clearly when none fit', async () => {
    const eagle: BackendConfig = {
      ...goodConfig('quiet'),
      basisGates: ['ecr', 'rz', 'sx', 'x'],
    };
    const { service } = setup({
      configs: { busy: goodConfig('busy'), quiet: eagle },
    });
    expect((await service.start(alice, body)).backend).toBe('busy');

    const none = setup({ configs: { busy: eagle, quiet: eagle } });
    const e = await none.service.start(alice, body).catch((x: unknown) => x);
    expect(status(e)).toBe(502);
    expect(code(e)).toBe('no-backend');
  });

  it('refuses a problem the circuit cannot carry, with the reason', async () => {
    const { service, fake } = setup();
    const tooMany = {
      peaks: Array.from({ length: 11 }, (_, i) => ({
        hz: 200 * 2 ** (i / 2),
        severityDb: 5,
      })),
      maxNotches: 3,
    };
    const e1 = await service.start(alice, tooMany).catch((x: unknown) => x);
    expect(code(e1)).toBe('too-many-for-quantum');
    const cluster = {
      peaks: [1000, 1010, 1020].map((hz) => ({ hz, severityDb: 5 })),
      maxNotches: 2,
    };
    const e2 = await service.start(alice, cluster).catch((x: unknown) => x);
    expect(status(e2)).toBe(422);
    expect(code(e2)).toBe('not-path-structured');
    const e3 = await service
      .start(alice, { peaks: [] })
      .catch((x: unknown) => x);
    expect(status(e3)).toBe(400);
    expect(fake.submitted).toHaveLength(0);
  });

  it('allows one active job per account, not per server', async () => {
    const { service } = setup();
    await service.start(alice, body);
    const e = await service.start(alice, body).catch((x: unknown) => x);
    expect(status(e)).toBe(409);
    await expect(service.start(bob, body)).resolves.toBeDefined();
  });

  it('turns an IBM failure into a gateway error that names no secret', async () => {
    const { service } = setup({
      fail: new IbmError('http', 'IBM ตอบ HTTP 403', 403),
    });
    const e = await service.start(alice, body).catch((x: unknown) => x);
    expect(status(e)).toBe(502);
    expect(code(e)).toBe('ibm-http');
    expect(
      JSON.stringify((e as { getResponse(): unknown }).getResponse()),
    ).not.toContain('test-key');
  });
});

describe('poll', () => {
  it('reports queued and running, and keeps the job', async () => {
    const { service, fake } = setup();
    const { jobId } = await service.start(alice, body);
    fake.status = 'queued';
    expect(await service.poll(alice, jobId)).toEqual({ status: 'queued' });
    fake.status = 'running';
    expect(await service.poll(alice, jobId)).toEqual({ status: 'running' });
  });

  it('scores the hardware samples itself: a good sample set finds the optimum', async () => {
    const { service, fake } = setup();
    const { jobId } = await service.start(alice, body);
    // Peaks sorted: 0:1000 1:1010 2:2000 3:2012 4:4000. Best with 3 slots: {0 or 1}, {2 or 3}, {4} = all 33 dB.
    const best = 0b10101; // bits 0, 2, 4
    fake.status = 'completed';
    fake.results = {
      results: [
        {
          data: {
            c: {
              samples: [
                ...Array.from({ length: 40 }, () => '0x' + best.toString(16)),
                '0x0',
                '0x1f',
              ],
            },
          },
        },
      ],
    };
    const r = await service.poll(alice, jobId);
    expect(r.status).toBe('completed');
    if (r.status !== 'completed') return;
    expect(r.quantum.method).toBe('quantum');
    expect(r.quantum.coveredDb).toBe(33);
    expect(r.matchesClassical).toBe(true);
    expect(r.samples).toBe(42);
    // 0x1f asks for all five notches; fitted to three slots it scores exactly as well, so 41 of 42 are at the best.
    expect(r.bestShare).toBeCloseTo(41 / 42, 9);
    expect(r.classical.coveredDb).toBe(33);
  });

  it('never believes the hardware: garbage is judged as garbage, and over-long answers are fitted to the slots', async () => {
    const { service, fake } = setup();
    const { jobId } = await service.start(alice, body);
    fake.status = 'completed';
    fake.results = { counts: { '0x0': 100 } };
    const r = await service.poll(alice, jobId);
    if (r.status !== 'completed') throw new Error('expected completed');
    expect(r.quantum.coveredDb).toBe(0);
    expect(r.matchesClassical).toBe(false);

    const again = await service.start(alice, body);
    fake.results = { counts: { '0x1f': 50 } }; // all five notches asked for, three slots
    const r2 = await service.poll(alice, again.jobId);
    if (r2.status !== 'completed') throw new Error('expected completed');
    expect(r2.quantum.notches.length).toBeLessThanOrEqual(3);
  });

  it('reports failure with the reason, and an unreadable result with its shape (no values)', async () => {
    const { service, fake } = setup();
    const a = await service.start(alice, body);
    fake.status = 'failed';
    const failed = await service.poll(alice, a.jobId);
    expect(failed.status).toBe('failed');

    const b = await service.start(alice, body);
    fake.status = 'completed';
    fake.results = { data: [{ c: { blob: 'SECRETBYTES', shape: [3, 1] } }] };
    const r = await service.poll(alice, b.jobId);
    expect(r.status).toBe('failed');
    if (r.status === 'failed') {
      expect(r.shape).toContain('blob: string');
      expect(r.shape).not.toContain('SECRETBYTES');
    }
  });

  it('frees the slot once a job has finished', async () => {
    const { service, fake } = setup();
    const a = await service.start(alice, body);
    fake.status = 'completed';
    fake.results = { counts: { '0x5': 3 } };
    await service.poll(alice, a.jobId);
    await expect(service.start(alice, body)).resolves.toBeDefined();
  });

  it("gives somebody else's job, a made-up one and a malformed one the same 404", async () => {
    const { service } = setup();
    const { jobId } = await service.start(alice, body);
    for (const [user, id] of [
      [bob, jobId],
      [alice, 'nope'],
    ] as const) {
      const e = await service.poll(user, id).catch((x: unknown) => x);
      expect(status(e)).toBe(404);
    }
  });

  it('forgets a job that has outlived the queue limit', async () => {
    const { service } = setup();
    let t = 1_000;
    service.now = () => t;
    const { jobId } = await service.start(alice, body);
    t += JOB_TTL_MS + 1;
    const e = await service.poll(alice, jobId).catch((x: unknown) => x);
    expect(status(e)).toBe(404);
  });
});

describe('cancel', () => {
  it('cancels at IBM, forgets the job and frees the slot; only the owner may', async () => {
    const { service, fake } = setup();
    const { jobId } = await service.start(alice, body);
    const e = await service.cancel(bob, jobId).catch((x: unknown) => x);
    expect(status(e)).toBe(404);
    await service.cancel(alice, jobId);
    expect(fake.cancelled).toEqual([jobId]);
    await expect(service.start(alice, body)).resolves.toBeDefined();
  });
});
