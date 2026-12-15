/**
 * Notch planning: given the frequencies a room is howling at, which centres should the feedback
 * suppressor's limited notch slots sit on?
 *
 * The model is deliberately small and honest. A notch at a centre covers every peak within
 * `coverCents` of it, and covering a peak is worth its severity. Pick at most `maxNotches`
 * centres, chosen from the peaks themselves, to cover as much severity as possible — a maximum
 * coverage problem. Nothing here knows how deep a notch should cut: that is the detector's
 * arithmetic in the web app and a second opinion here would drift from it.
 *
 * Everything below is a pure function. `solveNotches` is the answer people use; `buildQubo` is the
 * same problem written as a quadratic binary objective, which is the form a quantum solver takes.
 * Whatever any solver proposes is re-scored here with `scoreChoice`, so a solver can be wrong about
 * its own optimum without ever being believed.
 */

export const MAX_PEAKS = 64;
export const MAX_NOTCHES = 16;
export const MIN_HZ = 20;
export const MAX_HZ = 20000;
export const MIN_COVER_CENTS = 10;
export const MAX_COVER_CENTS = 200;
export const DEFAULT_COVER_CENTS = 50;
export const MAX_SEVERITY_DB = 60;
/** 2^18 subsets is about 5 million operations; past it the answer is greedy and says so. */
export const EXACT_LIMIT = 18;
/** Each notch costs a little, so a plan never spends a slot to cover nothing. */
export const NOTCH_COST = 0.01;

export interface Peak {
  hz: number;
  severityDb: number;
}

export interface NotchProblem {
  /** Sorted by frequency. */
  peaks: Peak[];
  maxNotches: number;
  coverCents: number;
}

export type NotchRead =
  | { ok: true; value: NotchProblem }
  | { ok: false; error: string; message: string };

const bad = (error: string, message: string): NotchRead => ({
  ok: false,
  error,
  message,
});

export function readNotchBody(raw: unknown): NotchRead {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return bad('bad-body', 'อ่านคำขอไม่ได้');
  }
  const body = raw as Record<string, unknown>;

  const list = body.peaks;
  if (!Array.isArray(list) || list.length < 1) {
    return bad('bad-peaks', 'ต้องมีความถี่ที่หอนอย่างน้อย 1 ค่า');
  }
  if (list.length > MAX_PEAKS) {
    return bad('too-many-peaks', `ส่งได้ไม่เกิน ${MAX_PEAKS} ค่า`);
  }
  const peaks: Peak[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return bad('bad-peaks', 'ความถี่ที่หอนต้องเป็นวัตถุ { hz, severityDb }');
    }
    const { hz, severityDb } = item as Record<string, unknown>;
    if (
      typeof hz !== 'number' ||
      !Number.isFinite(hz) ||
      hz < MIN_HZ ||
      hz > MAX_HZ
    ) {
      return bad('bad-hz', `hz ต้องอยู่ระหว่าง ${MIN_HZ}–${MAX_HZ}`);
    }
    if (
      typeof severityDb !== 'number' ||
      !Number.isFinite(severityDb) ||
      severityDb <= 0 ||
      severityDb > MAX_SEVERITY_DB
    ) {
      return bad(
        'bad-severity',
        `severityDb ต้องมากกว่า 0 และไม่เกิน ${MAX_SEVERITY_DB}`,
      );
    }
    peaks.push({ hz, severityDb });
  }

  const maxNotches = body.maxNotches;
  if (
    typeof maxNotches !== 'number' ||
    !Number.isInteger(maxNotches) ||
    maxNotches < 1 ||
    maxNotches > MAX_NOTCHES
  ) {
    return bad('bad-max-notches', `maxNotches ต้องเป็น 1–${MAX_NOTCHES}`);
  }

  let coverCents = DEFAULT_COVER_CENTS;
  if (body.coverCents !== undefined) {
    if (
      typeof body.coverCents !== 'number' ||
      !Number.isFinite(body.coverCents) ||
      body.coverCents < MIN_COVER_CENTS ||
      body.coverCents > MAX_COVER_CENTS
    ) {
      return bad(
        'bad-cover',
        `coverCents ต้องอยู่ระหว่าง ${MIN_COVER_CENTS}–${MAX_COVER_CENTS}`,
      );
    }
    coverCents = body.coverCents;
  }

  peaks.sort((a, b) => a.hz - b.hz);
  return { ok: true, value: { peaks, maxNotches, coverCents } };
}

