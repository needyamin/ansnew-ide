#!/usr/bin/env node
/**
 * Enforces `server/ai/language.js` against the real compiler.
 *
 * The AI prompt asserts ~30 facts about Spid3r. Each one here is compiled with
 * the installed `spid3r check --json`, so the primer cannot drift away from the
 * language: a fact that stops being true fails this suite instead of silently
 * teaching the model wrong syntax.
 *
 * Three kinds of case:
 *   POSITIVE — the construct must compile (`ok: true`).
 *   NEGATIVE — the construct must be REJECTED. These are the lines the primer
 *              forbids (function-type annotations, decorators, `await` in a
 *              non-async function). If a future compiler starts accepting one,
 *              this suite fails and the primer gets updated on purpose.
 *   EXAMPLE  — the canonical multi-file example embedded in the prompt must
 *              compile AND run, because it is the shape a small model copies.
 *
 * Usage: node scripts/phase14/language-contract.mjs [--verbose]
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const verbose = process.argv.includes('--verbose');
const dir = mkdtempSync(join(tmpdir(), 'spid3r-contract-'));

const LIB = 'public fn helper() -> string {\n    return "ok";\n}\n';

/** @type {Array<{name: string, src: string, expect: 'ok'|'fail'}>} */
const CASES = [
  // ---- shape
  { name: 'program: fn main returns 0', expect: 'ok', src: 'fn main() {\n    println("hi");\n    return 0;\n}\n' },
  { name: 'params may omit types', expect: 'ok', src: 'fn add(a, b) {\n    return a + b;\n}\nfn main() { println(add(1, 2)); return 0; }\n' },
  { name: 'return annotation', expect: 'ok', src: 'fn add(a: int, b: int) -> int {\n    return a + b;\n}\nfn main() { println(add(1, 2)); return 0; }\n' },

  // ---- control flow
  { name: 'if / elif / else', expect: 'ok', src: 'fn main() {\n    let x = 2;\n    if x == 1 { println("a"); } elif x == 2 { println("b"); } else { println("c"); }\n    return 0;\n}\n' },
  { name: 'while + break + continue', expect: 'ok', src: 'fn main() {\n    let i = 0;\n    while i < 5 {\n        i += 1;\n        if i == 3 { continue; }\n        if i == 4 { break; }\n    }\n    return 0;\n}\n' },
  { name: 'for-in', expect: 'ok', src: 'fn main() {\n    let xs = list(1, 2, 3);\n    let t = 0;\n    for x in xs { t += x; }\n    println(t);\n    return 0;\n}\n' },
  { name: 'for (k, v) in map', expect: 'ok', src: 'fn main() {\n    let m = map();\n    m.set("a", 1);\n    for (k, v) in m { println(k); println(v); }\n    return 0;\n}\n' },
  { name: 'C-style for', expect: 'ok', src: 'fn main() {\n    for let i = 0; i < 3; i += 1 { println(i); }\n    return 0;\n}\n' },
  { name: 'match requires parens around subject', expect: 'ok', src: 'fn main() {\n    let x = 2;\n    let s = match(x) {\n        1 => "one",\n        2 => "two",\n        _ => "other"\n    };\n    println(s);\n    return 0;\n}\n' },
  { name: 'try / catch (e) / finally', expect: 'ok', src: 'fn main() {\n    try {\n        throw "boom";\n    } catch (e) {\n        println("caught " + e);\n    } finally {\n        println("done");\n    }\n    return 0;\n}\n' },
  { name: 'catch e without parens', expect: 'ok', src: 'fn main() {\n    try { throw "boom"; } catch e { println("caught " + e); }\n    return 0;\n}\n' },

  // ---- values
  { name: 'option / result methods', expect: 'ok', src: 'fn parse(s) {\n    let n = int(s);\n    if n < 0 { return err("neg"); }\n    return ok(n);\n}\nfn main() {\n    let r = parse("4");\n    if r.is_ok() { println(string(r.unwrap())); }\n    println(string(some(5).unwrap()));\n    return 0;\n}\n' },
  { name: '?? coalesces null', expect: 'ok', src: 'fn main() {\n    let a = null;\n    println(a ?? 7);\n    return 0;\n}\n' },
  { name: '?. null-safe field', expect: 'ok', src: 'class N { public let v; fn new(v) { self.v = v; } }\nfn main() {\n    let n = new N(3);\n    println(n?.v);\n    return 0;\n}\n' },
  { name: 'union type annotation', expect: 'ok', src: 'fn f(x: int | string) -> string { return string(x); }\nfn main() { println(f(1)); return 0; }\n' },
  { name: 'nullable type annotation', expect: 'ok', src: 'fn f(x: int?) -> int { if x == null { return 0; } return x; }\nfn main() { println(f(null)); return 0; }\n' },
  { name: 'list<T> annotation', expect: 'ok', src: 'fn main() {\n    let xs: list<int> = list(1, 2);\n    println(xs.len());\n    return 0;\n}\n' },
  { name: 'map<K, V> annotation', expect: 'ok', src: 'fn main() {\n    let m: map<string, int> = map();\n    m.set("a", 1);\n    println(m.get("a"));\n    return 0;\n}\n' },
  { name: 'string interpolation with a field and a call', expect: 'ok', src: 'class C {\n    public let n;\n    fn new(n) { self.n = n; }\n    public fn bump(self) -> int { return self.n + 1; }\n}\nfn main() {\n    let c = new C(1);\n    println("n={c.n}");\n    println("v={c.bump()}");\n    return 0;\n}\n' },
  { name: 'tuple destructuring', expect: 'ok', src: 'fn main() {\n    let (a, b) = (1, 2);\n    println(a + b);\n    return 0;\n}\n' },
  { name: 'negative index', expect: 'ok', src: 'fn main() {\n    let xs = list(1, 2, 3);\n    println(xs[-1]);\n    return 0;\n}\n' },
  { name: 'named arguments at a call site', expect: 'ok', src: 'fn f(a, b) { return a - b; }\nfn main() { println(f(b: 1, a: 10)); return 0; }\n' },
  { name: 'trailing default parameter', expect: 'ok', src: 'fn f(a, b = 5) { return a + b; }\nfn main() { println(f(1)); return 0; }\n' },
  { name: 'truthiness of 0 is false', expect: 'ok', src: 'fn main() {\n    if 0 { println("truthy"); } else { println("falsy"); }\n    return 0;\n}\n' },
  { name: 'integer division by zero throws catchably', expect: 'ok', src: 'fn main() {\n    try { println(1 / 0); } catch (e) { println("caught"); }\n    return 0;\n}\n' },

  // ---- classes and enums
  { name: 'class extends + super + private default', expect: 'ok', src: 'class A {\n    public let n;\n    fn new(n) { self.n = n; }\n    public fn show(self) -> string { return "A" + string(self.n); }\n}\nclass B extends A {\n    fn new(n) { super(n); }\n}\nfn main() { let b = new B(2); println(b.show()); return 0; }\n' },
  { name: 'interface + implements', expect: 'ok', src: 'interface Shape {\n    fn area(self) -> float;\n}\nclass Sq implements Shape {\n    public let s;\n    fn new(s) { self.s = s; }\n    public fn area(self) -> float { return float(self.s * self.s); }\n}\nfn main() { println(new Sq(2).area()); return 0; }\n' },
  { name: 'enum + match on variants', expect: 'ok', src: 'enum Color { Red, Green, Blue }\nfn main() {\n    let c = Color.Red;\n    let s = match(c) { Color.Red => "r", _ => "x" };\n    println(s);\n    return 0;\n}\n' },
  { name: 'enum payload variant', expect: 'ok', src: 'enum S { Circle(float), Rect(float, float) }\nfn main() {\n    let c = S.Circle(2.0);\n    let a = match(c) { S.Circle(r) => 3.0 * r * r, _ => 0.0 };\n    println(a);\n    return 0;\n}\n' },

  // ---- modules
  { name: 'import { name } from "lib"', expect: 'ok', src: 'import { helper } from "lib";\nfn main() { println(helper()); return 0; }\n' },
  { name: 'import "lib" as namespace', expect: 'ok', src: 'import "lib" as lib;\nfn main() { println(lib.helper()); return 0; }\n' },
  { name: 'import with explicit .matrix extension', expect: 'ok', src: 'import { helper } from "lib.matrix";\nfn main() { println(helper()); return 0; }\n' },
  { name: 'importing a private fn is rejected', expect: 'fail', src: 'import { hidden } from "priv";\nfn main() { println(hidden()); return 0; }\n' },

  // ---- operators
  { name: 'bitwise operators', expect: 'ok', src: 'fn main() {\n    println(6 & 3);\n    println(1 << 4);\n    return 0;\n}\n' },
  { name: 'as cast', expect: 'ok', src: 'fn main() {\n    let n = "12" as int;\n    println(n);\n    return 0;\n}\n' },

  // ---- concurrency
  { name: 'channel send/recv', expect: 'ok', src: 'fn main() {\n    let ch = channel();\n    ch.send(1);\n    println(ch.recv());\n    return 0;\n}\n' },
  { name: 'spawn + await inside async fn', expect: 'ok', src: 'async fn work() { return 41; }\nasync fn main() {\n    let t = spawn work;\n    println(await t);\n    return 0;\n}\n' },

  // ---- gui
  // Added after a measured failure: asked for "a GUI showing 5 district names",
  // the model answered with Python and Tkinter, because nothing in the prompt
  // said Spid3r has a window of its own. Each call below is verified to compile.
  { name: 'gui_set_html fills the window', expect: 'ok', src: 'fn main() -> int {\n    gui_set_html("<h1>hi</h1>");\n    return 0;\n}\n' },
  { name: 'gui_title + gui_size', expect: 'ok', src: 'fn main() -> int {\n    gui_title("Districts");\n    gui_size(900, 600);\n    return 0;\n}\n' },
  { name: 'gui_on takes a handler fn', expect: 'ok', src: 'fn on_msg(p) { println(p); }\nfn main() -> int {\n    gui_on("msg", on_msg);\n    return 0;\n}\n' },
  { name: 'gui_emit + gui_eval', expect: 'ok', src: 'fn main() -> int {\n    gui_emit("update", "Dhaka");\n    gui_eval("console.log(1)");\n    return 0;\n}\n' },
  { name: 'gui_close + gui_message_dialog', expect: 'ok', src: 'fn main() -> int {\n    gui_message_dialog("Hi", "Body");\n    gui_close();\n    return 0;\n}\n' },

  // ---- NEGATIVE: what the primer forbids
  { name: 'function type in a parameter annotation is rejected', expect: 'fail', src: 'fn apply(f: fn(int) -> int, x: int) -> int { return f(x); }\nfn main() { return 0; }\n' },
  { name: 'unknown decorator is rejected', expect: 'fail', src: '@memo\nfn f(x) { return x; }\nfn main() { println(f(1)); return 0; }\n' },
  { name: 'await in a non-async fn is rejected', expect: 'fail', src: 'fn work() { return 41; }\nfn main() {\n    let t = spawn work;\n    println(await t);\n    return 0;\n}\n' },
  { name: 'single-quoted string is rejected', expect: 'fail', src: "fn main() {\n    println('hi');\n    return 0;\n}\n" },
  // The two mistakes the live model actually made (scripts/phase14/live-qwen.mjs).
  { name: 'implicit last-expression return is rejected', expect: 'fail', src: 'fn add(a: int, b: int) -> int {\n    a + b\n}\nfn main() { println(add(2, 3)); return 0; }\n' },
  { name: 'Rust integer type i32 is rejected', expect: 'fail', src: 'fn add(a: i32, b: i32) -> i32 {\n    return a + b;\n}\nfn main() { println(add(2, 3)); return 0; }\n' },
  { name: 'Rust string type str is rejected', expect: 'fail', src: 'fn greet(name: str) -> str {\n    return "hi " + name;\n}\nfn main() { println(greet("x")); return 0; }\n' },
  // ---- expanded OOP & data-type contracts (from official docs/LANGUAGE_SPEC.md)
  { name: 'abstract class + subclass implementation', expect: 'ok', src: 'abstract class BaseShape {\n    public abstract fn area(self) -> float;\n    public fn kind(self) -> string { return "shape"; }\n}\nclass UnitBox extends BaseShape {\n    public fn area(self) -> float { return 1.0; }\n}\nfn main() { println(new UnitBox().area()); return 0; }\n' },
  { name: 'instantiating an abstract class directly is rejected', expect: 'fail', src: 'abstract class BaseShape { public fn kind(self) -> string { return "s"; } }\nfn main() { let x = new BaseShape(); return 0; }\n' },
  { name: 'protected keyword is rejected', expect: 'fail', src: 'class Secret { protected let v; fn new() { self.v = 1; } }\nfn main() { return 0; }\n' },
  { name: 'named arguments on class method calls are rejected', expect: 'fail', src: 'class Calc { public fn add(self, a: int, b: int) -> int { return a + b; } }\nfn main() { println(new Calc().add(a: 1, b: 2)); return 0; }\n' },
  { name: 'raw string literal r#""# avoids brace interpolation', expect: 'ok', src: 'fn main() { let s = r#"hello {world}"#; println(s); return 0; }\n' },
  { name: 'vec / set / bytes / tuple builtins', expect: 'ok', src: 'fn main() { let v = vec(1, 2); let s = set(); s.add(1); let b = bytes("hi"); let t = tuple(1, "a"); println(len(v) + len(s) + len(b) + len(t)); return 0; }\n' },
  { name: 'flow null-narrowing on T? after != null', expect: 'ok', src: 'fn size_of(x: string?) -> int { if x != null { return len(x); } return 0; }\nfn main() { println(size_of("hi")); return 0; }\n' },
  { name: 'void return type is rejected', expect: 'fail', src: 'fn noop() -> void { return; }\nfn main() { return 0; }\n' },
  { name: 'let mut is rejected', expect: 'fail', src: 'fn main() { let mut i = 0; return 0; }\n' },
];

