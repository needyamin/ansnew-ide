/**
 * One start attempt, in a process of its own, reported as JSON.
 *
 * Why a separate process: the failure paths this suite cares about are the ones
 * that used to take the *bridge* down (a spawn 'error' with no listener is an
 * uncaught exception, not a rejected promise). Proving "the IDE survives a
 * broken engine" therefore has to prove it about a process boundary — the
 * exit code is the evidence, and it is 0 for every outcome here.
 *
 * Configuration comes entirely from the environment, so the caller decides
 * which binary and which weights are used:
 *   SPID3R_LLAMA_SERVER   engine binary (a missing path exercises ENOENT)
 *   SPID3R_AI_MODELS      weights directory
 *   SPID3R_AI_MANIFEST    manifest
 *   SPID3R_AI_CONFIG      runtime config override
 *
 * Prints one line of JSON:
 *   { ok, kind, message, hint, phase, errorKind, port, pid, childPid }
 */
import { AiRuntime } from '../../server/ai/runtime.js';

const runtime = new AiRuntime({ onLog: () => {} });
let out;
try {
  const status = await runtime.ensureStarted('chat');
  out = {
    ok: true,
    phase: status.phase,
    port: status.port,
    startupMs: status.startupMs,
    startupPhase: status.startupPhase,
    pid: process.pid,
    childPid: runtime.child?.pid ?? null,
  };
} catch (err) {
  out = {
    ok: false,
    kind: err.kind ?? null,
    message: err.message,
    hint: err.hint ?? null,
    phase: runtime.status().phase,
    errorKind: runtime.status().errorKind,
    pid: process.pid,
    childPid: runtime.child?.pid ?? null,
  };
}
runtime.shutdown();
console.log(JSON.stringify(out));
// A non-zero exit is reserved for "this process died" — which is exactly the
// regression the spawn 'error' listener exists to prevent.
process.exit(0);
