/**
 * Phase 11 suite — AI editing that lands.
 *
 * Run: node scripts/phase11/run.mjs
 *
 * Exits non-zero when anything fails, so it can gate a commit. The compile
 * tests need the Spid3r toolchain; without it they fail with an explicit
 * "spid3r not found" instead of passing silently.
 */
import { summary } from './harness.mjs';
import { runPatchTests } from './patch.test.mjs';
import { runPromptTests } from './prompts.test.mjs';
import { runRepairTests } from './repairs.test.mjs';
import { runHardwareTests } from './hardware.test.mjs';
import { runModelsTests } from './models.test.mjs';
import { runLanguageTests } from './language.test.mjs';
import { runCompileTests } from './compile.test.mjs';
import { runDiagnosticsTests } from './diagnostics.test.mjs';

const t0 = Date.now();
console.log('Spid3r Studio — Phase 11: AI editing');

runPatchTests();
runPromptTests();
runRepairTests();
runHardwareTests();
runDiagnosticsTests();
await runModelsTests();
await runLanguageTests();
await runCompileTests();

const okAll = summary('phase11');
console.log(`finished in ${Date.now() - t0} ms`);
process.exit(okAll ? 0 : 1);
