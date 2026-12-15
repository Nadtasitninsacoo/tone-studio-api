import {
  EXACT_LIMIT,
  MAX_NOTCHES,
  MAX_PEAKS,
  type NotchProblem,
  buildQubo,
  coverSets,
  projectToLimit,
  quboValue,
  readNotchBody,
  scoreChoice,
  solveExact,
  solveGreedy,
  solveNotches,
} from './notch';

const problem = (
  peaks: [number, number][],
  maxNotches: number,
  coverCents = 50,
): NotchProblem => ({
  peaks: peaks
    .map(([hz, severityDb]) => ({ hz, severityDb }))
    .sort((a, b) => a.hz - b.hz),
  maxNotches,
  coverCents,
});

describe('readNotchBody', () => {
  const good = {
    peaks: [
      { hz: 2000, severityDb: 6 },
      { hz: 1000, severityDb: 10 },
    ],
    maxNotches: 2,
  };

  it('reads a good body, sorts the peaks and fills the default cover width', () => {
    const r = readNotchBody(good);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.peaks.map((p) => p.hz)).toEqual([1000, 2000]);
      expect(r.value.coverCents).toBe(50);
    }
  });

  it('refuses every malformed shape and out-of-range number, and says which', () => {
    const cases: [unknown, string][] = [
      [null, 'bad-body'],
      [[], 'bad-body'],
      [{ ...good, peaks: [] }, 'bad-peaks'],
      [{ ...good, peaks: 'x' }, 'bad-peaks'],
      [{ ...good, peaks: [null] }, 'bad-peaks'],
      [
        {
          ...good,
          peaks: Array.from({ length: MAX_PEAKS + 1 }, () => ({
            hz: 1000,
            severityDb: 5,
          })),
        },
        'too-many-peaks',
      ],
      [{ ...good, peaks: [{ hz: 5, severityDb: 5 }] }, 'bad-hz'],
      [{ ...good, peaks: [{ hz: 30000, severityDb: 5 }] }, 'bad-hz'],
      [{ ...good, peaks: [{ hz: '1000', severityDb: 5 }] }, 'bad-hz'],
      [{ ...good, peaks: [{ hz: NaN, severityDb: 5 }] }, 'bad-hz'],
      [{ ...good, peaks: [{ hz: 1000, severityDb: 0 }] }, 'bad-severity'],
      [{ ...good, peaks: [{ hz: 1000, severityDb: 999 }] }, 'bad-severity'],
      [{ ...good, peaks: [{ hz: 1000 }] }, 'bad-severity'],
      [{ ...good, maxNotches: 0 }, 'bad-max-notches'],
      [{ ...good, maxNotches: MAX_NOTCHES + 1 }, 'bad-max-notches'],
      [{ ...good, maxNotches: 1.5 }, 'bad-max-notches'],
      [{ ...good, maxNotches: '2' }, 'bad-max-notches'],
      [{ ...good, coverCents: 5 }, 'bad-cover'],
      [{ ...good, coverCents: 1000 }, 'bad-cover'],
      [{ ...good, coverCents: 'wide' }, 'bad-cover'],
    ];
    for (const [body, error] of cases) {
      const r = readNotchBody(body);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toBe(error);
    }
  });
});

describe('coverSets', () => {
  it('covers peaks within the cents window and always the centre itself', () => {
    // 1000 and 1010 are 17 cents apart; 2000 is an octave away.
    const sets = coverSets(
      problem(
        [
          [1000, 10],
          [1010, 8],
          [2000, 6],
        ],
        1,
      ),
    );
    expect(sets).toEqual([[0, 1], [0, 1], [2]]);
  });
  it('is symmetric and respects the window edge', () => {
    const p = problem(
      [
        [1000, 5],
        [1029, 5], // 48.9 cents up, inside
        [1030, 5], // 50.7 cents up, just over
      ],
      1,
    );
    const sets = coverSets(p);
    expect(sets[0]).toContain(1);
    expect(sets[0]).not.toContain(2);
    for (let i = 0; i < sets.length; i++)
      for (const j of sets[i]) expect(sets[j]).toContain(i);
  });
});

describe('scoreChoice', () => {
  const p = problem(
    [
      [1000, 10],
      [1010, 8],
      [2000, 6],
      [4000, 5],
    ],
    2,
  );
  it('sums the severity of covered peaks only once', () => {
    expect(scoreChoice(p, [0]).coveredDb).toBe(18);
    expect(scoreChoice(p, [0, 1]).coveredDb).toBe(18); // both cover the same two
    expect(scoreChoice(p, [0, 2]).coveredDb).toBe(24);
    expect(scoreChoice(p, []).coveredDb).toBe(0);
  });
  it('charges a small cost per notch so slots are not wasted', () => {
    expect(scoreChoice(p, [0, 1]).value).toBeLessThan(
      scoreChoice(p, [0]).value,
    );
  });
});

