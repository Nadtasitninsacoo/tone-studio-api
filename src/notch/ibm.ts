/**
 * A small client for IBM Quantum Platform's Qiskit Runtime REST API: exactly what the notch planner
 * needs (a bearer token, the backend list and one backend's configuration, a Sampler job, its status
 * and its result) and nothing else. Plain `fetch`, injected, so every path is testable without IBM.
 *
 * Three rules that are easy to break:
 * - **The key and the CRN come from the server's environment and never leave it.** No error, log line
 *   or return value carries the API key or a bearer token; messages are built from the HTTP status and
 *   a short field of IBM's reply, and anything resembling a secret is blanked before it is kept.
 * - **The environment is read when a request is made, not at module load**, so a machine with no key
 *   builds and runs (the planner then answers with the classical solver and says why).
 * - **Nothing here decides what a result means.** `extractSamples` only turns IBM's JSON into integers;
 *   the planner re-scores every sample by the one scoring rule.
 *
 * What the documentation did not state, and this code therefore does not assume: where a job's shot
 * count goes (`ShotsStyle`), and the shape of a Sampler result. `scripts/quantum-smoke.ts` finds out
 * against the real service, and `extractSamples` reports the shape it could not read instead of guessing.
 */

export const DEFAULT_BASE_URL = 'https://quantum.cloud.ibm.com/api/v1';
export const DEFAULT_IAM_URL = 'https://iam.cloud.ibm.com/identity/token';
export const DEFAULT_API_VERSION = '2026-04-15';
const REQUEST_TIMEOUT_MS = 20_000;
/** A token is renewed this long before it expires, so a request never carries one that dies in flight. */
const TOKEN_MARGIN_MS = 60_000;

export type ShotsStyle = 'pub' | 'options';

export interface IbmConfig {
  apiKey: string;
  crn: string;
  baseUrl: string;
  iamUrl: string;
  apiVersion: string;
  /** A named backend, or `null` to pick the least busy online one that fits. */
  backend: string | null;
  shotsStyle: ShotsStyle;
}

/** `null` when either credential is missing: the feature is then simply not configured. */
export function readIbmConfig(
  env: Record<string, string | undefined> = process.env,
): IbmConfig | null {
  const apiKey = env.IBM_QUANTUM_API_KEY?.trim() ?? '';
  const crn = env.IBM_QUANTUM_CRN?.trim() ?? '';
  if (apiKey === '' || !/^crn:/.test(crn)) return null;
  const version = env.IBM_QUANTUM_API_VERSION?.trim() ?? '';
  const backend = env.IBM_QUANTUM_BACKEND?.trim() ?? '';
  return {
    apiKey,
    crn,
    baseUrl: DEFAULT_BASE_URL,
    iamUrl: DEFAULT_IAM_URL,
    apiVersion: /^\d{4}-\d{2}-\d{2}$/.test(version)
      ? version
      : DEFAULT_API_VERSION,
    backend: /^[A-Za-z0-9_-]{1,64}$/.test(backend) ? backend : null,
    shotsStyle: env.IBM_QUANTUM_SHOTS_STYLE === 'options' ? 'options' : 'pub',
  };
}

export type IbmErrorKind =
  'auth' | 'http' | 'network' | 'bad-reply' | 'unsupported';

export class IbmError extends Error {
  constructor(
    readonly kind: IbmErrorKind,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'IbmError';
  }
}

export type FetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export interface BackendInfo {
  name: string;
  online: boolean;
  qubits: number;
  queue: number;
}

export interface BackendConfig {
  name: string;
  basisGates: string[];
  couplingMap: number[][];
  qubits: number;
  maxShots: number;
}