const PRIV = 'fn hidden() -> string {\n    return "no";\n}\n';

/**
 * Compiles one snippet and reports whether it was accepted.
 *
 * `ok` in the JSON is NOT the gate: a clean file prints
 * `{"ok":true,"diagnostics":[]}`, but a file with only a lint WARNING prints a
 * bare diagnostic object and `ok` is absent — so treating `ok` as the verdict
 * rejects code the compiler merely has opinions about. The real rule, and the
 * one the bridge's parse gate uses, is "no diagnostic with severity error".
 */
function check(name, src, extraFiles = {}) {
  const file = join(dir, `${name}.matrix`);
  writeFileSync(file, src);
  for (const [n, body] of Object.entries(extraFiles)) writeFileSync(join(dir, n), body);
  const run = () => {
    try {
      return execFileSync('spid3r', ['check', '--json', `${name}.matrix`], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 20000,
      });
    } catch (err) {
      // `check --json` exits non-zero on an error and still prints NDJSON.
      return String(err.stdout ?? '');
    }
  };
  const out = run();
  const diags = [];
  for (const line of out.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed?.diagnostics)) diags.push(...parsed.diagnostics);
      else if (parsed) diags.push(parsed);
    } catch {
      /* ignore malformed lines */
    }
  }
  const errors = diags.filter((d) => d && d.severity === 'error');
  return {
    ok: errors.length === 0,
    detail: errors.length ? `${errors[0].code ?? '?'}: ${errors[0].message ?? ''}` : '',
  };
}

