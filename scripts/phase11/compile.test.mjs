/**
 * Live compiler tests — end to end, with the real `spid3r` binary.
 *
 * This is the suite that answers "does it actually work". It does not simulate
 * the compiler: it writes .matrix files, runs `spid3r check --json`, and asserts
 * on the verdict. If the toolchain is missing the whole file reports one skip
 * rather than a false pass.
 *
 * The three claims under test:
 *   1. importing a private function fails (E1300) — the old prompt never said so
 *   2. importing a `public` function succeeds
 *   3. a model-style fragment, placed by the patch engine, produces a file that
 *      compiles — the same-file edit that used to be impossible
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test, testAsync, ok, eq, includes } from './harness.mjs';
import { applyPatch } from '../../server/ai/patch.js';
import { returnTypeFixes, semicolonFixes } from '../../server/ai/repairs.js';

/** Resolves the compiler the same way the IDE's bridge does. */
function findSpid3r() {
  if (process.env.SPID3R_BIN && fs.existsSync(process.env.SPID3R_BIN)) return process.env.SPID3R_BIN;
  const probe = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['spid3r'], { encoding: 'utf8' });
  if (probe.status === 0) {
    const first = probe.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)[0];
    if (first) return first;
  }
  const local = path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Spid3r', 'spid3r.exe');
  if (fs.existsSync(local)) return local;
  return null;
}

/** Runs `spid3r check --json` and returns parsed diagnostics. */
function check(dir, file, bin) {
  const res = spawnSync(bin, ['check', file, '--json'], { cwd: dir, encoding: 'utf8', windowsHide: true });
  const diagnostics = [];
  for (const line of String(res.stdout ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed?.diagnostics)) diagnostics.push(...parsed.diagnostics);
      else if (parsed) diagnostics.push(parsed);
    } catch {
      /* ignore malformed lines */
    }
  }
  return { status: res.status, diagnostics };
}

