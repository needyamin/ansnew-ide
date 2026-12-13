/**
 * Episodic Memory Store, Failure Graveyard & Monotonic Checkpoints (ai_plan.html Phase 3).
 *
 * Persists mission runs under `<workspaceRoot>/.spid3r-ai/runs/<runId>/`:
 *  - `task_state.json` (DAG steps, Negative Memory / Failure Graveyard, state hashes)
 *  - `checkpoints/<ckptId>/snapshot.json` (exact pre-step file snapshots for rollback)
 *
 * Every JSON write is atomic (temp file + rename) so a sudden bridge kill or
 * power drop never corrupts an active mission ledger.
 */
import fs from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';

const PROTECTED_ROOT_DIRS = new Set(['.git', 'node_modules', '.spid3r-data']);

function realpathNearest(target) {
  let current = target;
  const tail = [];
  for (let i = 0; i < 64; i += 1) {
    try {
      const real = realpathSync.native ? realpathSync.native(current) : realpathSync(current);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return target;
      tail.push(path.basename(current));
      current = parent;
    }
  }
  return target;
}

/**
 * Canonicalizes a workspace-relative path using ancestor realpath resolution
 * and blocks NUL bytes, UNC shares, drive-relative forms, escapes, and protected dirs.
 */
export function resolveSafeWorkspacePath(workspaceRoot, relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) {
    throw new Error('path is required');
  }
  if (relPath.includes('\0')) throw new Error('path contains a NUL byte');
  if (/^[a-zA-Z]:(?![\\/])/.test(relPath)) throw new Error('drive-relative paths are not allowed');
  if (/^[\\/]{2}/.test(relPath)) throw new Error('UNC paths are not allowed');

  const abs = path.resolve(workspaceRoot, relPath);
  const realRoot = realpathNearest(workspaceRoot);
  const realAbs = realpathNearest(abs);
  const rel = path.relative(realRoot, realAbs);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`path escapes workspace root: ${relPath}`);
  }
  const normalizedRel = rel.split(path.sep).join('/');
  const firstSeg = normalizedRel.split('/')[0];
  if (PROTECTED_ROOT_DIRS.has(firstSeg)) {
    throw new Error(`protected directory is read-only: ${firstSeg}`);
  }
  return { abs: realAbs, rel: normalizedRel };
}

/**
 * Deterministic SHA-256 fingerprint for anti-oscillation detection.
 * Normalizes whitespace in candidate code and sorts diagnostic signatures.
 */
export function computeFailureHash(candidateText, diagnostics = []) {
  const normCode = String(candidateText ?? '').replace(/\r\n/g, '\n').trim();
  const normDiags = (Array.isArray(diagnostics) ? diagnostics : [])
    .map((d) => `${d?.code ?? ''}|${Number(d?.line ?? 0)}|${String(d?.message ?? d ?? '').trim()}`)
    .sort();
  return createHash('sha256')
    .update(JSON.stringify({ code: normCode, diagnostics: normDiags }), 'utf8')
    .digest('hex');
}

async function writeJsonAtomic(filePath, data) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
  await fs.rename(tmp, filePath);
}

export class MemoryStore {
  constructor(workspaceRoot) {
    this.workspaceRoot = path.resolve(workspaceRoot);
    this.runsDir = path.join(this.workspaceRoot, '.spid3r-ai', 'runs');
  }

