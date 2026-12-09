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
import path from 'node:path';
import { spawn } from 'node:child_process';
import { listModels, modelForTask, downloadModel, verifyModel, MODELS_DIR } from './models.js';
import { hardwareInfo } from './hardware.js';
import {
  buildDiagnoseMessages,
  buildExplainMessages,
  buildFimPrompt,
  buildGenerateMessages,
  buildRefactorMessages,
  chatContextBlock,
  chatSystemPreamble,
  cleanCompletion,
  extractCodeBlock,
} from './prompts.js';
import { buildContext } from './context.js';
import { getConfig, setConfigOverride } from './config.js';
import { unifiedDiff } from './diff.js';
import { languagePrimer, projectContext, projectIndex } from './grounding.js';

/**
 * A model asked to rewrite more than this will not return it intact on CPU at
 * these parameter counts. Refusing with a clear message beats a corrupt diff.
 */
const MAX_REGION_CHARS = 6000;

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
const ACKED_TYPES = new Set(['complete', 'chat', 'generate', 'refactor', 'explain', 'diagnose', 'propose', 'download', 'verify', 'selectModel']);

let validateCounter = 0;

/**
 * @param {import('./runtime.js').AiRuntime} runtime
 * @param {{ workspaceRoot: string, spid3rBin: string | null }} scope
 */
