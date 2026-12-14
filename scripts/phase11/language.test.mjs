/**
 * Language-contract tests — the "module handling" fix.
 *
 * The assertions here are about what the model is TOLD, because that is what
 * was wrong: the primer omitted the import forms and the `public` export rule,
 * so every multi-file request produced code the compiler rejects.
 */
import { test, testAsync, ok, eq, includes, notIncludes } from './harness.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  LANGUAGE_CONTRACT,
  declarations,
  diagnosticTargets,
  exportDecl,
  exportedDecls,
  importsOf,
  languageContract,
  moduleShape,
  resolveModulePath,
} from '../../server/ai/language.js';
import { ecosystemPrimer, languagePrimer, moduleContext, projectContext, resetGroundingCache, workspaceSummary } from '../../server/ai/grounding.js';

export async function runLanguageTests() {
  console.log('\nlanguage contract');

  test('the contract states the public-export rule', () => {
    const text = languageContract();
    includes(text, 'public');
    includes(text, 'E1300');
    includes(text, 'is private');
  });

  test('the contract states both import forms', () => {
    const text = languageContract();
    includes(text, 'import { add, Box } from "lib";');
    includes(text, 'import "lib" as lib;');
  });

  test('the contract is stable between calls (KV prefix cache)', () => {
    eq(languageContract(), languageContract());
  });

  test('every contract line is a fact, not an instruction to the model', () => {
    for (const line of LANGUAGE_CONTRACT) {
      ok(!/^(always|never|you must)/i.test(line.trim()), `instruction leaked into the fact block: ${line}`);
    }
  });

  test('importsOf parses named, aliased and bare imports', () => {
    const src = [
      'import { add, Box } from "lib.matrix";',
      'import "util" as u;',
      'import "side";',
    ].join('\n');
    const imports = importsOf(src);
    eq(imports.length, 3);
    eq(imports[0].spec, 'lib.matrix');
    eq(imports[0].named.join(','), 'add,Box');
    eq(imports[1].alias, 'u');
  });

  test('importsOf merges the forms that name the same module', () => {
    const src = 'import { a } from "lib";\nimport { b } from "lib";\n';
    const imports = importsOf(src);
    eq(imports.length, 1);
    eq(imports[0].named.join(','), 'a,b');
  });

  test('exportedDecls returns only top-level public declarations', () => {
    const src = [
      'public fn add(a: int, b: int) -> int { return a + b; }',
      'fn privateHelper() {}',
      'public class Box { public fn new(v: int) {} }',
      'interface Shape { public fn area(self) -> int; }',
    ].join('\n');
    const names = exportedDecls(src).map((d) => d.name);
    eq(names.join(','), 'add,Box');
  });

  test('declarations includes interface and test, which the old regex dropped', () => {
    const src = 'interface Shape {}\ntest "adds" {}\nfn main() {}\n';
    const names = declarations(src).join(',');
    includes(names, 'interface Shape');
    includes(names, 'test adds');
  });

  test('moduleShape reports exports and imports together', () => {
    const src = 'import { x } from "other";\npublic fn run() {}\n';
    const shape = moduleShape(src);
    eq(shape.exports.join(','), 'fn run');
    eq(shape.imports.join(','), 'other');
  });

  test('resolveModulePath accepts all three specifier forms', () => {
    const known = new Set(['lib.matrix', 'main.matrix', 'sub/util.matrix']);
    eq(resolveModulePath('lib', 'main.matrix', known), 'lib.matrix');
    eq(resolveModulePath('lib.matrix', 'main.matrix', known), 'lib.matrix');
    eq(resolveModulePath('./lib.matrix', 'main.matrix', known), 'lib.matrix');
    eq(resolveModulePath('util', 'sub/a.matrix', known), 'sub/util.matrix');
  });

  // The two message shapes below are copied verbatim from `spid3r check --json`
  // (v1.7.1) for a private `fn` and a private `class`. Both are emitted for the
  // same error, depending on where the reference sits.
  test('diagnosticTargets reads the declaring file out of the fn message', () => {
    const targets = diagnosticTargets([
      {
        code: 'E1300',
        phase: 'semantic',
        message: "fn 'add' in module '_probe_lib.matrix' is private (add 'public' to export it)",
        file: '_probe_main.matrix',
      },
    ]);
    eq(targets.length, 1);
    eq(targets[0].symbol, 'add');
    eq(targets[0].file, '_probe_lib.matrix');
    eq(targets[0].kind, 'fn');
    eq(targets[0].code, 'E1300');
  });

  test('diagnosticTargets reads the second message shape and de-duplicates', () => {
    const targets = diagnosticTargets([
      {
        code: 'E1300',
        message: "class 'Box' in module '_probe_lib2.matrix' is private (add 'public' to export it)",
      },
      {
        code: 'E1300',
        message: 'Box is declared in _probe_lib2.matrix but not exported — mark it `public class`',
      },
    ]);
    eq(targets.length, 1, 'the same symbol in the same file is one target');
    eq(targets[0].symbol, 'Box');
    eq(targets[0].kind, 'class');
  });

  test('diagnosticTargets ignores diagnostics that are not about visibility', () => {
    eq(
      diagnosticTargets([{ code: 'E1027', message: "expected ';' after let, found Colon" }]).length,
      0
    );
    eq(diagnosticTargets([]).length, 0);
    eq(diagnosticTargets(null).length, 0);
  });

  test('exportDecl adds public to exactly one line and changes nothing else', () => {
    const src = 'fn add(a: int, b: int) -> int {\n    return a + b;\n}\n';
    const fixed = exportDecl(src, 'add');
    ok(fixed.ok, 'exportDecl refused a private top-level fn');
    eq(fixed.text, 'public fn add(a: int, b: int) -> int {\n    return a + b;\n}\n');
    eq(fixed.original, 'fn add(a: int, b: int) -> int {');
    eq(fixed.replacement, 'public fn add(a: int, b: int) -> int {');
    ok(fixed.start === 0 && fixed.end === fixed.original.length, 'span is not the declaration line');
    ok(
      exportedDecls(fixed.text).some((d) => d.name === 'add'),
      'the result still does not export add'
    );
  });

  test('exportDecl keeps indentation and handles a class', () => {
    const src = 'class Box {\n    public let v: int;\n}\n';
    const fixed = exportDecl(src, 'Box', 'class');
    eq(fixed.text.split('\n')[0], 'public class Box {');
    ok(exportedDecls(fixed.text).some((d) => d.name === 'Box'));
  });

  test('exportDecl refuses when there is nothing to do', () => {
    ok(!exportDecl('public fn add() {}', 'add').ok, 'already public');
    ok(!exportDecl('fn add() {}', 'missing').ok, 'not declared');
  });

  await testAsync('the primer actually contains the import rules', async () => {
    resetGroundingCache();
    const primer = await languagePrimer();
    includes(primer, 'import {');
    includes(primer, 'public');
    includes(primer, 'E1300');
    // Budget raised from 2,800 when the contract became compiler-verified
    // (scripts/phase14/language-contract.mjs). The old ceiling truncated the
    // primer mid-way through MODULES — dropping the import forms and the
    // `public` rule, which are the facts this primer exists for. The bound
    // still guards against prompt bloat; it is no longer tight enough to cut
    // the section that matters.
    ok(primer.length <= 4800, `primer grew past its budget: ${primer.length} chars`);
    // The truncation must never land inside the import rules again.
    includes(primer, 'import "lib" as lib');
  });

  await testAsync('project context shows exports and imports per file', async () => {
    resetGroundingCache();
    const text = await projectContext('workspace');
    includes(text, 'main.matrix');
    includes(text, 'fn main');
  });

  /**
   * Regression: the index is cached for ten seconds, so a file the user just
   * created was invisible to grounding and the model answered "that module
   * does not exist" — a confident wrong answer, which is the worst kind.
   */
  await testAsync('module context sees a file created after the index was cached', async () => {
    resetGroundingCache();
    const lib = path.join('workspace', '_t_fresh_lib.matrix');
    const main = path.join('workspace', '_t_fresh_main.matrix');

    // Build and cache an index that cannot contain the fixtures.
    await projectContext('workspace');

    fs.writeFileSync(lib, 'fn helper() -> int {\n    return 1;\n}\n', 'utf8');
    fs.writeFileSync(main, 'import { helper } from "_t_fresh_lib";\n\nfn main() {\n    return 0;\n}\n', 'utf8');
    try {
      const ctx = await moduleContext('workspace', '_t_fresh_main.matrix');
      includes(ctx, '_t_fresh_lib.matrix', 'the new module was still invisible to grounding');
      includes(ctx, 'no public declarations', 'the private helper was not reported as unimportable');
    } finally {
      fs.rmSync(lib, { force: true });
      fs.rmSync(main, { force: true });
    }
  });

  await testAsync('ecosystemPrimer adapts to AppStudio, Spid3rWeb, and remote full mode', async () => {
    resetGroundingCache();
    const full = await ecosystemPrimer('workspace', { includeAll: true });
    includes(full, 'APPSTUDIO v1.5.0');
    includes(full, 'SPID3RWEB v2.0');
    includes(full, 'SPID3R DATA TYPES, OOP & COMPILER PRECISION');

    const studioOnly = await ecosystemPrimer('workspace', {
      includeAll: false,
      code: 'import "studio/App" as appkit;\nimport "studio/Components" as ui;',
      instruction: 'build a screen',
      maxChars: 5000,
    });
    includes(studioOnly, 'APPSTUDIO v1.5.0');
    ok(!studioOnly.includes('SPID3RWEB v2.0'), 'Spid3rWeb should not bloat an AppStudio-only compact request');

    const webOnly = await ecosystemPrimer('workspace', {
      includeAll: false,
      code: 'import "framework/Web";\nlet app = web();',
      instruction: 'add validation',
      maxChars: 5000,
    });
    includes(webOnly, 'SPID3RWEB v2.0');
    ok(!webOnly.includes('APPSTUDIO v1.5.0'), 'AppStudio should not bloat a Spid3rWeb-only compact request');
  });

  await testAsync('workspaceSummary counts real non-hidden files and folders excluding node_modules', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spid3r-ws-summary-'));
    try {
      fs.writeFileSync(path.join(dir, 'a.matrix'), 'fn main() {}\n', 'utf8');
      fs.writeFileSync(path.join(dir, 'b.mt'), 'fn helper() {}\n', 'utf8');
      fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'sub', 'c.matrix'), 'fn sub() {}\n', 'utf8');
      fs.writeFileSync(path.join(dir, 'sub', 'readme.md'), '# hi\n', 'utf8');
      fs.mkdirSync(path.join(dir, '.hidden'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.hidden', 'x.matrix'), 'fn x() {}\n', 'utf8');
      fs.mkdirSync(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'node_modules', 'pkg', 'index.js'), 'export {};\n', 'utf8');

      resetGroundingCache();
      const summary = await workspaceSummary(dir);
      includes(summary, '4 files in 1 folder');
      includes(summary, 'By type: 2 .matrix, 1 .md, 1 .mt');
      notIncludes(summary, '.js');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}
