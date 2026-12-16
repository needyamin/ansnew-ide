/**
 * Grounding corpus — plan.md §5B ("never invent Spid3r syntax or APIs") and
 * §9 ("ground in real project source").
 *
 * The plan assumes the toolchain ships `docs/GRAMMAR.md` and
 * `docs/STANDARD_LIBRARY.md`. It does not — [verified 2026-12-09] the installed
 * toolchain at `%LOCALAPPDATA%\Programs\Spid3r` contains binaries and demo
 * sources only, with no docs directory.
 *
 * So the primer is assembled from two things that are checkable rather than
 * remembered:
 *
 *   - `language.js` — the import/visibility contract, each line established by
 *     running `spid3r check` on a probe file (see that file's header)
 *   - the editor's TextMate grammar — the real keyword set, extracted from its
 *     match patterns
 *
 * The project index used to be a list of paths, line counts and top-level
 * declarations. It now also carries each file's exports and imports, which is
 * what makes a multi-file answer possible at all: asked "call the helper in
 * lib.matrix", the model previously could not see whether the helper existed,
 * whether it was public, or what its signature was. It guessed, and the guess
 * failed to compile.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LANGUAGE_CONTRACT,
  declarations,
  importsOf,
  moduleShape,
  resolveModulePath,
} from './language.js';
import {
  detectEcosystemSignals,
  resetEcosystemSignalsCache,
  selectEcosystemSections,
} from './ecosystem-knowledge.js';
import { referencePrimer } from '../spid3r-reference.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const GRAMMAR_DIR = path.join(PROJECT_ROOT, 'src', 'grammar');

/** Directories that are never project source. */
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'shots',
  'vendor',
  'models',
  'assets',
  'public',
  '.workbuddy-ai',
  '.vscode',
]);

const SOURCE_EXT = /\.(matrix|mt)$/i;

/**
 * Budgets. The primer is a prefix, so it is sized to stay cache-friendly: ~2.8 K
 * characters is ~700 tokens, and the contract is the single highest-value thing
 * in the prompt. The previous 1.4 K cap forced a choice between the import
 * rules and the declaration forms, and the import rules lost.
 */
/**
 * Ceiling for the language primer, in characters.
 *
 * It used to be 2,800, and the primer is cut on a line boundary when it grows
 * past the budget. The contract is now compiler-verified and longer, and the
 * first time the old ceiling bit it dropped the MODULES section — the import
 * forms and the `public` rule, which are the two facts this primer exists to
 * guarantee. Dropping them silently is worse than paying for the tokens.
 *
 * Raised again to 6,000 for the GUI section, and the old failure repeated
 * exactly as predicted: at 4,800 the cut removed STDLIB — the list that stops
 * the model inventing `print_file` or `strlen` — while leaving every other
 * section looking healthy. The raw contract is 5,672 chars (~1,418 tokens), so
 * the budget now clears it with ~330 chars of headroom, and
 * `scripts/phase14/language-contract.mjs` asserts the primer is not truncated
 * at all. Grow the budget on purpose; never let a silent cut decide which
 * section the model is allowed to see.
 *
 * The cost is bounded and only paid where it is affordable: the primer is used
 * by chat / generate / refactor / agent / diagnose / explain, which already take
 * seconds. Inline completion uses the FIM path and never sees it, so ghost-text
 * latency is unchanged.
 */
const PRIMER_MAX_CHARS = 7000;
const INDEX_MAX_FILES = 40;
const INDEX_MAX_BYTES = 48 * 1024;
const INDEX_MAX_DEPTH = 4;
const SUMMARY_MAX_ENTRIES = 20000;
const SUMMARY_MAX_DEPTH = 12;
const SUMMARY_SKIP = new Set(['node_modules', '.git']);
/** How much of an imported module's shape is shown. */
const MODULE_BUDGET_CHARS = 1200;

let primerCache = null;
let indexCache = { root: null, at: 0, value: null };
let summaryCache = { root: null, at: 0, value: '' };
const INDEX_TTL_MS = 10_000;

/** Reads a JSON file, returning null instead of throwing. */
async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Extracts the literal alternatives from a TextMate `match` pattern such as
 * `\b(if|elif|else)\b`. Returns [] when the pattern is not a simple alternation
 * — a wrong keyword list is worse than a short one.
 */
