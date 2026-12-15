import {
  DEFAULT_API_VERSION,
  IbmError,
  IbmQuantumClient,
  type FetchLike,
  type IbmConfig,
  describeShape,
  extractSamples,
  readIbmConfig,
} from './ibm';

const KEY = 'sk-test-key-0123456789abcdef';
const CRN = 'crn:v1:bluemix:public:quantum-computing:us-east:a/abc:def::';
const config: IbmConfig = {
  apiKey: KEY,
  crn: CRN,
  baseUrl: 'https://quantum.example/api/v1',
  iamUrl: 'https://iam.example/identity/token',
  apiVersion: DEFAULT_API_VERSION,
  backend: null,
  shotsStyle: 'pub',
};

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}
type Reply = { status: number; body?: unknown; raw?: string };

function fake(routes: Record<string, Reply | Reply[]>): {
  fetchFn: FetchLike;
  calls: Call[];
} {
  const calls: Call[] = [];
  const fetchFn: FetchLike = (url, init) => {
    calls.push({ url, ...init });
    const key = `${init.method} ${url.replace(/^https:\/\/[^/]+/, '')}`;
    const entry = routes[key];
    if (entry === undefined) throw new Error(`unexpected call ${key}`);
    const reply = Array.isArray(entry) ? entry.shift()! : entry;
    return Promise.resolve({
      ok: reply.status >= 200 && reply.status < 300,
      status: reply.status,
      text: () =>
        Promise.resolve(
          reply.raw ??
            (reply.body === undefined ? '' : JSON.stringify(reply.body)),
        ),
    });
  };
  return { fetchFn, calls };
}

const tokenOk = (expires = 3600): Reply => ({
  status: 200,
  body: { access_token: 'tok-abcdefghijkl', expires_in: expires },
});

describe('readIbmConfig', () => {
  it('is null unless both the key and a CRN are present', () => {
    expect(readIbmConfig({})).toBeNull();
    expect(readIbmConfig({ IBM_QUANTUM_API_KEY: KEY })).toBeNull();
    expect(readIbmConfig({ IBM_QUANTUM_CRN: CRN })).toBeNull();
    expect(
      readIbmConfig({ IBM_QUANTUM_API_KEY: KEY, IBM_QUANTUM_CRN: 'nope' }),
    ).toBeNull();
    expect(
      readIbmConfig({ IBM_QUANTUM_API_KEY: '  ', IBM_QUANTUM_CRN: CRN }),
    ).toBeNull();
  });
  it('reads good values, trims them, and ignores a malformed backend or version', () => {
    const c = readIbmConfig({
      IBM_QUANTUM_API_KEY: ` ${KEY} `,
      IBM_QUANTUM_CRN: CRN,
      IBM_QUANTUM_BACKEND: 'ibm_fez',
      IBM_QUANTUM_API_VERSION: '2030-01-02',
    });
    expect(c?.apiKey).toBe(KEY);
    expect(c?.backend).toBe('ibm_fez');
    expect(c?.apiVersion).toBe('2030-01-02');
    const bad = readIbmConfig({
      IBM_QUANTUM_API_KEY: KEY,
      IBM_QUANTUM_CRN: CRN,
      IBM_QUANTUM_BACKEND: '../x',
      IBM_QUANTUM_API_VERSION: 'latest',
    });
    expect(bad?.backend).toBeNull();
    expect(bad?.apiVersion).toBe(DEFAULT_API_VERSION);
  });
});

describe('token', () => {
  it('asks IAM with the documented form body and reuses the token until it nears expiry', async () => {
    const { fetchFn, calls } = fake({ 'POST /identity/token': tokenOk() });
    let now = 1_000_000;
    const client = new IbmQuantumClient(config, fetchFn, () => now);
    expect(await client.token()).toBe('tok-abcdefghijkl');
    expect(await client.token()).toBe('tok-abcdefghijkl');
    expect(calls).toHaveLength(1);
    expect(calls[0].headers['Content-Type']).toBe(
      'application/x-www-form-urlencoded',
    );
    expect(calls[0].body).toContain(
      'grant_type=urn%3Aibm%3Aparams%3Aoauth%3Agrant-type%3Aapikey',
    );
    expect(calls[0].body).toContain(`apikey=${encodeURIComponent(KEY)}`);
    now += 3600_000 - 30_000; // inside the safety margin
    const again = fake({ 'POST /identity/token': tokenOk() });
    const renewing = new IbmQuantumClient(config, again.fetchFn, () => now);
    await renewing.token();
    expect(again.calls).toHaveLength(1);
  });

  it('renews once the margin is reached', async () => {
    const { fetchFn, calls } = fake({
      'POST /identity/token': [tokenOk(), tokenOk()],
    });
    let now = 0;
    const client = new IbmQuantumClient(config, fetchFn, () => now);
    await client.token();
    now = 3600_000 - 61_000;
    await client.token();
    expect(calls).toHaveLength(1);
    now = 3600_000 - 59_000;
    await client.token();
    expect(calls).toHaveLength(2);
  });

  it('reports a refused key as an auth error without echoing it', async () => {
    const { fetchFn } = fake({
      'POST /identity/token': { status: 400, raw: `bad apikey ${KEY}` },
    });
    const error = await new IbmQuantumClient(config, fetchFn)
      .token()
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(IbmError);
    expect((error as IbmError).kind).toBe('auth');
    expect((error as IbmError).message).not.toContain(KEY);
  });

  it('refuses a reply with no token', async () => {
    const { fetchFn } = fake({
      'POST /identity/token': { status: 200, body: { expires_in: 5 } },
    });
    await expect(new IbmQuantumClient(config, fetchFn).token()).rejects.toThrow(
      IbmError,
    );
  });
});

