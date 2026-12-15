/**
 * The notch problem as a quantum circuit: Ising form, a small exact simulator to choose the circuit's
 * two angles, and the circuit itself written in gates a Heron-class IBM backend runs natively.
 *
 * Why a simulator: QAOA at depth one has two angles, and the standard way to pick them is to simulate
 * the circuit on a classical machine (cheap for a dozen qubits) and send only the winning angles to the
 * hardware. The hardware's job is then to *sample*; whatever it returns is re-scored by `scoreChoice`
 * like any other proposal, so a noisy or wrongly-decoded sample can lower quality but never be believed.
 *
 * The circuit uses only `rz`, `sx`, `rx` and `cz`, all in `stdgates.inc` and in a Heron basis, and only
 * between qubits that are neighbours on the chip. That is why the problem must be path-structured (see
 * `isPathStructured`): consecutive peaks are the only ones that interact, so a line of coupled physical
 * qubits carries it with no routing.
 */
import type { Qubo } from './notch';

/** H = Σ linear_i·Z_i + Σ edge.value·Z_i·Z_j, to be MINIMISED. `constant − H(z)` is the QUBO value. */
export interface Ising {
  n: number;
  linear: number[];
  edges: { i: number; j: number; value: number }[];
  constant: number;
}

/** Past this the simulator and the noise both stop being reasonable. */
export const MAX_QUBITS = 10;

/**
 * Maximise f(x) = Σ w_i·x_i − Σ o_ij·x_i·x_j with x = (1 − z)/2:
 *   f = C − H,  H = Σ (w_i/2 − Σ_j o_ij/4)·z_i + Σ (o_ij/4)·z_i·z_j,  C = Σ w_i/2 − Σ o_ij/4.
 */
export function toIsing(qubo: Qubo): Ising {
  const linear = qubo.linear.map((w) => w / 2);
  let constant = qubo.linear.reduce((sum, w) => sum + w / 2, 0);
  const edges: Ising['edges'] = [];
  for (const { i, j, value } of qubo.quadratic) {
    linear[i] -= value / 4;
    linear[j] -= value / 4;
    constant -= value / 4;
    edges.push({ i, j, value: value / 4 });
  }
  return { n: qubo.n, linear, edges, constant };
}

/** Bit k of `s` is qubit k; a set bit is z = −1, which is x = 1 (a notch chosen). */
export function isingEnergy(ising: Ising, s: number): number {
  const z = (k: number) => ((s >> k) & 1 ? -1 : 1);
  let energy = 0;
  for (let k = 0; k < ising.n; k++) energy += ising.linear[k] * z(k);
  for (const { i, j, value } of ising.edges) energy += value * z(i) * z(j);
  return energy;
}

/** True when every interaction is between neighbouring qubits, i.e. the problem fits a line of coupled qubits. */
export function isPathStructured(ising: Ising): boolean {
  return ising.edges.every(({ i, j }) => Math.abs(i - j) === 1);
}

/** The same problem with every coefficient divided by the largest, so the angle search range does not depend on the severities. */
export function normalise(ising: Ising): Ising {
  const scale = Math.max(
    1e-12,
    ...ising.linear.map(Math.abs),
    ...ising.edges.map((e) => Math.abs(e.value)),
  );
  return {
    n: ising.n,
    linear: ising.linear.map((c) => c / scale),
    edges: ising.edges.map((e) => ({ ...e, value: e.value / scale })),
    constant: ising.constant / scale,
  };
}

export interface Distribution {
  /** probs[s] = probability of measuring basis state s (bit k = qubit k). */
  probs: Float64Array;
  expected: number;
}

/** Exact depth-one QAOA: |+…+⟩, phase e^{−iγH}, then Rx(2β) on every qubit. */
export function simulate(
  ising: Ising,
  gamma: number,
  beta: number,
): Distribution {
  const n = ising.n;
  const size = 1 << n;
  const energy = new Float64Array(size);
  for (let s = 0; s < size; s++) energy[s] = isingEnergy(ising, s);

  const re = new Float64Array(size).fill(1 / Math.sqrt(size));
  const im = new Float64Array(size);
  for (let s = 0; s < size; s++) {
    const phase = -gamma * energy[s];
    const c = Math.cos(phase);
    const d = Math.sin(phase);
    const r = re[s];
    re[s] = r * c;
    im[s] = r * d;
  }
  const cb = Math.cos(beta);
  const sb = Math.sin(beta);
  for (let k = 0; k < n; k++) {
    const bit = 1 << k;
    for (let s = 0; s < size; s++) {
      if (s & bit) continue;
      const t = s | bit;
      // [a0', a1'] = [[cos, -i sin], [-i sin, cos]] · [a0, a1]
      const r0 = re[s];
      const i0 = im[s];
      const r1 = re[t];
      const i1 = im[t];
      re[s] = cb * r0 + sb * i1;
      im[s] = cb * i0 - sb * r1;
      re[t] = cb * r1 + sb * i0;
      im[t] = cb * i1 - sb * r0;
    }
  }
  const probs = new Float64Array(size);
  let expected = 0;
  for (let s = 0; s < size; s++) {
    probs[s] = re[s] * re[s] + im[s] * im[s];
    expected += probs[s] * energy[s];
  }
  return { probs, expected };
}