export async function runCompileTests() {
  console.log('\nlive compiler');

  const bin = findSpid3r();
  if (!bin) {
    await testAsync('spid3r toolchain is installed', async () => {
      throw new Error('spid3r not found — set SPID3R_BIN to run the compile tests');
    });
    return;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spid3r-phase11-'));
  const write = (name, text) => fs.writeFileSync(path.join(dir, name), text, 'utf8');

  try {
    await testAsync('a private function cannot be imported (E1300)', async () => {
      write('privlib.matrix', 'fn helper() -> int {\n    return 7;\n}\n');
      write('usepriv.matrix', 'import { helper } from "privlib";\n\nfn main() {\n    println(string(helper()));\n    return 0;\n}\n');
      const { status, diagnostics } = check(dir, 'usepriv.matrix', bin);
      eq(status, 1, 'the compiler should reject a private import');
      const e1300 = diagnostics.find((d) => d.code === 'E1300');
      ok(e1300, `expected E1300, got ${JSON.stringify(diagnostics.map((d) => d.code))}`);
      includes(e1300.message, 'private');
    });

    await testAsync('a public function imports and runs', async () => {
      write('publib.matrix', 'public fn helper() -> int {\n    return 7;\n}\n');
      write('usepub.matrix', 'import { helper } from "publib";\n\nfn main() {\n    println(string(helper()));\n    return 0;\n}\n');
      const { status, diagnostics } = check(dir, 'usepub.matrix', bin);
      eq(status, 0, `expected success, got ${JSON.stringify(diagnostics)}`);
      const run = spawnSync(bin, ['run', '--engine=tree', 'usepub.matrix'], { cwd: dir, encoding: 'utf8', windowsHide: true });
      eq(run.status, 0);
      includes(run.stdout, '7');
    });

    await testAsync('all three specifier forms resolve', async () => {
      write('formslib.matrix', 'public fn add(a: int, b: int) -> int {\n    return a + b;\n}\n');
      for (const [i, spec] of ['formslib', 'formslib.matrix', './formslib.matrix'].entries()) {
        const file = `form${i}.matrix`;
        write(file, `import { add } from "${spec}";\n\nfn main() {\n    println(string(add(1, 2)));\n    return 0;\n}\n`);
        const { status, diagnostics } = check(dir, file, bin);
        eq(status, 0, `specifier ${spec} failed: ${JSON.stringify(diagnostics)}`);
      }
    });

    await testAsync('a fragment edit placed by the patch engine compiles', async () => {
      const baseline = [
        'class Counter {',
        '    public let n: int;',
        '',
        '    fn new() {',
        '        self.n = 0;',
        '    }',
        '',
        '    public fn bump(self) -> int {',
        '        self.n = self.n + 1;',
        '        return self.n;',
        '    }',
        '}',
        '',
        'fn main() {',
        '    let c = Counter();',
        '    println(string(c.bump()));',
        '    return 0;',
        '}',
        '',
      ].join('\n');
      write('counter.matrix', baseline);

      // What a small model actually returns: the one method it changed.
      const reply = [
        '    public fn bump(self) -> int {',
        '        self.n = self.n + 2;',
        '        return self.n;',
        '    }',
      ].join('\n');

      const patch = applyPatch(baseline, reply);
      ok(patch.ok, patch.error);
      eq(patch.strategy, 'declaration');
      ok(patch.end - patch.start < baseline.length, 'the patch must not span the whole file');

      write('counter.matrix', patch.text);
      const { status, diagnostics } = check(dir, 'counter.matrix', bin);
      eq(status, 0, `patched file did not compile: ${JSON.stringify(diagnostics)}`);
      includes(patch.text, 'self.n + 2');
      includes(patch.text, 'fn main()');
    });

    await testAsync('a SEARCH/REPLACE edit on a module makes an import legal', async () => {
      const lib = 'fn add(a: int, b: int) -> int {\n    return a + b;\n}\n';
      write('modlib.matrix', lib);
      const patch = applyPatch(lib, [
        '<<<<<<< SEARCH',
        'fn add(a: int, b: int) -> int {',
        '=======',
        'public fn add(a: int, b: int) -> int {',
        '>>>>>>> REPLACE',
      ].join('\n'));
      ok(patch.ok, patch.error);
      write('modlib.matrix', patch.text);
      write('usemod.matrix', 'import { add } from "modlib";\n\nfn main() {\n    println(string(add(2, 3)));\n    return 0;\n}\n');
      const { status, diagnostics } = check(dir, 'usemod.matrix', bin);
      eq(status, 0, `import still rejected: ${JSON.stringify(diagnostics)}`);
    });

    test('the compiler reports lexer/parser phases the repair loop keys on', () => {
      write('broken.matrix', 'fn broken( {\n');
      const { diagnostics } = check(dir, 'broken.matrix', bin);
      ok(diagnostics.some((d) => d.phase === 'parser'), 'expected a parser-phase diagnostic');
    });

    // The E1027 loop, end to end: the compiler names the line after the
    // mistake, the deterministic repair appends the semicolon, and the result
    // must pass the real compiler — not a simulation of it.
    await testAsync('a missing semicolon is repaired and the result compiles', async () => {
      write('semi.matrix', 'fn main() {\n    println("a")\n    let n = 2\n    println(string(n));\n    return 0;\n}\n');
      const first = check(dir, 'semi.matrix', bin);
      const errors = first.diagnostics.filter((d) => d.severity === 'error');
      ok(errors.some((d) => d.code === 'E1027'), `expected E1027, got ${JSON.stringify(errors.map((d) => d.code))}`);

      let text = fs.readFileSync(path.join(dir, 'semi.matrix'), 'utf8');
      for (let round = 0; round < 6; round += 1) {
        const state = check(dir, 'semi.matrix', bin);
        if (state.status === 0) break;
        const diagnostic = state.diagnostics.find((d) => d.severity === 'error' && d.code === 'E1027');
        if (!diagnostic) break;
        const fixed = semicolonFixes(text, diagnostic);
        ok(fixed.ok, `round ${round}: ${fixed.error}`);
        text = fixed.text;
        fs.writeFileSync(path.join(dir, 'semi.matrix'), text, 'utf8');
      }

      const final = check(dir, 'semi.matrix', bin);
      eq(final.status, 0, `the repaired file still fails: ${JSON.stringify(final.diagnostics)}`);
      includes(text, '    println("a");');
      includes(text, '    let n = 2;');
      includes(text, 'fn main()');
    });

    // E1302, end to end: a proposal that parses but returns the wrong type —
    // the exact "Parses, but the compiler still reports E1302" card — is
    // repaired mechanically and must pass the real compiler afterwards. The
    // composed shape must NOT be touched: what the value should have been is
    // not decidable from the line, so it stays for the model.
    await testAsync('a wrong return type is repaired and the result compiles', async () => {
      const broken = [
        'fn sample_271(a: int, b: int) -> int {',
        '    let t = a * 2 + b;',
        '    if t > 100 {',
        '        println("big " + string(t));',
        '    }',
        '    return string(t);',
        '}',
        '',
        'fn main() {',
        '    println(string(sample_271(2, 3)));',
        '    return 0;',
        '}',
        '',
      ].join('\n');
      write('rtype.matrix', broken);

      const first = check(dir, 'rtype.matrix', bin);
      const mismatch = first.diagnostics.find((d) => d.severity === 'error' && d.code === 'E1302');
      ok(mismatch, `expected E1302, got ${JSON.stringify(first.diagnostics.map((d) => d.code))}`);
      includes(mismatch.message, 'return type mismatch');

      let text = fs.readFileSync(path.join(dir, 'rtype.matrix'), 'utf8');
      const fixed = returnTypeFixes(text, mismatch);
      ok(fixed.ok, fixed.error);
      text = fixed.text;
      fs.writeFileSync(path.join(dir, 'rtype.matrix'), text, 'utf8');

      const final = check(dir, 'rtype.matrix', bin);
      eq(final.status, 0, `the repaired file still fails: ${JSON.stringify(final.diagnostics)}`);
      includes(text, '    return t;');
      includes(text, 'fn main()');
    });

    await testAsync('a composed return mismatch is left for the model, not guessed', async () => {
      const broken = 'fn f(a: int) -> int {\n    return "big " + string(a);\n}\n';
      write('concat.matrix', broken);
      const first = check(dir, 'concat.matrix', bin);
      const mismatch = first.diagnostics.find((d) => d.severity === 'error' && d.code === 'E1302');
      ok(mismatch, `expected E1302, got ${JSON.stringify(first.diagnostics.map((d) => d.code))}`);
      ok(!returnTypeFixes(broken, mismatch).ok, 'guessed a conversion for a composed value');
    });
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* Windows may hold a handle briefly; the temp dir is disposable */
    }
  }
}