function alternativesFromMatch(match) {
  if (typeof match !== 'string') return [];
  const group = /\(([^()]*)\)/.exec(match);
  if (!group) return [];
  const inner = group[1];
  if (!/^[A-Za-z0-9_|]+$/.test(inner)) return [];
  return inner.split('|').filter(Boolean);
}

/**
 * The stable language primer. Cached forever: it is derived from files that
 * ship with the IDE plus compiler-verified facts, and it must stay
 * byte-identical across requests so the KV prefix cache keeps hitting (plan §9).
 */
export async function languagePrimer() {
  if (primerCache !== null) return primerCache;

  const grammar = await readJson(path.join(GRAMMAR_DIR, 'spid3r.tmLanguage.json'));

  const keywords = new Set();
  const patterns = grammar?.repository?.keywords?.patterns ?? [];
  for (const p of patterns) {
    for (const word of alternativesFromMatch(p.match)) keywords.add(word);
  }

  const lines = [...LANGUAGE_CONTRACT];
  if (keywords.size) {
    lines.push(`- Keywords this editor highlights: ${[...keywords].sort().join(', ')}.`);
  }

  // Trim on a line boundary, never mid-sentence: a primer that ends in
  // "(If / elif / else (I" teaches the model that broken text is acceptable.
  let kept = '';
  for (const line of lines) {
    if (kept.length + line.length + 1 > PRIMER_MAX_CHARS) break;
    kept += (kept ? '\n' : '') + line;
  }
  primerCache = kept;
  return primerCache;
}

/**
 * Walks the workspace for Spid3r sources.
 *
 * Read-only and bounded: depth 4, 40 files, 48 KB each. A project index that
 * can hang on a huge tree is worse than no index at all — this runs while the
 * user waits for a suggestion.
 *
 * @returns {Promise<{ root: string, files: Array<{ path: string, lines: number,
 *   bytes: number, decls: string[], exports: string[], imports: string[] }>,
 *   truncated: boolean }>}
 */
export async function projectIndex(root, { maxFiles = INDEX_MAX_FILES, fresh = false } = {}) {
  const now = Date.now();
  if (!fresh && indexCache.root === root && now - indexCache.at < INDEX_TTL_MS && indexCache.value) {
    return indexCache.value;
  }

  const files = [];
  let truncated = false;

  async function walk(dir, depth, prefix) {
    if (depth > INDEX_MAX_DEPTH || files.length >= maxFiles) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    // Deterministic order — the same project must produce the same prompt.
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (files.length >= maxFiles) {
        truncated = true;
        return;
      }
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;

      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        await walk(full, depth + 1, rel);
        continue;
      }
      if (!SOURCE_EXT.test(entry.name)) continue;

      let text = '';
      try {
        const stat = await fs.stat(full);
        if (stat.size > INDEX_MAX_BYTES) {
          truncated = true;
          continue;
        }
        text = await fs.readFile(full, 'utf8');
      } catch {
        continue;
      }
      const shape = moduleShape(text);
      files.push({
        path: rel,
        lines: text.split('\n').length,
        bytes: text.length,
        decls: declarations(text),
        exports: shape.exports,
        imports: shape.imports,
      });
    }
  }

  await walk(root, 0, '');
  const value = { root, files, truncated };
  indexCache = { root, at: now, value };
  return value;
}

/**
 * Compact project description for a prompt. One line per file:
 *
 *   lib.matrix (14 lines) exports: public fn add, public class Box
 *   main.matrix (62 lines) imports: lib — fn main
 *
 * Deliberately text, not JSON: the model is 1.5–3 B parameters and reads this
 * shape far better, at a fraction of the tokens.
 */
export async function projectContext(root, { budget = 900 } = {}) {
  const index = await projectIndex(root);
  if (!index.files.length) return '';

  const lines = index.files.map((f) => {
    const bits = [];
    if (f.exports?.length) bits.push(`exports: ${f.exports.join(', ')}`);
    if (f.imports?.length) bits.push(`imports: ${f.imports.join(', ')}`);
    const decl = f.decls.length ? f.decls.join(', ') : 'no top-level declarations';
    bits.push(decl);
    return `${f.path} (${f.lines} lines) ${bits.join(' | ')}`;
  });

  let text = '';
  for (const line of lines) {
    if (text.length + line.length + 1 > budget) {
      text += '\n… (more files omitted)';
      break;
    }
    text += (text ? '\n' : '') + line;
  }
  return text;
}

