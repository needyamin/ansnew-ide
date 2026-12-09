/**
 * Reconnect verification — the live bug this session found: a user's chat hung
 * forever ("…" + Stop) because the page's /ai WebSocket had dropped and the
 * client never reconnected, so requests queued silently while the bridge
 * reported zero active requests.
 *
 * Reproduced here: load the app, send a chat (works), kill the bridge under
 * the open page, start a NEW bridge on the same port, send another chat.
 * With the fix the client reconnects on demand and the second message is
 * answered. Without it, the request queues forever (the old behaviour would
 * time this test out at 180 s).
 */
import { spawn, execFileSync } from 'node:child_process';
import { chromium } from 'playwright';

const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT || 5178);
const results = [];
const record = (name, ok, detail) => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errs = [];
page.on('pageerror', (e) => errs.push(e.message));
await page.goto(`http://${HOST}:${PORT}/`, { waitUntil: 'networkidle' });
await page.waitForTimeout(2200);
// The AI pane only renders when its panel tab is active.
await page.locator('.panel__tab', { hasText: 'AI CHAT' }).first().click();
await page.waitForTimeout(400);

async function sendChatAndGetReply(text) {
  await page.locator('.aipane__input textarea').fill(text);
  await page.keyboard.press('Enter');
  await page.waitForFunction(
    () => {
      const msgs = [...document.querySelectorAll('.aipane__msg--assistant .aipane__msg-text')];
      const last = msgs[msgs.length - 1];
      // "…" is the streaming placeholder — the exact stuck state the live bug
      // showed. Only real text counts as an answer.
      const text = (last?.textContent ?? '').trim();
      return text.length > 0 && text !== '…';
    },
    null,
    { timeout: 180000 }
  );
  return page.evaluate(() => {
    const msgs = [...document.querySelectorAll('.aipane__msg--assistant .aipane__msg-text')];
    return (msgs[msgs.length - 1]?.textContent ?? '').slice(0, 60);
  });
}

// ---- 1. first chat: model loads, message answered
let firstOk = false;
let firstReply = '';
try {
  firstReply = await sendChatAndGetReply('Reply with the single word: ok');
  firstOk = firstReply.length > 0;
  record('first chat answered', firstOk, JSON.stringify(firstReply));
} catch (err) {
  record('first chat answered', false, err.message.slice(0, 120));
}

// ---- 2. kill the bridge under the open page (the live bug's trigger)
let killed = false;
try {
  const netstat = execFileSync('cmd.exe', ['/c', `netstat -ano | findstr :${PORT} | findstr LISTENING`], {
    encoding: 'utf8',
    windowsHide: true,
  });
  const pid = /(\d+)\s*$/.exec(netstat.trim().split('\n')[0])?.[1];
  if (!pid) throw new Error('bridge pid not found');
  execFileSync('taskkill', ['/PID', pid, '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  killed = true;
  await sleep(1500);
  record('bridge killed under the open page', true, `pid=${pid}`);
} catch (err) {
  record('bridge killed under the open page', false, err.message);
}

// ---- 3. a NEW bridge takes the same port (like relaunching start.bat)
let newBridge = null;
let bridgeBack = false;
if (killed) {
  try {
    newBridge = spawn(process.execPath, ['server/bridge.js'], {
      cwd: process.cwd(),
      stdio: ['ignore', 'ignore', 'ignore'],
      env: { ...process.env, PORT: String(PORT), SPID3R_NO_BROWSER: '1' },
    });
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://${HOST}:${PORT}/api/info`);
        if (res.ok) {
          bridgeBack = true;
          break;
        }
      } catch {
        /* not up yet */
      }
      await sleep(250);
    }
    record('a fresh bridge takes the same port', bridgeBack, `http://${HOST}:${PORT}`);
  } catch (err) {
    record('a fresh bridge takes the same port', false, err.message);
  }
}

// ---- 4. the decisive check: the SAME page, no reload, must answer again.
// With the fix, send() reconnects on demand. Without it this queues forever
// and the waitForFunction times out — exactly the user-visible bug.
if (bridgeBack) {
  try {
    // Diagnostics first: what does the page actually show after the drop?
    const probe = await page.evaluate(() => ({
      aipane: document.querySelectorAll('.aipane').length,
      textarea: document.querySelectorAll('.aipane__input textarea').length,
      panel: document.querySelectorAll('.panel').length,
      bootOverlay: document.body.innerText.includes('Starting Spid3r Studio'),
      head: document.body.innerText.slice(0, 200).replace(/\n+/g, ' | '),
    }));
    console.log('page state after bridge restart:', JSON.stringify(probe));
    const reply = await sendChatAndGetReply('Reply with the single word: back');
    const reconnected = reply.length > 0;
    record(
      'same page reconnects and answers after the socket dropped',
      reconnected,
      reconnected ? JSON.stringify(reply) : 'no reply — still queued (the old bug)'
    );
  } catch (err) {
    record('same page reconnects and answers after the socket dropped', false, err.message.slice(0, 140));
  }
}

// ---- cleanup: disable AI so the model unloads, then stop the bridge we spawned
try {
  await page.locator('.aipane__header button', { hasText: 'Disable AI' }).first().click();
  await sleep(1500);
} catch {
  /* pane may not be open */
}
newBridge?.kill();
console.log('ERRORS:', errs.slice(0, 4).join(' ;; ') || 'none');

const failed = results.filter((r) => !r.ok).length;
console.log(`=== ${results.length - failed}/${results.length} passed ===`);
await browser.close();
process.exit(failed ? 1 : 0);
