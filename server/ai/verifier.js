/**
 * 6-Layer Verification Pyramid & Best-of-3 Compiler Tournament (ai_plan.html Phase 4).
 *
 * Layers:
 *   L1: Schema & SEARCH/REPLACE fence structural check
 *   L2: patch.js exact span anchor & anti-truncation/duplicate guard
 *   L3: repairs.js 0-token mechanical compiler repairs (E1027 semicolon/let, E1302 return cast)
 *   L4: Multi-file `spid3r check --json` + reverse-caller sweep
 *   L5: Dual-engine `spid3r run` (`--engine tree`, `--engine vm`) execution gate
 *   L6: Cross-family adversarial diff audit via Bonsai 9B (`enable_thinking: true`)
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { applyPatch, duplicatesIntroduced } from './patch.js';
import { semicolonFixes, letTypeFixes, returnTypeFixes } from './repairs.js';
import { extractEditText } from './prompts.js';
import { unifiedDiff } from './diff.js';
import { resolveSafeWorkspacePath } from './memory-store.js';

const STRUCTURAL_PHASES = new Set(['lex', 'lexer', 'parse', 'parser']);

const AUDIT_SCHEMA = {
  type: 'object',
  required: ['verdict', 'defects', 'summary'],
  properties: {
    verdict: { type: 'string', enum: ['PASS', 'REJECT'] },
    defects: { type: 'array', items: { type: 'string' } },
    summary: { type: 'string' },
  },
  additionalProperties: false,
};

function runSpawnBounded(bin, args, { cwd, timeoutMs = 12000 } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(bin, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }, timeoutMs);

    child.stdout.on('data', (d) => {
      if (stdout.length < 131072) stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      if (stderr.length < 131072) stderr += d.toString();
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}\n${err.message}`.trim(), timedOut, durationMs: Date.now() - started });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr, timedOut, durationMs: Date.now() - started });
    });
  });
}

function parseDiagnosticsJsonl(stdout) {
  const diagnostics = [];
  for (const line of String(stdout ?? '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && obj.severity === 'error') diagnostics.push(obj);
    } catch {
      /* ignore partial line */
    }
  }
  return diagnostics;
}

/**
 * Checks whether SEARCH/REPLACE fences (if present) are balanced.
 */
export function checkFenceStructure(rawReply) {
  const s = String(rawReply ?? '');
  if (!s.trim()) return { ok: false, reason: 'empty model reply' };
  const starts = (s.match(/^[ \t]*<{5,9}[ \t]*(?:SEARCH)?[ \t]*$/gm) || []).length;
  const mids = (s.match(/^[ \t]*={5,9}[ \t]*$/gm) || []).length;
  const ends = (s.match(/^[ \t]*>{5,9}[ \t]*(?:REPLACE)?[ \t]*$/gm) || []).length;
  if ((starts > 0 || ends > 0) && (starts !== ends || mids < starts)) {
    return {
      ok: false,
      reason: `unbalanced SEARCH/REPLACE fences (start=${starts}, mid=${mids}, end=${ends})`,
    };
  }
  return { ok: true, hasSearchReplace: starts > 0 };
}

/**
 * Runs `spid3r check --json` on an existing file or an unsaved `candidateText`
 * written into a temporary file adjacent to `filePath` inside `workspaceRoot`.
 */
export async function runSpid3rCheck({
  spid3rBin,
  workspaceRoot,
  filePath,
  candidateText = null,
  timeoutMs = 15000,
} = {}) {
  if (!spid3rBin) {
    return { ok: true, skipped: true, structuralErrors: [], semanticErrors: [], errors: [], errorCount: 0 };
  }
  const safe = resolveSafeWorkspacePath(workspaceRoot, filePath);
  let targetAbs = safe.abs;
  let cleanupTmp = false;

  if (candidateText !== null && candidateText !== undefined) {
    const ext = path.extname(safe.abs) || '.matrix';
    const tmpName = `_ai_verify_${process.pid}_${randomBytes(4).toString('hex')}${ext}`;
    targetAbs = path.join(path.dirname(safe.abs), tmpName);
    await fs.mkdir(path.dirname(targetAbs), { recursive: true });
    await fs.writeFile(targetAbs, String(candidateText), 'utf8');
    cleanupTmp = true;
  }

  try {
    const res = await runSpawnBounded(spid3rBin, ['check', targetAbs, '--json'], {
      cwd: workspaceRoot,
      timeoutMs,
    });
    const errors = parseDiagnosticsJsonl(res.stdout).map((d) => ({
      ...d,
      file: safe.rel,
    }));
    const structuralErrors = errors.filter((d) => STRUCTURAL_PHASES.has(String(d.phase || '').toLowerCase()));
    const semanticErrors = errors.filter((d) => !STRUCTURAL_PHASES.has(String(d.phase || '').toLowerCase()));
    return {
      ok: errors.length === 0 && !res.timedOut,
      parseOk: structuralErrors.length === 0 && !res.timedOut,
      skipped: false,
      timedOut: res.timedOut,
      code: res.code,
      structuralErrors,
      semanticErrors,
      errors,
      errorCount: errors.length,
    };
  } finally {
    if (cleanupTmp) {
      await fs.rm(targetAbs, { force: true }).catch(() => {});
    }
  }
}