/**
 * Counts real files and folders in the workspace so chat can answer structural
 * questions accurately without guessing or inventing CLI commands.
 */
export async function workspaceSummary(root, { fresh = false } = {}) {
  if (!root) return '';
  const now = Date.now();
  if (!fresh && summaryCache.root === root && now - summaryCache.at < INDEX_TTL_MS && summaryCache.value) {
    return summaryCache.value;
  }

  let files = 0;
  let folders = 0;
  let seen = 0;
  let truncated = false;
  const byExt = new Map();

  async function walk(dir, depth) {
    if (truncated || depth > SUMMARY_MAX_DEPTH) {
      if (depth > SUMMARY_MAX_DEPTH) truncated = true;
      return;
    }
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (seen >= SUMMARY_MAX_ENTRIES) {
        truncated = true;
        return;
      }
      seen += 1;
      const name = entry.name;
      if (name.startsWith('.') || SUMMARY_SKIP.has(name)) continue;

      if (entry.isDirectory()) {
        folders += 1;
        await walk(path.join(dir, name), depth + 1);
      } else if (entry.isFile()) {
        files += 1;
        const ext = path.extname(name).toLowerCase() || '(no extension)';
        byExt.set(ext, (byExt.get(ext) ?? 0) + 1);
      }
    }
  }

  await walk(root, 0);

  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const sorted = [...byExt.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const top = sorted.slice(0, 8);
  const topCount = top.reduce((sum, [, c]) => sum + c, 0);
  const parts = top.map(([ext, c]) => `${c} ${ext}`);
  if (files > topCount) {
    parts.push(`${files - topCount} other`);
  }
  const typeText = parts.join(', ');

  const value =
    `WORKSPACE SUMMARY (counted on disk just now; hidden entries, .git and node_modules excluded): ` +
    `${truncated ? 'at least ' : ''}${plural(files, 'file')} in ${truncated ? 'at least ' : ''}${plural(folders, 'folder')}` +
    `${truncated ? ' (the count stopped at its size limit)' : ''}.` +
    `${files ? ` By type: ${typeText}.` : ''}`;

  summaryCache = { root, at: now, value };
  return value;
}

/**
 * The index a module lookup should use, plus the source of the file asking.
 *
 * The index is cached for ten seconds, which is right for cost and wrong for
 * correctness: a file the user created moments ago is missing from it, and the
 * failure is not a slow answer — it is the model stating that the module does
 * not exist, which is a confident wrong answer. Measured in the live chat
 * probe: the fixture was written, the request followed within the TTL, and the
 * answer was "the import references a non-existent module".
 *
 * So the cache is treated as a hint. If the asking file or any of its imports
 * cannot be found in it, the index is rebuilt once before giving up.
 *
 * @returns {Promise<{known: Set<string>, text: string} | null>}
 */
async function moduleIndex(root, filePath) {
  if (!filePath) return null;
  let text;
  try {
    text = await fs.readFile(path.join(root, filePath), 'utf8');
  } catch {
    return null;
  }

  let index = await projectIndex(root);
  let known = new Set(index.files.map((f) => f.path));
  const unresolved = () =>
    !known.has(filePath) || importsOf(text).some((imp) => !resolveModulePath(imp.spec, filePath, known));
  if (unresolved()) {
    index = await projectIndex(root, { fresh: true });
    known = new Set(index.files.map((f) => f.path));
    if (!known.has(filePath)) return null;
  }
  return { known, text };
}

/**
 * The shape of the modules one file imports.
 *
 * This is the difference between "the model knows the project exists" and "the
 * model knows what it may call". One level deep, exports only, budgeted: the
 * point is to make the import resolvable, not to inline the dependency.
 *
 * @param {string} root workspace root
 * @param {string} filePath workspace-relative path of the importing file
 * @returns {Promise<string>} empty when the file imports nothing local
 */