describe('API calls', () => {
  it('send the bearer token, the CRN and the API version on every request', async () => {
    const { fetchFn, calls } = fake({
      'POST /identity/token': tokenOk(),
      'GET /api/v1/backends': {
        status: 200,
        body: {
          devices: [
            {
              name: 'ibm_fez',
              status: { name: 'online' },
              qubits: 156,
              queue_length: 3,
            },
            { name: 'ibm_old', status: { name: 'offline' }, qubits: 5 },
            { nope: true },
          ],
        },
      },
    });
    const list = await new IbmQuantumClient(config, fetchFn).listBackends();
    expect(list).toEqual([
      { name: 'ibm_fez', online: true, qubits: 156, queue: 3 },
      { name: 'ibm_old', online: false, qubits: 5, queue: 0 },
    ]);
    const call = calls[1];
    expect(call.headers.Authorization).toBe('Bearer tok-abcdefghijkl');
    expect(call.headers['Service-CRN']).toBe(CRN);
    expect(call.headers['IBM-API-Version']).toBe(DEFAULT_API_VERSION);
  });

  it('reads one backend configuration and refuses a malformed one', async () => {
    const good = {
      backend_name: 'ibm_fez',
      n_qubits: 156,
      basis_gates: ['cz', 'rz', 'sx', 'rx'],
      coupling_map: [
        [0, 1],
        [1, 0],
      ],
      max_shots: 100000,
    };
    const ok = fake({
      'POST /identity/token': tokenOk(),
      'GET /api/v1/backends/ibm_fez/configuration': { status: 200, body: good },
    });
    expect(
      await new IbmQuantumClient(config, ok.fetchFn).backendConfig('ibm_fez'),
    ).toEqual({
      name: 'ibm_fez',
      basisGates: ['cz', 'rz', 'sx', 'rx'],
      couplingMap: [
        [0, 1],
        [1, 0],
      ],
      qubits: 156,
      maxShots: 100000,
    });
    for (const broken of [
      { ...good, coupling_map: [[0]] },
      { ...good, basis_gates: 'cz' },
      { ...good, n_qubits: 'many' },
      { ...good, coupling_map: [[0, -1]] },
    ]) {
      const bad = fake({
        'POST /identity/token': tokenOk(),
        'GET /api/v1/backends/ibm_fez/configuration': {
          status: 200,
          body: broken,
        },
      });
      await expect(
        new IbmQuantumClient(config, bad.fetchFn).backendConfig('ibm_fez'),
      ).rejects.toThrow(IbmError);
    }
    await expect(
      new IbmQuantumClient(config, ok.fetchFn).backendConfig('../etc'),
    ).rejects.toThrow(IbmError);
  });

  it('submits a Sampler job in either shot style and returns the id', async () => {
    for (const style of ['pub', 'options'] as const) {
      const { fetchFn, calls } = fake({
        'POST /identity/token': tokenOk(),
        'POST /api/v1/jobs': {
          status: 200,
          body: { id: 'job123', backend: 'ibm_fez' },
        },
      });
      const id = await new IbmQuantumClient(config, fetchFn).submitSampler(
        'ibm_fez',
        'OPENQASM 3.0;',
        500,
        style,
      );
      expect(id).toBe('job123');
      const sent = JSON.parse(calls[1].body!) as {
        program_id: string;
        backend: string;
        params: {
          pubs: unknown[][];
          version: number;
          options?: { default_shots: number };
        };
      };
      expect(sent.program_id).toBe('sampler');
      expect(sent.backend).toBe('ibm_fez');
      expect(sent.params.version).toBe(2);
      if (style === 'pub')
        expect(sent.params.pubs).toEqual([['OPENQASM 3.0;', {}, 500]]);
      else {
        expect(sent.params.pubs).toEqual([['OPENQASM 3.0;']]);
        expect(sent.params.options?.default_shots).toBe(500);
      }
    }
  });

  it('turns IBM statuses into ours, and a 204 result into null', async () => {
    const statuses: [string, string][] = [
      ['Queued', 'queued'],
      ['Running', 'running'],
      ['Completed', 'completed'],
      ['Failed', 'failed'],
      ['Cancelled', 'cancelled'],
      ['Cancelled - Ran too long', 'cancelled'],
    ];
    for (const [ibm, ours] of statuses) {
      const { fetchFn } = fake({
        'POST /identity/token': tokenOk(),
        'GET /api/v1/jobs/j1': {
          status: 200,
          body: { state: { status: ibm } },
        },
      });
      expect(
        (await new IbmQuantumClient(config, fetchFn).jobStatus('j1')).status,
      ).toBe(ours);
    }
    const none = fake({
      'POST /identity/token': tokenOk(),
      'GET /api/v1/jobs/j1/results': { status: 204 },
    });
    expect(
      await new IbmQuantumClient(config, none.fetchFn).jobResults('j1'),
    ).toBeNull();
  });

  it('never lets the key, the token or the CRN into an error message', async () => {
    const { fetchFn } = fake({
      'POST /identity/token': tokenOk(),
      'GET /api/v1/backends': {
        status: 403,
        body: {
          errors: [
            { message: `denied for ${KEY} with tok-abcdefghijkl on ${CRN}` },
          ],
        },
      },
    });
    const error = (await new IbmQuantumClient(config, fetchFn)
      .listBackends()
      .catch((e: unknown) => e)) as IbmError;
    expect(error.kind).toBe('http');
    expect(error.status).toBe(403);
    for (const secret of [KEY, 'tok-abcdefghijkl', CRN]) {
      expect(error.message).not.toContain(secret);
    }
  });

  it('treats cancelling a finished job as success but surfaces other errors', async () => {
    const done = fake({
      'POST /identity/token': tokenOk(),
      'POST /api/v1/jobs/j1/cancel': { status: 409 },
    });
    await expect(
      new IbmQuantumClient(config, done.fetchFn).cancel('j1'),
    ).resolves.toBeUndefined();
    const down = fake({
      'POST /identity/token': tokenOk(),
      'POST /api/v1/jobs/j1/cancel': { status: 500 },
    });
    await expect(
      new IbmQuantumClient(config, down.fetchFn).cancel('j1'),
    ).rejects.toThrow(IbmError);
  });

  it('reports a network failure without internals', async () => {
    const fetchFn: FetchLike = () => Promise.reject(new Error(`boom ${KEY}`));
    const error = (await new IbmQuantumClient(config, fetchFn)
      .token()
      .catch((e: unknown) => e)) as IbmError;
    expect(error.kind).toBe('network');
    expect(error.message).not.toContain(KEY);
  });
});

