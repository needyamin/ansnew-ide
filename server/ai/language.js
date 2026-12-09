/**
 * Verified language facts — the part of the prompt that stops the model
 * inventing syntax.
 *
 * Everything below was checked against the compiler installed on this machine
 * (`spid3r check --json`, v1.7.1, 2026-12-10). Nothing here is paraphrased from
 * memory, and nothing is included unless a probe proved it. That matters
 * because the previous primer was built from the editor's own grammar and
 * snippets, and it silently omitted the two facts that break every multi-file
 * request:
 *
 *   - the import forms the language actually accepts, and
 *   - that an imported symbol must be declared `public`.
 *
 * The result was a model that wrote `import { helper } from "lib";` against a
 * private `fn helper`, which the compiler rejects with E1300. Reported as
 * "module handling not working", and it was: the model was never told the rule.
 *
 * Probes that established each line (all passed before this file was written):
 *   import "lib.matrix" as lib;            → ok, lib.add(2,5) resolves
 *   import { add, Box } from "lib.matrix"; → ok, both symbols resolve
 *   import { add } from "lib";             → ok (extension optional)
 *   import { add } from "./lib.matrix";    → ok (relative form)
 *   import { helper } from "lib.matrix";   → E1300 when helper is not public
 *   public fn / public class / public let  → ok
 */
import { declSpans } from './patch.js';

/**
 * The contract, as prompt lines. Kept short: it is a prefix that is sent on
 * every code request, and the KV cache only pays off if it is byte-stable.
 */
export const LANGUAGE_CONTRACT = [
  'Spid3r syntax facts (verified against this compiler):',
  '- Files end in .matrix or .mt. A runnable program is `fn main() { … return 0; }`.',
  '- Imports: `import { add, Box } from "lib";` imports named symbols; `import "lib" as lib;` binds a namespace used as `lib.add(...)`.',
  '- The module specifier may be `"lib"`, `"lib.matrix"` or `"./lib.matrix"` — all three resolve to the same file.',
  '- A symbol can only be imported if its declaration is `public`. A plain `fn helper` is private and importing it fails with E1300 "is private (add \'public\' to export it)".',
  '- `public` applies to declarations and fields: `public fn`, `public class`, `public let field: int;`.',
  '- If a module or symbol is missing the compiler reports E1300; do not invent a module name to work around it.',
  '- Blocks use braces and statements end with `;`. `//` is a line comment, `///` a doc comment.',
  '- Every statement ends with `;` — including call statements and assignments: `println(x);`, `count = count + 1;`. E1027 "expected \';\'" is usually a missing `;` on the line above the one the compiler names.',
  '- Functions: `fn name(arg: type) -> type { … }`; methods take `self` first: `public fn greet(self) -> string`; constructors are `fn new(...)`.',
  '- Classes: `class Name implements Iface { public let field: type; fn new(…) { … } }`; interfaces: `interface Name { public fn m(self) -> type; }`.',
  '- Control flow: `if / elif / else`, `while`, `for x in items`, `match(value) { 1 => "a", _ => "b" }`, `try { … } catch err { … }`.',
  '- Output is `println(value);`. String literals use double quotes on one line.',
  '- Only call functions that are defined in the code you were given or imported explicitly.',
];

/** The contract as one string, for a system message. */
export function languageContract() {
  return LANGUAGE_CONTRACT.join('\n');
}

/**
 * Every import in a file, in source order.
 *
 * The quote is matched with a class rather than a backreference on purpose: a
 * backreference is numbered by position, so inserting `([^}]*)` in front of a
 * shared `DOUBLE` fragment silently retargeted `\1` at the brace group and made
 * every `import { … } from "…"` invisible.
 *
 * @returns {Array<{spec: string, alias: string|null, named: string[]}>}
 */
export function importsOf(text) {
  const src = String(text ?? '');
  const out = [];
  const Q = `["']([^"'\\n]+)["']`;

  // import { A, B } from "mod";
  const namedRe = new RegExp(`import\\s*\\{([^}]*)\\}\\s*from\\s*${Q}\\s*;`, 'g');
  let m;
  while ((m = namedRe.exec(src)) !== null) {
    const names = m[1]
      .split(',')
      .map((s) => s.trim().split(/\s+as\s+/)[0].trim())
      .filter(Boolean);
    out.push({ spec: m[2], alias: null, named: names });
  }

  // import "mod" as alias;
  const aliasRe = new RegExp(`import\\s*${Q}\\s+as\\s+([A-Za-z_][A-Za-z0-9_]*)\\s*;`, 'g');
  while ((m = aliasRe.exec(src)) !== null) {
    out.push({ spec: m[1], alias: m[2], named: [] });
  }

  // import "mod";  (side-effect import)
  const bareRe = new RegExp(`import\\s*${Q}\\s*;`, 'g');
  while ((m = bareRe.exec(src)) !== null) {
    out.push({ spec: m[1], alias: null, named: [] });
  }

  // One entry per specifier, merging the forms that name the same module.
  const merged = new Map();
  for (const entry of out) {
    const prev = merged.get(entry.spec);
    if (!prev) {
      merged.set(entry.spec, { ...entry, named: [...entry.named] });
      continue;
    }
    if (entry.alias && !prev.alias) prev.alias = entry.alias;
    for (const n of entry.named) if (!prev.named.includes(n)) prev.named.push(n);
  }
  return [...merged.values()];
}

/** Declarations a file exports — the ones another file may import. */
export function exportedDecls(text) {
  return declSpans(text).filter((d) => d.public && d.depth === 0);
}

