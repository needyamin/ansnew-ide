/**
 * WebSocket surface for the AI runtime — plan.md §6, mounted at `/ai`.
 *
 * Message protocol (client → bridge):
 *   { type: 'status' }
 *   { type: 'start', task }                      start the server for a task
 *   { type: 'stop' }
 *   { type: 'complete', id, task?, prefix, suffix, context?, maxTokens?, temperature? }
 *   { type: 'chat', id, messages, maxTokens?, temperature? }
 *   { type: 'cancel', id }
 *
 * Phase 6 (assistant features B–F):
 *   { type: 'project' }                          workspace index for grounding
 *   { type: 'generate', id, instruction, text, path?, regionStart?, regionEnd?, project? }
 *   { type: 'refactor', id, instruction?, text, path?, regionStart?, regionEnd?, project? }
 *   { type: 'explain',  id, question?, text?, selection?, path?, project? }
 *   { type: 'diagnose', id, diagnostics, text?, path?, output?, project? }
 *
 * Phase 11 (editing that actually lands):
 *   { type: 'propose', id, text, path, proposed, regionStart?, regionEnd?, locate? }
 *   { type: 'repair',  id, text, path, code, candidate?, diagnostic?, instruction? }
 *   { type: 'agent',   id, instruction, text?, path?, maxTokens? }
 *
 * Phase 8 (first-run model manager):
 *   { type: 'models' }                           inventory + weights directory
 *   { type: 'download', id, modelId }            resumable, SHA-256 verified
 *   { type: 'downloadCancel', id }
 *   { type: 'verify', id, modelId }              hash an existing file
 *
 * Bridge → client:
 *   { type: 'status', status, models, hardware }
 *   { type: 'ready', status }
 *   { type: 'token', id, data }
 *   { type: 'done', id, text, ttfbMs, totalMs, valid?, invalidReason?, proposal? }
 *   { type: 'project', files, truncated }
 *   { type: 'models', models, dir }
 *   { type: 'progress', id, modelId, phase, receivedBytes, totalBytes }
 *   { type: 'cancelled', id }
 *   { type: 'error', id?, message }
 *
 * A proposal (Features B/E) is the approval unit:
 *   { path, regionStart, regionEnd, original, proposed, diff, added, removed,
 *     valid, invalidReason }
 * `valid` is the compiler's verdict on the whole candidate file with the
 * proposal spliced in. An invalid proposal is shown with its reason and cannot
 * be applied (plan §5A/§5B: parse-validation gates display).
 *
 * This socket never spawns anything arbitrary — generation requests are
 * forwarded to the AiRuntime, whose only child is the bundled llama-server
 * with fixed arguments (plan decision #16). Nothing here writes to disk.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { listModels, modelForTask, downloadModel, verifyModel, deleteModel, getModelsDir, getModelsDiskSpace } from './models.js';
import { DualModelPool } from './model-pool.js';
import { AutonomousOrchestrator } from './orchestrator.js';
import { MemoryStore } from './memory-store.js';
import {
  listProviders,
  publicProviders,
  providerForId,
  saveProvider,
  deleteProvider,
  probeProvider,
  fetchProviderModels,
  remoteModelInfo,
  isCustomModelId,
  normalizeBaseUrl,
} from './providers.js';
import { hardwareInfo, recommendLocalAi } from './hardware.js';
import {
  buildAgentMessages,
  buildDiagnoseMessages,
  buildExplainMessages,
  buildFimChatMessages,
  buildFimPrompt,
  buildGenerateMessages,
  buildRefactorMessages,
  buildRepairMessages,
  chatContextBlock,
  chatSystemPreamble,
  cleanCompletion,
  extractCodeBlock,
  extractEditText,
  parseFileSections,
} from './prompts.js';
import { buildContext } from './context.js';
import { buildOutline } from './outline.js';
import { getConfig, setConfigOverride } from './config.js';
import { unifiedDiff } from './diff.js';
import { applyPatch, duplicatesIntroduced, minimalSpan, trustRegion } from './patch.js';
import { diagnosticTargets, exportDecl, exportedDecls } from './language.js';
import { returnTypeFixes, semicolonFixes, letTypeFixes } from './repairs.js';
import {
  ecosystemPrimer,
  languagePrimer,
  moduleContext,
  moduleSources,
  projectContext,
  projectIndex,
  workspaceSummary,
} from './grounding.js';
import { detectEcosystemSignals } from './ecosystem-knowledge.js';

/**
 * A model asked to rewrite more than this will not return it intact on CPU at
 * these parameter counts. Exceeding it no longer refuses the request — it
 * switches the prompt to SEARCH/REPLACE over an outline, which is how a large
 * file becomes editable instead of "select a block under 6000 chars".
 */
const MAX_REGION_CHARS = 6000;
/**
 * How much of a large file is shown when the whole thing will not fit.
 * The outline covers every declaration; the excerpt is for detail.
 */
const LARGE_FILE_EXCERPT_CHARS = 6000;
/** One agent turn may touch this many files. */
const MAX_AGENT_FILES = 4;
/** A reply larger than this is not a patch, it is a rewrite attempt. */
const MAX_EDIT_REPLY_CHARS = 24000;
/**
 * How much real source an explanation gets. Larger than MAX_REGION_CHARS
 * because the 16 K context can hold it, and because an explanation is read
 * rather than written back — there is no region to return intact.
 */
const EXPLAIN_SOURCE_CHARS = 12000;
/**
 * How much source an explanation gets when the file is mostly repetition.
 *
 * Twelve kilobytes of the same function repeated 43 times overpowers a
 * three-hundred-character outline that says "900 copies": the model counts what
 * it can see and ignores the summary. When the outline proves the file is
 * repetitive, the excerpt shrinks to a sample so the outline carries the answer.
 */
const EXPLAIN_EXCERPT_CHARS = 2500;

/**
 * The compiler's own phase names. `spid3r check --json` emits `lexer`,
 * `parser` and `semantic` — the original list here said `lex`/`parse`, so the
 * filter never matched and EVERY candidate passed the parse gate, including
 * `fn broken( {`. Verified against v1.7.1: E1101 → lexer, E1023 → parser,
 * E1301/E1302 → semantic. Semantic errors stay allowed by design (a type
 * mismatch can still be the change the user wants); structural ones cannot be
 * applied, because a file that does not parse cannot be saved over.
 */
const STRUCTURAL_PHASES = new Set(['lexer', 'parser']);

/**
 * Request types that get an immediate `accepted` frame.
 *
 * A WebSocket can be half-open: the page still believes it is OPEN, the bridge
 * process is gone, and a `send()` disappears with no error at either end. The
 * client cannot distinguish that from "the model is thinking", so it waited for
 * its watchdog. Acknowledging on arrival — before any await — makes delivery
 * provable, and the client can rebuild the socket and resend instead of
 * reporting a timeout 150 s later.
 */
const ACKED_TYPES = new Set([
  'complete',
  'chat',
  'generate',
  'refactor',
  'explain',
  'diagnose',
  'propose',
  'repair',
  'agent',
  'download',
  'modelDelete',
  'verify',
  'providerSave',
  'providerDelete',
  'providerTest',
  'providerModels',
  'selectModel',
  'start',
  'mission_start',
  'mission_resume',
  'mission_rollback',
  'mission_list',
]);

let validateCounter = 0;

/**
 * Shared module-level registry of active model downloads across all sockets.
 * Keyed by `modelId` so two sockets or modal re-opens cannot start concurrent
 * overlapping writes to the same `.part` file.
 */
const activeDownloads = new Map();

function listActiveDownloads() {
  return [...activeDownloads.values()].map((d) => ({
    id: d.id,
    modelId: d.modelId,
    phase: d.phase,
    receivedBytes: d.receivedBytes ?? 0,
    totalBytes: d.totalBytes ?? 0,
  }));
}

/**
 * One inventory: local manifest models plus the user's custom endpoints.
 *
 * Remote entries are synthesized into the same `AiModelInfo` shape as a
 * manifest model, so the composer picker, the status frame and the model
 * manager all list them with no special case. `backend: 'remote'` is the only
 * thing that tells them apart — and the only thing that should.
 */
export async function listAllModels() {
  const local = await listModels();
  const rec = recommendLocalAi(local);
  const decorated = local.map((m) => ({
    ...m,
    recommended: m.id === rec.recommendedModelId,
    fit: rec.modelFits[m.id] ?? null,
  }));
  return [...decorated, ...listProviders().map(remoteModelInfo)];
}

/**
 * @param {import('./runtime.js').AiRuntime} runtime
 * @param {{ workspaceRoot: string, spid3rBin: string | null }} scope
 */