const CANONICAL = `import { greet } from "lib";

class Counter {
    private let n;
    fn new(start) { self.n = start; }
    public fn bump(self) -> int {
        self.n = self.n + 1;
        return self.n;
    }
}

fn main() {
    let c = new Counter(0);
    println(greet("world"));
    println("count={c.bump()}");
    let xs = list(1, 2, 3);
    for x in xs { println(x); }
    return 0;
}
`;
const CANONICAL_LIB = 'public fn greet(name) -> string {\n    return "hi " + name;\n}\n';

let pass = 0;
const failures = [];
for (const c of CASES) {
  const extra = c.name.includes('private fn') ? { 'priv.matrix': PRIV } : { 'lib.matrix': LIB };
  const { ok, detail } = check(c.name.replace(/[^\w-]+/g, '_'), c.src, extra);
  const good = c.expect === 'ok' ? ok : !ok;
  if (good) {
    pass += 1;
    if (verbose) console.log(`PASS  ${c.name}`);
  } else {
    failures.push(`${c.name} — expected ${c.expect === 'ok' ? 'success' : 'rejection'}${detail ? ` :: ${detail}` : ''}`);
  }
}

// The embedded example must compile and run, not merely parse.
{
  writeFileSync(join(dir, 'lib.matrix'), CANONICAL_LIB);
  writeFileSync(join(dir, 'canonical.matrix'), CANONICAL);
  const { ok, detail } = check('canonical', CANONICAL, { 'lib.matrix': CANONICAL_LIB });
  let ran = false;
  let out = '';
  if (ok) {
    try {
      out = execFileSync('spid3r', ['run', 'canonical.matrix'], { cwd: dir, encoding: 'utf8', timeout: 30000 });
      ran = out.includes('hi world') && out.includes('count=1') && out.includes('3');
    } catch (err) {
      out = String(err.stdout ?? err.message);
    }
  }
  if (ok && ran) {
    pass += 1;
    if (verbose) console.log('PASS  canonical example compiles and runs');
  } else {
    failures.push(`canonical example — ${ok ? `ran but printed ${JSON.stringify(out.slice(0, 120))}` : detail}`);
  }
}