export type JobStatus =
  'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export class IbmQuantumClient {
  private cached: { token: string; expiresAt: number } | null = null;

  constructor(
    private readonly config: IbmConfig,
    private readonly fetchFn: FetchLike = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  /** Blank anything that looks like one of our secrets before text is kept in an error. */
  private clean(text: string): string {
    let out = text.slice(0, 300);
    for (const secret of [
      this.config.apiKey,
      this.cached?.token ?? '',
      this.config.crn,
    ]) {
      if (secret.length >= 8) out = out.split(secret).join('[redacted]');
    }
    return out;
  }

  private async send(
    url: string,
    method: string,
    headers: Record<string, string>,
    body?: string,
  ) {
    try {
      return await this.fetchFn(url, {
        method,
        headers,
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (cause) {
      const timedOut = cause instanceof Error && cause.name === 'TimeoutError';
      throw new IbmError(
        'network',
        timedOut ? 'IBM ไม่ตอบภายในเวลาที่กำหนด' : 'เชื่อมต่อ IBM ไม่ได้',
      );
    }
  }

  async token(): Promise<string> {
    if (this.cached && this.now() < this.cached.expiresAt - TOKEN_MARGIN_MS) {
      return this.cached.token;
    }
    const response = await this.send(
      this.config.iamUrl,
      'POST',
      {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      `grant_type=${encodeURIComponent('urn:ibm:params:oauth:grant-type:apikey')}&apikey=${encodeURIComponent(this.config.apiKey)}`,
    );
    if (!response.ok) {
      throw new IbmError(
        'auth',
        `IBM ไม่ยอมรับ API key (HTTP ${response.status}) — ตรวจ IBM_QUANTUM_API_KEY`,
        response.status,
      );
    }
    const body: unknown = parseJson(await response.text());
    if (
      !isRecord(body) ||
      typeof body.access_token !== 'string' ||
      body.access_token === ''
    ) {
      throw new IbmError('bad-reply', 'คำตอบขอโทเคนจาก IBM อ่านไม่ได้');
    }
    const seconds =
      typeof body.expires_in === 'number' && body.expires_in > 0
        ? body.expires_in
        : 3600;
    this.cached = {
      token: body.access_token,
      expiresAt: this.now() + seconds * 1000,
    };
    return this.cached.token;
  }

  private async api(
    path: string,
    method = 'GET',
    body?: unknown,
  ): Promise<{ status: number; json: unknown }> {
    const token = await this.token();
    const response = await this.send(
      `${this.config.baseUrl}${path}`,
      method,
      {
        Authorization: `Bearer ${token}`,
        'Service-CRN': this.config.crn,
        'IBM-API-Version': this.config.apiVersion,
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body === undefined ? undefined : JSON.stringify(body),
    );
    const text = await response.text();
    if (!response.ok) {
      const parsed = parseJson(text);
      let detail = '';
      if (isRecord(parsed)) {
        const first: unknown = Array.isArray(parsed.errors)
          ? (parsed.errors[0] as unknown)
          : null;
        const message = isRecord(first) ? first.message : parsed.message;
        if (typeof message === 'string') detail = ` — ${message}`;
      }
      throw new IbmError(
        'http',
        this.clean(`IBM ตอบ HTTP ${response.status}${detail}`),
        response.status,
      );
    }
    return {
      status: response.status,
      json: text.trim() === '' ? null : parseJson(text),
    };
  }

  async listBackends(): Promise<BackendInfo[]> {
    const { json } = await this.api('/backends');
    const devices = isRecord(json) ? json.devices : null;
    if (!Array.isArray(devices)) {
      throw new IbmError('bad-reply', 'รายการเครื่องจาก IBM อ่านไม่ได้');
    }
    return devices.flatMap((d): BackendInfo[] => {
      if (!isRecord(d) || typeof d.name !== 'string') return [];
      const status = isRecord(d.status) ? d.status.name : d.status;
      return [
        {
          name: d.name,
          online: status === 'online',
          qubits: typeof d.qubits === 'number' ? d.qubits : 0,
          queue: typeof d.queue_length === 'number' ? d.queue_length : 0,
        },
      ];
    });
  }

  async backendConfig(name: string): Promise<BackendConfig> {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) {
      throw new IbmError('unsupported', 'ชื่อเครื่องไม่ถูกต้อง');
    }
    const { json } = await this.api(
      `/backends/${encodeURIComponent(name)}/configuration`,
    );
    if (!isRecord(json)) {
      throw new IbmError('bad-reply', 'ค่าตั้งของเครื่องจาก IBM อ่านไม่ได้');
    }
    const gates = json.basis_gates;
    const map = json.coupling_map;
    const qubits = json.n_qubits;
    if (
      !Array.isArray(gates) ||
      !gates.every((g) => typeof g === 'string') ||
      !Array.isArray(map) ||
      !map.every(
        (e) =>
          Array.isArray(e) &&
          e.length === 2 &&
          e.every((q) => Number.isInteger(q) && (q as number) >= 0),
      ) ||
      typeof qubits !== 'number'
    ) {
      throw new IbmError('bad-reply', 'ค่าตั้งของเครื่องจาก IBM อ่านไม่ได้');
    }
    return {
      name,
      basisGates: gates,
      couplingMap: map as number[][],
      qubits,
      maxShots: typeof json.max_shots === 'number' ? json.max_shots : 0,
    };
  }

  /** Returns IBM's job id. One circuit, no parameters. */
  async submitSampler(
    backend: string,
    qasm: string,
    shots: number,
    style: ShotsStyle = this.config.shotsStyle,
  ): Promise<string> {
    const params =
      style === 'pub'
        ? { pubs: [[qasm, {}, shots]], version: 2 }
        : { pubs: [[qasm]], options: { default_shots: shots }, version: 2 };
    const { json } = await this.api('/jobs', 'POST', {
      program_id: 'sampler',
      backend,
      params,
    });
    if (!isRecord(json) || typeof json.id !== 'string') {
      throw new IbmError('bad-reply', 'IBM ไม่ส่งรหัสงานกลับมา');
    }
    return json.id;
  }

  async jobStatus(
    id: string,
  ): Promise<{ status: JobStatus; reason: string | null }> {
    const { json } = await this.api(`/jobs/${encodeURIComponent(id)}`);
    const state = isRecord(json) && isRecord(json.state) ? json.state : null;
    const raw = String(state?.status ?? (isRecord(json) ? json.status : ''))
      .toLowerCase()
      .trim();
    const status: JobStatus = raw.startsWith('queued')
      ? 'queued'
      : raw.startsWith('running')
        ? 'running'
        : raw.startsWith('completed')
          ? 'completed'
          : raw.startsWith('cancelled')
            ? 'cancelled'
            : raw.startsWith('failed')
              ? 'failed'
              : 'queued';
    const reason =
      typeof state?.reason_code === 'string' ||
      typeof state?.reason === 'string'
        ? this.clean(String(state.reason ?? state.reason_code))
        : null;
    return { status, reason };
  }

  /** `null` while IBM has no final result (HTTP 204). */
  async jobResults(id: string): Promise<unknown> {
    const { status, json } = await this.api(
      `/jobs/${encodeURIComponent(id)}/results`,
    );
    return status === 204 ? null : json;
  }

  async cancel(id: string): Promise<void> {
    try {
      await this.api(`/jobs/${encodeURIComponent(id)}/cancel`, 'POST');
    } catch (cause) {
      // 409 = already finished or cancelled: the goal (it is not running) is met.
      if (cause instanceof IbmError && cause.status === 409) return;
      throw cause;
    }
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** Keys and types only, never values: safe to show somebody who is trying to work out what a reply looked like. */
export function describeShape(value: unknown, depth = 0): string {
  if (Array.isArray(value)) {
    return depth >= 6
      ? `array(${value.length})`
      : `array(${value.length})[${value.length ? describeShape(value[0], depth + 1) : ''}]`;
  }
  if (isRecord(value)) {
    if (depth >= 6) return 'object';
    return `{${Object.keys(value)
      .slice(0, 12)
      .map((k) => `${k}: ${describeShape(value[k], depth + 1)}`)
      .join(', ')}}`;
  }
  return value === null ? 'null' : typeof value;
}

/** `0x1f` is hex, a string of only 0 and 1 as long as the register is binary, anything else is hex without the prefix. */
function readBits(text: string, nBits: number): number | null {
  const t = text.trim();
  let value: number;
  if (/^0x[0-9a-f]+$/i.test(t)) value = parseInt(t.slice(2), 16);
  else if (t.length === nBits && /^[01]+$/.test(t)) value = parseInt(t, 2);
  else if (/^[0-9a-f]+$/i.test(t)) value = parseInt(t, 16);
  else return null;
  return Number.isSafeInteger(value) && value >= 0 && value < 2 ** nBits
    ? value
    : null;
}

/**
 * Integers from a Sampler result, where bit k is classical bit `c[k]`, or `null` when the shape is not one
 * this reads. It looks for the two shapes Qiskit's own JSON uses — a `samples` list, and a `counts` map —
 * anywhere in the reply, and refuses to guess at anything else (a bit-packed tensor, for one).
 */
export function extractSamples(
  result: unknown,
  nBits: number,
): number[] | null {
  const found: number[] = [];
  let ok = false;
  const visit = (node: unknown, depth: number) => {
    if (depth > 8 || ok) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    if (!isRecord(node)) return;
    if (
      Array.isArray(node.samples) &&
      node.samples.length > 0 &&
      node.samples.every((s) => typeof s === 'string')
    ) {
      const parsed = node.samples.map((s) => readBits(s, nBits));
      if (parsed.every((v) => v !== null)) {
        found.push(...parsed);
        ok = true;
        return;
      }
    }
    if (isRecord(node.counts) && Object.keys(node.counts).length > 0) {
      const entries = Object.entries(node.counts);
      const parsed = entries.map(
        ([key, n]) => [readBits(key, nBits), n] as const,
      );
      if (
        parsed.every(
          ([bits, n]) =>
            bits !== null &&
            typeof n === 'number' &&
            Number.isInteger(n) &&
            n >= 0,
        )
      ) {
        for (const [bits, n] of parsed) {
          for (let k = 0; k < (n as number); k++) found.push(bits as number);
        }
        ok = true;
        return;
      }
    }
    for (const value of Object.values(node)) visit(value, depth + 1);
  };
  visit(result, 0);
  return ok && found.length > 0 ? found : null;
}