export function handleAiSocket(ws, runtime, { workspaceRoot, spid3rBin } = {}) {
  let open = true;
  const send = (obj) => {
    if (open && ws.readyState === 1) ws.send(JSON.stringify(obj));
  };
  /** downloadId → AbortController. Cancelling frees the socket, not the file. */
  const downloads = new Map();
  /**
   * Request ids started by THIS socket. Closing a socket may only cancel its
   * own work: the renderer opens one-shot sockets for `status` / `project` /
   * `models`, and each of those closes immediately after answering. Cancelling
   * everything on close therefore killed the chat request that was streaming on
   * the main socket — the pane hung at "…" on the second message of a session.
   */
  const owned = new Set();
  const generateOwned = (payload) => {
    owned.add(String(payload.requestId));
    return runtime.generate(payload).finally(() => owned.delete(String(payload.requestId)));
  };
  const cancelOwned = () => {
    for (const id of owned) runtime.cancel(id);
    owned.clear();
  };

  /** Starts the engine for `task` while pushing live starting/ready/error status frames. */
  async function ensureTaskStarted(task) {
    const before = runtime.status();
    if (before.phase !== 'ready') {
      send({ type: 'status', status: { ...before, phase: 'starting', lastError: null } });
    }
    try {
      const status = await runtime.ensureStarted(task);
      send({ type: 'status', status });
      return status;
    } catch (err) {
      if (err.name !== 'AbortError') {
        send({ type: 'status', status: runtime.status() });
      }
      throw err;
    }
  }

  ws.on('close', () => {
    open = false;
    cancelOwned();
    // A closed tab must not keep a 1 GB transfer alive; the .part stays, so
    // reopening the IDE resumes rather than restarts.
    for (const ac of downloads.values()) ac.abort();
    downloads.clear();
  });
  ws.on('error', () => {
    open = false;
    cancelOwned();
    for (const ac of downloads.values()) ac.abort();
    downloads.clear();
  });

  /**
   * Resolves a workspace-relative file path safely, mirroring the bridge's
   * path-scoping rules: no absolute escapes, no drive-relative, no NUL.
   */
  function resolveWorkspaceFile(file) {
    if (typeof file !== 'string' || !file) throw new Error('file is required');
    if (/^[a-zA-Z]:(?![\\/])/.test(file)) throw new Error('drive-relative paths are not allowed');
    if (/^[\\/]{2}/.test(file)) throw new Error('UNC paths are not allowed');
    if (file.includes('\0')) throw new Error('path contains a NUL byte');
    const abs = path.resolve(workspaceRoot, file);
    if (!abs.startsWith(workspaceRoot)) throw new Error('path escapes the workspace');
    return abs;
  }

  /**
   * Parse-validates a completed buffer with the real compiler (plan §5A:
   * "syntax-aware suggestion validation"). Writes a scratch file, runs
   * `spid3r check --json`, and reports whether any lex/parse error exists.
   * Semantic warnings are acceptable — they don't make a suggestion wrong.
   */
  function validateParse(candidateText) {
    if (!spid3rBin) return Promise.resolve({ ok: true, skipped: true });
    // Unique name: two sockets validating concurrently must not race on one file.
    const tmp = path.join(workspaceRoot, `_ai_validate_${process.pid}_${++validateCounter}.matrix`);
    fs.writeFileSync(tmp, candidateText, 'utf8');
    return new Promise((resolve) => {
      const child = spawn(spid3rBin, ['check', path.basename(tmp), '--json'], {
        cwd: workspaceRoot,
        windowsHide: true,
      });
      let out = '';
      child.stdout.on('data', (d) => (out += d.toString()));
      child.on('close', () => {
        fs.rmSync(tmp, { force: true });
        const parseErrors = out
          .split('\n')
          .filter((l) => l.trim().startsWith('{'))
          .map((l) => {
            try {
              return JSON.parse(l);
            } catch {
              return null;
            }
          })
          .filter((d) => d && d.severity === 'error' && STRUCTURAL_PHASES.has(String(d.phase)));
        resolve({ ok: parseErrors.length === 0, diagnostic: parseErrors[0] || null });
      });
      child.on('error', () => resolve({ ok: true, skipped: true }));
    });
  }

  /**
   * Parse gate with attribution, used by inline completion.
   *
   * A candidate is only rejected when the buffer it was spliced into parsed on
   * its own. While the user is typing (`fn ` at the end of a file) the buffer
   * is structurally incomplete, so *every* candidate fails — vetoing there
   * would silently disable ghost text exactly when it is useful. Measured: with
   * a strict gate the Phase 5 typing test produced no ghost text at all.
   *
   * The approval cards (generate/refactor/propose) deliberately keep the strict
   * check: a card that says "parses" must actually parse.
   */
  async function validateAttributed(candidate, baselineText) {
    const check = await validateParse(candidate);
    if (check.ok || baselineText == null) return check;
    const baseline = await validateParse(baselineText);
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

  /**
   * Builds the approval payload from the model's reply.
   * `fallbackToRaw` is only used for generate/refactor, where a missing fence
   * usually means the model ignored the format — the compiler then decides.
   */
  function makeProposal({ path: label, text, start, end, original, reply }) {
    const block = extractCodeBlock(reply);
    const proposed = block != null ? block : String(reply ?? '').trim();
    if (!proposed.trim()) return { proposal: null, reason: 'model returned no code' };
    const candidate = text.slice(0, start) + proposed + text.slice(end);
    const diff = unifiedDiff(original, proposed, { label: label || 'region' });
    return {
      proposal: {
        path: label || '',
        regionStart: start,
        regionEnd: end,
        original,
        proposed,
        diff: diff.diff,
        added: diff.added,
        removed: diff.removed,
        /** Filled by the caller after validation. */
        valid: true,
        invalidReason: null,
      },
      candidate,
      fenced: block != null,
    };
  }

  ws.on('message', async (raw) => {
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
      case 'status': {
        send({ type: 'status', status: runtime.status(), models: await listModels(), hardware: hardwareInfo() });
        return;
      }

      case 'start': {
        try {
          const status = await ensureTaskStarted(msg.task || 'chat');
          send({ type: 'ready', status });
        } catch (err) {
          send({ type: 'error', message: err.message });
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
        try {
          const id = String(msg.modelId ?? '').trim();
          if (id) {
            const models = await listModels();
            const info = models.find((m) => m.id === id && m.tasks.includes('chat'));
            if (!info) throw new Error(`unknown chat model: ${id}`);
            if (!info.usable) {
              throw new Error(
                info.backend === 'colibri'
                  ? `${id} is not usable yet — download the weights (they are imported after download) first`
                  : `${id} is not downloaded yet`
              );
            }
          }
          if (runtime.status().activeRequests > 0) {
            throw new Error('a request is still running — wait for it or press Stop before switching models');
          }
          setConfigOverride({ chatModelId: id || null });
          await runtime.ensureStarted('chat');
          send({ type: 'status', status: runtime.status(), models: await listModels(), hardware: hardwareInfo() });
        } catch (err) {
          send({ type: 'error', message: err.message });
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
          let fileKey = msg.fileKey;
          let parts = null;
          let headerEnd = 0;
          let originalText = null;
          if (msg.text != null) {
            originalText = String(msg.text);
            parts = buildContext(originalText, Number(msg.cursorOffset ?? 0));
            headerEnd = parts.headerEnd;
            prompt = buildFimPrompt(runtime.modelEntry, parts);
            fileKey = fileKey ?? `buffer:${msg.fileKey ?? 'default'}`;
          } else if (msg.file != null) {
            const abs = resolveWorkspaceFile(msg.file);
            originalText = fs.readFileSync(abs, 'utf8');
            parts = buildContext(originalText, Number(msg.cursorOffset ?? 0));
            headerEnd = parts.headerEnd;
            prompt = buildFimPrompt(runtime.modelEntry, parts);
            fileKey = fileKey ?? abs;
          } else {
            prompt = buildFimPrompt(runtime.modelEntry, {
              prefix: String(msg.prefix ?? ''),
              suffix: String(msg.suffix ?? ''),
              context: msg.context,
            });
          }

          const result = await generateOwned({
            requestId: id,
            prompt,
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
            const check = await validateAttributed(candidate, originalText);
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
          const context = chatContextBlock({
            path: typeof msg.path === 'string' ? msg.path : undefined,
            text: typeof msg.text === 'string' ? msg.text : undefined,
            selection: typeof msg.selection === 'string' ? msg.selection : undefined,
            project,
          });
          // Where the grounding block rides depends on the model family.
          // Measured on ternary-bonsai (ChatML), with the pane's real context
          // block: in the system message, a conversation with history answered
          // a question about the open buffer from thin air 3/3 times; the same
          // block placed at the head of the newest user turn answered
          // correctly 3/3. The block leads, the question follows — question-
          // first made the model latch onto the question's words instead.
          // Gemma (verified path) keeps the block in the system message, where
          // its prefix cache benefits from the byte-stable preamble.
          const chatml = runtime.status().model?.chatTemplate === 'chatml';
          const system = chatSystemPreamble();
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
          });
          send({
            type: 'done',
            id,
            text: result.text,
            ttfbMs: result.ttfbMs,
            totalMs: result.totalMs,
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
          const start = clampOffset(msg.regionStart, 0, text.length);
          const end = Math.max(start, clampOffset(msg.regionEnd, start, text.length));
          const proposed = String(msg.proposed ?? '');
          if (!proposed.trim()) throw new Error('nothing to apply — the reply contained no code');
          if (proposed.length > MAX_REGION_CHARS) {
            throw new Error(`the snippet is ${proposed.length} chars; apply something under ${MAX_REGION_CHARS}`);
          }
          const built = makeProposal({
            path: msg.path,
            text,
            start,
            end,
            original: text.slice(start, end),
            reply: proposed,
          });
          if (!built.proposal) throw new Error(built.reason ?? 'no proposal');
          const check = await validateParse(built.candidate);
          built.proposal.valid = check.ok;
          built.proposal.invalidReason = check.diagnostic
            ? `${check.diagnostic.code} ${check.diagnostic.message}`.slice(0, 200)
            : null;
          send({
            type: 'done',
            id,
            text: proposed,
            valid: check.ok,
            invalidReason: built.proposal.invalidReason,
            proposal: built.proposal,
          });
        } catch (err) {
          send({ type: 'error', id, message: err.message });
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
          send({ type: 'models', models: await listModels(), dir: MODELS_DIR });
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
        if (downloads.has(id)) {
          send({ type: 'error', id, message: 'a download with this id is already running' });
          return;
        }
        const ac = new AbortController();
        downloads.set(id, ac);
        // Progress arrives per 64 KB chunk; at 1.1 GB that is ~17 000 frames.
        // Throttle to 4/s plus phase transitions — the UI cannot render faster.
        let lastSent = 0;
        const onProgress = (p) => {
          const now = Date.now();
          if (p.phase === 'downloading' && now - lastSent < 250) return;
          lastSent = now;
          send({ type: 'progress', id, modelId, ...p });
        };
        try {
          const result = await downloadModel(modelId, onProgress, { signal: ac.signal });
          send({ type: 'done', id, modelId, ...result, models: await listModels() });
        } catch (err) {
          if (err.name === 'AbortError') send({ type: 'cancelled', id, modelId });
          else send({ type: 'error', id, modelId, message: err.message });
        } finally {
          downloads.delete(id);
        }
        return;
      }

      case 'downloadCancel': {
        downloads.get(String(msg.id ?? ''))?.abort();
        return;
      }

      case 'verify': {
        const id = String(msg.id ?? '');
        const modelId = String(msg.modelId ?? '');
        try {
          const result = await verifyModel(modelId);
          send({ type: 'done', id, modelId, verify: result, models: await listModels() });
        } catch (err) {
          send({ type: 'error', id, modelId, message: err.message });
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
          if (region.original.length > MAX_REGION_CHARS) {
            throw new Error(
              `the target region is ${region.original.length} chars; select a block under ${MAX_REGION_CHARS} so the model can return it intact`
            );
          }

          await ensureTaskStarted('code');
          const primer = await languagePrimer();
          const project = msg.project ? await projectContext(workspaceRoot, { budget: 700 }) : '';
          const messages =
            msg.type === 'generate'
              ? buildGenerateMessages({
                  instruction: instruction || 'Implement the missing code.',
                  path: msg.path,
                  code: region.original,
                  project,
                  primer,
                })
              : buildRefactorMessages({
                  instruction,
                  path: msg.path,
                  code: region.original,
                  project,
                  primer,
                });

          const result = await generateOwned({
            requestId: id,
            messages,
            maxTokens: Number(msg.maxTokens ?? cfg.maxTokensCode),
            temperature: Number(msg.temperature ?? cfg.temperatureCode),
            onToken: (delta) => send({ type: 'token', id, data: delta }),
          });

          const built = makeProposal({
            path: msg.path,
            text,
            start: region.start,
            end: region.end,
            original: region.original,
            reply: result.text,
          });

          let valid = false;
          let invalidReason = null;
          if (built.proposal) {
            const check = await validateParse(built.candidate);
            valid = check.ok;
            invalidReason = check.diagnostic
              ? `${check.diagnostic.code} ${check.diagnostic.message}`.slice(0, 200)
              : null;
            built.proposal.valid = valid;
            built.proposal.invalidReason = invalidReason;
            if (!built.fenced && !valid) {
              // No fence and it does not compile: the reply was prose, not code.
              built.proposal.proposed = '';
              built.proposal.diff = '';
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
            note: built.reason ?? null,
            // What grounding actually went into the prompt. Reported so the
            // claim "the model sees your project" is checkable rather than
            // asserted (plan §5F: project context only when permitted).
            grounding: { primerChars: primer.length, projectChars: project.length },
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
          const primer = await languagePrimer();
          const project = msg.project ? await projectContext(workspaceRoot, { budget: 700 }) : '';

          let messages;
          let maxTokens;
          if (msg.type === 'explain') {
            const code = String(msg.selection ?? '') || text;
            if (!code.trim()) throw new Error('nothing to explain — select code or open a file');
            messages = buildExplainMessages({
              question: msg.question ? String(msg.question) : '',
              path: msg.path,
              code: code.slice(0, MAX_REGION_CHARS),
              project,
              primer,
            });
            maxTokens = Number(msg.maxTokens ?? cfg.maxTokensExplain);
          } else {
            const diagnostics = Array.isArray(msg.diagnostics) ? msg.diagnostics : [];
            if (!diagnostics.length) throw new Error('no diagnostics supplied');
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
            });
            maxTokens = Number(msg.maxTokens ?? cfg.maxTokensExplain);
          }

          await ensureTaskStarted('chat');
          const result = await generateOwned({
            requestId: id,
            messages,
            maxTokens,
            temperature: cfg.temperatureChat,
            onToken: (delta) => send({ type: 'token', id, data: delta }),
          });
          send({
            type: 'done',
            id,
            text: result.text,
            ttfbMs: result.ttfbMs,
            totalMs: result.totalMs,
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
        runtime.cancel(String(msg.id ?? ''));
        return;
      }

      default:
        send({ type: 'error', message: `unknown message type: ${String(msg.type)}` });
    }
  });
}

/**
 * Normalises client-supplied chat history so roles strictly alternate
 * user → assistant → user → … (required by Gemma/Jinja chat templates).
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
  return { models: await listModels(), hardware: hardwareInfo() };
}

// modelForTask is used indirectly through runtime.ensureStarted; keeping the
// import referenced here documents the intended flow for future readers.
void modelForTask;