/**
 * Compact, human-readable declaration list for a project index line.
 * `interface` and `test` are included because the old regex dropped them, and a
 * file whose only top-level thing is an interface looked empty to the model.
 *
 * Non-public declarations are marked `(private)`. Without that marker the index
 * said `fn add` for a function that cannot be imported, and a model asked to
 * fix a failing import answered NOCHANGE — the information it needed was the
 * absence of a word, which is exactly the kind of signal a small model misses.
 */
export function declarations(text, limit = 10) {
  const spans = declSpans(text).filter((d) => d.depth === 0);
  return spans
    .slice(0, limit)
    .map((d) => `${d.public ? 'public ' : ''}${d.kind} ${d.name}${d.public ? '' : ' (private)'}`);
}

/** One-line module shape: what it exports and what it needs. */
export function moduleShape(text) {
  const exports = exportedDecls(text).map((d) => `${d.kind} ${d.name}`);
  const imports = importsOf(text).map((i) => (i.alias ? `${i.alias}=${i.spec}` : i.spec));
  return { exports, imports };
}

/**
 * Resolves a module specifier to a workspace-relative path, trying the forms
 * the compiler accepts: as written, with `.matrix`, with `.mt`, relative.
 *
 * @param {string} spec  the string inside the import
 * @param {string} fromPath  the importing file, workspace-relative
 * @param {Set<string>} known  every source path in the workspace
 * @returns {string|null}
 */
export function resolveModulePath(spec, fromPath, known) {
  if (!spec || !known) return null;
  const base = String(fromPath ?? '').includes('/')
    ? String(fromPath).slice(0, String(fromPath).lastIndexOf('/'))
    : '';
  const raw = spec.replace(/^\.\//, '');
  const candidates = [];
  const joined = base && !spec.startsWith('.') ? `${base}/${raw}` : raw;
  for (const root of [joined, raw]) {
    for (const ext of ['', '.matrix', '.mt']) {
      candidates.push(`${root}${ext}`);
    }
  }
  for (const c of candidates) {
    if (known.has(c)) return c;
  }
  // Last resort: match by basename, which is how the compiler resolves a bare
  // specifier when the file sits in the workspace root.
  const wanted = raw.replace(/\.(matrix|mt)$/i, '');
  for (const path of known) {
    const stem = path.replace(/\.(matrix|mt)$/i, '');
    if (stem === wanted || stem.endsWith(`/${wanted}`)) return path;
  }
  return null;
}

/**
 * Turns a compiler diagnostic into an edit target the IDE can act on alone.
 *
 * The point of this function is that it does not need the model. For the
 * cross-file failure that dominates "module handling not working", the
 * compiler has already done the hard part — it knows the symbol, the declaring
 * file, and the fix:
 *
 *   fn 'add' in module '_probe_lib.matrix' is private (add 'public' to export it)
 *   add is declared in _probe_lib.matrix but not exported — mark it `public fn`
 *
 * Both sentences are parsed, because the compiler emits either one depending on
 * where the reference sits, and matching only one of them would leave half the
 * failures unhandled. Verified against v1.7.1 for `fn` and `class`.
 *
 * @returns {Array<{symbol: string, file: string, kind: string|null,
 *                  code: string, message: string}>}
 */
export function diagnosticTargets(diagnostics) {
  const out = [];
  const seen = new Set();
  for (const d of Array.isArray(diagnostics) ? diagnostics : []) {
    const message = String(d?.message ?? '');
    if (!message) continue;
    // "fn 'add' in module 'lib.matrix' is private (add 'public' to export it)"
    const a = /^(?:([a-z]+)\s+)?'([^']+)' in module '([^']+)' is private/.exec(message);
    // "add is declared in lib.matrix but not exported — mark it `public fn`"
    const b = /^([A-Za-z_][A-Za-z0-9_]*)\s+is declared in\s+(\S+)\s+but not exported[\s\S]*?`public\s+([a-z]+)/.exec(
      message
    );
    const hit = a
      ? { kind: a[1] ?? null, symbol: a[2], file: a[3] }
      : b
        ? { kind: b[3] ?? null, symbol: b[1], file: b[2] }
        : null;
    if (!hit || !hit.symbol || !hit.file) continue;
    const key = `${hit.file}:${hit.symbol}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...hit, code: String(d.code ?? 'E1300'), message: message.slice(0, 200) });
  }
  return out;
}

/**
 * Adds `public` to a named top-level declaration.
 *
 * Deterministic on purpose: this is the one edit where guessing is pointless.
 * The declaration either exists in the module or it does not, and the insertion
 * point is the declaration keyword, so the result is a one-line span the user
 * can read before approving.
 *
 * @returns {{ok: true, text: string, start: number, end: number,
 *            original: string, replacement: string} | {ok: false, error: string}}
 */
export function exportDecl(source, symbol, kind = null) {
  const src = String(source ?? '');
  const spans = declSpans(src);
  const matches = spans.filter((d) => d.name === symbol && d.depth === 0);
  if (!matches.length) return { ok: false, error: `${symbol} is not declared at the top level` };
  const target = matches.find((d) => !d.public && (!kind || d.kind === kind)) ?? matches.find((d) => !d.public);
  if (!target) return { ok: false, error: `${symbol} is already public` };

  const lineEnd = src.indexOf('\n', target.start);
  const stop = lineEnd === -1 ? src.length : lineEnd;
  const line = src.slice(target.start, stop);
  const indent = line.slice(0, line.length - line.trimStart().length);
  const kw = line.indexOf(target.kind, indent.length);
  if (kw === -1) return { ok: false, error: `cannot locate the ${target.kind} keyword for ${symbol}` };

  const original = line;
  const replacement = `${indent}public ${line.slice(indent.length)}`;
  return {
    ok: true,
    text: src.slice(0, target.start) + replacement + src.slice(stop),
    start: target.start,
    end: stop,
    original,
    replacement,
  };
}
