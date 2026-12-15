# Notch planning, and the optional IBM Quantum run

`POST /api/notch/solve` (signed in) chooses where a limited number of notches should sit, given the
frequencies a room howls at. It is arithmetic over the request: no database, no outside service. Up to
18 peaks the answer is exact; beyond that it is greedy and says so (`method`).

`POST /api/notch/quantum` runs the same problem on IBM Quantum hardware as an optional extra and
`GET /api/notch/quantum/:jobId` collects it. **The ordinary solver stays the answer people use**: at this
size it is exact, so the hardware can match it or do worse (noise), never meaningfully better. The page
says so.

## Set up

In this service's `.env` (never in the web app, never `NEXT_PUBLIC_`):

```
IBM_QUANTUM_API_KEY=...        # from the IBM Quantum Platform dashboard
IBM_QUANTUM_CRN=crn:v1:...     # the instance's CRN
# optional
IBM_QUANTUM_BACKEND=ibm_fez    # otherwise the least busy online backend that fits
IBM_QUANTUM_SHOTS_STYLE=pub    # or "options"; see the smoke check
IBM_QUANTUM_API_VERSION=YYYY-MM-DD
```

`GET /api/notch/status` says only whether both are set. Without them the quantum routes answer
**501 `quantum-not-configured`** (501 and not 503, because the web app reads any 503 as "no database").

## Before trusting it: run the smoke check once

The documentation did not state three things, so they are measured instead of assumed:

```
npm run build
npm run quantum:smoke
```

It uses 3 qubits and 100 shots and prints no secret. It reports which request shape IBM accepts for the
shot count, the *shape* of a Sampler result (keys and types, never values), and whether bit k of a result
is classical bit `c[k]`. If it says `BIT ORDER REVERSED` or `could NOT read this result shape`, send its
output and `extractSamples` / the decoding is corrected to match — until then a wrong reading can only
lower quality, never be believed (every sample is re-scored, see below).

## How it works

- `qaoa.ts`: the problem as an Ising model; an exact simulator picks the two QAOA angles (the hardware
  only samples); the circuit is written in `rz`, `sx`, `rx`, `cz` (all in `stdgates.inc` and in a Heron
  basis) on a chain of physically coupled qubits. The test interprets the emitted QASM and checks it
  against the simulator, so the decomposition is proven and not assumed.
- The problem must be **path-structured** (only neighbouring peaks overlap) and at most 10 peaks, else
  422 / 400 with the reason; the ordinary solver is always available.
- `ibm.ts`: a small REST client with an injected `fetch`. Secrets never appear in a message
  (`clean`), the key and CRN are read when a request is made, a token is renewed a minute early.
- `quantum.service.ts`: jobs are kept **in memory** per account (a restart forgets them → 404, the
  client starts again), one active job per account (the free plan has few minutes), forgotten after 2 h.
- **Nothing the hardware returns is believed.** Each sample becomes a choice, is fitted to the slot limit
  (`projectToLimit`) and is scored by `scoreChoice`; the best one is the answer, shown beside the
  ordinary solver's with a plain verdict.

## Not verified

No job has run on real hardware from this code. Everything above is asserted against a fake IBM client;
the smoke check is the first contact. The 5-jobs-per-minute rate limit and the open plan's 10 minutes of
QPU time are IBM's, from their documentation.