// The primer must reach the model WHOLE.
//
// A silent line-boundary cut has already dropped two sections in this project's
// history — MODULES first, then STDLIB — and both times every other section
// looked healthy, the model kept answering, and nothing failed. The cut is the
// one failure mode that hides itself, so it is asserted rather than trusted.
{
  const { languagePrimer } = await import('../../server/ai/grounding.js');
  const { languageContract } = await import('../../server/ai/language.js');
  const primer = await languagePrimer();
  const contract = languageContract();
  const required = ['SHAPE', 'MODULES', 'CONTROL FLOW', 'CLASSES AND ENUMS', 'CONCURRENCY', 'GUI', 'CANONICAL EXAMPLE', 'STDLIB'];
  const missing = required.filter((k) => !primer.includes(k));
  if (primer.length < contract.length || missing.length) {
    failures.push(
      `primer is truncated (${primer.length} of ${contract.length} chars)` +
        (missing.length ? ` — missing: ${missing.join(', ')}` : '') +
        ' — raise PRIMER_MAX_CHARS in server/ai/grounding.js'
    );
  } else {
    pass += 1;
    if (verbose) console.log(`PASS  primer is delivered whole (${primer.length} chars)`);
  }
}

rmSync(dir, { recursive: true, force: true });

const total = CASES.length + 2;
console.log(`\nlanguage contract: ${pass}/${total} facts hold`);
if (failures.length) {
  console.log('\nFAILURES');
  for (const f of failures) console.log(`  ✗ ${f}`);
  console.log('\nThe primer in server/ai/language.js asserts something the compiler disagrees with.');
  process.exit(1);
}
