import { buildQubo, quboValue, type NotchProblem } from './notch';
import {
  buildQasm3,
  findPath,
  isPathStructured,
  isingEnergy,
  normalise,
  optimizeAngles,
  simulate,
  toIsing,
} from './qaoa';

const problem = (
  peaks: [number, number][],
  maxNotches = 3,
  coverCents = 50,
): NotchProblem => ({
  peaks: peaks
    .map(([hz, severityDb]) => ({ hz, severityDb }))
    .sort((a, b) => a.hz - b.hz),
  maxNotches,
  coverCents,
});

// Neighbour pairs overlap (17 and 20 cents apart); the others are an octave apart.
const spread = problem([
  [1000, 10],
  [1010, 8],
  [2000, 6],
  [2012, 4],
  [4000, 5],
]);

describe('toIsing', () => {
  it('equals the QUBO value up to the constant, for every bit pattern', () => {
    const q = buildQubo(spread);
    const ising = toIsing(q);
    for (let s = 0; s < 1 << q.n; s++) {
      const x = Array.from({ length: q.n }, (_, k) => ((s >> k) & 1) === 1);
      expect(ising.constant - isingEnergy(ising, s)).toBeCloseTo(
        quboValue(q, x),
        9,
      );
    }
  });

  it('is path-structured when only neighbours overlap, and not when a cluster of three does', () => {
    expect(isPathStructured(toIsing(buildQubo(spread)))).toBe(true);
    const cluster = problem([
      [1000, 5],
      [1010, 5],
      [1020, 5],
    ]);
    const ising = toIsing(buildQubo(cluster)); // 0-1, 1-2 and 0-2 all overlap
    expect(isPathStructured(ising)).toBe(false);
    expect(ising.edges.some((e) => Math.abs(e.i - e.j) === 2)).toBe(true);
  });
});

describe('normalise', () => {
  it('scales every coefficient by one positive number, so the best state is unchanged', () => {
    const ising = toIsing(buildQubo(spread));
    const scaled = normalise(ising);
    const argmin = (m: typeof ising) =>
      [...Array(1 << m.n).keys()].reduce((best, s) =>
        isingEnergy(m, s) < isingEnergy(m, best) ? s : best,
      );
    expect(argmin(scaled)).toBe(argmin(ising));
    const biggest = Math.max(
      ...scaled.linear.map(Math.abs),
      ...scaled.edges.map((e) => Math.abs(e.value)),
    );
    expect(biggest).toBeCloseTo(1, 12);
  });
});

describe('simulate and optimizeAngles', () => {
  const ising = normalise(toIsing(buildQubo(spread)));

  it('is a probability distribution, uniform at zero angles', () => {
    const { probs } = simulate(ising, 0.7, 0.3);
    expect(probs.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 9);
    const flat = simulate(ising, 0, 0);
    for (const p of flat.probs) expect(p).toBeCloseTo(1 / 32, 12);
  });

  it('finds angles that beat the uniform guess and put weight on good states', () => {
    const uniformMean =
      [...Array(1 << ising.n).keys()].reduce(
        (sum, s) => sum + isingEnergy(ising, s),
        0,
      ) /
      (1 << ising.n);
    const best = optimizeAngles(ising);
    expect(best.expected).toBeLessThan(uniformMean - 0.05);
    const dist = simulate(ising, best.gamma, best.beta);
    expect(dist.expected).toBeCloseTo(best.expected, 9);
  });
});

