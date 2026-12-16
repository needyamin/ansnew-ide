/**
 * `spid3r check --json` output parsing (frontend Diagnostics feed).
 *
 * Spid3r 1.7+ emits ONE envelope object `{ ok, diagnostics: [...] }`; older
 * builds emitted JSON Lines, one diagnostic per line. The frontend parser
 * originally assumed JSONL only, so the envelope was dispatched as if it were
 * a diagnostic — it had no `message`, the diagnostics reducer threw on
 * `.replace`, and the whole IDE unmounted to a blank screen on save. These
 * tests pin both shapes and the "no diagnostic without a string message" rule.
 *
 * Run: node scripts/phase11/run.mjs
 */
import { test, eq, ok } from './harness.mjs';
import { parseCheckJsonl } from '../../src/lib/api.ts';

const diag = (over = {}) => ({
  severity: 'error',
  code: 'E1027',
  phase: 'parser',
  lint: null,
  message: "expected ';' after return, found '}'",
  file: 'app.mt',
  line: 3,
  col: 1,
  len: 1,
  end_line: 3,
  end_col: 2,
  help: null,
  notes: [],
  labels: [],
  fix: null,
  trace: [],
  ...over,
});

export function runDiagnosticsTests() {
  console.log('diagnostics: check --json parsing');

  test('current 1.7+ envelope {ok, diagnostics} yields the inner diagnostics', () => {
    const out = parseCheckJsonl(JSON.stringify({ ok: false, diagnostics: [diag()] }));
    eq(out.length, 1, 'one diagnostic');
    eq(out[0].code, 'E1027');
    eq(out[0].message, "expected ';' after return, found '}'");
    eq(out[0].line, 3);
    eq(out[0].severity, 'error');
  });

  test('a clean envelope yields no diagnostics', () => {
    eq(parseCheckJsonl(JSON.stringify({ ok: true, diagnostics: [] })).length, 0);
  });

  test('legacy JSON Lines still parse (one diagnostic per line)', () => {
    const text = `${JSON.stringify(diag())}\n${JSON.stringify(diag({ code: 'E1300', line: 9, message: 'missing public' }))}\n`;
    const out = parseCheckJsonl(text);
    eq(out.length, 2, 'two diagnostics');
    eq(out[1].code, 'E1300');
    eq(out[1].line, 9);
  });

  test('no entry without a string message can reach the reducer', () => {
    const out = parseCheckJsonl(
      [
        JSON.stringify({ ok: false, diagnostics: [diag(), { code: 'X', line: 1 }] }),
        JSON.stringify({ ok: true }),
        '{"partial": ',
        'not json at all',
      ].join('\n')
    );
    eq(out.length, 1, 'only the well-formed diagnostic survives');
    ok(out.every((d) => typeof d.message === 'string'), 'every diagnostic carries a string message');
  });

  test('missing optional fields are normalised to the Diagnostic shape', () => {
    const out = parseCheckJsonl(JSON.stringify({ ok: false, diagnostics: [{ message: 'boom', severity: 'weird' }] }));
    eq(out.length, 1);
    eq(out[0].severity, 'error', 'unknown severity falls back to error');
    eq(out[0].code, '');
    eq(out[0].line, 1);
    eq(out[0].col, 1);
    eq(out[0].len, 0);
    eq(out[0].help, null);
  });
}
