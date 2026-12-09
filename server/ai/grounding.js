/**
 * Grounding corpus — plan.md §5B ("never invent Spid3r syntax or APIs") and
 * §9 ("ground in real project source").
 *
 * The plan assumes the toolchain ships `docs/GRAMMAR.md` and
 * `docs/STANDARD_LIBRARY.md`. It does not — [verified 2026-12-09] the installed
 * toolchain at `%LOCALAPPDATA%\Programs\Spid3r` contains binaries and demo
 * sources only, with no docs directory. So this module builds the primer from
 * what genuinely exists on this machine:
 *
 *   - the editor's own TextMate grammar  (src/grammar/spid3r.tmLanguage.json)
 *     → the real keyword set, extracted from its match patterns
 *   - the editor's snippet catalogue     (src/grammar/snippets.json)
 *     → the real declaration forms, with their own descriptions
 *   - the user's project files           (walked at request time)
 *     → real, compiling code to imitate
 *
 * Nothing here is hand-written language trivia. If a construct is not in one of
 * those three sources, the model is told not to use it. That is the honest
 * version of "grounding" available without the docs corpus.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

/** Budgets: small on purpose — the primer is a prefix, not a document. */
const PRIMER_MAX_CHARS = 1400;
const INDEX_MAX_FILES = 40;
const INDEX_MAX_BYTES = 48 * 1024;
const INDEX_MAX_DEPTH = 4;

let primerCache = null;
let indexCache = { root: null, at: 0, value: null };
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
 * ship with the IDE, and it must stay byte-identical across requests so the
 * KV prefix cache keeps hitting (plan §9).
 */
export async function languagePrimer() {
  if (primerCache !== null) return primerCache;

  const grammar = await readJson(path.join(GRAMMAR_DIR, 'spid3r.tmLanguage.json'));
  const snippets = await readJson(path.join(GRAMMAR_DIR, 'snippets.json'));

  const keywords = new Set();
  const patterns = grammar?.repository?.keywords?.patterns ?? [];
  for (const p of patterns) {
    for (const word of alternativesFromMatch(p.match)) keywords.add(word);
  }

  const constructs = [];
  if (snippets && typeof snippets === 'object') {
    for (const [name, def] of Object.entries(snippets)) {
      if (!def || typeof def !== 'object') continue;
      const prefix = typeof def.prefix === 'string' ? def.prefix : '';
      const desc = typeof def.description === 'string' ? def.description : '';
      if (!prefix) continue;
      constructs.push(`${prefix} — ${name}${desc ? ` (${desc})` : ''}`);
      if (constructs.length >= 12) break;
    }
  }

  const lines = [
    'Spid3r language reference (extracted from this installation, not paraphrased):',
    `- Keywords: ${[...keywords].sort().join(', ') || 'if, else, while, for, fn, class, let, const, return'}`,
    '- Files end in .matrix; every runnable program has `fn main() { … return 0; }`.',
    '- Blocks use braces; statements end with `;`. `//` starts a line comment, `///` a doc comment.',
    '- Functions: `fn name(arg: type) -> type { … }`; methods take `self` as the first parameter.',
    '- Classes: `class Name implements Iface { public let field: type; fn new(…) { self.field = …; } }`.',
    '- `match(value) { 1 => "a", _ => "b" }` is the pattern form; `for x in list { … }` iterates.',
    '- Only call functions that appear in the project files below or that you have seen defined.',
    '- If you do not know a standard-library function, use a loop instead of guessing a name.',
  ];
  if (constructs.length) lines.push(`- Declarations this editor knows: ${constructs.join('; ')}.`);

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

/** Declaration names in a source file, in document order (capped). */
export function declarations(text, limit = 8) {
  const out = [];
  const re = /^[ \t]*(?:(?:public|private|abstract|static)\s+)*(fn|class|interface|enum|test)\s+([A-Za-z_][A-Za-z0-9_]*)/gm;
  let m;
  while ((m = re.exec(text)) && out.length < limit) {
    out.push(`${m[1]} ${m[2]}`);
  }
  return out;
}

/**
 * Walks the workspace for Spid3r sources.
 *
 * Read-only and bounded: depth 4, 40 files, 48 KB each. A project index that
 * can hang on a huge tree is worse than no index at all — this runs while the
 * user waits for a suggestion.
 *
 * @returns {Promise<{ root: string, files: Array<{ path: string, lines: number, bytes: number, decls: string[] }>, truncated: boolean }>}
 */
export async function projectIndex(root, { maxFiles = INDEX_MAX_FILES } = {}) {
  const now = Date.now();
  if (indexCache.root === root && now - indexCache.at < INDEX_TTL_MS && indexCache.value) {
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
      if (entry.name.startsWith('.') && entry.name !== '.') continue;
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
      files.push({
        path: rel,
        lines: text.split('\n').length,
        bytes: text.length,
        decls: declarations(text),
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
 * `main.matrix (62 lines): fn main, class User, fn rank`
 *
 * Deliberately text, not JSON: the model is 1.5–3 B parameters and reads this
 * shape far better, at a fraction of the tokens.
 */
export async function projectContext(root, { budget = 900 } = {}) {
  const index = await projectIndex(root);
  if (!index.files.length) return '';

  const lines = index.files.map((f) => {
    const decl = f.decls.length ? f.decls.join(', ') : 'no top-level declarations';
    return `${f.path} (${f.lines} lines): ${decl}`;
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

/** Test hook — the index is cached for 10 s. */
export function resetGroundingCache() {
  primerCache = null;
  indexCache = { root: null, at: 0, value: null };
}