export const centsBetween = (a: number, b: number) =>
  Math.abs(1200 * Math.log2(b / a));

/** `covers[i]` = indices of the peaks a notch centred on peak `i` would cover (always includes `i`). */
export function coverSets(problem: NotchProblem): number[][] {
  const { peaks, coverCents } = problem;
  return peaks.map((centre) =>
    peaks.flatMap((peak, p) =>
      centsBetween(centre.hz, peak.hz) <= coverCents ? [p] : [],
    ),
  );
}

export interface Score {
  /** Total severity of the peaks covered. */
  coveredDb: number;
  covered: boolean[];
  /** coveredDb minus the per-notch cost: what the solvers maximise. */
  value: number;
  /** Severity-weighted distance from each covered peak to the nearest chosen centre; smaller is better, tie-break only. */
  offsetCost: number;
}

/** The one scoring rule. Anything a solver proposes is judged by this, never by the solver. */
export function scoreChoice(
  problem: NotchProblem,
  chosen: readonly number[],
): Score {
  const sets = coverSets(problem);
  const covered = problem.peaks.map(() => false);
  for (const c of chosen) for (const p of sets[c]) covered[p] = true;
  let coveredDb = 0;
  let offsetCost = 0;
  problem.peaks.forEach((peak, p) => {
    if (!covered[p]) return;
    coveredDb += peak.severityDb;
    let nearest = Infinity;
    for (const c of chosen) {
      if (sets[c].includes(p)) {
        nearest = Math.min(nearest, centsBetween(problem.peaks[c].hz, peak.hz));
      }
    }
    offsetCost += peak.severityDb * nearest;
  });
  return {
    coveredDb,
    covered,
    value: coveredDb - NOTCH_COST * chosen.length,
    offsetCost,
  };
}

const better = (a: Score, b: Score | null) =>
  b === null ||
  a.value > b.value + 1e-9 ||
  (Math.abs(a.value - b.value) <= 1e-9 && a.offsetCost < b.offsetCost - 1e-9);

export interface NotchPlan {
  method: 'exact' | 'greedy' | 'quantum';
  notches: { hz: number; covers: number[] }[];
  coveredDb: number;
  totalDb: number;
  /** Indices (into the sorted peaks) the plan leaves uncovered. */
  uncovered: number[];
}

export function planFrom(
  problem: NotchProblem,
  chosen: readonly number[],
  method: NotchPlan['method'],
): NotchPlan {
  const sets = coverSets(problem);
  const score = scoreChoice(problem, chosen);
  const sorted = [...chosen].sort((a, b) => a - b);
  return {
    method,
    notches: sorted.map((c) => ({
      hz: problem.peaks[c].hz,
      covers: sets[c],
    })),
    coveredDb: score.coveredDb,
    totalDb: problem.peaks.reduce((sum, p) => sum + p.severityDb, 0),
    uncovered: score.covered.flatMap((ok, p) => (ok ? [] : [p])),
  };
}

function popcount(n: number): number {
  let count = 0;
  for (let x = n; x !== 0; x &= x - 1) count++;
  return count;
}

