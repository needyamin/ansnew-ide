/**
 * Self-heal verification for the AI status probe (the "make it never fail"
 * request): with the IDE page open, kill the bridge, watch the pane enter
 * reconnecting probes, start a fresh bridge, and require the chip to flip
 * back to ready WITHOUT any reload or Retry click.
 */
import { chromium } from 'playwright';
import { execSync, spawn } from 'node:child_process';

const ROOT = process.cwd();
const bridgePid = () => {
  const out = execSync('netstat -ano | findstr ":5178" | findstr "LISTENING"', { encoding: 'utf8' });
  return Number(out.trim().split(/\s+/).pop());
};

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
await page.goto('http://127.0.0.1:5178/', { waitUntil: 'networkidle' });
// The verify driver disables the warm start, so the engine is stopped until
// something asks for it — press the pane's own Start button and wait for the
// resident chat model to show in the chip.
const startBtn = page.locator('.aipane__header button', { hasText: 'Start AI' });
if ((await startBtn.count()) > 0) await startBtn.click();
await page.waitForFunction(() => document.querySelector('.statusbar')?.textContent?.includes('AI: gemma'), null, { timeout: 40000 });
console.log('1. chip ready (AI: gemma)');

// Simulate the user closing start.bat's console window.
const pid = bridgePid();
execSync(`taskkill /F /PID ${pid} /T`, { stdio: 'ignore' });
console.log('2. bridge killed (pid', pid + ')');

await page.waitForFunction(
  () => {
    const sb = document.querySelector('.statusbar')?.textContent ?? '';
    const pane = document.querySelector('.aipane__header')?.textContent ?? '';
    return sb.includes('AI: error') || pane.includes('reconnecting');
  },
  null,
  { timeout: 30000 }
);
console.log('3. offline state surfaced honestly (chip AI: error / pane reconnecting)');

// The user runs start.bat again — a fresh bridge takes the same port and
// (without the driver's NO_WARM override) warm-starts the chat engine the
// moment the page's socket reconnects.
const child = spawn(process.execPath, ['server/bridge.js'], {
  cwd: ROOT,
  detached: true,
  stdio: 'ignore',
  env: { ...process.env, SPID3R_NO_BROWSER: '1', SPID3R_NO_WARM: '0' },
});
child.unref();
console.log('4. fresh bridge spawned (pid', child.pid + ')');

try {
  await page.waitForFunction(
    () => document.querySelector('.statusbar')?.textContent?.includes('AI: gemma'),
    null,
    { timeout: 40000 }
  );
  console.log('5. SELF-HEALED: chip back to AI: gemma with no reload and no Retry click');
  await page.screenshot({ path: 'shots/ui-selfheal.png' });
} finally {
  await browser.close();
  // The detached replacement bridge must never outlive this suite — it would
  // squat port 5178 and the next suite (or the user's start.bat) would adopt
  // a zombie. It has served its purpose the moment the assertion ran.
  try {
    process.kill(child.pid);
  } catch {
    /* already gone */
  }
}
console.log('PASS');
process.exit(0);
