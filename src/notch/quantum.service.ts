import { Injectable } from '@nestjs/common';
import { apiError } from '../auth/auth.errors';
import type { AuthUser } from '../auth/auth.service';
import {
  IbmError,
  IbmQuantumClient,
  describeShape,
  extractSamples,
  readIbmConfig,
  type IbmConfig,
} from './ibm';
import {
  MAX_QUBITS,
  buildQasm3,
  findPath,
  isPathStructured,
  normalise,
  optimizeAngles,
  simulate,
  toIsing,
} from './qaoa';
import {
  type NotchPlan,
  type NotchProblem,
  buildQubo,
  planFrom,
  projectToLimit,
  readNotchBody,
  scoreChoice,
  solveNotches,
} from './notch';

export const DEFAULT_SHOTS = 500;
/** An open-plan queue can be long; a record that outlives this is forgotten rather than polled forever. */
export const JOB_TTL_MS = 2 * 60 * 60 * 1000;
/** Gates the circuit uses. A backend without all of them (an Eagle with `ecr`, say) is not used. */
const NEEDED_GATES = ['cz', 'rz', 'sx', 'rx'] as const;
const CANDIDATE_BACKENDS = 3;

interface JobRecord {
  owner: string;
  jobId: string;
  problem: NotchProblem;
  backend: string;
  physical: number[];
  shots: number;
  classical: NotchPlan;
  createdAt: number;
}

export type QuantumPoll =
  | { status: 'queued' | 'running' }
  | { status: 'failed' | 'cancelled'; reason: string | null; shape?: string }
  | {
      status: 'completed';
      /** What the hardware's samples were worth, judged by the one scoring rule. */
      quantum: NotchPlan;
      /** The ordinary solver on the same problem, for comparison. */
      classical: NotchPlan;
      samples: number;
      /** Share of samples that, after fitting the slot limit, scored exactly as well as the best one. */
      bestShare: number;
      /** True when the hardware found a plan at least as good as the ordinary solver's. */
      matchesClassical: boolean;
      backend: string;
    };

/**
 * Runs the notch problem on IBM Quantum as an optional extra beside the ordinary solver.
 *
 * Jobs are kept in memory, per owner, because the work outlives a request (a queue can take minutes):
 * `start` returns IBM's job id and `poll` collects the answer. A restart forgets them, which a client
 * sees as a 404 and answers by starting again. One active job per account, so nobody can spend the free
 * plan's few minutes by pressing a button.
 */
@Injectable()
export class QuantumNotchService {
  private readonly jobs = new Map<string, JobRecord>();

  /** Replaceable in tests; production talks to IBM. */
  clientFactory: (config: IbmConfig) => IbmQuantumClient = (config) =>
    new IbmQuantumClient(config);
  now: () => number = Date.now;

  status() {
    return { configured: readIbmConfig() !== null, maxQubits: MAX_QUBITS };
  }

  private sweep() {
    for (const [key, job] of this.jobs) {
      if (this.now() - job.createdAt > JOB_TTL_MS) this.jobs.delete(key);
    }
  }

  private find(user: AuthUser, jobId: string): JobRecord {
    this.sweep();
    const job = this.jobs.get(`${user.id}:${jobId}`);
    // A miss and somebody else's are the same answer.
    if (!job)
      throw apiError(
        404,
        'not-found',
        'ไม่พบงานนี้ (อาจหมดอายุหรือเซิร์ฟเวอร์เพิ่งรีสตาร์ต)',
      );
    return job;
  }

  async start(user: AuthUser, body: unknown) {
    const config = readIbmConfig();
    if (config === null) {
      throw apiError(
        501,
        'quantum-not-configured',
        'ยังไม่ได้ตั้ง IBM_QUANTUM_API_KEY และ IBM_QUANTUM_CRN ใน .env ของ backend — ใช้ตัวแก้ปกติแทน',
      );
    }
    const read = readNotchBody(body);
    if (!read.ok) throw apiError(400, read.error, read.message);
    const problem = read.value;
    if (problem.peaks.length > MAX_QUBITS) {
      throw apiError(
        400,
        'too-many-for-quantum',
        `ส่งไป IBM ได้ไม่เกิน ${MAX_QUBITS} จุด (ตอนนี้ ${problem.peaks.length}) — ใช้ตัวแก้ปกติแทน`,
      );
    }
    const ising = toIsing(buildQubo(problem));
    if (!isPathStructured(ising)) {
      throw apiError(
        422,
        'not-path-structured',
        'มีจุดที่อยู่ชิดกันตั้งแต่ 3 จุดขึ้นไปในช่วงเดียว — วงจรที่เขียนไว้รองรับเฉพาะกรณีที่ทับกันทีละคู่ — ใช้ตัวแก้ปกติแทน',
      );
    }
    this.sweep();
    for (const job of this.jobs.values()) {
      if (job.owner === user.id) {
        throw apiError(
          409,
          'job-running',
          'มีงานบน IBM ของคุณกำลังทำอยู่ — รอให้เสร็จหรือยกเลิกก่อน',
        );
      }
    }

    const client = this.clientFactory(config);
    try {
      const target = await this.chooseBackend(
        client,
        config,
        problem.peaks.length,
      );
      const scaled = normalise(ising);
      const angles = optimizeAngles(scaled);
      const qasm = buildQasm3(
        scaled,
        target.physical,
        angles.gamma,
        angles.beta,
      );
      const shots =
        target.maxShots > 0
          ? Math.min(DEFAULT_SHOTS, target.maxShots)
          : DEFAULT_SHOTS;
      const jobId = await client.submitSampler(target.backend, qasm, shots);
      this.jobs.set(`${user.id}:${jobId}`, {
        owner: user.id,
        jobId,
        problem,
        backend: target.backend,
        physical: target.physical,
        shots,
        classical: solveNotches(problem),
        createdAt: this.now(),
      });
      return {
        jobId,
        backend: target.backend,
        physical: target.physical,
        shots,
        angles: { gamma: angles.gamma, beta: angles.beta },
        simulatedExpected: simulate(scaled, angles.gamma, angles.beta).expected,
      };
    } catch (cause) {
      throw this.asApiError(cause);
    }
  }