export interface Angles {
  gamma: number;
  beta: number;
  expected: number;
}

/** A coarse grid, then a shrinking local search. `ising` should be `normalise`d. */
export function optimizeAngles(ising: Ising): Angles {
  let best: Angles = { gamma: 0, beta: 0, expected: Infinity };
  const consider = (gamma: number, beta: number) => {
    const { expected } = simulate(ising, gamma, beta);
    if (expected < best.expected - 1e-12) best = { gamma, beta, expected };
  };
  for (let a = 1; a <= 32; a++) {
    for (let b = 1; b <= 16; b++) {
      consider((a * Math.PI) / 32, (b * Math.PI) / 32);
    }
  }
  let step = Math.PI / 64;
  for (let round = 0; round < 24; round++) {
    const { gamma, beta } = best;
    for (const [dg, db] of [
      [step, 0],
      [-step, 0],
      [0, step],
      [0, -step],
      [step, step],
      [-step, -step],
      [step, -step],
      [-step, step],
    ]) {
      consider(gamma + dg, beta + db);
    }
    if (best.gamma === gamma && best.beta === beta) step /= 2;
  }
  return best;
}

const angle = (x: number) => {
  if (!Number.isFinite(x)) throw new Error('angle is not finite');
  return x.toFixed(10);
};

/**
 * The circuit as OpenQASM 3 on PHYSICAL qubits (`$k`), logical qubit i living on `physical[i]`.
 * Hadamard is `rz(π/2)·sx·rz(π/2)`; `Rzz(θ)` is `H_b · CZ · Rx_b(θ) · CZ · H_b`. Measurement i goes to bit i.
 */
export function buildQasm3(
  ising: Ising,
  physical: readonly number[],
  gamma: number,
  beta: number,
): string {
  if (physical.length !== ising.n) {
    throw new Error('one physical qubit per logical qubit');
  }
  const h = (q: number) => `rz(pi/2) $${q}; sx $${q}; rz(pi/2) $${q};`;
  const lines = [
    'OPENQASM 3.0;',
    'include "stdgates.inc";',
    `bit[${ising.n}] c;`,
  ];
  for (let i = 0; i < ising.n; i++) lines.push(h(physical[i]));
  for (const { i, j, value } of ising.edges) {
    const a = physical[i];
    const b = physical[j];
    lines.push(
      `${h(b)} cz $${a}, $${b}; rx(${angle(2 * gamma * value)}) $${b}; cz $${a}, $${b}; ${h(b)}`,
    );
  }
  for (let i = 0; i < ising.n; i++) {
    lines.push(`rz(${angle(2 * gamma * ising.linear[i])}) $${physical[i]};`);
  }
  for (let i = 0; i < ising.n; i++) {
    lines.push(`rx(${angle(2 * beta)}) $${physical[i]};`);
  }
  for (let i = 0; i < ising.n; i++) {
    lines.push(`c[${i}] = measure $${physical[i]};`);
  }
  return lines.join('\n');
}

/** A chain of `n` qubits, each coupled to the next, or `null`. Depth-first with a step cap, so it always returns. */
export function findPath(
  couplingMap: readonly (readonly number[])[],
  n: number,
): number[] | null {
  const neighbours = new Map<number, Set<number>>();
  const link = (a: number, b: number) => {
    if (!neighbours.has(a)) neighbours.set(a, new Set());
    neighbours.get(a)!.add(b);
  };
  for (const edge of couplingMap) {
    if (edge.length !== 2 || edge[0] === edge[1]) continue;
    link(edge[0], edge[1]);
    link(edge[1], edge[0]);
  }
  if (n === 1) {
    const first = [...neighbours.keys()].sort((a, b) => a - b)[0];
    return first === undefined ? null : [first];
  }
  const starts = [...neighbours.keys()].sort(
    (a, b) => neighbours.get(a)!.size - neighbours.get(b)!.size || a - b,
  );
  let steps = 0;
  const path: number[] = [];
  const used = new Set<number>();
  const walk = (node: number): boolean => {
    if (++steps > 200_000) return false;
    path.push(node);
    used.add(node);
    if (path.length === n) return true;
    for (const next of [...neighbours.get(node)!].sort((a, b) => a - b)) {
      if (!used.has(next) && walk(next)) return true;
    }
    path.pop();
    used.delete(node);
    return false;
  };
  for (const start of starts) {
    if (walk(start)) return [...path];
    if (steps > 200_000) break;
  }
  return null;
}