export async function moduleContext(root, filePath, { budget = MODULE_BUDGET_CHARS } = {}) {
  const found = await moduleIndex(root, filePath);
  if (!found) return '';
  const { known, text } = found;

  const parts = [];
  for (const imp of importsOf(text)) {
    const target = resolveModulePath(imp.spec, filePath, known);
    if (!target || target === filePath) continue;
    let source = '';
    try {
      source = await fs.readFile(path.join(root, target), 'utf8');
    } catch {
      continue;
    }
    const shape = moduleShape(source);
    if (!shape.exports.length) {
      parts.push(`${target}: no public declarations — nothing here can be imported`);
      continue;
    }
    parts.push(`${target} exports: ${shape.exports.join(', ')}`);
    if (imp.named.length) {
      const missing = imp.named.filter((n) => !shape.exports.some((e) => e.split(' ').pop() === n));
      if (missing.length) {
        parts.push(`  ⚠ ${imp.spec} does not export: ${missing.join(', ')} — add \`public\` there or drop the import`);
      }
    }
    if (text.length + parts.join('\n').length > budget) break;
  }
  if (!parts.length) return '';
  return `IMPORTED MODULES (real, from disk):\n${parts.join('\n')}`;
}

/**
 * Full source of the modules one file imports, budgeted.
 *
 * `moduleContext` answers "what may I call"; this answers "what does that file
 * look like", which is what a multi-file edit needs. Measured: given only the
 * export list, the code model answered NOCHANGE to "make this import compile" —
 * it could see that `add` existed, but not the line it had to change. With the
 * module's source in the prompt it made the edit.
 *
 * Bounded: two modules, 4 000 characters each. A dependency tree is not the
 * goal; making the one import resolvable is.
 *
 * @param {string} root workspace root
 * @param {string} filePath workspace-relative path of the importing file
 */
export async function moduleSources(root, filePath, { maxFiles = 2, perFile = 4000 } = {}) {
  const found = await moduleIndex(root, filePath);
  if (!found) return '';
  const { known, text } = found;

  const parts = [];
  for (const imp of importsOf(text)) {
    if (parts.length >= maxFiles) break;
    const target = resolveModulePath(imp.spec, filePath, known);
    if (!target || target === filePath) continue;
    let source = '';
    try {
      source = await fs.readFile(path.join(root, target), 'utf8');
    } catch {
      continue;
    }
    const clipped = source.length > perFile ? `${source.slice(0, perFile)}\n… (truncated)` : source;
    parts.push(`=== ${target}\n\`\`\`\n${clipped}\n\`\`\``);
  }
  if (!parts.length) return '';
  return `IMPORTED MODULE SOURCE (real, from disk — you may edit these files too):\n${parts.join('\n\n')}`;
}

/**
 * Targeted AppStudio, Spid3rWeb, and deep Spid3r OOP/type grounding, plus the
 * live-synced official Spid3r reference (docs/ + examples/ mirror).
 *
 * Local GGUF models with tight KV budgets receive only the guides matching the
 * workspace/file/query (within `maxChars`), whereas 3rd-party Custom APIs or
 * high-context models (`includeAll: true`) receive the entire Spid3r + OOP +
 * AppStudio + Spid3rWeb reference.
 *
 * The reference block comes from `spid3r-reference.js` — the real upstream
 * docs/ and examples/ kept on disk and refreshed in the background. It is
 * additive to the static guides (and absent until the first sync completes),
 * so offline installs keep the previous behaviour.
 */
export async function ecosystemPrimer(
  workspaceRoot,
  { openPath = '', code = '', instruction = '', includeAll = false, includeOop = true, maxChars, referenceMaxChars } = {}
) {
  const signals = await detectEcosystemSignals(
    workspaceRoot,
    { openPath, code, instruction },
    fs
  );
  const effectiveMax = maxChars ?? (includeAll ? 9500 : 5400);
  const staticGuides = selectEcosystemSections(signals, { includeAll, includeOop, maxChars: effectiveMax });
  const liveReference = await referencePrimer({
    instruction,
    code,
    path: openPath,
    includeAll,
    maxChars: referenceMaxChars ?? (includeAll ? 14000 : 2800),
  }).catch(() => '');
  return [staticGuides, liveReference].filter(Boolean).join('\n\n');
}

/** Test hook — the index is cached for 10 s. */
export function resetGroundingCache() {
  primerCache = null;
  indexCache = { root: null, at: 0, value: null };
  summaryCache = { root: null, at: 0, value: '' };
  resetEcosystemSignalsCache();
}