/** Every subset of at most `maxNotches` centres. Optimal, and bounded by `EXACT_LIMIT`. */
export function solveExact(problem: NotchProblem): number[] {
  const n = problem.peaks.length;
  if (n > EXACT_LIMIT) throw new Error('too many peaks for the exact solver');
  let best: number[] = [];
  let bestScore: Score | null = null;
  for (let mask = 0; mask < 1 << n; mask++) {
    if (popcount(mask) > problem.maxNotches) continue;
    const chosen: number[] = [];
    for (let i = 0; i < n; i++) if (mask & (1 << i)) chosen.push(i);
    const score = scoreChoice(problem, chosen);
    if (better(score, bestScore)) {
      best = chosen;
      bestScore = score;
    }
  }
  return best;
}

/** Repeatedly take the centre that adds the most. Within (1 − 1/e) of optimal for this problem shape. */
export function solveGreedy(problem: NotchProblem): number[] {
  const chosen: number[] = [];
  const n = problem.peaks.length;
  while (chosen.length < problem.maxNotches) {
    const current = scoreChoice(problem, chosen);
    let bestIndex = -1;
    let bestScore: Score | null = null;
    for (let i = 0; i < n; i++) {
      if (chosen.includes(i)) continue;
      const score = scoreChoice(problem, [...chosen, i]);
      if (score.value <= current.value + 1e-9) continue;
      if (better(score, bestScore)) {
        bestIndex = i;
        bestScore = score;
      }
    }
    if (bestIndex < 0) break;
    chosen.push(bestIndex);
  }
  return chosen;
}

export function solveNotches(problem: NotchProblem): NotchPlan {
  if (problem.peaks.length <= EXACT_LIMIT) {
    return planFrom(problem, solveExact(problem), 'exact');
  }
  return planFrom(problem, solveGreedy(problem), 'greedy');
}

/**
 * The same problem as a quadratic binary objective to MAXIMISE:
 *   f(x) = Σ w_i·x_i − Σ_{i<j} o_ij·x_i·x_j,   w_i = severity centre i covers, o_ij = severity both cover.
 * This is inclusion–exclusion cut off at pairs, so it equals the true coverage whenever no peak is
 * covered by three or more chosen centres, and over-penalises when one is. It carries no limit on how
 * many centres are chosen: a caller must project the answer with `projectToLimit`.
 */
export interface Qubo {
  n: number;
  linear: number[];
  quadratic: { i: number; j: number; value: number }[];
}

export function buildQubo(problem: NotchProblem): Qubo {
  const sets = coverSets(problem);
  const n = problem.peaks.length;
  const sev = problem.peaks.map((p) => p.severityDb);
  const linear = sets.map(
    (set) => set.reduce((sum, p) => sum + sev[p], 0) - NOTCH_COST,
  );
  const quadratic: Qubo['quadratic'] = [];
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const shared = sets[i].filter((p) => sets[j].includes(p));
      if (shared.length === 0) continue;
      quadratic.push({
        i,
        j,
        value: shared.reduce((sum, p) => sum + sev[p], 0),
      });
    }
  }
  return { n, linear, quadratic };
}

export function quboValue(qubo: Qubo, x: readonly boolean[]): number {
  let value = 0;
  for (let i = 0; i < qubo.n; i++) if (x[i]) value += qubo.linear[i];
  for (const { i, j, value: v } of qubo.quadratic) if (x[i] && x[j]) value -= v;
  return value;
}

/** A solver may return more centres than there are slots. Drop the least useful until it fits. */
export function projectToLimit(
  problem: NotchProblem,
  chosen: readonly number[],
): number[] {
  const kept = [...new Set(chosen)];
  while (kept.length > problem.maxNotches) {
    let drop = 0;
    let dropValue = -Infinity;
    kept.forEach((c, k) => {
      const without = kept.filter((_, m) => m !== k);
      const value = scoreChoice(problem, without).value;
      if (value > dropValue) {
        dropValue = value;
        drop = k;
      }
    });
    kept.splice(drop, 1);
  }
  return kept.sort((a, b) => a - b);
}