describe('solveNotches', () => {
  it('finds the best cover and says it is exact', () => {
    const p = problem(
      [
        [1000, 10],
        [1010, 8],
        [2000, 6],
        [4000, 5],
      ],
      2,
    );
    const plan = solveNotches(p);
    expect(plan.method).toBe('exact');
    expect(plan.coveredDb).toBe(24);
    expect(plan.totalDb).toBe(29);
    expect(plan.notches).toHaveLength(2);
    expect(plan.uncovered).toEqual([3]);
  });

  it('uses one slot where one covers everything, and none when nothing is left to cover', () => {
    const one = solveNotches(
      problem(
        [
          [1000, 10],
          [1010, 8],
        ],
        4,
      ),
    );
    expect(one.notches).toHaveLength(1);
    expect(one.uncovered).toEqual([]);
  });

  it('prefers the centre nearer the heavier peak when two choices cover the same', () => {
    // Centred on 1000 the heavy peak is exact; centred on 1010 it is 17 cents off.
    const plan = solveNotches(
      problem(
        [
          [1000, 10],
          [1010, 2],
        ],
        1,
      ),
    );
    expect(plan.notches[0].hz).toBe(1000);
  });

  it('is never worse than greedy, and greedy stays near it (random instances)', () => {
    let seed = 12345;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };
    for (let trial = 0; trial < 60; trial++) {
      const n = 3 + Math.floor(rand() * 10);
      const peaks: [number, number][] = Array.from({ length: n }, () => [
        200 * Math.pow(2, rand() * 5),
        1 + rand() * 20,
      ]);
      const p = problem(peaks, 1 + Math.floor(rand() * 4), 30 + rand() * 100);
      const exact = scoreChoice(p, solveExact(p));
      const greedy = scoreChoice(p, solveGreedy(p));
      expect(exact.value).toBeGreaterThanOrEqual(greedy.value - 1e-9);
      expect(greedy.value).toBeGreaterThanOrEqual(0.63 * exact.value - 1e-9);
    }
  });

  it('never returns more notches than slots', () => {
    const peaks: [number, number][] = Array.from({ length: 12 }, (_, i) => [
      300 * Math.pow(2, i / 2),
      5,
    ]);
    for (let k = 1; k <= 5; k++) {
      expect(
        solveNotches(problem(peaks, k)).notches.length,
      ).toBeLessThanOrEqual(k);
    }
  });

  it('falls back to greedy past the exact limit and says so', () => {
    const peaks: [number, number][] = Array.from(
      { length: EXACT_LIMIT + 2 },
      (_, i) => [200 * Math.pow(1.2, i), 5 + (i % 4)],
    );
    const plan = solveNotches(problem(peaks, 4));
    expect(plan.method).toBe('greedy');
    expect(plan.notches.length).toBeLessThanOrEqual(4);
  });

  it('refuses to run the exact solver on a problem it cannot bound', () => {
    const peaks: [number, number][] = Array.from(
      { length: EXACT_LIMIT + 1 },
      (_, i) => [200 * Math.pow(1.2, i), 5],
    );
    expect(() => solveExact(problem(peaks, 3))).toThrow();
  });
});

describe('buildQubo', () => {
  it('equals the true coverage score whenever no peak is covered three times', () => {
    const p = problem(
      [
        [1000, 10],
        [1010, 8],
        [2000, 6],
        [2010, 4],
        [4000, 5],
      ],
      3,
    );
    const q = buildQubo(p);
    const n = p.peaks.length;
    for (let mask = 0; mask < 1 << n; mask++) {
      const x = Array.from({ length: n }, (_, i) => (mask & (1 << i)) !== 0);
      const chosen = x.flatMap((on, i) => (on ? [i] : []));
      const sets = coverSets(p);
      const times = p.peaks.map(
        (_, peak) => chosen.filter((c) => sets[c].includes(peak)).length,
      );
      if (times.some((t) => t >= 3)) continue;
      expect(quboValue(q, x)).toBeCloseTo(scoreChoice(p, chosen).value, 9);
    }
  });
});

describe('projectToLimit', () => {
  const p = problem(
    [
      [1000, 10],
      [2000, 6],
      [4000, 5],
      [8000, 3],
    ],
    2,
  );
  it('leaves a feasible answer alone', () => {
    expect(projectToLimit(p, [0, 2])).toEqual([0, 2]);
  });
  it('drops the least useful centres until it fits, and removes duplicates', () => {
    expect(projectToLimit(p, [0, 1, 2, 3])).toEqual([0, 1]);
    expect(projectToLimit(p, [0, 0, 1])).toEqual([0, 1]);
  });
});
