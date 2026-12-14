/**
 * 9-State Never-Give-Up Autonomous Orchestrator (ai_plan.html Phase 5).
 *
 * Coordinates Bonsai 9B Llama (Chief Architect, Diagnostician, Adversarial Critic)
 * and Qwen2.5-Coder 7B (Surgical Coder, Refactorer, Repair Engineer) through a
 * deterministic Finite State Machine backed by SymbolGraph, MemoryStore, and
 * the 6-Layer Verification Pyramid.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { ecosystemPrimer, languagePrimer } from './grounding.js';
import { diagnosticTargets, exportDecl } from './language.js';
import { collectDeclarationSpans } from './outline.js';
import { unifiedDiff } from './diff.js';
import { SymbolGraph } from './symbol-graph.js';
import { MemoryStore, resolveSafeWorkspacePath } from './memory-store.js';
import {
  verifyCandidate,
  runBestOfTournament,
  runSpid3rCheck,
  runSpid3rDualEngine,
  sortDiagnosticsTopologically,
} from './verifier.js';

export const FSM_STATES = {
  INTAKE_AND_GROUND: 'INTAKE_AND_GROUND',
  ARCHITECT_PLAN: 'ARCHITECT_PLAN',
  LOCALIZE_AND_SLICE: 'LOCALIZE_AND_SLICE',
  SYNTHESIZE_PATCH: 'SYNTHESIZE_PATCH',
  DETERMINISTIC_GATE: 'DETERMINISTIC_GATE',
  SELF_HEAL_REPAIR: 'SELF_HEAL_REPAIR',
  CROSS_MODEL_CRITIQUE: 'CROSS_MODEL_CRITIQUE',
  INTEGRATION_SWEEP: 'INTEGRATION_SWEEP',
  COMMIT_CHECKPOINT: 'COMMIT_CHECKPOINT',
  COMPLETED: 'COMPLETED',
  ESCALATED: 'ESCALATED',
  CANCELLED: 'CANCELLED',
};

export const PLAYBOOKS = ['generate', 'refactor', 'multifile', 'explain', 'debug', 'fix'];

const DAG_PLAN_SCHEMA = {
  type: 'object',
  required: ['summary', 'steps'],
  properties: {
    summary: { type: 'string' },
    steps: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'file', 'action', 'targetSymbols'],
        properties: {
          id: { type: 'string' },
          file: { type: 'string' },
          action: { type: 'string' },
          targetSymbols: { type: 'array', items: { type: 'string' } },
        },
        additionalProperties: false,
      },
    },
  },
  additionalProperties: false,
};

const FAULT_TREE_SCHEMA = {
  type: 'object',
  required: ['rootCause', 'hypotheses', 'prescription'],
  properties: {
    rootCause: { type: 'string' },
    hypotheses: { type: 'array', items: { type: 'string' } },
    prescription: { type: 'string' },
  },
  additionalProperties: false,
};

/**
 * Bounded pull-based inspection tools executed deterministically on the bridge.
 */
export function createInspectionTools({ workspaceRoot, symbolGraph }) {
  const MAX_TOOL_CHARS = 2400;
  return {
    async read_symbol(file, name) {
      const safe = resolveSafeWorkspacePath(workspaceRoot, file);
      const text = await fs.readFile(safe.abs, 'utf8');
      const spans = collectDeclarationSpans(text);
      const hit = spans.find((s) => s.name === name);
      if (!hit) return { ok: false, error: `symbol "${name}" not found in ${safe.rel}` };
      const lines = text.split('\n');
      const snippet = [];
      for (let ln = hit.startLine; ln <= Math.min(hit.endLine, hit.startLine + 120); ln += 1) {
        snippet.push(`L${ln}: ${lines[ln - 1]}`);
      }
      return { ok: true, file: safe.rel, symbol: name, startLine: hit.startLine, endLine: hit.endLine, content: snippet.join('\n').slice(0, MAX_TOOL_CHARS) };
    },
    async find_references(symbol) {
      const refs = await symbolGraph.findReferences(symbol, { maxMatches: 20 });
      return { ok: true, symbol, matches: refs };
    },
    async search_code(pattern) {
      let re;
      try {
        re = new RegExp(String(pattern || ''), 'i');
      } catch (err) {
        return { ok: false, error: `invalid regex: ${err.message}` };
      }
      const hits = [];
      for (const rel of [...symbolGraph.files.keys()].sort()) {
        if (hits.length >= 20) break;
        try {
          const text = await fs.readFile(path.join(workspaceRoot, rel), 'utf8');
          const lines = text.split('\n');
          for (let i = 0; i < lines.length; i += 1) {
            if (re.test(lines[i])) {
              hits.push({ path: rel, line: i + 1, text: lines[i].trim().slice(0, 140) });
              if (hits.length >= 20) break;
            }
          }
        } catch {
          /* skip */
        }
      }
      return { ok: true, matches: hits };
    },
    async read_lines(file, start = 1, end = 60) {
      const safe = resolveSafeWorkspacePath(workspaceRoot, file);
      const text = await fs.readFile(safe.abs, 'utf8');
      const lines = text.split('\n');
      const s = Math.max(1, Number(start) || 1);
      const e = Math.min(lines.length, Math.max(s, Number(end) || s + 60), s + 119);
      const out = [];
      for (let ln = s; ln <= e; ln += 1) out.push(`L${ln}: ${lines[ln - 1]}`);
      return { ok: true, file: safe.rel, start: s, end: e, content: out.join('\n').slice(0, MAX_TOOL_CHARS) };
    },
  };
}

