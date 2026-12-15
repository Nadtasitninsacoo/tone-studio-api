/**
 * Checks, against the REAL IBM Quantum service, the three things the documentation did not settle, with
 * a circuit of three qubits and 100 shots (a fraction of a second of the free plan):
 *
 *   1. which request shape IBM accepts for the shot count ("pub" or "options"),
 *   2. what a Sampler result looks like (printed as keys and types only, never values),
 *   3. which bit of a result is which classical bit (the circuit flips qubit 0 only and reads it back).
 *
 *   npm run build
 *   npm run quantum:smoke
 *
 * It reads IBM_QUANTUM_API_KEY and IBM_QUANTUM_CRN from `.env` itself and prints neither, nor any token.
 * Paste its output (it contains no secret) back so the client can be corrected to what IBM really does.
 * Optional: IBM_QUANTUM_BACKEND=ibm_fez to pick the machine; SMOKE_MAX_WAIT_S=600 to wait longer in the queue.
 */
try {
  process.loadEnvFile();
} catch (cause) {
  if (cause.code !== 'ENOENT') throw cause;
}
const {
  IbmError,
  IbmQuantumClient,
  describeShape,
  extractSamples,
  readIbmConfig,
} = require('../dist/notch/ibm');
const { findPath } = require('../dist/notch/qaoa');

const log = (...a) => console.log(...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const config = readIbmConfig();
  if (config === null) {
    log('NOT CONFIGURED: set IBM_QUANTUM_API_KEY and IBM_QUANTUM_CRN (crn:...) in .env');
    process.exit(2);
  }
  const client = new IbmQuantumClient(config);

  await client.token();
  log('1. token: ok');

  const list = await client.listBackends();
  log(`2. backends (${list.length}):`);
  for (const b of list.slice(0, 8)) {
    log(`   ${b.name}  online=${b.online}  qubits=${b.qubits}  queue=${b.queue}`);
  }

  const name =
    config.backend ??
    list.filter((b) => b.online && b.qubits >= 3).sort((a, b) => a.queue - b.queue)[0]?.name;
  if (!name) {
    log('no online backend with 3 qubits');
    process.exit(3);
  }
  const backend = await client.backendConfig(name);
  log(
    `3. using ${name}: basis_gates=${backend.basisGates.join(',')}  coupling edges=${backend.couplingMap.length}  max_shots=${backend.maxShots}`,
  );
  const missing = ['cz', 'rz', 'sx', 'rx'].filter((g) => !backend.basisGates.includes(g));
  if (missing.length) log(`   WARNING: missing gates the planner needs: ${missing.join(', ')}`);
  const path = findPath(backend.couplingMap, 3);
  if (path === null) {
    log('no chain of 3 coupled qubits');
    process.exit(3);
  }
  log(`   chain of 3 coupled qubits: ${path.join(' - ')}`);

  // Flip physical qubit path[0] only; read all three. If bit k of the integer is c[k], the answer is 1.
  const qasm = [
    'OPENQASM 3.0;',
    'include "stdgates.inc";',
    'bit[3] c;',
    `x $${path[0]};`,
    `c[0] = measure $${path[0]};`,
    `c[1] = measure $${path[1]};`,
    `c[2] = measure $${path[2]};`,
  ].join('\n');

  let jobId = null;
  let accepted = null;
  for (const style of ['pub', 'options']) {
    try {
      jobId = await client.submitSampler(name, qasm, 100, style);
      accepted = style;
      break;
    } catch (cause) {
      if (cause instanceof IbmError && cause.status === 400) {
        log(`4. shot style "${style}": rejected (${cause.message})`);
        continue;
      }
      throw cause;
    }
  }
  if (jobId === null) {
    log('4. no shot style was accepted: see the messages above');
    process.exit(4);
  }
  log(`4. shot style "${accepted}": ACCEPTED   (set IBM_QUANTUM_SHOTS_STYLE=${accepted} if it is not "pub")`);

  const maxWait = Number(process.env.SMOKE_MAX_WAIT_S ?? 300) * 1000;
  const started = Date.now();
  let last = '';
  let status = 'queued';
  while (Date.now() - started < maxWait) {
    const s = await client.jobStatus(jobId);
    status = s.status;
    if (status !== last) {
      log(`5. job ${status}${s.reason ? ` (${s.reason})` : ''}   after ${Math.round((Date.now() - started) / 1000)}s`);
      last = status;
    }
    if (['completed', 'failed', 'cancelled'].includes(status)) break;
    await sleep(3000);
  }
  if (status !== 'completed') {
    if (!['failed', 'cancelled'].includes(status)) {
      await client.cancel(jobId);
      log('   still waiting after the limit: cancelled the job (raise SMOKE_MAX_WAIT_S to wait longer)');
    }
    process.exit(5);
  }

  const results = await client.jobResults(jobId);
  log(`6. result shape: ${describeShape(results)}`);
  const samples = extractSamples(results, 3);
  if (samples === null) {
    log('   the client could NOT read this result shape: paste the line above');
    process.exit(6);
  }
  const hist = {};
  for (const s of samples) hist[s] = (hist[s] ?? 0) + 1;
  const top = Object.entries(hist).sort((a, b) => b[1] - a[1])[0];
  log(`7. ${samples.length} samples, histogram (value: count): ${JSON.stringify(hist)}`);
  if (Number(top[0]) === 1) log('   BIT ORDER OK: bit k of the integer is classical bit c[k]');
  else if (Number(top[0]) === 4) log('   BIT ORDER REVERSED: the integer reads c[2] c[1] c[0] the other way round: tell me');
  else log(`   UNEXPECTED dominant value ${top[0]} (expected 1): paste the lines above`);
}

main().catch((cause) => {
  // IbmError messages are already cleaned of the key and the token; anything else prints only its message.
  console.error(cause instanceof IbmError ? `IBM error [${cause.kind}]: ${cause.message}` : `error: ${cause.message}`);
  process.exit(1);
});