/** A just-big-enough interpreter for the gates the circuit uses, to prove the QASM means what the simulator does. */
function runQasm(qasm: string, physical: number[]): Float64Array {
  const n = physical.length;
  const local = new Map(physical.map((q, i) => [q, i]));
  const size = 1 << n;
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  re[0] = 1;
  type M = [[number, number], [number, number]][][]; // [row][col] = [re, im]
  const apply1 = (q: number, m: M[number]) => {
    const bit = 1 << local.get(q)!;
    for (let s = 0; s < size; s++) {
      if (s & bit) continue;
      const t = s | bit;
      const a = [re[s], im[s]];
      const b = [re[t], im[t]];
      const mul = (c: number[], x: number[]) => [
        c[0] * x[0] - c[1] * x[1],
        c[0] * x[1] + c[1] * x[0],
      ];
      const [m00, m01] = [m[0][0], m[0][1]];
      const [m10, m11] = [m[1][0], m[1][1]];
      const n0 = mul(m00, a).map((v, i) => v + mul(m01, b)[i]);
      const n1 = mul(m10, a).map((v, i) => v + mul(m11, b)[i]);
      [re[s], im[s]] = n0;
      [re[t], im[t]] = n1;
    }
  };
  const num = (t: string) =>
    t.includes('pi') ? Math.PI / Number(t.split('/')[1]) : Number(t);
  for (const raw of qasm.split(/[;\n]/)) {
    const line = raw.trim();
    let m: RegExpMatchArray | null;
    if ((m = line.match(/^rz\((.+)\) \$(\d+)$/))) {
      const t = num(m[1]);
      apply1(Number(m[2]), [
        [
          [Math.cos(t / 2), -Math.sin(t / 2)],
          [0, 0],
        ],
        [
          [0, 0],
          [Math.cos(t / 2), Math.sin(t / 2)],
        ],
      ] as never);
    } else if ((m = line.match(/^rx\((.+)\) \$(\d+)$/))) {
      const t = num(m[1]);
      apply1(Number(m[2]), [
        [
          [Math.cos(t / 2), 0],
          [0, -Math.sin(t / 2)],
        ],
        [
          [0, -Math.sin(t / 2)],
          [Math.cos(t / 2), 0],
        ],
      ] as never);
    } else if ((m = line.match(/^sx \$(\d+)$/))) {
      apply1(Number(m[1]), [
        [
          [0.5, 0.5],
          [0.5, -0.5],
        ],
        [
          [0.5, -0.5],
          [0.5, 0.5],
        ],
      ] as never);
    } else if ((m = line.match(/^cz \$(\d+), \$(\d+)$/))) {
      const mask =
        (1 << local.get(Number(m[1]))!) | (1 << local.get(Number(m[2]))!);
      for (let s = 0; s < size; s++) {
        if ((s & mask) === mask) {
          re[s] = -re[s];
          im[s] = -im[s];
        }
      }
    } else if (
      line === '' ||
      line.startsWith('OPENQASM') ||
      line.startsWith('include') ||
      line.startsWith('bit[') ||
      line.startsWith('c[')
    ) {
      continue;
    } else {
      throw new Error(`gate the interpreter does not know: ${line}`);
    }
  }
  const probs = new Float64Array(size);
  for (let s = 0; s < size; s++) probs[s] = re[s] * re[s] + im[s] * im[s];
  return probs;
}

describe('buildQasm3', () => {
  const ising = normalise(toIsing(buildQubo(spread)));
  const physical = [7, 8, 9, 10, 11];

  it('uses only gates in stdgates.inc that a Heron backend runs natively', () => {
    const qasm = buildQasm3(ising, physical, 0.9, 0.4);
    const gates = new Set(
      qasm
        .split(/[;\n]/)
        .map((l) => l.trim().match(/^([a-z]+)/)?.[1])
        .filter((g): g is string => !!g),
    );
    for (const g of gates)
      expect([
        'OPENQASM',
        'include',
        'bit',
        'rz',
        'sx',
        'rx',
        'cz',
        'c',
      ]).toContain(g.startsWith('OPENQASM') ? 'OPENQASM' : g);
    expect(qasm).toContain('bit[5] c;');
    expect(qasm.match(/measure/g)).toHaveLength(5);
  });

  it('is the same circuit as the simulator (probabilities agree for several angle pairs)', () => {
    for (const [g, b] of [
      [0.9, 0.4],
      [2.1, 0.2],
      [0.3, 1.1],
    ]) {
      const expected = simulate(ising, g, b).probs;
      const got = runQasm(buildQasm3(ising, physical, g, b), physical);
      for (let s = 0; s < expected.length; s++) {
        expect(got[s]).toBeCloseTo(expected[s], 7);
      }
    }
  });

  it('puts logical qubit i on physical[i], and nothing on any other qubit', () => {
    const qasm = buildQasm3(ising, physical, 0.5, 0.5);
    const used = new Set(
      [...qasm.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])),
    );
    expect([...used].sort((a, b) => a - b)).toEqual(physical);
    expect(qasm).toContain('c[0] = measure $7;');
    expect(qasm).toContain('c[4] = measure $11;');
  });

  it('refuses a wrong number of physical qubits and a non-finite angle', () => {
    expect(() => buildQasm3(ising, [1, 2], 0.5, 0.5)).toThrow();
    expect(() => buildQasm3(ising, physical, NaN, 0.5)).toThrow();
  });
});

describe('findPath', () => {
  // A small heavy-hex-like patch: a row 0-1-2-3-4 with a spur 2-5-6.
  const map = [
    [0, 1],
    [1, 0],
    [1, 2],
    [2, 3],
    [3, 4],
    [2, 5],
    [5, 6],
  ];
  it('returns a chain where every consecutive pair is coupled', () => {
    for (let n = 1; n <= 5; n++) {
      const path = findPath(map, n);
      expect(path).not.toBeNull();
      expect(new Set(path).size).toBe(n);
      for (let k = 0; k + 1 < n; k++) {
        const ok = map.some(
          ([a, b]) =>
            (a === path![k] && b === path![k + 1]) ||
            (b === path![k] && a === path![k + 1]),
        );
        expect(ok).toBe(true);
      }
    }
  });
  it('returns null when no chain that long exists, and for nothing', () => {
    expect(findPath(map, 8)).toBeNull();
    expect(findPath([], 3)).toBeNull();
    expect(findPath([[1, 1]], 2)).toBeNull();
  });
  it('terminates on a large dense graph instead of searching forever', () => {
    const dense: number[][] = [];
    for (let a = 0; a < 40; a++)
      for (let b = a + 1; b < 40; b++) dense.push([a, b]);
    const started = Date.now();
    findPath(dense, 12);
    findPath(dense, 45);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});