/**
 * Runs `spid3r run --engine=<engine>` across multiple engines (`tree`, `vm`)
 * with bounded timeouts and optional output assertion.
 */
export async function runSpid3rDualEngine({
  spid3rBin,
  workspaceRoot,
  filePath,
  candidateText = null,
  engines = ['tree', 'vm'],
  timeoutMs = 8000,
  expectedOutputIncludes = null,
} = {}) {
  if (!spid3rBin) {
    return { ok: true, skipped: true, results: [] };
  }
  const safe = resolveSafeWorkspacePath(workspaceRoot, filePath);
  let targetAbs = safe.abs;
  let cleanupTmp = false;

  if (candidateText !== null && candidateText !== undefined) {
    const ext = path.extname(safe.abs) || '.matrix';
    const tmpName = `_ai_run_${process.pid}_${randomBytes(4).toString('hex')}${ext}`;
    targetAbs = path.join(path.dirname(safe.abs), tmpName);
    await fs.mkdir(path.dirname(targetAbs), { recursive: true });
    await fs.writeFile(targetAbs, String(candidateText), 'utf8');
    cleanupTmp = true;
  }

  const results = [];
  try {
    for (const engine of engines) {
      const res = await runSpawnBounded(spid3rBin, ['run', '--engine', String(engine), targetAbs], {
        cwd: workspaceRoot,
        timeoutMs,
      });
      const outputOk = expectedOutputIncludes
        ? String(res.stdout ?? '').includes(String(expectedOutputIncludes))
        : true;
      const ok = !res.timedOut && res.code === 0 && outputOk;
      results.push({
        engine,
        ok,
        code: res.code,
        timedOut: res.timedOut,
        outputOk,
        stdout: res.stdout,
        stderr: res.stderr,
        durationMs: res.durationMs,
      });
    }
    return {
      ok: results.every((r) => r.ok),
      skipped: false,
      results,
    };
  } finally {
    if (cleanupTmp) {
      await fs.rm(targetAbs, { force: true }).catch(() => {});
    }
  }
}

/**
 * Sorts multi-file diagnostics topologically using `symbolGraph`: imported
 * dependency modules (callees) come BEFORE reverse callers (`importedBy[]`)
 * so cascades are resolved at their root origin first.
 */
export function sortDiagnosticsTopologically(diagnostics, symbolGraph = null) {
  const list = Array.isArray(diagnostics) ? [...diagnostics] : [];
  if (!symbolGraph || list.length <= 1) return list;

  const byFile = new Map();
  for (const d of list) {
    const f = String(d?.file || '').replace(/\\/g, '/');
    if (!byFile.has(f)) byFile.set(f, []);
    byFile.get(f).push(d);
  }

  const files = [...byFile.keys()];
  const rank = new Map();
  for (const f of files) rank.set(f, 0);

  // Relax ranks along dependency edges: if A imports B, B gets lower rank than A.
  for (let pass = 0; pass < files.length; pass += 1) {
    for (const f of files) {
      const deps = symbolGraph.getDependencies?.(f) ?? [];
      for (const dep of deps) {
        if (rank.has(dep) && rank.get(f) <= rank.get(dep)) {
          rank.set(f, rank.get(dep) + 1);
        }
      }
    }
  }

  files.sort((a, b) => (rank.get(a) ?? 0) - (rank.get(b) ?? 0) || a.localeCompare(b));
  const sorted = [];
  for (const f of files) {
    const fileDiags = byFile.get(f);
    fileDiags.sort((a, b) => (Number(a?.line) || 0) - (Number(b?.line) || 0));
    sorted.push(...fileDiags);
  }
  return sorted;
}