/**
 * Verifies every backticked source path and `:line` reference in an explanation
 * exists on disk and stays within line bounds.
 */
export async function verifyExplanationCitations({ text, workspaceRoot, symbolGraph }) {
  const s = String(text ?? '');
  const invalidCitations = [];
  let verifiedCount = 0;
  const seen = new Set();

  const fileMatches = s.matchAll(/`([A-Za-z0-9_./-]+\.(?:matrix|mt|ts|tsx|js|mjs))(?::(\d+))?`/g);
  for (const m of fileMatches) {
    const fileRef = m[1].replace(/\\/g, '/');
    const lineRef = m[2] ? Number(m[2]) : null;
    const key = `${fileRef}:${lineRef ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);

    let lineCount = symbolGraph?.files?.get(fileRef)?.lines ?? null;
    if (lineCount == null) {
      try {
        const safe = resolveSafeWorkspacePath(workspaceRoot, fileRef);
        const content = await fs.readFile(safe.abs, 'utf8');
        lineCount = content.split('\n').length;
      } catch {
        invalidCitations.push({ citation: m[0], reason: 'file does not exist in workspace' });
        continue;
      }
    }
    if (lineRef != null && (lineRef < 1 || lineRef > lineCount)) {
      invalidCitations.push({ citation: m[0], reason: `line ${lineRef} out of range (1..${lineCount})` });
      continue;
    }
    verifiedCount += 1;
  }

  return {
    ok: invalidCitations.length === 0,
    verifiedCount,
    invalidCitations,
  };
}

export class AutonomousOrchestrator {
  constructor({
    workspaceRoot,
    spid3rBin = null,
    modelPool,
    symbolGraph = null,
    memoryStore = null,
    onLog = () => {},
  } = {}) {
    if (!workspaceRoot) throw new Error('workspaceRoot is required');
    if (!modelPool) throw new Error('modelPool is required');
    this.workspaceRoot = path.resolve(workspaceRoot);
    this.spid3rBin = spid3rBin;
    this.modelPool = modelPool;
    this.symbolGraph = symbolGraph ?? new SymbolGraph(this.workspaceRoot);
    this.memoryStore = memoryStore ?? new MemoryStore(this.workspaceRoot);
    this.onLog = onLog;
  }

  detectPlaybook(taskType, goal = '') {
    const t = String(taskType || '').toLowerCase().trim();
    if (PLAYBOOKS.includes(t)) return t;
    const g = String(goal).toLowerCase();
    if (/explain|what does|how does/.test(g)) return 'explain';
    if (/debug|repro|why does .* fail|incorrect output/.test(g)) return 'debug';
    if (/fix|error|compile|broken/.test(g)) return 'fix';
    if (/refactor|rename|extract|signature/.test(g)) return 'refactor';
    if (/generate|implement|create|add/.test(g)) return 'generate';
    return 'multifile';
  }

  async runMission({
    goal,
    taskType = 'multifile',
    profile = 'max',
    openPath = null,
    openText = '',
    runEngines = false,
    expectedOutputIncludes = null,
    maxHealAttempts = 4,
    onEvent = () => {},
    signal = null,
    resumeRunId = null,
  } = {}) {
    const playbook = this.detectPlaybook(taskType, goal);
    const events = [];

    const emit = async (runId, state, payload = {}) => {
      const evt = {
        ts: Date.now(),
        runId,
        state,
        playbook,
        actor: payload.actor ?? null,
        tier: payload.tier ?? null,
        step: payload.step ?? null,
        gate: payload.gate ?? null,
        checkpointId: payload.checkpointId ?? null,
        message: payload.message ?? '',
      };
      events.push(evt);
      onEvent(evt);
      if (runId) {
        await this.memoryStore.updatePhase(runId, state, payload.extra ?? {}).catch(() => {});
      }
    };

    const checkCancelled = (runId) => {
      if (signal?.aborted) {
        throw Object.assign(new Error('Mission cancelled'), { name: 'AbortError', runId });
      }
    };

    // State 1: INTAKE_AND_GROUND
    await this.symbolGraph.build();
    const [basePrimer, ecoPrimer] = await Promise.all([
      languagePrimer(),
      ecosystemPrimer(this.workspaceRoot, {
        openPath: openPath || '',
        code: openText || '',
        instruction: goal || '',
        maxChars: 3400,
      }),
    ]);
    const primer = [basePrimer, ecoPrimer].filter(Boolean).join('\n\n');
    const run = resumeRunId
      ? (await this.memoryStore.loadRun(resumeRunId)) ??
        (await this.memoryStore.createRun({ goal, taskType: playbook, profile }))
      : await this.memoryStore.createRun({ goal, taskType: playbook, profile });
    const runId = run.runId;

    await emit(runId, FSM_STATES.INTAKE_AND_GROUND, {
      actor: 'orchestrator',
      message: `Indexed ${this.symbolGraph.files.size} workspace files (${playbook} playbook)`,
    });
    checkCancelled(runId);

    // Explain Playbook (Grounded Synthesis + Citation Gate)
    if (playbook === 'explain') {
      const targetRel = openPath ? resolveSafeWorkspacePath(this.workspaceRoot, openPath).rel : [...this.symbolGraph.files.keys()][0] || '';
      const slice = targetRel
        ? await this.symbolGraph.sliceForTask({ targetFile: targetRel, role: 'architect', reservedTokens: 1600 })
        : { promptText: openText || '(no source file)' };
      await emit(runId, FSM_STATES.ARCHITECT_PLAN, {
        actor: 'ternary-bonsai-2-9b-q2_0',
        message: `Synthesizing grounded explanation for ${targetRel || 'workspace'}`,
      });
      const res = await this.modelPool.generateForRole('architect', {
        requestId: `${runId}-explain`,
        messages: [
          {
            role: 'system',
            content: `${primer}\n\nExplain code accurately. Cite only real file paths like \`src/file.matrix:12\` present in context.`,
          },
          { role: 'user', content: `QUESTION: ${goal}\n\nCONTEXT:\n${slice.promptText}` },
        ],
        temperature: 0.2,
        maxTokens: 2048,
      });
      const citations = await verifyExplanationCitations({
        text: res.text,
        workspaceRoot: this.workspaceRoot,
        symbolGraph: this.symbolGraph,
      });
      await emit(runId, FSM_STATES.COMPLETED, {
        actor: 'verifier',
        gate: { citationsOk: citations.ok, verifiedCount: citations.verifiedCount },
        message: `Explanation completed (${citations.verifiedCount} verified citations)`,
        extra: { status: 'completed' },
      });
      return {
        ok: true,
        status: 'completed',
        playbook,
        runId,
        checkpointId: null,
        checkpoints: [],
        proposals: [],
        text: res.text,
        citations,
        events,
      };
    }

    // Collect baseline diagnostics across workspace source files
    const baselineDiags = [];
    if (this.spid3rBin) {
      for (const rel of [...this.symbolGraph.files.keys()].filter((p) => /\.(matrix|mt)$/i.test(p)).slice(0, 25)) {
        const chk = await runSpid3rCheck({ spid3rBin: this.spid3rBin, workspaceRoot: this.workspaceRoot, filePath: rel });
        if (!chk.ok && !chk.skipped) baselineDiags.push(...chk.errors);
      }
    }
    const sortedBaselineDiags = sortDiagnosticsTopologically(baselineDiags, this.symbolGraph);

    // State 2: ARCHITECT_PLAN
    let steps = run.steps?.length ? run.steps : [];
    if (!steps.length) {
      await emit(runId, FSM_STATES.ARCHITECT_PLAN, {
        actor: 'ternary-bonsai-2-9b-q2_0',
        message: 'Decomposing objective into ordered dependency DAG steps…',
      });

      const indexSummary = [...this.symbolGraph.files.values()]
        .slice(0, 30)
        .map((n) => `- ${n.path} (exports: ${n.exports.map((e) => e.name).join(', ') || 'none'}; importedBy: ${n.importedBy.join(', ') || 'none'})`)
        .join('\n');

      const diagSummary = sortedBaselineDiags
        .slice(0, 12)
        .map((d) => `- ${d.file}:${d.line} [${d.code}] ${d.message}`)
        .join('\n');

      try {
        const planRes = await this.modelPool.generateJson('architect', {
          requestId: `${runId}-plan`,
          messages: [
            {
              role: 'system',
              content:
                'You are the Chief Software Architect. Break the goal into an ordered list of atomic single-file edits. Order dependencies/callees before callers. Include ONLY files that require source code edits; do NOT emit read-only verify/test steps for files that need no edits (verification runs automatically). Emit at most ONE atomic step per file that needs edits (combine all edits for the same file into one step).',
            },
            {
              role: 'user',
              content:
                `PLAYBOOK: ${playbook}\nGOAL: ${goal}\nOPEN_FILE: ${openPath || 'none'}\n\n` +
                `WORKSPACE GRAPH:\n${indexSummary || '(empty)'}\n\n` +
                (diagSummary ? `BASELINE DIAGNOSTICS (sorted root-first):\n${diagSummary}\n` : ''),
            },
          ],
          jsonSchema: DAG_PLAN_SCHEMA,
          schemaName: 'dag_plan',
          chatTemplateKwargs: { enable_thinking: false },
          temperature: 0.1,
          maxTokens: 1024,
        });
        steps = (planRes.data?.steps ?? []).map((s, idx) => ({
          id: s.id || `S${idx + 1}`,
          file: String(s.file || openPath || '').replace(/\\/g, '/'),
          action: s.action || goal,
          targetSymbols: Array.isArray(s.targetSymbols) ? s.targetSymbols : [],
          status: 'pending',
          attempt: 0,
        }));
      } catch (err) {
        this.onLog(`[orchestrator] planner fallback (${err.message})`);
      }

      if (!steps.length) {
        const fallbackFiles = [...new Set(sortedBaselineDiags.map((d) => d.file))];
        if (fallbackFiles.length) {
          steps = fallbackFiles.map((f, idx) => ({
            id: `S${idx + 1}`,
            file: f,
            action: `${goal} (fix errors in ${f})`,
            targetSymbols: [],
            status: 'pending',
            attempt: 0,
          }));
        } else if (openPath) {
          steps = [
            {
              id: 'S1',
              file: resolveSafeWorkspacePath(this.workspaceRoot, openPath).rel,
              action: goal,
              targetSymbols: [],
              status: 'pending',
              attempt: 0,
            },
          ];
        }
      }

      if (!steps.length) {
        await emit(runId, FSM_STATES.ESCALATED, {
          actor: 'orchestrator',
          message: 'No target workspace files identified — please open or name a target file.',
          extra: { status: 'escalated' },
        });
        return {
          ok: false,
          status: 'escalated',
          playbook,
          runId,
          checkpointId: null,
          checkpoints: [],
          proposals: [],
          text: 'Could not determine target file(s) to modify. Open a file or specify file paths in your goal.',
          events,
        };
      }

      await this.memoryStore.setSteps(runId, steps);
    }

    // Snapshot original disk baselines before making any edits (Monotonic Ratchet)
    const trackedFiles = [...new Set(steps.map((s) => s.file).filter(Boolean))];
    if (openPath) {
      const openRel = resolveSafeWorkspacePath(this.workspaceRoot, openPath).rel;
      if (!trackedFiles.includes(openRel)) trackedFiles.push(openRel);
    }
    const initialCkpt = await this.memoryStore.createCheckpoint(runId, {
      stepId: 'INIT',
      label: 'pre-mission baseline',
      files: trackedFiles,
    });
    const originalBaselines = new Map();
    for (const rel of trackedFiles) {
      try {
        originalBaselines.set(rel, await fs.readFile(resolveSafeWorkspacePath(this.workspaceRoot, rel).abs, 'utf8'));
      } catch {
        originalBaselines.set(rel, '');
      }
    }

    let lastCheckpointId = initialCkpt.checkpointId;
    const stepProposals = [];

    // Execute every DAG node sequentially in dependency order
    for (let sIdx = 0; sIdx < steps.length; sIdx += 1) {
      checkCancelled(runId);
      const step = steps[sIdx];
      if (step.status === 'verified') continue;

      const safeStep = resolveSafeWorkspacePath(this.workspaceRoot, step.file);
      const stepFileRel = safeStep.rel;
      let baselineText = '';
      if (openPath && resolveSafeWorkspacePath(this.workspaceRoot, openPath).rel === stepFileRel && openText && !originalBaselines.has(stepFileRel)) {
        baselineText = openText;
      } else {
        try {
          baselineText = await fs.readFile(safeStep.abs, 'utf8');
        } catch {
          baselineText = '';
        }
      }

      const stepCkpt = await this.memoryStore.createCheckpoint(runId, {
        stepId: step.id,
        label: `before ${step.id}`,
        files: [stepFileRel],
      });
      lastCheckpointId = stepCkpt.checkpointId;

      // State 3: LOCALIZE_AND_SLICE
      await emit(runId, FSM_STATES.LOCALIZE_AND_SLICE, {
        actor: 'symbol-graph',
        checkpointId: lastCheckpointId,
        step: { id: step.id, index: sIdx + 1, total: steps.length, file: stepFileRel },
        message: `Slicing 2-hop dependency cone for ${stepFileRel}`,
      });

      const slice = await this.symbolGraph.sliceForTask({
        targetFile: stepFileRel,
        targetSymbols: step.targetSymbols,
        role: 'coder',
        reservedTokens: 2100,
      });
      const ledger = await this.memoryStore.buildPromptLedger(runId, { maxTokens: 450 });

      const buildCoderMessages = (extraGuidance = '') => [
        {
          role: 'system',
          content:
            `${primer}\n\nOutput ONLY exact <<<<<<< SEARCH / ======= / >>>>>>> REPLACE edit blocks (or complete file source if creating a new empty file). Never omit existing code. Do NOT add duplicate import statements for already-imported modules. If TARGET FILE already satisfies the step with no changes needed, output the exact unchanged file.`,
        },
        {
          role: 'user',
          content:
            `MISSION LEDGER:\n${ledger}\n\nSTEP ${step.id}: ${step.action}\n` +
            `TARGET FILE: ${stepFileRel}\n\n` +
            (extraGuidance ? `DIAGNOSTIC / REPAIR PRESCRIPTION:\n${extraGuidance}\n\n` : '') +
            `CONTEXT SLICE:\n${slice.promptText}`,
        },
      ];

      // State 4: SYNTHESIZE_PATCH
      await emit(runId, FSM_STATES.SYNTHESIZE_PATCH, {
        actor: 'qwen2.5-coder-7b-q4km',
        step: { id: step.id, index: sIdx + 1, total: steps.length, file: stepFileRel },
        message: `Synthesizing patch for ${stepFileRel}`,
      });

      const gen = await this.modelPool.generateForRole('coder', {
        requestId: `${runId}-${step.id}-gen`,
        messages: buildCoderMessages(),
        temperature: 0.05,
        maxTokens: 4096,
        continueOnLength: true,
        maxContinuations: 4,
      });

      // State 5: DETERMINISTIC_GATE (L1-L5)
      await emit(runId, FSM_STATES.DETERMINISTIC_GATE, {
        actor: 'verifier',
        step: { id: step.id, index: sIdx + 1, total: steps.length, file: stepFileRel },
        message: `Verifying ${stepFileRel} across compiler & runtime gates`,
      });

      let report = await verifyCandidate({
        workspaceRoot: this.workspaceRoot,
        spid3rBin: this.spid3rBin,
        filePath: stepFileRel,
        baselineText,
        rawReply: gen.text,
        symbolGraph: this.symbolGraph,
        checkReverseCallers: steps.length === 1,
        runEngines: runEngines && steps.length === 1,
        expectedOutputIncludes,
        runAudit: false,
      });

      // State 6: SELF_HEAL_REPAIR (4-Tier Escalating Ladder)
      let attempt = 0;
      while (!report.ok && attempt < maxHealAttempts) {
        checkCancelled(runId);
        attempt += 1;
        await this.memoryStore.updateStep(runId, step.id, { status: 'healing', attempt });

        const errSummary = (report.diagnostics ?? [])
          .slice(0, 5)
          .map((d) => `${d.file || stepFileRel}:${d.line || 1} [${d.code || 'ERR'}] ${d.message}`)
          .join('\n');
        this.onLog(`[orchestrator] step ${step.id} (${stepFileRel}) failed attempt ${attempt}/${maxHealAttempts}: ${errSummary.replace(/\n/g, ' | ')}`);

        const rec = await this.memoryStore.recordFailure(runId, {
          stepId: step.id,
          attempt,
          tier: attempt === 1 ? 2 : 3,
          actor: 'coder',
          candidateText: report.candidateText || gen.text,
          diagnostics: report.diagnostics ?? [],
          whyFailed: errSummary || 'verification gate failed',
        });

        // Tier 1: Deterministic private-export repair if compiler identifies missing `public`
        const privTargets = diagnosticTargets(report.diagnostics ?? []);
        let tier1Fixed = false;
        if (privTargets.length > 0 && attempt === 1) {
          for (const tgt of privTargets) {
            try {
              const targetSafe = resolveSafeWorkspacePath(this.workspaceRoot, tgt.file);
              const modSrc = await fs.readFile(targetSafe.abs, 'utf8');
              const exp = exportDecl(modSrc, tgt.symbol, tgt.kind);
              if (exp.ok) {
                await this.memoryStore.createCheckpoint(runId, {
                  stepId: `${step.id}-export`,
                  label: `export ${tgt.symbol}`,
                  files: [targetSafe.rel],
                });
                await fs.writeFile(targetSafe.abs, exp.text, 'utf8');
                await this.symbolGraph.invalidateFile(targetSafe.rel);
                if (!originalBaselines.has(targetSafe.rel)) originalBaselines.set(targetSafe.rel, modSrc);
                tier1Fixed = true;
              }
            } catch {
              /* ignore */
            }
          }
          if (tier1Fixed) {
            const recheck = await verifyCandidate({
              workspaceRoot: this.workspaceRoot,
              spid3rBin: this.spid3rBin,
              filePath: stepFileRel,
              baselineText,
              rawReply: report.candidateText,
              alreadyPatched: true,
              symbolGraph: this.symbolGraph,
              checkReverseCallers: steps.length === 1,
              runEngines: runEngines && steps.length === 1,
              expectedOutputIncludes,
            });
            if (recheck.ok) {
              report = recheck;
              break;
            }
          }
        }

        // Tier 2 (Qwen localized repair) OR jump to Tier 3 on oscillation / attempt >= 2
        if (attempt === 1 && !rec.oscillationDetected) {
          await emit(runId, FSM_STATES.SELF_HEAL_REPAIR, {
            actor: 'qwen2.5-coder-7b-q4km',
            tier: 2,
            step: { id: step.id, index: sIdx + 1, total: steps.length, file: stepFileRel },
            gate: { ok: false, errors: report.diagnostics?.length ?? 1 },
            message: `Tier 2 localized repair (attempt ${attempt}/${maxHealAttempts})`,
          });

          const repairGen = await this.modelPool.generateForRole('coder', {
            requestId: `${runId}-${step.id}-t2-${attempt}`,
            messages: buildCoderMessages(
              `FAILED ATTEMPT CODE THAT PRODUCED THE ERRORS:\n${String(report.candidateText || '').slice(0, 3000)}\n\n` +
              `PREVIOUS ATTEMPT FAILED VERIFICATION:\n${errSummary}\n\nFix the exact errors above and output updated SEARCH/REPLACE blocks.`
            ),
            temperature: 0.05,
            maxTokens: 4096,
            continueOnLength: true,
            maxContinuations: 4,
          });
          report = await verifyCandidate({
            workspaceRoot: this.workspaceRoot,
            spid3rBin: this.spid3rBin,
            filePath: stepFileRel,
            baselineText,
            rawReply: repairGen.text,
            symbolGraph: this.symbolGraph,
            checkReverseCallers: steps.length === 1,
            runEngines: runEngines && steps.length === 1,
            expectedOutputIncludes,
          });
        } else {
          // Tier 3 / 4: Bonsai Fault Tree + Best-of-3 Tournament
          const tier = attempt >= maxHealAttempts ? 4 : 3;
          await emit(runId, FSM_STATES.SELF_HEAL_REPAIR, {
            actor: 'ternary-bonsai-2-9b-q2_0',
            tier,
            step: { id: step.id, index: sIdx + 1, total: steps.length, file: stepFileRel },
            gate: { ok: false, errors: report.diagnostics?.length ?? 1, oscillation: rec.oscillationDetected },
            message: `Tier ${tier} Bonsai Fault-Tree + Best-of-3 tournament (attempt ${attempt}/${maxHealAttempts})`,
          });

          let prescription = errSummary;
          try {
            const diagRes = await this.modelPool.generateJson('architect', {
              requestId: `${runId}-${step.id}-ft-${attempt}`,
              messages: [
                {
                  role: 'system',
                  content: 'You are the Fault-Tree Diagnostician. Identify root cause of persistent failure and prescribe the exact minimal code fix.',
                },
                {
                  role: 'user',
                  content:
                    `STEP GOAL: ${step.action}\nFILE: ${stepFileRel}\nERRORS:\n${errSummary}\n\n` +
                    `CURRENT BROKEN CODE:\n${String(report.candidateText || '').slice(0, 3500)}`,
                },
              ],
              jsonSchema: FAULT_TREE_SCHEMA,
              schemaName: 'fault_tree',
              chatTemplateKwargs: { enable_thinking: false },
              temperature: 0.15,
              maxTokens: 800,
            });
            prescription = `ROOT CAUSE: ${diagRes.data.rootCause}\nPRESCRIPTION: ${diagRes.data.prescription}\nERRORS:\n${errSummary}`;
          } catch {
            /* fall back to raw diagnostics */
          }

          const tournament = await runBestOfTournament({
            modelPool: this.modelPool,
            role: 'coder',
            temperatures: [0.05, 0.2, 0.35],
            requestIdPrefix: `${runId}-${step.id}-bo3-${attempt}`,
            earlyStopOnPerfect: true,
            signal,
            buildMessages: () => buildCoderMessages(prescription),
            verifyOptions: {
              workspaceRoot: this.workspaceRoot,
              spid3rBin: this.spid3rBin,
              filePath: stepFileRel,
              baselineText,
              symbolGraph: this.symbolGraph,
              checkReverseCallers: steps.length === 1,
              runEngines: runEngines && steps.length === 1,
              expectedOutputIncludes,
            },
          });
          if (tournament.winner && tournament.winner.score >= report.score) {
            report = tournament.winner;
          }
        }
      }

      if (!report.ok) {
        await this.memoryStore.rollbackToCheckpoint(runId, initialCkpt.checkpointId);
        await this.symbolGraph.build();
        await this.memoryStore.updateStep(runId, step.id, { status: 'failed' });
        await emit(runId, FSM_STATES.ESCALATED, {
          actor: 'orchestrator',
          checkpointId: initialCkpt.checkpointId,
          step: { id: step.id, file: stepFileRel },
          message: `Step ${step.id} exhausted ${maxHealAttempts} self-heal rounds — rolled back cleanly`,
          extra: { status: 'escalated' },
        });
        return {
          ok: false,
          status: 'escalated',
          playbook,
          runId,
          checkpointId: initialCkpt.checkpointId,
          checkpoints: (await this.memoryStore.loadRun(runId))?.checkpoints ?? [],
          proposals: stepProposals,
          text: `Stopped safely after ${maxHealAttempts} self-heal attempts on ${stepFileRel}. Rolled back to baseline checkpoint ${initialCkpt.checkpointId}.`,
          diagnostics: report.diagnostics,
          events,
        };
      }

      // State 7: CROSS_MODEL_CRITIQUE (L6 Bonsai Adversarial Audit)
      if (profile === 'max' && !report.noOp) {
        await emit(runId, FSM_STATES.CROSS_MODEL_CRITIQUE, {
          actor: 'ternary-bonsai-2-9b-q2_0',
          step: { id: step.id, index: sIdx + 1, total: steps.length, file: stepFileRel },
          message: `Running Bonsai 9B cross-family audit on ${stepFileRel}`,
        });

        const audited = await verifyCandidate({
          workspaceRoot: this.workspaceRoot,
          spid3rBin: this.spid3rBin,
          filePath: stepFileRel,
          baselineText,
          rawReply: report.candidateText,
          alreadyPatched: true,
          symbolGraph: this.symbolGraph,
          runEngines: false,
          modelPool: this.modelPool,
          goal: step.action,
          runAudit: true,
        });

        if (audited.layers?.l6 && !audited.layers.l6.skipped && !audited.layers.l6.ok) {
          const defectsText = (audited.audit?.defects ?? [audited.audit?.summary || 'logic defect']).join('; ');
          await emit(runId, FSM_STATES.SELF_HEAL_REPAIR, {
            actor: 'qwen2.5-coder-7b-q4km',
            tier: 3,
            step: { id: step.id, file: stepFileRel },
            message: `Addressing Bonsai audit defect: ${defectsText.slice(0, 120)}`,
          });
          const postAuditGen = await this.modelPool.generateForRole('coder', {
            requestId: `${runId}-${step.id}-auditfix`,
            messages: buildCoderMessages(`ADVERSARIAL REVIEW DEFECTS TO FIX:\n${defectsText}`),
            temperature: 0.05,
            maxTokens: 4096,
            continueOnLength: true,
          });
          const reVerified = await verifyCandidate({
            workspaceRoot: this.workspaceRoot,
            spid3rBin: this.spid3rBin,
            filePath: stepFileRel,
            baselineText,
            rawReply: postAuditGen.text,
            symbolGraph: this.symbolGraph,
            checkReverseCallers: steps.length === 1,
            runEngines: runEngines && steps.length === 1,
            expectedOutputIncludes,
          });
          if (reVerified.ok) report = reVerified;
        }
      }

      // Write verified step result to disk so downstream steps & cross-file compiler checks see it
      if (!report.noOp) {
        await fs.mkdir(path.dirname(safeStep.abs), { recursive: true });
        await fs.writeFile(safeStep.abs, report.candidateText, 'utf8');
        await this.symbolGraph.invalidateFile(stepFileRel);
      }

      await this.memoryStore.updateStep(runId, step.id, {
        status: 'verified',
        summary: report.noOp
          ? 'verified unchanged'
          : `+${report.proposal?.added ?? 0}/-${report.proposal?.removed ?? 0} lines, verified`,
      });

      if (!report.noOp) {
        const origBase = originalBaselines.get(stepFileRel) ?? '';
        const overallDiff = unifiedDiff(origBase, report.candidateText, { label: stepFileRel });
        stepProposals.push({
          ...(report.proposal ?? {}),
          path: stepFileRel,
          original: origBase,
          proposed: report.candidateText,
          diff: overallDiff.diff,
          added: overallDiff.added,
          removed: overallDiff.removed,
          valid: true,
          text: report.candidateText,
        });
      }
    }

    // State 8: INTEGRATION_SWEEP
    await emit(runId, FSM_STATES.INTEGRATION_SWEEP, {
      actor: 'verifier',
      message: 'Running whole-mission compiler & runtime integration sweep',
    });

    const sweepTargets = [...new Set([
      ...trackedFiles,
      ...trackedFiles.flatMap((f) => this.symbolGraph.getReverseCallers?.(f) ?? []),
    ])];
    const sweepErrors = [];
    if (this.spid3rBin) {
      for (const rel of sweepTargets.filter((p) => /\.(matrix|mt)$/i.test(p))) {
        const chk = await runSpid3rCheck({ spid3rBin: this.spid3rBin, workspaceRoot: this.workspaceRoot, filePath: rel });
        if (!chk.ok && !chk.skipped) sweepErrors.push(...chk.errors);
      }
      if (runEngines && sweepTargets[0]) {
        const mainSym = this.symbolGraph.findSymbol?.('main')?.[0]?.path ?? null;
        const execEntry = mainSym || sweepTargets.find((p) => /main|app/i.test(p)) || sweepTargets[0];
        const execSweep = await runSpid3rDualEngine({
          spid3rBin: this.spid3rBin,
          workspaceRoot: this.workspaceRoot,
          filePath: execEntry,
          engines: ['tree', 'vm'],
          expectedOutputIncludes,
        });
        if (!execSweep.ok && !execSweep.skipped) {
          sweepErrors.push({ file: execEntry, line: 1, code: 'L5_EXEC', message: 'dual-engine integration execution failed' });
        }
      }
    }

    if (sweepErrors.length > 0) {
      await this.memoryStore.rollbackToCheckpoint(runId, initialCkpt.checkpointId);
      await this.symbolGraph.build();
      await emit(runId, FSM_STATES.ESCALATED, {
        actor: 'verifier',
        checkpointId: initialCkpt.checkpointId,
        gate: { ok: false, errors: sweepErrors.length },
        message: 'Integration sweep found cross-file errors — rolled back to baseline checkpoint',
        extra: { status: 'escalated' },
      });
      return {
        ok: false,
        status: 'escalated',
        playbook,
        runId,
        checkpointId: initialCkpt.checkpointId,
        checkpoints: (await this.memoryStore.loadRun(runId))?.checkpoints ?? [],
        proposals: stepProposals,
        diagnostics: sweepErrors,
        text: `Integration sweep detected ${sweepErrors.length} error(s). Rolled back to checkpoint ${initialCkpt.checkpointId}.`,
        events,
      };
    }

    // State 9: COMMIT_CHECKPOINT
    const finalCkpt = await this.memoryStore.createCheckpoint(runId, {
      stepId: 'FINAL',
      label: 'verified mission result',
      files: trackedFiles,
    });

    await emit(runId, FSM_STATES.COMPLETED, {
      actor: 'orchestrator',
      checkpointId: finalCkpt.checkpointId,
      gate: { ok: true, files: stepProposals.length },
      message: `Mission verified across ${stepProposals.length} file(s) (${finalCkpt.checkpointId})`,
      extra: { status: 'completed' },
    });

    const finalState = await this.memoryStore.loadRun(runId);
    return {
      ok: true,
      status: 'completed',
      playbook,
      runId,
      checkpointId: initialCkpt.checkpointId,
      finalCheckpointId: finalCkpt.checkpointId,
      checkpoints: finalState?.checkpoints ?? [],
      proposals: stepProposals,
      valid: true,
      steps: finalState?.steps ?? steps,
      text: `Completed ${stepProposals.length} verified file edit(s). Baseline rollback checkpoint: ${initialCkpt.checkpointId}.`,
      events,
    };
  }

  async rollbackMission(runId, checkpointId) {
    const rb = await this.memoryStore.rollbackToCheckpoint(runId, checkpointId);
    await this.symbolGraph.build({ force: true });
    return rb;
  }
}