  private async chooseBackend(
    client: IbmQuantumClient,
    config: IbmConfig,
    n: number,
  ): Promise<{ backend: string; physical: number[]; maxShots: number }> {
    let names: string[];
    if (config.backend !== null) names = [config.backend];
    else {
      const list = await client.listBackends();
      names = list
        .filter((b) => b.online && b.qubits >= n)
        .sort((a, b) => a.queue - b.queue)
        .slice(0, CANDIDATE_BACKENDS)
        .map((b) => b.name);
    }
    if (names.length === 0) {
      throw apiError(
        502,
        'no-backend',
        'ไม่มีเครื่องควอนตัมที่ออนไลน์และใช้ได้ตอนนี้ — ใช้ตัวแก้ปกติแทน',
      );
    }
    for (const name of names) {
      const backend = await client.backendConfig(name);
      if (!NEEDED_GATES.every((g) => backend.basisGates.includes(g))) continue;
      const physical = findPath(backend.couplingMap, n);
      if (physical !== null)
        return { backend: name, physical, maxShots: backend.maxShots };
    }
    throw apiError(
      502,
      'no-backend',
      `ไม่มีเครื่องที่รองรับชุดคำสั่ง ${NEEDED_GATES.join(', ')} และมีสายต่อกัน ${n} ตัว — ใช้ตัวแก้ปกติแทน`,
    );
  }

  async poll(user: AuthUser, jobId: string): Promise<QuantumPoll> {
    const job = this.find(user, jobId);
    const config = readIbmConfig();
    if (config === null)
      throw apiError(501, 'quantum-not-configured', 'ยังไม่ได้ตั้งค่า IBM');
    const client = this.clientFactory(config);
    try {
      const { status, reason } = await client.jobStatus(job.jobId);
      if (status === 'queued' || status === 'running') return { status };
      this.jobs.delete(`${user.id}:${jobId}`);
      if (status === 'failed' || status === 'cancelled')
        return { status, reason };

      const results = await client.jobResults(job.jobId);
      const samples =
        results === null
          ? null
          : extractSamples(results, job.problem.peaks.length);
      if (samples === null) {
        return {
          status: 'failed',
          reason: 'อ่านผลจาก IBM ไม่ออก — รูปแบบผลที่ยังไม่รองรับ',
          shape: describeShape(results),
        };
      }
      return this.judge(job, samples);
    } catch (cause) {
      throw this.asApiError(cause);
    }
  }

  /** Every sample is turned into a choice, fitted to the slot limit and scored by the one rule. Nothing the hardware says is trusted. */
  judge(job: JobRecord, samples: number[]): QuantumPoll {
    const { problem } = job;
    const choices = new Map<
      number,
      { chosen: number[]; value: number; offset: number; count: number }
    >();
    for (const s of samples) {
      const existing = choices.get(s);
      if (existing) {
        existing.count++;
        continue;
      }
      const raw = problem.peaks.flatMap((_, k) =>
        ((s >> k) & 1) === 1 ? [k] : [],
      );
      const chosen = projectToLimit(problem, raw);
      const score = scoreChoice(problem, chosen);
      choices.set(s, {
        chosen,
        value: score.value,
        offset: score.offsetCost,
        count: 1,
      });
    }
    let best: { chosen: number[]; value: number; offset: number } | null = null;
    for (const c of choices.values()) {
      if (
        best === null ||
        c.value > best.value + 1e-9 ||
        (Math.abs(c.value - best.value) <= 1e-9 &&
          c.offset < best.offset - 1e-9)
      ) {
        best = c;
      }
    }
    const chosen = best?.chosen ?? [];
    const quantum = planFrom(problem, chosen, 'quantum');
    let atBest = 0;
    for (const c of choices.values()) {
      if (best !== null && Math.abs(c.value - best.value) <= 1e-9)
        atBest += c.count;
    }
    return {
      status: 'completed',
      quantum,
      classical: job.classical,
      samples: samples.length,
      bestShare: samples.length > 0 ? atBest / samples.length : 0,
      matchesClassical: quantum.coveredDb >= job.classical.coveredDb - 1e-9,
      backend: job.backend,
    };
  }

  async cancel(user: AuthUser, jobId: string): Promise<void> {
    const job = this.find(user, jobId);
    const config = readIbmConfig();
    this.jobs.delete(`${user.id}:${jobId}`);
    if (config === null) return;
    try {
      await this.clientFactory(config).cancel(job.jobId);
    } catch (cause) {
      throw this.asApiError(cause);
    }
  }

  private asApiError(cause: unknown) {
    if (cause instanceof IbmError) {
      const status = cause.kind === 'network' ? 504 : 502;
      return apiError(
        status,
        `ibm-${cause.kind}`,
        `${cause.message} — ใช้ตัวแก้ปกติแทนได้`,
      );
    }
    if (cause instanceof Error && 'getStatus' in cause) return cause;
    return apiError(
      500,
      'quantum-failed',
      'งานควอนตัมล้มเหลว — ใช้ตัวแก้ปกติแทน',
    );
  }
}