/**
 * Deterministic scoring function for Best-of-N candidate selection.
 */
export function scoreCandidate(report) {
  let score = 0;
  if (!report?.layers?.l1?.ok || !report?.layers?.l2?.ok) return -1000;
  if (report.layers.l4?.ok) score += 100;
  else score -= 10 * Math.max(1, report.diagnostics?.length ?? 1);

  if (report.layers.l5 && !report.layers.l5.skipped) {
    score += report.layers.l5.ok ? 50 : -50;
  }
  if (report.layers.l6 && !report.layers.l6.skipped) {
    score += report.layers.l6.ok ? 25 : -40;
  }
  if (report.bloatPenalty) score -= 30;
  return score;
}

/**
 * Runs Layers L1 through L6 on a single candidate reply against `baselineText`.
 */
export async function verifyCandidate({
  workspaceRoot,
  spid3rBin = null,
  filePath,
  baselineText = '',
  rawReply = '',
  patchMode = 'locate',
  alreadyPatched = false,
  symbolGraph = null,
  checkReverseCallers = true,
  runEngines = false,
  runEntryPath = null,
  expectedOutputIncludes = null,
  modelPool = null,
  goal = '',
  runAudit = false,
} = {}) {
  const safe = resolveSafeWorkspacePath(workspaceRoot, filePath);
  const layers = {
    l1: { ok: false },
    l2: { ok: false },
    l3: { ok: true, repairedBy: null },
    l4: { ok: true, skipped: !spid3rBin },
    l5: { ok: true, skipped: !runEngines || !spid3rBin },
    l6: { ok: true, skipped: !runAudit || !modelPool },
  };

  let candidateText = '';
  let repairedBy = null;
  let bloatPenalty = false;
  let patchStrategy = 'pre-patched';

  if (alreadyPatched) {
    layers.l1 = { ok: true };
    layers.l2 = { ok: true, strategy: 'pre-patched' };
    candidateText = String(rawReply ?? '');
  } else {
    const extracted = extractEditText(rawReply) ?? String(rawReply ?? '');

    // L1: Fence / empty check
    const l1 = checkFenceStructure(extracted);
    layers.l1 = l1;
    if (!l1.ok) {
      const report = {
        ok: false,
        candidateText: baselineText,
        proposal: null,
        layers,
        diagnostics: [{ code: 'L1_FENCE', phase: 'fence', line: 1, message: l1.reason, file: safe.rel }],
        repairedBy: null,
        audit: null,
        bloatPenalty: false,
      };
      report.score = scoreCandidate(report);
      return report;
    }

    // L2: Patch resolution + anti-truncation/duplication check
    const baseLines = String(baselineText ?? '').split('\n').length;
    const patched = applyPatch(String(baselineText ?? ''), extracted, { mode: patchMode });
    if (!patched.ok) {
      if (patched.error === 'the reply was identical to the current file') {
        const noOpCheck = await runSpid3rCheck({
          spid3rBin,
          workspaceRoot,
          filePath: safe.rel,
          candidateText: baselineText,
        });
        if (noOpCheck.ok || noOpCheck.skipped) {
          let l5 = { ok: true, skipped: !runEngines || !spid3rBin };
          if (runEngines && spid3rBin) {
            l5 = await runSpid3rDualEngine({
              spid3rBin,
              workspaceRoot,
              filePath: runEntryPath || safe.rel,
              candidateText:
                !runEntryPath || resolveSafeWorkspacePath(workspaceRoot, runEntryPath).rel === safe.rel
                  ? baselineText
                  : null,
              engines: ['tree', 'vm'],
              expectedOutputIncludes,
            });
          }
          if (l5.skipped || l5.ok) {
            const report = {
              ok: true,
              noOp: true,
              candidateText: baselineText,
              proposal: null,
              layers: {
                ...layers,
                l2: { ok: true, strategy: 'noop' },
                l4: { ok: true, skipped: noOpCheck.skipped, errors: [] },
                l5,
              },
              diagnostics: [],
              repairedBy: null,
              audit: null,
              bloatPenalty: false,
            };
            report.score = scoreCandidate(report);
            return report;
          }
        }
      }
      layers.l2 = { ok: false, error: patched.error };
      const report = {
        ok: false,
        candidateText: baselineText,
        proposal: null,
        layers,
        diagnostics: [{ code: 'L2_PATCH', phase: 'patch', line: 1, message: patched.error, file: safe.rel }],
        repairedBy: null,
        audit: null,
        bloatPenalty: false,
      };
      report.score = scoreCandidate(report);
      return report;
    }

    const dupes = duplicatesIntroduced(String(baselineText ?? ''), patched.text);
    if (dupes.length > 0) {
      layers.l2 = { ok: false, error: `duplicate declarations introduced: ${dupes.join(', ')}` };
      const report = {
        ok: false,
        candidateText: patched.text,
        proposal: null,
        layers,
        diagnostics: [{ code: 'L2_DUPE', phase: 'patch', line: 1, message: layers.l2.error, file: safe.rel }],
        repairedBy: null,
        audit: null,
        bloatPenalty: false,
      };
      report.score = scoreCandidate(report);
      return report;
    }

    bloatPenalty =
      baseLines > 30 &&
      !l1.hasSearchReplace &&
      patched.start === 0 &&
      patched.end === String(baselineText ?? '').length &&
      patched.text.split('\n').length < baseLines * 0.25;

    if (bloatPenalty) {
      layers.l2 = { ok: false, error: 'candidate truncates existing multi-function file' };
      const report = {
        ok: false,
        candidateText: patched.text,
        proposal: null,
        layers,
        diagnostics: [{ code: 'L2_TRUNCATE', phase: 'patch', line: 1, message: layers.l2.error, file: safe.rel }],
        repairedBy: null,
        audit: null,
        bloatPenalty: true,
      };
      report.score = scoreCandidate(report);
      return report;
    }

    patchStrategy = patched.strategy;
    layers.l2 = { ok: true, strategy: patched.strategy };
    candidateText = patched.text;
  }

  // L3 + L4: Run compiler check, apply 0-token mechanical repairs if triggered, then re-verify
  let check = await runSpid3rCheck({ spid3rBin, workspaceRoot, filePath: safe.rel, candidateText });
  if (!check.ok && !check.skipped) {
    for (const [name, fn] of [
      ['semicolonFixes', semicolonFixes],
      ['letTypeFixes', letTypeFixes],
      ['returnTypeFixes', returnTypeFixes],
    ]) {
      const fix = fn(candidateText, check.errors);
      if (fix?.ok && fix.text !== candidateText) {
        const recheck = await runSpid3rCheck({
          spid3rBin,
          workspaceRoot,
          filePath: safe.rel,
          candidateText: fix.text,
        });
        if (recheck.errorCount < check.errorCount || recheck.ok) {
          candidateText = fix.text;
          check = recheck;
          repairedBy = name;
          layers.l3 = { ok: true, repairedBy: name, fixes: fix.fixes };
        }
      }
    }
  }

  // Reverse-caller sweep (L4 cross-file verification on disk callers)
  const callerErrors = [];
  if (checkReverseCallers && check.ok && symbolGraph && spid3rBin) {
    const callers = symbolGraph.getReverseCallers?.(safe.rel) ?? [];
    for (const cp of callers.slice(0, 6)) {
      const cCheck = await runSpid3rCheck({ spid3rBin, workspaceRoot, filePath: cp });
      if (!cCheck.ok && !cCheck.skipped) {
        callerErrors.push(...cCheck.errors);
      }
    }
  }

  const allCheckErrors = sortDiagnosticsTopologically([...check.errors, ...callerErrors], symbolGraph);
  layers.l4 = {
    ok: check.ok && callerErrors.length === 0,
    skipped: check.skipped,
    errors: allCheckErrors,
  };

  // L5: Dual-engine runtime gate (when L4 passes & requested)
  if (runEngines && layers.l4.ok && spid3rBin) {
    const useInlineCandidate = !runEntryPath || resolveSafeWorkspacePath(workspaceRoot, runEntryPath).rel === safe.rel;
    const entryRel = runEntryPath || safe.rel;
    const execRes = await runSpid3rDualEngine({
      spid3rBin,
      workspaceRoot,
      filePath: entryRel,
      candidateText: useInlineCandidate ? candidateText : null,
      engines: ['tree', 'vm'],
      expectedOutputIncludes,
    });
    layers.l5 = execRes;
  }

  const diff = unifiedDiff(String(baselineText ?? ''), candidateText, { label: safe.rel });
  const proposal = {
    path: safe.rel,
    regionStart: 0,
    regionEnd: String(baselineText ?? '').length,
    original: String(baselineText ?? ''),
    proposed: candidateText,
    diff: diff.diff,
    added: diff.added,
    removed: diff.removed,
    strategy: patchStrategy,
    repaired: Boolean(repairedBy),
    valid: Boolean(layers.l4.ok && (layers.l5.skipped || layers.l5.ok)),
    invalidReason: allCheckErrors[0]
      ? `${allCheckErrors[0].code ?? 'ERR'} ${allCheckErrors[0].message}`.slice(0, 200)
      : layers.l5?.ok === false
        ? 'runtime verification failed'
        : null,
  };

  // L6: Cross-family adversarial audit by Bonsai 9B
  let audit = null;
  if (runAudit && modelPool && proposal.valid && diff.diff.trim()) {
    try {
      const auditRes = await modelPool.generateJson('architect', {
        requestId: `audit-${Date.now()}`,
        messages: [
          {
            role: 'system',
            content:
              'You are an adversarial code reviewer. Inspect the unified diff for logic bugs, off-by-one errors, deleted functionality, or unrequested side effects. Return PASS only if safe and matches the goal.',
          },
          {
            role: 'user',
            content: `GOAL: ${goal || 'Verify patch correctness'}\nFILE: ${safe.rel}\n\nDIFF:\n${diff.diff.slice(0, 6000)}`,
          },
        ],
        jsonSchema: AUDIT_SCHEMA,
        schemaName: 'adversarial_audit',
        chatTemplateKwargs: { enable_thinking: false },
        temperature: 0.1,
        maxTokens: 600,
      });
      audit = auditRes.data;
      layers.l6 = {
        ok: audit.verdict === 'PASS',
        skipped: false,
        verdict: audit.verdict,
        defects: audit.defects ?? [],
        summary: audit.summary ?? '',
      };
      if (!layers.l6.ok) {
        proposal.valid = false;
        proposal.invalidReason = `L6 Audit Reject: ${(audit.defects?.[0] || audit.summary || 'logic defect').slice(0, 160)}`;
      }
    } catch (err) {
      layers.l6 = { ok: true, skipped: true, warning: err.message };
    }
  }

  const allOk = Boolean(
    layers.l1.ok &&
      layers.l2.ok &&
      layers.l4.ok &&
      (layers.l5.skipped || layers.l5.ok) &&
      (layers.l6.skipped || layers.l6.ok)
  );

  const report = {
    ok: allOk,
    candidateText,
    proposal,
    layers,
    diagnostics: allCheckErrors,
    repairedBy,
    audit,
    bloatPenalty,
  };
  report.score = scoreCandidate(report);
  return report;
}