describe('extractSamples', () => {
  it('reads a samples list, hex or binary, wherever it sits in the reply', () => {
    const hex = {
      results: [
        { data: { c: { samples: ['0x1', '0x2', '0x1'], num_bits: 2 } } },
      ],
    };
    expect(extractSamples(hex, 2)).toEqual([1, 2, 1]);
    const bin = { data: [{ data: { c: { samples: ['01', '10'] } } }] };
    expect(extractSamples(bin, 2)).toEqual([1, 2]);
  });
  it('reads a counts map and expands it', () => {
    expect(
      extractSamples({ x: { counts: { '0x3': 2, '0x0': 1 } } }, 2),
    ).toEqual([3, 3, 0]);
    expect(extractSamples({ counts: { '101': 2 } }, 3)).toEqual([5, 5]);
  });
  it('returns null for shapes it does not read, rather than guessing', () => {
    expect(extractSamples(null, 3)).toBeNull();
    expect(extractSamples({}, 3)).toBeNull();
    expect(
      extractSamples(
        { data: { c: { data: 'AAEC', shape: [3, 1], dtype: 'bool' } } },
        3,
      ),
    ).toBeNull();
    expect(extractSamples({ samples: [] }, 3)).toBeNull();
    expect(extractSamples({ samples: ['zz'] }, 3)).toBeNull();
    expect(extractSamples({ samples: [5] }, 3)).toBeNull();
  });
  it('refuses a value too big for the register', () => {
    expect(extractSamples({ samples: ['0xff'] }, 3)).toBeNull();
    expect(extractSamples({ counts: { '0x9': 1 } }, 3)).toBeNull();
  });
});

describe('describeShape', () => {
  it('shows keys and types and never a value', () => {
    const text = describeShape({
      results: [{ data: { c: { samples: ['0xSECRET'], n: 3 } } }],
      t: null,
    });
    expect(text).toContain('samples: array(1)[string]');
    expect(text).toContain('n: number');
    expect(text).not.toContain('SECRET');
  });
});