  #validateRunId(runId) {
    const clean = String(runId || '').trim();
    if (!/^[A-Za-z0-9_.-]+$/.test(clean)) {
      throw new Error(`invalid runId: ${runId}`);
    }
    return clean;
  }

  #statePath(runId) {
    return path.join(this.runsDir, this.#validateRunId(runId), 'task_state.json');
  }

  #checkpointPath(runId, checkpointId) {
    const cleanCkpt = String(checkpointId || '').trim();
    if (!/^[A-Za-z0-9_.-]+$/.test(cleanCkpt)) {
      throw new Error(`invalid checkpointId: ${checkpointId}`);
    }
    return path.join(this.runsDir, this.#validateRunId(runId), 'checkpoints', cleanCkpt, 'snapshot.json');
  }

  async createRun({ goal, taskType = 'multifile', profile = 'max', steps = [], acceptanceCriteria = [] } = {}) {
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const runId = `run_${stamp}_${randomBytes(3).toString('hex')}`;
    const now = new Date().toISOString();
    const state = {
      version: 1,
      runId,
      goal: String(goal ?? '').trim(),
      taskType,
      profile,
      status: 'active',
      phase: 'INTAKE_AND_GROUND',
      createdAt: now,
      updatedAt: now,
      checkpointId: null,
      checkpoints: [],
      steps: Array.isArray(steps) ? steps.map((s) => ({ status: 'pending', attempt: 0, ...s })) : [],
      acceptanceCriteria: Array.isArray(acceptanceCriteria) ? acceptanceCriteria : [],
      negativeMemory: [],
      stateHashesSeen: [],
      rollbacks: [],
    };
    await writeJsonAtomic(this.#statePath(runId), state);
    return state;
  }

  async loadRun(runId) {
    try {
      const raw = await fs.readFile(this.#statePath(runId), 'utf8');
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  async #requireRun(runId) {
    const state = await this.loadRun(runId);
    if (!state) throw new Error(`run not found: ${runId}`);
    return state;
  }

  async #saveRun(state) {
    state.updatedAt = new Date().toISOString();
    await writeJsonAtomic(this.#statePath(state.runId), state);
    return state;
  }

  async listRuns() {
    let entries;
    try {
      entries = await fs.readdir(this.runsDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const runs = [];
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const st = await this.loadRun(ent.name);
      if (st) runs.push(st);
    }
    runs.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    return runs;
  }

  async getLatestResumableRun() {
    const runs = await this.listRuns();
    return runs.find((r) => r.status !== 'completed' && r.status !== 'cancelled') ?? null;
  }

  async updatePhase(runId, phase, extra = {}) {
    const state = await this.#requireRun(runId);
    state.phase = phase;
    Object.assign(state, extra);
    return this.#saveRun(state);
  }

  async setSteps(runId, steps) {
    const state = await this.#requireRun(runId);
    state.steps = Array.isArray(steps) ? steps.map((s) => ({ status: 'pending', attempt: 0, ...s })) : [];
    return this.#saveRun(state);
  }

  async updateStep(runId, stepId, patch) {
    const state = await this.#requireRun(runId);
    const idx = state.steps.findIndex((s) => s.id === stepId);
    if (idx === -1) throw new Error(`step ${stepId} not found in ${runId}`);
    state.steps[idx] = { ...state.steps[idx], ...patch };
    return this.#saveRun(state);
  }

  async recordFailure(
    runId,
    { stepId, attempt = 1, tier = 2, actor = 'coder', candidateText = '', diagnostics = [], whyFailed = '' } = {}
  ) {
    const state = await this.#requireRun(runId);
    const hash = computeFailureHash(candidateText, diagnostics);
    const repeatCount = state.negativeMemory.filter((e) => e.hash === hash).length + 1;
    const oscillationDetected = state.stateHashesSeen.includes(hash);

    if (!oscillationDetected) {
      state.stateHashesSeen.push(hash);
    }
    state.negativeMemory.push({
      stepId: stepId ?? null,
      attempt,
      tier,
      actor,
      hash,
      whyFailed: String(whyFailed || 'verification failed').slice(0, 320),
      recordedAt: new Date().toISOString(),
    });
    if (state.negativeMemory.length > 32) {
      state.negativeMemory = state.negativeMemory.slice(-32);
    }

    await this.#saveRun(state);
    return { hash, oscillationDetected, repeatCount };
  }

  async createCheckpoint(runId, { stepId = null, label = '', files = [] } = {}) {
    const state = await this.#requireRun(runId);
    const ckptNum = String((state.checkpoints?.length ?? 0) + 1).padStart(2, '0');
    const checkpointId = `ckpt_${ckptNum}_${randomBytes(2).toString('hex')}`;

    const snapshots = [];
    const seen = new Set();
    for (const file of Array.isArray(files) ? files : []) {
      const safe = resolveSafeWorkspacePath(this.workspaceRoot, file);
      if (seen.has(safe.rel)) continue;
      seen.add(safe.rel);
      let existed = false;
      let content = null;
      try {
        content = await fs.readFile(safe.abs, 'utf8');
        existed = true;
      } catch {
        existed = false;
      }
      snapshots.push({ path: safe.rel, existed, content });
    }

    const snapPath = this.#checkpointPath(runId, checkpointId);
    await writeJsonAtomic(snapPath, {
      version: 1,
      runId,
      checkpointId,
      stepId,
      label,
      createdAt: new Date().toISOString(),
      files: snapshots,
    });

    state.checkpointId = checkpointId;
    state.checkpoints.push({
      checkpointId,
      stepId,
      label,
      fileCount: snapshots.length,
      createdAt: new Date().toISOString(),
    });
    await this.#saveRun(state);
    return { checkpointId, fileCount: snapshots.length, path: snapPath };
  }

  async rollbackToCheckpoint(runId, checkpointId) {
    const state = await this.#requireRun(runId);
    const targetId = checkpointId || state.checkpointId;
    if (!targetId) throw new Error(`no checkpoint available for ${runId}`);

    const raw = await fs.readFile(this.#checkpointPath(runId, targetId), 'utf8');
    const snapshot = JSON.parse(raw);
    const restoredFiles = [];
    const deletedFiles = [];

    for (const entry of snapshot.files ?? []) {
      const safe = resolveSafeWorkspacePath(this.workspaceRoot, entry.path);
      if (entry.existed) {
        await fs.mkdir(path.dirname(safe.abs), { recursive: true });
        await fs.writeFile(safe.abs, entry.content ?? '', 'utf8');
        restoredFiles.push(safe.rel);
      } else {
        await fs.rm(safe.abs, { force: true });
        deletedFiles.push(safe.rel);
      }
    }

    state.checkpointId = targetId;
    state.rollbacks.push({
      checkpointId: targetId,
      restoredFiles,
      deletedFiles,
      at: new Date().toISOString(),
    });
    await this.#saveRun(state);
    return { ok: true, checkpointId: targetId, restoredFiles, deletedFiles };
  }

  async buildPromptLedger(runId, { maxTokens = 450 } = {}) {
    const state = await this.#requireRun(runId);
    const maxChars = Math.max(200, Number(maxTokens) * 4);
    const lines = [
      `GOAL: ${state.goal}`,
      `PHASE: ${state.phase} | CHECKPOINT: ${state.checkpointId || 'none'}`,
      'STEPS:',
    ];
    for (const s of state.steps) {
      const note = s.summary ? ` — ${s.summary}` : '';
      lines.push(`- [${s.status}] ${s.id} (${s.file || 'workspace'}): ${s.target || ''}${note}`);
    }
    if (state.negativeMemory.length > 0) {
      lines.push('AVOID (NEGATIVE MEMORY):');
      for (const neg of state.negativeMemory.slice(-6)) {
        lines.push(`- ${neg.stepId || 'step'}#${neg.attempt}: ${neg.whyFailed} [${neg.hash.slice(0, 8)}]`);
      }
    }
    const text = lines.join('\n');
    return text.length > maxChars ? `${text.slice(0, maxChars - 4)}...` : text;
  }
}