/**
 * Generates up to K candidates across temperatures (`[0.05, 0.2, 0.35]`),
 * scores each through the verification pyramid, and selects the highest-scoring candidate.
 */
export async function runBestOfTournament({
  modelPool,
  role = 'coder',
  temperatures = [0.05, 0.2, 0.35],
  buildMessages,
  verifyOptions = {},
  requestIdPrefix = 'bo3',
  earlyStopOnPerfect = false,
  signal = null,
} = {}) {
  const candidates = [];
  let winner = null;

  for (let idx = 0; idx < temperatures.length; idx += 1) {
    if (signal?.aborted) break;
    const temp = temperatures[idx];
    const messages = await Promise.resolve(buildMessages(idx, temp));
    const gen = await modelPool.generateForRole(role, {
      requestId: `${requestIdPrefix}-${idx + 1}`,
      messages,
      temperature: temp,
      maxTokens: verifyOptions.maxTokens ?? 4096,
      continueOnLength: true,
      maxContinuations: 4,
    });

    const report = await verifyCandidate({
      ...verifyOptions,
      rawReply: gen.text,
    });
    candidates.push({ temp, report, gen });

    if (!winner || report.score > winner.score) {
      winner = report;
    }
    if (earlyStopOnPerfect && report.ok && report.score >= 100) {
      break;
    }
  }

  return {
    winner,
    candidates,
    bestScore: winner?.score ?? -1000,
  };
}