export function handleAiSocket(ws, runtime, { workspaceRoot, spid3rBin, modelPool = null } = {}) {
  let open = true;
  const send = (obj) => {
    if (!open || ws.readyState !== 1) return;
    try {
      ws.send(JSON.stringify(obj));
    } catch {
      open = false;
    }
  };
  let alive = true;
  ws.on('pong', () => {
    alive = true;
  });
  const pingTimer = setInterval(() => {
    if (!open || ws.readyState !== 1) return;
    if (!alive) {
      open = false;
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
      return;
    }
    alive = false;
    try {
      ws.ping();
    } catch {
      /* ignore */
    }
  }, 25000);
  pingTimer.unref?.();
  /** downloadId → AbortController. Cancelling frees the socket, not the file. */
  const downloads = new Map();
  /** missionId -> AbortController owned by THIS socket. */
  const ownedMissions = new Map();
  /**
   * Request ids started by THIS socket. Closing a socket may only cancel its
   * own work: the renderer opens one-shot sockets for `status` / `project` /
   * `models`, and each of those closes immediately after answering. Cancelling
   * everything on close therefore killed the chat request that was streaming on
   * the main socket — the pane hung at "…" on the second message of a session.
   */
  const socketId = randomBytes(4).toString('hex');
  const scopedId = (id) => `${socketId}:${String(id)}`;
  const owned = new Set();
  const generateOwned = (payload) => {
    const rawId = String(payload.requestId ?? '');
    const clientId = rawId.replace(/-repair$/, '');
    const runtimeRequestId = scopedId(rawId);
    owned.add(runtimeRequestId);
    const keepalive = setInterval(() => {
      if (!open || ws.readyState !== 1 || !clientId) return;
      send({ type: 'keepalive', id: clientId });
    }, 10000);
    keepalive.unref?.();
    return runtime.generate({ ...payload, requestId: runtimeRequestId }).finally(() => {
      clearInterval(keepalive);
      owned.delete(runtimeRequestId);
    });
  };
  const cancelOwned = () => {
    for (const id of owned) runtime.cancel(id);
    owned.clear();
  };

  /** Starts the engine for `task` while pushing live starting/ready/error status frames. */
  async function ensureTaskStarted(task) {
    const before = runtime.status();
    if (before.phase !== 'ready') {
      // `startupPhase` rides along so the pane can say "loading weights" or
      // "verifying" instead of a single ambiguous "starting…".
      send({ type: 'status', status: { ...before, phase: 'starting', startupPhase: 'spawning', lastError: null } });
    }
    const offStatus =
      typeof runtime.onStatusChange === 'function'
        ? runtime.onStatusChange((st) => send({ type: 'status', status: st }))
        : () => {};
    try {
      const status = await runtime.ensureStarted(task);
      send({ type: 'status', status });
      return status;
    } catch (err) {
      if (err.name !== 'AbortError') {
        send({ type: 'status', status: runtime.status() });
      }
      throw err;
    } finally {
      offStatus();
    }
  }

  /**
   * Starts the exact model the user selected (or the default chat model when
   * `modelId` is empty) and streams status frames while it loads. Unlike
   * `ensureTaskStarted('code')`, this never quietly swaps in the local code
   * weights when the selected model is a custom endpoint.
   */
  async function ensureSelectedModelStarted(modelId, { task = 'chat' } = {}) {
    const id = String(modelId ?? '').trim();
    if (!id) return ensureTaskStarted(task);
    const before = runtime.status();
    if (!(before.phase === 'ready' && before.model?.id === id)) {
      send({ type: 'status', status: { ...before, phase: 'starting', startupPhase: 'spawning', lastError: null } });
    }
    const offStatus =
      typeof runtime.onStatusChange === 'function'
        ? runtime.onStatusChange((st) => send({ type: 'status', status: st }))
        : () => {};
    try {
      const status = await runtime.ensureSelectedModel(id, { task });
      send({ type: 'status', status });
      return status;
    } catch (err) {
      if (err.name !== 'AbortError') {
        send({ type: 'status', status: runtime.status() });
      }
      throw err;
    } finally {
      offStatus();
    }
  }

  ws.on('close', () => {
    open = false;
    clearInterval(pingTimer);
    cancelOwned();
    for (const ac of ownedMissions.values()) ac.abort();
    ownedMissions.clear();
    // A closed tab must not keep a 1 GB transfer alive; the .part stays, so
    // reopening the IDE resumes rather than restarts.
    for (const ac of downloads.values()) ac.abort();
    downloads.clear();
  });
  ws.on('error', () => {
    open = false;
    clearInterval(pingTimer);
    cancelOwned();
    for (const ac of ownedMissions.values()) ac.abort();
    ownedMissions.clear();
    for (const ac of downloads.values()) ac.abort();
    downloads.clear();
  });

  /**
   * Canonicalises the nearest path that actually exists, then re-appends the
   * part that does not. `fs.realpathSync` throws for a file that is about to be
   * created, and falling back to a purely lexical comparison there is what let
   * a symlinked directory redirect a write outside the workspace.
   */
  function realpathNearest(target) {
    let current = target;
    const tail = [];
    for (let i = 0; i < 64; i += 1) {
      try {
        const real = fs.realpathSync.native ? fs.realpathSync.native(current) : fs.realpathSync(current);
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
   * Resolves a workspace-relative file path safely, mirroring the bridge's
   * path-scoping rules: no absolute escapes, no drive-relative, no NUL.
   *
   * `abs.startsWith(workspaceRoot)` was a prefix test, not a boundary test:
   * with a workspace of `C:\work\app` it accepted `C:\work\app-secrets\x` —
   * a sibling directory whose name merely shares the prefix. The check is now
   * `path.relative` (separator-aware) against canonical paths, and the lexical
   * path is still what callers get back, so no file identity changes.
   */
  function resolveWorkspaceFile(file) {
    if (typeof file !== 'string' || !file) throw new Error('file is required');
    if (/^[a-zA-Z]:(?![\\/])/.test(file)) throw new Error('drive-relative paths are not allowed');
    if (/^[\\/]{2}/.test(file)) throw new Error('UNC paths are not allowed');
    if (file.includes('\0')) throw new Error('path contains a NUL byte');
    const abs = path.resolve(workspaceRoot, file);
    const realRoot = realpathNearest(workspaceRoot);
    const realAbs = realpathNearest(abs);
    const rel = path.relative(realRoot, realAbs);
    if (rel !== '' && (rel.startsWith('..') || path.isAbsolute(rel))) {
      throw new Error('path escapes the workspace');
    }
    return abs;
  }

  /**
   * Parse-validates a completed buffer. Spid3r files (.mt/.matrix/magic) use
   * the compiler via a scratch file in `os.tmpdir()`, JSON files use JSON.parse,
   * and other file types (CSS, HTML, JS, TS, MD, etc.) skip Spid3r syntax check.
   */
  function validateParse(candidateText, filePath = null) {
    const targetPath = typeof filePath === 'string' && filePath.trim() ? filePath.trim() : null;
    if (targetPath) {
      const lower = targetPath.toLowerCase();
      if (lower.endsWith('.json')) {
        try {
          JSON.parse(candidateText);
          return Promise.resolve({ ok: true, semantic: null, errors: [], errorCount: 0 });
        } catch (err) {
          const diagnostic = {
            code: 'JSON',
            phase: 'parser',
            severity: 'error',
            message: err?.message || 'Invalid JSON syntax',
          };
          return Promise.resolve({ ok: false, diagnostic, semantic: null, errors: [diagnostic], errorCount: 1 });
        }
      }
      const base = path.basename(lower);
      if (!/\.(matrix|mt)$/i.test(lower) && base !== 'magic') {
        return Promise.resolve({ ok: true, skipped: true, semantic: null, errors: [], errorCount: 0 });
      }
    }

    if (!spid3rBin) return Promise.resolve({ ok: true, skipped: true, semantic: null, errors: [], errorCount: 0 });
    // Unique temp path in os.tmpdir() so concurrent validations never pollute workspaceRoot.
    const tmp = path.join(os.tmpdir(), `_ai_validate_${process.pid}_${++validateCounter}.mt`);
    fs.writeFileSync(tmp, candidateText, 'utf8');
    return new Promise((resolve) => {
      const child = spawn(spid3rBin, ['check', tmp, '--json'], {
        cwd: workspaceRoot,
        windowsHide: true,
      });
      let out = '';
      child.stdout.on('data', (d) => (out += d.toString()));
      child.on('close', () => {
        fs.rmSync(tmp, { force: true });
        // `spid3r check --json` has shipped two shapes: older builds wrote one
        // diagnostic object per line (JSONL), current builds write a single
        // `{ ok, diagnostics: [...] }` document. Reading only the JSONL shape
        // made every broken candidate look valid on newer compilers, which
        // silently disabled both repair verification and deterministic fixes.
        const parsed = [];
        for (const l of out.split('\n')) {
          const trimmed = l.trim();
          if (!trimmed.startsWith('{')) continue;
          try {
            const obj = JSON.parse(trimmed);
            if (Array.isArray(obj?.diagnostics)) parsed.push(...obj.diagnostics);
            else if (obj && typeof obj === 'object') parsed.push(obj);
          } catch {
            /* ignore partial / non-JSON line */
          }
        }
        const errors = parsed.filter((d) => d && d.severity === 'error');
        const structural = errors.filter((d) => STRUCTURAL_PHASES.has(String(d.phase)));
        const semantic = errors.find((d) => !STRUCTURAL_PHASES.has(String(d.phase))) ?? null;
        resolve({
          ok: structural.length === 0,
          diagnostic: structural[0] || null,
          semantic,
          errors,
          errorCount: errors.length,
        });
      });
      child.on('error', () => {
        fs.rmSync(tmp, { force: true });
        resolve({ ok: true, skipped: true, semantic: null, errors: [], errorCount: 0 });
      });
    });
  }

  /**
   * Parse gate with attribution, used by inline completion.
   */
  async function validateAttributed(candidate, baselineText, filePath = null) {
    const check = await validateParse(candidate, filePath);
    if (check.ok || baselineText == null) return check;
    const baseline = await validateParse(baselineText, filePath);
    if (baseline.ok) return check; // the suggestion broke a working file
    return { ok: true, attributed: false, diagnostic: null };
  }

  /** Clamps a numeric offset into [0, max], falling back when missing/NaN. */
  function clampOffset(raw, fallback, max) {
    if (raw === undefined || raw === null || raw === '') return fallback;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.max(0, Math.min(n, max)) : fallback;
  }

  /** Clamps a client-supplied region to the buffer it refers to. */
  function regionOf(text, startRaw, endRaw) {
    const s = clampOffset(startRaw, 0, text.length);
    const e = Math.max(s, clampOffset(endRaw, text.length, text.length));
    return { start: s, end: e, original: text.slice(s, e) };
  }

  /** The non-blocking compiler finding attached to a proposal, if any. */
  const semanticOf = (check) =>
    check?.semantic
      ? { code: check.semantic.code ?? null, message: String(check.semantic.message ?? '').slice(0, 200) }
      : null;

  /**
   * Builds the approval payload from the model's reply.
   *
   * The region is resolved by `patch.js`, not by slicing the buffer with the
   * offsets the client happened to send. That is the whole fix for "same file
   * edit not working": a reply that quotes one function is anchored to that
   * function, a reply that quotes exact lines is applied to those lines, and a
   * reply that matches nothing is refused with a reason instead of replacing
   * the file with a fragment.
   */
  function makeProposal({ label, text, reply, hintStart, hintEnd, mode = 'locate' }) {
    // `propose` is called with code the client already pulled out of a chat
    // reply, so it usually has no fence. `extractEditText` handles fenced and
    // SEARCH/REPLACE replies; the raw text is the fallback, not a failure.
    const raw = extractEditText(reply) ?? String(reply ?? '').trim();
    if (!raw || !raw.trim()) return { proposal: null, reason: 'model returned no code' };
    if (raw.length > MAX_EDIT_REPLY_CHARS) {
      return { proposal: null, reason: `the reply was ${raw.length} characters — too large to be a patch` };
    }
    const patched = applyPatch(text, raw, { hintStart, hintEnd, mode });
    if (!patched.ok) return { proposal: null, reason: patched.error };
    // A change that creates a second copy of a top-level declaration is an
    // insert that should have been a replace. It compiles, so the compiler
    // gate cannot catch it — this is the guard that can.
    const dupes = duplicatesIntroduced(text, patched.text);
    if (dupes.length) {
      return {
        proposal: null,
        reason: `this change would create a second ${dupes[0]} — the edit was inserted instead of replacing the original. Select the code to replace, or ask the AI to quote it exactly.`,
      };
    }
    const diff = unifiedDiff(patched.original, patched.replacement, { label: label || 'region' });
    return {
      proposal: {
        path: label || '',
        regionStart: patched.start,
        regionEnd: patched.end,
        original: patched.original,
        proposed: patched.replacement,
        diff: diff.diff,
        added: diff.added,
        removed: diff.removed,
        /** Which strategy placed the edit — reported so a bad anchor is visible. */
        strategy: patched.strategy,
        /** Filled by the caller after validation. */
        valid: true,
        invalidReason: null,
      },
      candidate: patched.text,
      fenced: true,
    };
  }

  /**
   * One automatic repair round.
   *
   * The first reply is generated blind: the model cannot know whether it
   * compiles. Rather than hand the user a disabled card and a "Fix with AI"
   * button, feed the compiler's own diagnostic back once. The repair is applied
   * against the *candidate* file (not the original), so a SEARCH block quoted
   * from the broken candidate still matches, and the final proposal is the
   * combined baseline→fixed span — one diff, not two.
   */
  function backendAcceptsFullEcosystem() {
    const st = runtime.status();
    if (st.backend === 'remote') return true;
    return Number(st.model?.contextTokens ?? 0) >= 16384;
  }

  async function resolveEcosystem({ openPath = '', code = '', instruction = '', maxChars } = {}) {
    const includeAll = backendAcceptsFullEcosystem();
    return ecosystemPrimer(workspaceRoot, {
      openPath,
      code,
      instruction,
      includeAll,
      ...(maxChars ? { maxChars } : {}),
    });
  }

  async function repairCandidate({ requestId, label, baseline, candidate, diagnostic, instruction }) {
    const cfg = getConfig();
    const [primer, ecosystem] = await Promise.all([
      languagePrimer(),
      resolveEcosystem({
        openPath: label || '',
        code: candidate,
        instruction: `${instruction || ''} ${diagnostic?.message || ''}`,
        maxChars: backendAcceptsFullEcosystem() ? 6500 : 2400,
      }),
    ]);
    const messages = buildRepairMessages({
      path: label,
      rejected: candidate,
      diagnostic,
      instruction,
      primer,
      ecosystem,
    });
    const result = await generateOwned({
      requestId: `${requestId}-repair`,
      messages,
      maxTokens: Number(cfg.maxTokensCode),
      temperature: 0,
      continueOnLength: true,
      // A repair that runs out of room produces an unapplicable patch, so this
      // path follows the same continuation budget as the task it is fixing
      // instead of its own smaller cap.
      maxContinuations: Number(cfg.maxContinuations),
      continuationBudgetChars: Number(cfg.continuationBudgetChars),
    });
    const fixed = applyPatch(candidate, extractEditText(result.text) ?? '', { mode: 'locate' });
    if (!fixed.ok) return { proposal: null, reason: fixed.error };
    const span = minimalSpan(baseline, fixed.text);
    if (!span.changed) return { proposal: null, reason: 'the repair produced no change' };
    const check = await validateParse(fixed.text, label);
    if (!check.ok) return { proposal: null, reason: 'the repaired code still does not compile' };
    const diff = unifiedDiff(span.original, span.replacement, { label: label || 'region' });
    return {
      proposal: {
        path: label || '',
        regionStart: span.start,
        regionEnd: span.end,
        original: span.original,
        proposed: span.replacement,
        diff: diff.diff,
        added: diff.added,
        removed: diff.removed,
        strategy: 'repair',
        valid: true,
        invalidReason: null,
        semantic: semanticOf(check),
        repaired: true,
      },
      candidate: fixed.text,
    };
  }

  /**
   * Deterministic proposals derived from compiler diagnostics.
   *
   * Used when the model's own answer did not resolve the error the compiler
   * reported. For E1300 the fix is not a judgement call — the compiler names
   * the symbol, the declaring file and the keyword to add — so making a 1.5 B
   * model rediscover that is both slower and less reliable than doing it here.
   * Measured: asked to fix a private import, the code model edits the importer
   * and leaves the error in place; the deterministic path cannot.
   *
   * Nothing is written to disk and nothing is applied: each result is a normal
   * proposal, compiler-checked, and still requires approval.
   */
  async function compilerFixProposals({ diagnostics, exclude }) {
    const targets = diagnosticTargets(diagnostics);
    const out = [];
    const touched = new Set(exclude ?? []);
    for (const target of targets.slice(0, 4)) {
      if (touched.has(target.file)) continue;
      let baseline;
      try {
        baseline = fs.readFileSync(resolveWorkspaceFile(target.file), 'utf8');
      } catch {
        continue;
      }
      const fixed = exportDecl(baseline, target.symbol, target.kind);
      if (!fixed.ok) continue;
      // Post-condition, not a hope: the symbol must now be exported.
      if (!exportedDecls(fixed.text).some((d) => d.name === target.symbol)) continue;
      const check = await validateParse(fixed.text, target.file);
      if (!check.ok) continue;
      const diff = unifiedDiff(fixed.original, fixed.replacement, { label: target.file });
      out.push({
        path: target.file,
        regionStart: fixed.start,
        regionEnd: fixed.end,
        original: fixed.original,
        proposed: fixed.replacement,
        diff: diff.diff,
        added: diff.added,
        removed: diff.removed,
        strategy: 'compiler-fix',
        valid: true,
        invalidReason: null,
        semantic: semanticOf(check),
        reason: `${target.code}: ${target.message}`,
      });
      touched.add(target.file);
    }
    return out;
  }

  /**
   * Deterministic fix for an error the compiler locates well enough to repair
   * without a model round-trip.
   *
   * Runs BEFORE the model repair everywhere a proposal can fail to compile.
   * Each round appends what E1027 asks for and re-compiles, so several missing
   * semicolons are handled in one pass and a wrong guess costs one compiler
   * run, not a broken file. Returns null whenever the compiler is not
   * satisfied — the caller then falls through to the model repair unchanged.
   */
  async function deterministicFix({ label, baseline, candidate }) {
    if (!spid3rBin) return null;
    let current = candidate;
    let applied = 0;
    for (let round = 0; round < 6; round += 1) {
      const check = await validateParse(current, label);
      if (check.ok) break;
      const diagnostic = check.diagnostic;
      if (!diagnostic || String(diagnostic.code) !== 'E1027') break;
      const byLet = letTypeFixes(current, diagnostic);
      const fixed = byLet.ok ? byLet : semicolonFixes(current, diagnostic);
      if (!fixed.ok || fixed.text === current) break;
      current = fixed.text;
      applied += 1;
    }
    if (!applied) return null;
    const check = await validateParse(current, label);
    if (!check.ok) return null;
    const span = minimalSpan(baseline, current);
    if (!span.changed) return null;
    const diff = unifiedDiff(span.original, span.replacement, { label: label || 'region' });
    return {
      proposal: {
        path: label || '',
        regionStart: span.start,
        regionEnd: span.end,
        original: span.original,
        proposed: span.replacement,
        diff: diff.diff,
        added: diff.added,
        removed: diff.removed,
        strategy: 'compiler-fix',
        valid: true,
        invalidReason: null,
        semantic: semanticOf(check),
      },
      candidate: current,
    };
  }

  /**
   * Deterministic fix for E1302 — the one semantic error the compiler locates
   * well enough to repair without a model round-trip. "Return type mismatch:
   * expected int, got string" points at the `return` line itself and names
   * both types, so the cast-strip/wrap pass in `repairs.js` can honour the
   * declared contract mechanically. The loop re-compiles each round, so
   * several mismatched returns and nested wrong casts resolve in one call;
   * a shape the pass cannot fix mechanically falls through to the model
   * repair unchanged.
   *
   * Any OTHER semantic error remaining is reported on the card, not chased:
   * E1300/E1304 and friends can be the change the user wanted, and only the
   * model — or the user — can judge that.
   */
  async function returnTypeRepair({ label, baseline, candidate }) {
    if (!spid3rBin) return null;
    let current = candidate;
    let applied = 0;
    for (let round = 0; round < 6; round += 1) {
      const check = await validateParse(current, label);
      const mismatch = check.semantic && String(check.semantic.code) === 'E1302' ? check.semantic : null;
      if (!mismatch) break;
      const fixed = returnTypeFixes(current, mismatch);
      if (!fixed.ok || fixed.text === current) break;
      current = fixed.text;
      applied += 1;
    }
    if (!applied) return null;
    const check = await validateParse(current, label);
    if (!check.ok) return null;
    const span = minimalSpan(baseline, current);
    if (!span.changed) return null;
    const diff = unifiedDiff(span.original, span.replacement, { label: label || 'region' });
    return {
      proposal: {
        path: label || '',
        regionStart: span.start,
        regionEnd: span.end,
        original: span.original,
        proposed: span.replacement,
        diff: diff.diff,
        added: diff.added,
        removed: diff.removed,
        strategy: 'compiler-fix',
        valid: true,
        invalidReason: null,
        semantic: semanticOf(check),
        repaired: true,
      },
      candidate: current,
    };
  }

  ws.on('message', async (raw) => {
    alive = true;
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    // Prove receipt before doing any work (see ACKED_TYPES).
    if (msg.id != null && ACKED_TYPES.has(String(msg.type))) {
      send({ type: 'accepted', id: String(msg.id) });
    }

    switch (msg.type) {
      case 'ping':
        send({ type: 'pong' });
        return;

      case 'status': {
        const hw = hardwareInfo();
        const models = await listAllModels();
        const rec = recommendLocalAi(models, hw);
        const cfg = getConfig();
        send({
          type: 'status',
          status: runtime.status(),
          models,
          hardware: hw,
          activeDownloads: listActiveDownloads(),
          diskSpace: await getModelsDiskSpace(),
          recommendation: { ...rec, effectiveLocalAiEnabled: cfg.localAiEnabled ?? rec.defaultEnabled },
        });
        return;
      }

      case 'start': {
        /**
         * Start/Retry from the pane. When the client sends an id it is waiting
         * on this attempt, so the outcome must come back on that id — the old
         * `{ type: 'error' }` carried none, which the client could only drop,
         * and a failed start then looked like a dead bridge until the pane's
         * status poll noticed.
         */
        const requestId = msg.id == null ? null : String(msg.id);
        try {
          const status = await ensureTaskStarted(msg.task || 'chat');
          if (requestId) send({ type: 'done', id: requestId, status });
          else send({ type: 'ready', status });
        } catch (err) {
          const status = runtime.status();
          send({
            type: 'error',
            ...(requestId ? { id: requestId } : {}),
            message: err.message,
            // The class and the hint are what let the pane choose between
            // "Retry" and "Open model manager" instead of showing one string.
            kind: status.errorKind ?? null,
            hint: status.hint ?? null,
            status,
          });
        }
        return;
      }

      case 'stop': {
        // Awaited so the status frame reports a server that is actually gone,
        // not one that is "going" — a stop→start cycle must not race.
        await runtime.stop();
        send({ type: 'status', status: runtime.status() });
        return;
      }

      /**
       * Persists the chat-model choice and warms the new engine. This is the
       * only place the preference is written: a switch is explicit UI intent,
       * never an inference side effect. Refused while requests are in flight —
       * the single-resident-server rule means switching would kill them
       * mid-stream, and a silently cancelled answer is worse than a refused
       * switch.
       */
      case 'selectModel': {
        /**
         * `msg.id` is the request id the client is waiting on; the model id
         * lives in `msg.modelId`. Sending the error frame without it left the
         * caller unmatched, so a refused switch looked like a dead bridge and
         * surfaced 90 s later as a watchdog timeout — measured on a 401
         * endpoint, and true of every "model not downloaded" refusal before it.
         */
        const requestId = String(msg.id ?? '');
        try {
          const id = String(msg.modelId ?? '').trim();
          if (id) {
            const models = await listAllModels();
            const info = models.find((m) => m.id === id && m.tasks.includes('chat'));
            if (!info) {
              throw new Error(
                isCustomModelId(id)
                  ? `that custom endpoint no longer exists (${id}) — add it again under AI providers`
                  : `unknown chat model: ${id}`
              );
            }
            if (!info.usable) {
              throw new Error(`${id} is not downloaded yet`);
            }
          }
          if (runtime.status().activeRequests > 0) {
            throw new Error('a request is still running — wait for it or press Stop before switching models');
          }
          /**
           * A switch that cannot come up must not strand the user: without the
           * rollback, a wrong key or a typo'd URL leaves `chatModelId` pointing
           * at an endpoint that fails on every message, and the model that
           * worked is no longer remembered. Fail loudly, then put the old
           * choice back — the next message restarts it.
           */
          const previous = getConfig().chatModelId ?? null;
          setConfigOverride({ chatModelId: id || null });
          try {
            await runtime.ensureStarted('chat');
          } catch (err) {
            setConfigOverride({ chatModelId: previous });
            await runtime.stop();
            throw err;
          }
          const finalStatus = runtime.status();
          const allModels = await listAllModels();
          send({ type: 'status', status: finalStatus, models: allModels, hardware: hardwareInfo() });
          if (requestId) {
            send({ type: 'done', id: requestId, status: finalStatus, models: allModels });
          }
        } catch (err) {
          send({ type: 'error', id: requestId, message: err.message });
        }
        return;
      }

      case 'complete': {
        const id = String(msg.id ?? '');
        try {
          const cfg = getConfig();
          const task = msg.task || 'completion';
          await ensureTaskStarted(task);

          // Three request shapes:
          //  a) explicit prefix/suffix/context (the renderer already sliced)
          //  b) { file, cursorOffset } — bridge reads the file from disk
          //  c) { text, cursorOffset, fileKey } — the LIVE editor buffer,
          //     which is ahead of disk while the user types (Phase 5 path)
          let prompt;
          let fimMessages = null;
          let fileKey = msg.fileKey;
          let parts = null;
          let headerEnd = 0;
          let originalText = null;
          const activePath = String(msg.file ?? msg.fileKey ?? '');
          const isRemote = runtime.status().backend === 'remote';
          if (msg.text != null) {
            originalText = String(msg.text);
          } else if (msg.file != null) {
            const abs = resolveWorkspaceFile(msg.file);
            originalText = fs.readFileSync(abs, 'utf8');
            fileKey = fileKey ?? abs;
          }

          const ecoSignals = await detectEcosystemSignals(
            workspaceRoot,
            {
              openPath: activePath,
              code: originalText ?? String(msg.prefix ?? ''),
            },
            fs.promises
          );
          const extraLines = [];
          if (ecoSignals.appStudio) {
            extraLines.push(
              '// AppStudio v1.5 (.mt): import "studio/App|Components|State|Storage|Store"; ui.page/row/column; state.get_or/set; string keys {"k": v}; root-relative imports only (no ../).'
            );
          }
          if (ecoSignals.spid3rWeb) {
            extraLines.push(
              '// Spid3rWeb v2.0 (.mt): import "framework/Web|Api|Mvc|Microservice"; web()/api_app()/service(); req.validate_or_fail; model(); schema(); send_json/send_html.'
            );
          }
          const extraComment = extraLines.join('\n');

          if (originalText != null) {
            parts = buildContext(originalText, Number(msg.cursorOffset ?? 0), { extraComment });
            headerEnd = parts.headerEnd;
            fileKey = fileKey ?? `buffer:${msg.fileKey ?? 'default'}`;
          }

          if (isRemote) {
            const eco = await resolveEcosystem({
              openPath: activePath,
              code: originalText ?? String(msg.prefix ?? ''),
              maxChars: 5500,
            });
            fimMessages = buildFimChatMessages({
              context: parts ? parts.context : msg.context || extraComment,
              prefix: parts ? parts.prefix : String(msg.prefix ?? ''),
              suffix: parts ? parts.suffix : String(msg.suffix ?? ''),
              path: activePath,
              ecosystem: eco,
            });
          } else if (parts) {
            prompt = buildFimPrompt(runtime.modelEntry, parts);
          } else {
            prompt = buildFimPrompt(runtime.modelEntry, {
              prefix: String(msg.prefix ?? ''),
              suffix: String(msg.suffix ?? ''),
              context: msg.context ?? (extraComment || undefined),
            });
          }

          const result = await generateOwned({
            requestId: id,
            ...(fimMessages ? { messages: fimMessages } : { prompt }),
            fileKey,
            maxTokens: Number(msg.maxTokens ?? cfg.maxTokensCompletion),
            temperature: Number(msg.temperature ?? cfg.temperatureCompletion),
            onToken: (delta) => send({ type: 'token', id, data: delta }),
          });
          const text = cleanCompletion(result.text, runtime.modelEntry);

          // Parse-validate before the suggestion is allowed on screen (§5A).
          // The candidate is the full buffer with the model's code filled in.
          let valid = true;
          let invalidReason = null;
          if (originalText != null && parts && text.trim().length > 0) {
            const candidate = originalText.slice(0, headerEnd) + parts.prefix + text + parts.suffix;
            const check = await validateAttributed(candidate, originalText, msg.file ?? msg.fileKey ?? null);
            valid = check.ok;
            invalidReason = check.diagnostic ? `${check.diagnostic.code} ${check.diagnostic.message}`.slice(0, 200) : null;
          }

          send({
            type: 'done',
            id,
            text,
            valid,
            invalidReason,
            ttfbMs: result.ttfbMs,
            totalMs: result.totalMs,
          });
        } catch (err) {
          // Same-file preemption aborts the older request — report it as
          // cancelled rather than an error so clients don't toast it.
          if (err.name === 'AbortError') {
            send({ type: 'cancelled', id });
          } else {
            send({ type: 'error', id, message: err.message });
          }
        }
        return;
      }

      case 'chat': {
        const id = String(msg.id ?? '');
        try {
          const cfg = getConfig();
          await ensureTaskStarted('chat');
          // A client may send conversation history (follow-up questions). The
          // preamble must still lead it: previously any supplied `messages`
          // replaced the whole array, so a multi-turn chat lost its grounding
          // and answered as a bare model.
          const supplied = Array.isArray(msg.messages) ? sanitizeChatMessages(msg.messages) : [];
          // Ground the turn in what the user is looking at. The preamble stays
          // first and byte-stable so llama-server's prefix cache still hits on
          // the part that never changes; the context follows it.
          const project = msg.project ? await projectContext(workspaceRoot, { budget: 600 }) : '';
          const workspace = await workspaceSummary(workspaceRoot).catch(() => '');
          const modules = typeof msg.path === 'string' ? await moduleContext(workspaceRoot, msg.path) : '';
          const context = chatContextBlock({
            workspace,
            path: typeof msg.path === 'string' ? msg.path : undefined,
            text: typeof msg.text === 'string' ? msg.text : undefined,
            selection: typeof msg.selection === 'string' ? msg.selection : undefined,
            project,
            modules,
          });
          // Where the grounding block rides depends on the chat template.
          // Measured with the pane's real context block: on a ChatML model, a
          // conversation with history answered a question about the open buffer
          // from thin air 3/3 times when the block sat in the system message;
          // the same block at the head of the newest user turn answered
          // correctly 3/3. The block leads, the question follows — question-
          // first made the model latch onto the question's words instead.
          // Templates we can trust keep the block in the system message, where
          // the byte-stable preamble is what the prefix cache reuses.
          // A custom endpoint gets the user-turn placement too: it is a
          // third-party server whose chat template we cannot inspect, and the
          // context-first layout is the one that survived measurement.
          const runtimeStatus = runtime.status();
          const chatml = runtimeStatus.model?.chatTemplate === 'chatml' || runtimeStatus.backend === 'remote';
          /**
           * The compiler-verified language contract.
           *
           * Chat was the ONE inference path that never received it: generate,
           * refactor, agent, explain and diagnose all pass `languagePrimer()`,
           * and this case passed only `chatSystemPreamble()` — a short list of
           * reminders. So "why is this Spid3r wrong?" was answered by a model
           * that had never been shown the language. It reached for Rust: `i32`
           * and `str` (E1304), implicit returns (E1027), `match` without the
           * required parentheses, `fn` members without `public` (E1300), and
           * stdlib calls that do not exist. No model size fixes that — the 7 B
           * fails the same way, because the spec was never in the prompt.
           *
           * Placement matters. The preamble is byte-stable and leads, and the
           * primer is byte-stable too, so llama-server's prefix cache still hits
           * on everything up to the context block. The cost is ~1.2 K prompt
           * tokens: ~10 ms at the measured 118 t/s prefill, which is noise next
           * to 12.7 t/s generation.
           */
          const lastUserText =
            supplied.length > 0
              ? String([...supplied].reverse().find((m) => m.role === 'user')?.content ?? '')
              : String(msg.message ?? '');
          const [primer, ecosystem] = await Promise.all([
            languagePrimer(),
            resolveEcosystem({
              openPath: typeof msg.path === 'string' ? msg.path : '',
              code: [msg.selection, msg.text].filter(Boolean).join('\n'),
              instruction: lastUserText,
            }),
          ]);
          const system = [chatSystemPreamble(ecosystem), primer].filter(Boolean).join('\n\n');
          const contextPrefix = context && chatml ? `${context}\n\n` : '';
          const systemWithGrounding = !chatml && context ? `${system}\n\n${context}` : system;
          const withContext = (content) => (contextPrefix ? `${contextPrefix}${content}` : content);
          const messages = supplied.length
            ? [
                { role: 'system', content: systemWithGrounding },
                ...(() => {
                  const history = supplied.filter((m) => m.role !== 'system');
                  const last = history[history.length - 1];
                  if (last && last.role === 'user') {
                    history[history.length - 1] = { ...last, content: withContext(String(last.content ?? '')) };
                  }
                  return history;
                })(),
              ]
            : [
                { role: 'system', content: systemWithGrounding },
                { role: 'user', content: withContext(String(msg.message ?? '')) },
              ];
          const result = await generateOwned({
            requestId: id,
            messages,
            maxTokens: Number(msg.maxTokens ?? cfg.maxTokensChat),
            temperature: Number(msg.temperature ?? cfg.temperatureChat),
            onToken: (delta) => send({ type: 'token', id, data: delta }),
            // A chat reply that hits the cap is resumed rather than truncated.
            continueOnLength: true,
            maxContinuations: Number(msg.maxContinuations ?? cfg.maxContinuations),
            continuationBudgetChars: Number(cfg.continuationBudgetChars),
          });
          send({
            type: 'done',
            id,
            text: result.text,
            ttfbMs: result.ttfbMs,
            totalMs: result.totalMs,
            continuations: result.continuations ?? 0,
            finishReason: result.finishReason ?? null,
            // Still cut off after every continuation round: the pane marks
            // the reply incomplete and offers Continue, instead of letting a
            // half answer look finished.
            incomplete: Boolean(result.incomplete),
            // Engine-reported token counts and decode rate, so a benchmark can
            // be reproduced through the product instead of re-derived from
            // character counts (plan: benchmark honesty rule).
            genTokens: result.genTokens,
            genTokPerSec: result.genTokPerSec,
          });
        } catch (err) {
          if (err.name === 'AbortError') {
            send({ type: 'cancelled', id });
          } else {
            send({ type: 'error', id, message: err.message });
          }
        }
        return;
      }

      /**
       * Turns code the model already produced (a chat reply) into the same
       * approval unit Generate uses: region + diff + compiler verdict. No
       * inference happens here — this is the trust boundary, so it only ever
       * describes bytes the client already has, and `spidr check` decides
       * whether the result may be applied.
       */
      case 'propose': {
        const id = String(msg.id ?? '');
        try {
          const text = String(msg.text ?? '');
          const proposed = String(msg.proposed ?? '');
          if (!proposed.trim()) throw new Error('nothing to apply — the reply contained no code');
          // `locate: true` means "find where this belongs in the buffer". The
          // client sends it for a chat fragment, where it has no region to
          // offer; offsets it does send are then hints, not instructions.
          const locate = Boolean(msg.locate) || msg.regionStart == null;
          /**
           * Hints travel even in locate mode, and that is deliberate.
           *
           * Locate mode used to drop them, which left the patch engine with no
           * insertion point at all — so a reply that added a *new* function
           * (nothing to match, nothing to anchor) fell through every strategy
           * and was refused with "could not find where this code belongs",
           * while the client had sent a perfectly good cursor. Passing the
           * offsets through keeps locate mode's preference for a real anchor
           * and restores the last-resort insert at the cursor.
           */
          const start = msg.regionStart == null ? -1 : clampOffset(msg.regionStart, 0, text.length);
          const end =
            msg.regionEnd == null ? start : Math.max(start, clampOffset(msg.regionEnd, start, text.length));
          const built = makeProposal({
            label: msg.path,
            text,
            reply: proposed,
            hintStart: start,
            hintEnd: end,
            mode: locate ? 'locate' : 'region',
          });
          if (!built.proposal) throw new Error(built.reason ?? 'no proposal');
          const check = await validateParse(built.candidate, msg.path ?? null);
          built.proposal.valid = check.ok;
          built.proposal.invalidReason = check.diagnostic
            ? `${check.diagnostic.code} ${check.diagnostic.message}`.slice(0, 200)
            : null;
          built.proposal.semantic = semanticOf(check);
          send({
            type: 'done',
            id,
            text: proposed,
            valid: check.ok,
            invalidReason: built.proposal.invalidReason,
            proposal: built.proposal,
            diagnostic: check.diagnostic ?? null,
          });
        } catch (err) {
          send({ type: 'error', id, message: err.message });
        }
        return;
      }

      /**
       * Turns a rejected proposal into a corrected one.
       *
       * Kept separate from `propose` on purpose: `propose` is the trust
       * boundary and runs no inference, so it can never rewrite the user's
       * code behind their back. This is the explicit "the compiler said no,
       * try once more" path, and it still ends in an approval card.
       */
      case 'repair': {
        const id = String(msg.id ?? '');
        try {
          const cfg = getConfig();
          const text = String(msg.text ?? '');
          const code = String(msg.code ?? '');
          if (!code.trim()) throw new Error('nothing to repair');
          const candidate = String(msg.candidate ?? code);
          const requestedModelId = String(msg.modelId ?? '').trim();
          // The IDE sends `requireModel: true` (and the selected model id) for
          // Magic Fix / Quick Fix. That is a hard requirement: ask the model
          // the user selected FIRST, and only fall back to the mechanical
          // compiler repair if that model cannot produce a usable fix. The
          // legacy shape (no flag, no id) keeps the old deterministic-first
          // behaviour so probes and non-UI callers are unchanged.
          const requireModel = msg.requireModel === true || Boolean(requestedModelId);
          const selectedModelId = requestedModelId || String(cfg.chatModelId ?? '').trim();

          if (requireModel) {
            let modelError = null;
            let usedModelId = selectedModelId || null;
            try {
              const started = await ensureSelectedModelStarted(selectedModelId, { task: 'chat' });
              usedModelId = started?.model?.id ?? usedModelId;
              const fix = await repairCandidate({
                requestId: id,
                label: msg.path,
                baseline: text,
                candidate,
                diagnostic: msg.diagnostic ?? null,
                instruction: msg.instruction ? String(msg.instruction) : '',
              });
              if (!fix.proposal) throw new Error(fix.reason ?? 'the repair did not produce a usable change');
              send({
                type: 'done',
                id,
                text: fix.proposal.proposed,
                candidate: fix.candidate,
                valid: true,
                proposal: fix.proposal,
                repaired: true,
                modelId: usedModelId,
                modelUsed: true,
              });
              return;
            } catch (err) {
              if (err.name === 'AbortError') {
                send({ type: 'cancelled', id });
                return;
              }
              modelError = err.message;
            }
            // The selected model was contacted but could not produce a usable
            // fix. Mechanical compiler repairs are still offered so the user
            // is not left with nothing, and the reply records that the model
            // was not the author (`modelUsed: false` + `modelError`).
            const quick = await deterministicFix({ label: msg.path, baseline: text, candidate });
            if (quick) {
              send({
                type: 'done',
                id,
                text: quick.proposal.proposed,
                candidate: quick.candidate,
                valid: true,
                proposal: quick.proposal,
                repaired: true,
                modelId: usedModelId,
                modelUsed: false,
                modelError,
              });
              return;
            }
            const typeQuick = await returnTypeRepair({ label: msg.path, baseline: text, candidate });
            if (typeQuick) {
              send({
                type: 'done',
                id,
                text: typeQuick.proposal.proposed,
                candidate: typeQuick.candidate,
                valid: true,
                proposal: typeQuick.proposal,
                repaired: true,
                modelId: usedModelId,
                modelUsed: false,
                modelError,
              });
              return;
            }
            throw new Error(modelError ?? 'the repair did not produce a usable change');
          }

          // "Fix with AI" without an explicit model selection first tries the
          // deterministic path, because for punctuation-class errors the
          // compiler points one line past the mistake and a model round-trip
          // spends seconds learning that. This runs BEFORE the inference
          // engine is started: a repair that the compiler can make on its own
          // must not boot a 3 GB model. Anything the compiler still rejects
          // goes to the model as before.
          const quick = await deterministicFix({ label: msg.path, baseline: text, candidate });
          if (quick) {
            send({
              type: 'done',
              id,
              text: quick.proposal.proposed,
              candidate: quick.candidate,
              valid: true,
              proposal: quick.proposal,
              repaired: true,
            });
            return;
          }
          // E1302 has the same deterministic shape: the compiler names the
          // `return` line and both types. Fixing it here must not boot a
          // 3 GB model for a change the compiler can verify on its own.
          // Anything it cannot fix mechanically goes to the model as before.
          const typeQuick = await returnTypeRepair({ label: msg.path, baseline: text, candidate });
          if (typeQuick) {
            send({
              type: 'done',
              id,
              text: typeQuick.proposal.proposed,
              candidate: typeQuick.candidate,
              valid: true,
              proposal: typeQuick.proposal,
              repaired: true,
            });
            return;
          }
          if (selectedModelId) await ensureSelectedModelStarted(selectedModelId, { task: 'chat' });
          else await ensureTaskStarted('code');
          const fix = await repairCandidate({
            requestId: id,
            label: msg.path,
            baseline: text,
            candidate,
            diagnostic: msg.diagnostic ?? null,
            instruction: msg.instruction ? String(msg.instruction) : '',
          });
          if (!fix.proposal) throw new Error(fix.reason ?? 'the repair did not produce a usable change');
          send({
            type: 'done',
            id,
            text: fix.proposal.proposed,
            candidate: fix.candidate,
            valid: true,
            proposal: fix.proposal,
            repaired: true,
            modelId: runtime.status().model?.id ?? selectedModelId ?? null,
            modelUsed: true,
          });
        } catch (err) {
          if (err.name === 'AbortError') send({ type: 'cancelled', id });
          else send({ type: 'error', id, message: err.message });
        }
        return;
      }

      /**
       * Multi-file agent turn.
       *
       * One instruction in, several verified proposals out. The server reads
       * every baseline, applies each section through the patch engine, and runs
       * `spid3r check` on each candidate — the model never writes anything.
       * What makes it "agentic" is the loop: read the project, decide which
       * files matter, change them together, and prove each one compiles.
       */
      case 'agent': {
        const id = String(msg.id ?? '');
        try {
          const cfg = getConfig();
          const instruction = String(msg.instruction ?? '').trim();
          if (!instruction) throw new Error('describe the change you want across the project');
          await ensureTaskStarted('code');
          const [primer, ecosystem] = await Promise.all([
            languagePrimer(),
            resolveEcosystem({
              openPath: typeof msg.path === 'string' ? msg.path : '',
              code: typeof msg.text === 'string' ? msg.text : '',
              instruction,
            }),
          ]);
          const project = await projectContext(workspaceRoot, { budget: 900 });
          const shapes = msg.path ? await moduleContext(workspaceRoot, msg.path) : '';
          const sources = msg.path ? await moduleSources(workspaceRoot, msg.path) : '';
          const modules = [shapes, sources].filter(Boolean).join('\n\n');
          const messages = buildAgentMessages({
            instruction,
            openPath: typeof msg.path === 'string' ? msg.path : undefined,
            openText: typeof msg.text === 'string' ? msg.text : '',
            project,
            modules,
            primer,
            ecosystem,
          });
          const result = await generateOwned({
            requestId: id,
            messages,
            maxTokens: Number(msg.maxTokens ?? cfg.maxTokensCode),
            temperature: 0.05,
            onToken: (delta) => send({ type: 'token', id, data: delta }),
            continueOnLength: true,
            maxContinuations: Number(msg.maxContinuations ?? cfg.maxContinuations),
            continuationBudgetChars: Number(cfg.continuationBudgetChars),
          });

          const sections = parseFileSections(result.text);
          const proposals = [];
          for (const section of sections.slice(0, MAX_AGENT_FILES)) {
            let baseline = null;
            let isNewFile = false;
            if (section.path === msg.path && typeof msg.text === 'string') {
              baseline = msg.text;
            } else {
              try {
                const abs = resolveWorkspaceFile(section.path);
                const segs = path.relative(workspaceRoot, abs).split(/[\\/]+/);
                if (segs.includes('.git') || segs.includes('node_modules')) {
                  proposals.push({ path: section.path, error: `${section.path} is inside a protected directory` });
                  continue;
                }
                if (!fs.existsSync(abs)) {
                  baseline = '';
                  isNewFile = true;
                } else {
                  baseline = fs.readFileSync(abs, 'utf8');
                }
              } catch (err) {
                proposals.push({ path: section.path, error: err?.message || `${section.path} is outside the workspace` });
                continue;
              }
            }
            const patched = applyPatch(baseline, section.code, { mode: 'locate' });
            if (!patched.ok) {
              proposals.push({ path: section.path, error: patched.error });
              continue;
            }
            const check0 = await validateParse(patched.text, section.path);
            let check = check0;
            let proposal = null;
            if (!check0.ok && check0.diagnostic && String(check0.diagnostic.code) === 'E1027') {
              const quick = await deterministicFix({ label: section.path, baseline, candidate: patched.text });
              if (quick) {
                proposal = quick.proposal;
                check = await validateParse(quick.candidate, section.path);
              }
            }
            if (check.ok && check.semantic && String(check.semantic.code) === 'E1302' && cfg.autoRepair !== false) {
              const typeQuick = await returnTypeRepair({ label: section.path, baseline, candidate: patched.text });
              if (typeQuick) {
                proposal = typeQuick.proposal;
                check = await validateParse(typeQuick.candidate, section.path);
              }
            }
            if (!proposal) {
              const diff = unifiedDiff(patched.original, patched.replacement, { label: section.path });
              proposal = {
                path: section.path,
                regionStart: patched.start,
                regionEnd: patched.end,
                original: patched.original,
                proposed: patched.replacement,
                diff: diff.diff,
                added: diff.added,
                removed: diff.removed,
                strategy: isNewFile ? 'new-file' : patched.strategy,
              };
            }
            proposals.push({
              ...proposal,
              ...(isNewFile ? { isNewFile: true } : {}),
              valid: check.ok,
              invalidReason: check.diagnostic
                ? `${check.diagnostic.code} ${check.diagnostic.message}`.slice(0, 200)
                : null,
              semantic: semanticOf(check),
            });
          }

          const openText =
            typeof msg.text === 'string' && msg.text.trim()
              ? msg.text
              : (() => {
                  try {
                    return fs.readFileSync(resolveWorkspaceFile(msg.path), 'utf8');
                  } catch {
                    return '';
                  }
                })();
          if (openText.trim()) {
            const current = await validateParse(openText, msg.path ?? null);
            const fixes = await compilerFixProposals({
              diagnostics: current.errors ?? [],
              exclude: proposals.filter((p) => !p.error).map((p) => p.path),
            });
            // First, because it is the answer the compiler asked for.
            proposals.unshift(...fixes);
          }

          send({
            type: 'done',
            id,
            text: result.text,
            proposals,
            files: proposals.length,
            valid: proposals.length > 0 && proposals.every((p) => p.valid),
            ttfbMs: result.ttfbMs,
            totalMs: result.totalMs,
            continuations: result.continuations ?? 0,
            finishReason: result.finishReason ?? null,
            // Still cut off after every continuation round: the pane marks
            // the reply incomplete and offers Continue, instead of letting a
            // half answer look finished.
            incomplete: Boolean(result.incomplete),
            grounding: { primerChars: primer.length, projectChars: project.length, moduleChars: modules.length },
          });
        } catch (err) {
          if (err.name === 'AbortError') send({ type: 'cancelled', id });
          else send({ type: 'error', id, message: err.message });
        }
        return;
      }

      // ------------------------------------------------------------ Phase 6

      case 'project': {
        try {
          const index = await projectIndex(workspaceRoot);
          send({ type: 'project', files: index.files, truncated: index.truncated, root: workspaceRoot });
        } catch (err) {
          send({ type: 'error', message: err.message });
        }
        return;
      }

      // ------------------------------------------------------------ Phase 8

      case 'models': {
        try {
          send({
            type: 'models',
            models: await listAllModels(),
            dir: getModelsDir(),
            providers: publicProviders(),
            activeDownloads: listActiveDownloads(),
            diskSpace: await getModelsDiskSpace(),
          });
        } catch (err) {
          send({ type: 'error', message: err.message });
        }
        return;
      }

      case 'download': {
        const id = String(msg.id ?? '');
        const modelId = String(msg.modelId ?? '');
        if (!modelId) {
          send({ type: 'error', id, message: 'modelId is required' });
          return;
        }
        if (downloads.has(id) || activeDownloads.has(modelId)) {
          send({ type: 'error', id, modelId, message: `a download for ${modelId} is already in progress` });
          return;
        }
        const ac = new AbortController();
        downloads.set(id, ac);
        const dlEntry = { id, modelId, phase: 'downloading', receivedBytes: 0, totalBytes: 0, ac, socketId };
        activeDownloads.set(modelId, dlEntry);
        let lastSent = 0;
        const onProgress = (p) => {
          dlEntry.phase = p.phase ?? dlEntry.phase;
          if (p.receivedBytes != null) dlEntry.receivedBytes = p.receivedBytes;
          if (p.totalBytes != null) dlEntry.totalBytes = p.totalBytes;
          const now = Date.now();
          if (p.phase === 'downloading' && now - lastSent < 250) return;
          lastSent = now;
          send({ type: 'progress', id, modelId, ...p });
        };
        try {
          const result = await downloadModel(modelId, onProgress, { signal: ac.signal });
          send({
            type: 'done',
            id,
            modelId,
            ...result,
            models: await listAllModels(),
            diskSpace: await getModelsDiskSpace(),
          });
        } catch (err) {
          if (err.name === 'AbortError') send({ type: 'cancelled', id, modelId });
          else send({ type: 'error', id, modelId, message: err.message });
        } finally {
          downloads.delete(id);
          if (activeDownloads.get(modelId) === dlEntry) activeDownloads.delete(modelId);
        }
        return;
      }

      case 'downloadCancel': {
        const byId = msg.id != null ? downloads.get(String(msg.id)) : null;
        if (byId) {
          byId.abort();
          return;
        }
        const modelId = String(msg.modelId ?? '');
        if (modelId && activeDownloads.has(modelId)) {
          activeDownloads.get(modelId).ac.abort();
        }
        return;
      }

      case 'modelDelete': {
        const id = String(msg.id ?? '');
        const modelId = String(msg.modelId ?? '');
        try {
          if (!modelId) throw new Error('modelId is required');
          if (activeDownloads.has(modelId)) {
            throw new Error(`${modelId} is downloading — cancel the transfer before deleting it`);
          }
          const status = runtime.status();
          if (status.model?.id === modelId && (status.phase === 'ready' || status.phase === 'starting')) {
            // Stop the resident model first so Windows releases the GGUF file handle cleanly.
            await runtime.stop();
            await new Promise((r) => setTimeout(r, 150));
          }
          if (getConfig().chatModelId === modelId) {
            setConfigOverride({ chatModelId: null });
          }
          const deleted = await deleteModel(modelId);
          send({ type: 'status', status: runtime.status() });
          send({ type: 'done', id, modelId, deleted, models: await listAllModels() });
        } catch (err) {
          send({ type: 'error', id, modelId, message: err.message });
        }
        return;
      }

      case 'verify': {
        const id = String(msg.id ?? '');
        const modelId = String(msg.modelId ?? '');
        try {
          const result = await verifyModel(modelId);
          send({ type: 'done', id, modelId, verify: result, models: await listAllModels() });
        } catch (err) {
          send({ type: 'error', id, modelId, message: err.message });
        }
        return;
      }

      // ------------------------------------------- custom endpoints (remote)

      /**
       * Save is deliberately allowed to succeed without a reachable endpoint:
       * a user on a flaky network must not lose the URL they just typed, and
       * the next switch or Test will report the truth. `providerTest` is the
       * only verb that talks to the endpoint from this surface.
       */
      case 'providerSave': {
        const id = String(msg.id ?? '');
        try {
          const provider = saveProvider({
            id: msg.providerId ?? undefined,
            label: msg.label,
            baseUrl: msg.baseUrl,
            // undefined = unchanged, '' = cleared. The form never echoes the
            // stored key, so an untouched field must not wipe it.
            apiKey: typeof msg.apiKey === 'string' ? msg.apiKey : undefined,
            model: msg.model,
            contextTokens: msg.contextTokens,
            supportsCode: typeof msg.supportsCode === 'boolean' ? msg.supportsCode : undefined,
          });
          send({ type: 'done', id, provider, providers: publicProviders(), models: await listAllModels() });
        } catch (err) {
          send({ type: 'error', id, message: err.message });
        }
        return;
      }

      /**
       * Deleting an endpoint that is currently the resident chat engine leaves
       * nothing to talk to, so the runtime is stopped and the chat preference
       * cleared — otherwise every later message would fail with "endpoint gone"
       * instead of falling back to a local model.
       */
      case 'providerDelete': {
        const id = String(msg.id ?? '');
        try {
          const targetId = String(msg.providerId ?? '');
          const st = runtime.status();
          const wasResident = st.endpoint?.id === targetId || st.model?.id === targetId;
          const provider = deleteProvider(targetId);
          if (wasResident) await runtime.stop();
          if (getConfig().chatModelId === provider.id) setConfigOverride({ chatModelId: null });
          send({ type: 'status', status: runtime.status() });
          send({ type: 'done', id, provider, providers: publicProviders(), models: await listAllModels() });
        } catch (err) {
          send({ type: 'error', id, message: err.message });
        }
        return;
      }

      /**
       * Checks a draft (values still in the form) or a saved endpoint. The URL
       * is normalized through the same function Save uses, so Test can never
       * pass on a URL Save would reject.
       */
      case 'providerTest': {
        const id = String(msg.id ?? '');
        try {
          const stored = msg.providerId ? providerForId(String(msg.providerId)) : null;
          const baseUrl = normalizeBaseUrl(msg.baseUrl ?? stored?.baseUrl);
          const model = String(msg.model ?? stored?.model ?? '').trim();
          if (!model) throw new Error('model id is required — it is the name your endpoint expects');
          const apiKey = typeof msg.apiKey === 'string' && msg.apiKey.length > 0 ? msg.apiKey : (stored?.apiKey ?? '');
          const probe = await probeProvider({ baseUrl, model, apiKey, label: stored?.label ?? 'draft' }, { timeoutMs: 20000 });
          send({ type: 'done', id, probe });
        } catch (err) {
          send({ type: 'error', id, message: err.message });
        }
        return;
      }

      case 'providerModels': {
        const id = String(msg.id ?? '');
        try {
          const stored = msg.providerId ? providerForId(String(msg.providerId)) : null;
          const baseUrl = normalizeBaseUrl(msg.baseUrl ?? stored?.baseUrl);
          const apiKey = typeof msg.apiKey === 'string' && msg.apiKey.length > 0 ? msg.apiKey : (stored?.apiKey ?? '');
          const listed = await fetchProviderModels({ baseUrl, apiKey });
          send({ type: 'done', id, ok: listed.ok, advertisedModels: listed.models, error: listed.error ?? null });
        } catch (err) {
          send({ type: 'error', id, message: err.message });
        }
        return;
      }

      case 'generate':
      case 'refactor': {
        const id = String(msg.id ?? '');
        try {
          const cfg = getConfig();
          const text = String(msg.text ?? '');
          const instruction = String(msg.instruction ?? '').trim();
          const region = regionOf(text, msg.regionStart, msg.regionEnd);
          if (msg.type === 'refactor') {
            if (!text) throw new Error('refactor needs the current buffer text');
            if (!region.original.trim()) throw new Error('the target region is empty — select some code first');
          } else {
            if (!region.original.trim() && !instruction) {
              throw new Error('describe what to generate, or select some code first');
            }
          }

          // A region too large to send whole is no longer refused. Sending an
          // outline plus the head of the file lets the model quote the lines it
          // wants to change, and the patch engine places them. This is what
          // makes "edit this file" work on a file bigger than the prompt budget
          // instead of answering "select a block under 6000 chars".
          const truncated = region.original.length > MAX_REGION_CHARS;
          let codeForPrompt = region.original;
          if (truncated) {
            const outline = buildOutline(region.original);
            codeForPrompt =
              `${outline.text}\n\n` +
              `FIRST ${LARGE_FILE_EXCERPT_CHARS} CHARACTERS OF THE FILE (the rest is omitted; the outline above covers it):\n` +
              region.original.slice(0, LARGE_FILE_EXCERPT_CHARS);
          }

          await ensureTaskStarted('code');
          const [primer, ecosystem] = await Promise.all([
            languagePrimer(),
            resolveEcosystem({
              openPath: typeof msg.path === 'string' ? msg.path : '',
              code: codeForPrompt,
              instruction,
            }),
          ]);
          const project = msg.project ? await projectContext(workspaceRoot, { budget: 700 }) : '';
          const modules = msg.path ? await moduleContext(workspaceRoot, msg.path) : '';
          const messages =
            msg.type === 'generate'
              ? buildGenerateMessages({
                  instruction: instruction || 'Implement the missing code.',
                  path: msg.path,
                  code: codeForPrompt,
                  project: [project, modules].filter(Boolean).join('\n\n'),
                  primer,
                  ecosystem,
                  protocol: 'edits',
                })
              : buildRefactorMessages({
                  instruction,
                  path: msg.path,
                  code: codeForPrompt,
                  project: [project, modules].filter(Boolean).join('\n\n'),
                  primer,
                  ecosystem,
                  protocol: 'edits',
                });

          const result = await generateOwned({
            requestId: id,
            messages,
            maxTokens: Number(msg.maxTokens ?? cfg.maxTokensCode),
            temperature: Number(msg.temperature ?? cfg.temperatureCode),
            onToken: (delta) => send({ type: 'token', id, data: delta }),
            // This is the path that used to lose half a function: the reply hit
            // 512 tokens, the stream ended normally, and parse-validation then
            // discarded the unbalanced result. Resuming is cheaper than
            // regenerating and keeps the code the model already committed to.
            continueOnLength: true,
            maxContinuations: Number(msg.maxContinuations ?? cfg.maxContinuations),
            continuationBudgetChars: Number(cfg.continuationBudgetChars),
          });

          // Which region may be replaced, and whether to trust it.
          //
          // `mode: 'region'` splices the reply over the whole span. That is
          // right for a real selection and for a genuine whole-file rewrite —
          // and catastrophic for anything else, because a one-line reply then
          // replaces the entire file (measured: +1/−27 on a 62-line file that
          // still "parses"). So the region is only trusted when the user
          // selected it, or when the reply is large enough to plausibly be a
          // rewrite of it. Otherwise the patch engine has to locate the edit.
          const selection = region.start > 0 || region.end < text.length;
          const rawReply = extractEditText(result.text) ?? '';
          const trust = trustRegion({ selection, regionText: region.original, reply: rawReply });
          const mode = !truncated && trust ? 'region' : 'locate';

          let built = makeProposal({
            label: msg.path,
            text,
            reply: result.text,
            hintStart: mode === 'region' ? region.start : -1,
            hintEnd: mode === 'region' ? region.end : -1,
            mode,
          });

          let valid = false;
          let invalidReason = null;
          let diagnostic = null;
          let repaired = false;

          if (built.proposal) {
            const check = await validateParse(built.candidate, msg.path ?? null);
            valid = check.ok;
            diagnostic = check.diagnostic ?? null;
            invalidReason = check.diagnostic
              ? `${check.diagnostic.code} ${check.diagnostic.message}`.slice(0, 200)
              : null;
            built.proposal.valid = valid;
            built.proposal.invalidReason = invalidReason;
            built.proposal.semantic = semanticOf(check);

            // E1302 is the one semantic error the compiler names precisely
            // enough to repair without the model: the offending `return`
            // line, the expected type and the got type. The deterministic
            // pass is compiler-verified, so when its shape matches the card
            // arrives already correct and labelled repaired instead of
            // "Parses, but the compiler still reports E1302" with no way
            // forward. Every other semantic code keeps the deliberate
            // no-auto-repair stance: it can be the change the user wanted.
            if (valid && check.semantic && String(check.semantic.code) === 'E1302' && cfg.autoRepair !== false) {
              const typeQuick = await returnTypeRepair({ label: msg.path, baseline: text, candidate: built.candidate });
              if (typeQuick) {
                built = { proposal: typeQuick.proposal, candidate: typeQuick.candidate, fenced: true };
                valid = true;
                invalidReason = null;
                diagnostic = null;
                repaired = true;
              }
            }

            // One automatic repair, only for a structural error the compiler is
            // sure about. A semantic error can be the change the user wanted, so
            // it is reported rather than "fixed".
            const structural = check.diagnostic && STRUCTURAL_PHASES.has(String(check.diagnostic.phase));
            if (!valid && structural) {
              // Punctuation-class errors are repaired deterministically first:
              // E1027 points at the line AFTER a missing semicolon, which a
              // model reliably "fixes" wrongly. The compiler verifies anything
              // this path produces, so it cannot make the card worse.
              const quick = await deterministicFix({ label: msg.path, baseline: text, candidate: built.candidate });
              if (quick) {
                built = { proposal: quick.proposal, candidate: quick.candidate, fenced: true };
                valid = true;
                invalidReason = null;
                diagnostic = null;
                repaired = true;
              }
            }
            if (!valid && structural && cfg.autoRepair !== false) {
              try {
                const fix = await repairCandidate({
                  requestId: id,
                  label: msg.path,
                  baseline: text,
                  candidate: built.candidate,
                  diagnostic: check.diagnostic,
                  instruction,
                });
                if (fix.proposal) {
                  built = { proposal: fix.proposal, candidate: fix.candidate, fenced: true };
                  valid = true;
                  invalidReason = null;
                  diagnostic = null;
                  repaired = true;
                }
              } catch (repairErr) {
                // A failed repair must not lose the first answer: the card is
                // still shown with its diagnostic.
                if (repairErr.name === 'AbortError') throw repairErr;
                send({ type: 'note', id, message: `auto-repair failed: ${repairErr.message}` });
              }
            }
          }

          send({
            type: 'done',
            id,
            text: result.text,
            ttfbMs: result.ttfbMs,
            totalMs: result.totalMs,
            valid,
            invalidReason,
            proposal: built.proposal,
            diagnostic,
            repaired,
            note: built.reason ?? null,
            // How many times the reply had to be resumed. Reported so "the
            // model stopped halfway" is visible in the UI instead of being a
            // guess the user has to make from a broken diff.
            continuations: result.continuations ?? 0,
            finishReason: result.finishReason ?? null,
            // Still cut off after every continuation round: the pane marks
            // the reply incomplete and offers Continue, instead of letting a
            // half answer look finished.
            incomplete: Boolean(result.incomplete),
            // What grounding actually went into the prompt. Reported so the
            // claim "the model sees your project" is checkable rather than
            // asserted (plan §5F: project context only when permitted).
            grounding: { primerChars: primer.length, projectChars: project.length, moduleChars: modules.length },
          });
        } catch (err) {
          if (err.name === 'AbortError') send({ type: 'cancelled', id });
          else send({ type: 'error', id, message: err.message });
        }
        return;
      }

      case 'explain':
      case 'diagnose': {
        const id = String(msg.id ?? '');
        try {
          const cfg = getConfig();
          let text = String(msg.text ?? '');
          if (!text && msg.path) {
            try {
              text = fs.readFileSync(resolveWorkspaceFile(msg.path), 'utf8');
            } catch {
              /* optional fallback when file is not open in a tab */
            }
          }
          if (msg.type === 'explain') {
            if (!(String(msg.selection ?? '') || text).trim()) {
              throw new Error('nothing to explain — select code or open a file');
            }
          } else {
            const diagnostics = Array.isArray(msg.diagnostics) ? msg.diagnostics : [];
            if (!diagnostics.length) throw new Error('no diagnostics supplied');
          }
          await ensureTaskStarted('chat');
          const [primer, ecosystem] = await Promise.all([
            languagePrimer(),
            resolveEcosystem({
              openPath: typeof msg.path === 'string' ? msg.path : '',
              code: text,
              instruction: String(msg.question ?? msg.output ?? ''),
            }),
          ]);
          const projectFiles = msg.project ? await projectContext(workspaceRoot, { budget: 700 }) : '';
          // An explanation of a file that imports things is wrong without the
          // imports' shape — "add is undefined" is answered by seeing whether
          // lib.matrix exports it.
          const modules = msg.path ? await moduleContext(workspaceRoot, msg.path) : '';
          const project = [projectFiles, modules].filter(Boolean).join('\n\n');

          let messages;
          let maxTokens;
          if (msg.type === 'explain') {
            const raw = String(msg.selection ?? '') || text;
            const truncated = raw.length > EXPLAIN_SOURCE_CHARS;
            const outline = truncated ? buildOutline(raw) : null;
            // A file whose declarations are mostly duplicates is described by
            // its outline; showing a long excerpt of it only misleads.
            const repetitive =
              outline && outline.decls > 0 && outline.collapsed / outline.decls > 0.5;
            const code = raw.slice(0, truncated ? (repetitive ? EXPLAIN_EXCERPT_CHARS : EXPLAIN_SOURCE_CHARS) : raw.length);
            messages = buildExplainMessages({
              question: msg.question ? String(msg.question) : '',
              path: msg.path,
              code,
              project,
              primer,
              ecosystem,
              truncated,
              totalChars: raw.length,
              // For a file too large to send, the outline is the only way the
              // answer can be about the whole file rather than its first page.
              outline: outline?.text ?? null,
            });
            maxTokens = Number(msg.maxTokens ?? cfg.maxTokensExplain);
          } else {
            const diagnostics = Array.isArray(msg.diagnostics) ? msg.diagnostics : [];
            // Source around the first diagnostic: three lines either side is
            // enough for the model to see the construct that failed.
            const first = diagnostics[0];
            let code = '';
            if (text) {
              const lines = text.split('\n');
              const at = Math.max(0, (Number(first.line) || 1) - 1);
              code = lines.slice(Math.max(0, at - 3), at + 4).join('\n');
            }
            messages = buildDiagnoseMessages({
              path: msg.path,
              diagnostics,
              code,
              output: msg.output,
              primer,
              ecosystem,
            });
            maxTokens = Number(msg.maxTokens ?? cfg.maxTokensExplain);
          }
          const result = await generateOwned({
            requestId: id,
            messages,
            maxTokens,
            temperature: cfg.temperatureChat,
            onToken: (delta) => send({ type: 'token', id, data: delta }),
            // Explanations were the last path still cutting off mid-sentence:
            // prose hits its cap just as easily as code, and unlike code it has
            // no parse check to reveal the loss.
            continueOnLength: true,
            maxContinuations: Number(msg.maxContinuations ?? cfg.maxContinuations),
            continuationBudgetChars: Number(cfg.continuationBudgetChars),
          });
          send({
            type: 'done',
            id,
            text: result.text,
            ttfbMs: result.ttfbMs,
            totalMs: result.totalMs,
            continuations: result.continuations ?? 0,
            finishReason: result.finishReason ?? null,
            // Still cut off after every continuation round: the pane marks
            // the reply incomplete and offers Continue, instead of letting a
            // half answer look finished.
            incomplete: Boolean(result.incomplete),
            // Engine-reported token counts and decode rate, so a benchmark can
            // be reproduced through the product instead of re-derived from
            // character counts (plan: benchmark honesty rule).
            genTokens: result.genTokens,
            genTokPerSec: result.genTokPerSec,
          });
        } catch (err) {
          if (err.name === 'AbortError') send({ type: 'cancelled', id });
          else send({ type: 'error', id, message: err.message });
        }
        return;
      }

      case 'cancel': {
        const targetId = String(msg.id ?? '');
        const mAc = ownedMissions.get(targetId);
        if (mAc) mAc.abort();
        runtime.cancel(scopedId(targetId));
        runtime.cancel(scopedId(`${targetId}-repair`));
        return;
      }

      case 'mission_cancel': {
        const targetId = String(msg.id ?? '');
        ownedMissions.get(targetId)?.abort();
        return;
      }

      case 'mission_list': {
        const id = String(msg.id ?? '');
        try {
          const store = new MemoryStore(workspaceRoot);
          const runs = await store.listRuns();
          send({ type: 'done', id, text: '', runs: runs.slice(0, 12) });
        } catch (err) {
          send({ type: 'error', id, message: err.message });
        }
        return;
      }

      case 'mission_rollback': {
        const id = String(msg.id ?? '');
        try {
          const pool = modelPool ?? new DualModelPool({ onLog: (m) => console.log(m) });
          const orchestrator = new AutonomousOrchestrator({
            workspaceRoot,
            spid3rBin,
            modelPool: pool,
            onLog: (m) => console.log(m),
          });
          const rb = await orchestrator.rollbackMission(String(msg.runId ?? ''), msg.checkpointId ? String(msg.checkpointId) : null);
          send({ type: 'done', id, text: `Rolled back to checkpoint ${rb.checkpointId}`, checkpointId: rb.checkpointId, rollback: rb });
        } catch (err) {
          send({ type: 'error', id, message: err.message });
        }
        return;
      }

      case 'mission_start':
      case 'mission_resume': {
        const id = String(msg.id ?? '');
        const ac = new AbortController();
        ownedMissions.set(id, ac);
        let lastEvt = {
          state: 'INTAKE_AND_GROUND',
          actor: 'orchestrator',
          message: 'Mission running…',
        };
        const heartbeat = setInterval(() => {
          if (!open || ac.signal.aborted) return;
          send({ type: 'mission_event', id, ...lastEvt, heartbeat: true });
        }, 10000);
        heartbeat.unref?.();
        try {
          const pool = modelPool ?? new DualModelPool({ onLog: (m) => console.log(m) });
          const orchestrator = new AutonomousOrchestrator({
            workspaceRoot,
            spid3rBin,
            modelPool: pool,
            onLog: (m) => console.log(m),
          });
          const out = await orchestrator.runMission({
            goal: String(msg.goal ?? msg.instruction ?? '').trim(),
            taskType: msg.task ? String(msg.task) : 'multifile',
            profile: msg.profile ? String(msg.profile) : 'max',
            openPath: typeof msg.path === 'string' ? msg.path : null,
            openText: typeof msg.text === 'string' ? msg.text : '',
            runEngines: Boolean(msg.runEngines),
            maxHealAttempts: Number(msg.maxHealAttempts ?? getConfig().maxHealAttempts ?? 4),
            resumeRunId: msg.type === 'mission_resume' && msg.runId ? String(msg.runId) : null,
            signal: ac.signal,
            onEvent: (evt) => {
              lastEvt = evt;
              send({ type: 'mission_event', id, ...evt });
            },
          });
          send({
            type: 'done',
            id,
            text: out.text ?? '',
            runId: out.runId,
            missionStatus: out.status,
            checkpointId: out.checkpointId ?? null,
            finalCheckpointId: out.finalCheckpointId ?? null,
            checkpoints: out.checkpoints ?? [],
            proposals: out.proposals ?? [],
            files: out.proposals?.length ?? 0,
            valid: Boolean(out.ok),
            events: out.events ?? [],
          });
        } catch (err) {
          if (err.name === 'AbortError') send({ type: 'cancelled', id });
          else send({ type: 'error', id, message: err.message });
        } finally {
          clearInterval(heartbeat);
          ownedMissions.delete(id);
        }
        return;
      }

      default:
        send({ type: 'error', message: `unknown message type: ${String(msg.type)}` });
    }
  });
}

/**
 * Normalises client-supplied chat history so roles strictly alternate
 * user → assistant → user → … (required by Jinja chat templates).
 */
export function sanitizeChatMessages(supplied) {
  const out = [];
  for (const m of supplied) {
    if (!m || typeof m.role !== 'string' || m.content == null) continue;
    const role = m.role === 'assistant' ? 'assistant' : m.role === 'user' ? 'user' : null;
    if (!role) continue;
    const content = String(m.content).trim();
    if (!content) continue;
    if (out.length === 0 && role !== 'user') continue;
    if (out.length > 0 && out[out.length - 1].role === role) {
      out[out.length - 1] = { role, content: `${out[out.length - 1].content}\n\n${content}` };
    } else {
      out.push({ role, content });
    }
  }
  return out;
}

/** Convenience for the REST surface. */
export async function aiSummary() {
  const hw = hardwareInfo();
  const models = await listAllModels();
  const rec = recommendLocalAi(models, hw);
  const cfg = getConfig();
  return {
    models,
    dir: getModelsDir(),
    diskSpace: await getModelsDiskSpace(),
    activeDownloads: listActiveDownloads(),
    hardware: hw,
    recommendation: { ...rec, effectiveLocalAiEnabled: cfg.localAiEnabled ?? rec.defaultEnabled },
    providers: publicProviders(),
    settings: {
      threads: cfg.threads ?? null,
      contextTokens: cfg.contextTokens,
      temperatureChat: cfg.temperatureChat,
      temperatureCode: cfg.temperatureCode,
      gpuLayers: Number(cfg.gpuLayers ?? 0),
      idleStopMinutes: cfg.idleStopMinutes,
      autoRepair: cfg.autoRepair !== false,
    },
  };
}

// modelForTask is used indirectly through runtime.ensureStarted; keeping the
// import referenced here documents the intended flow for future readers.
void modelForTask;
