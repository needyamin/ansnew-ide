/**
 * Shared plumbing for the scripts/e2e suites.
 *
 * Same hard-won environment rules as scripts/run-verify.mjs and the phase
 * suites:
 *   - `page.waitForFunction` never resolves here; every wait is a poll driven
 *     from Node with `page.evaluate`.
 *   - Monaco renders runs of spaces as `&nbsp;`; editor text is normalised
 *     before it is asserted on.
 *   - The bridge is started once by scripts/e2e/run.mjs and owned by it; a
 *     suite only talks to it over HTTP/WS, except the lifecycle suite which
 *     asks the runner's control server to kill/restart it.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';

export const HOST = '127.0.0.1';
export const PORT = Number(process.env.PORT || 5178);
export const ROOT = process.cwd();
export const SHOTS = path.join(ROOT, 'shots');
export const CONTROL = process.env.E2E_CONTROL || '';

fs.mkdirSync(SHOTS, { recursive: true });

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- reporting

export const results = [];
let passed = 0;
let failed = 0;

export function check(name, ok, detail = '') {
  if (ok) {
    passed += 1;
    results.push(`  PASS  ${name}`);
  } else {
    failed += 1;
    results.push(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
  return Boolean(ok);
}

export function section(title) {
  console.log(`\n${title}`);
}

export function report() {
  console.log(`\n${results.join('\n')}`);
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exitCode = failed === 0 ? 0 : 1;
  return failed === 0;
}

// ------------------------------------------------------------------- polls

/**
 * Polls a predicate inside the page until truthy. `fn` is serialised, so it
 * must be self-contained; `arg` is the only data it can see.
 */
export async function poll(page, fn, ms = 30000, label = 'condition', arg = undefined) {
  const deadline = Date.now() + ms;
  let last;
  while (Date.now() < deadline) {
    last = await page.evaluate(fn, arg).catch(() => undefined);
    if (last) return true;
    await sleep(150);
  }
  throw new Error(`timed out waiting for ${label} (last: ${JSON.stringify(last)})`);
}

export async function pollNode(fn, ms = 10000, label = 'condition') {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${label}`);
}

// --------------------------------------------------------------- browser IO

export function baseUrl() {
  return `http://${HOST}:${PORT}/`;
}

/**
 * Opens the built UI. By default the persisted transcripts are wiped and the
 * page reloaded, so every suite starts from an empty pane rather than the
 * previous suite's messages.
 */
export async function openApp(page, { clear = true } = {}) {
  await page.goto(baseUrl(), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.aipane', { timeout: 30000 });
  if (clear) {
    await page.evaluate(() => {
      try {
        window.localStorage.removeItem('spid3r.chat.v1');
        window.localStorage.removeItem('spid3r.chat.v2');
      } catch {
        /* storage disabled */
      }
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.aipane', { timeout: 30000 });
  }
}

export async function phaseText(page) {
  return page.locator('.aipane__phase').first().innerText().catch(() => '');
}

export async function waitPhaseReady(page, ms = 180000) {
  const deadline = Date.now() + ms;
  let last = '';
  while (Date.now() < deadline) {
    last = await phaseText(page);
    if (/ready/.test(last)) return last;
    await sleep(250);
  }
  throw new Error(`the pane never reached ready (last: "${last}")`);
}

export async function sendChat(page, text) {
  const composer = page.locator('.aipane__input textarea');
  await composer.fill(text);
  await composer.press('Enter');
}

export async function waitIdle(page, ms = 240000) {
  await poll(
    page,
    () => !document.querySelector('.aipane__send--stop'),
    ms,
    'the reply to finish'
  );
}

/** Last assistant message text, or '' when there is none. */
export async function lastAssistantText(page) {
  return page.evaluate(() => {
    const nodes = [...document.querySelectorAll('.aipane__msg--assistant .aipane__msg-text')];
    return (nodes[nodes.length - 1]?.textContent ?? '').replace(/\u00a0/g, ' ').trim();
  });
}

export async function assistantCount(page) {
  return page.locator('.aipane__msg--assistant').count();
}

export async function userCount(page) {
  return page.locator('.aipane__msg--user').count();
}

/** Waits until the last assistant turn has settled with real text. */
export async function waitReply(page, ms = 120000) {
  await poll(
    page,
    () => {
      const nodes = [...document.querySelectorAll('.aipane__msg--assistant .aipane__msg-text')];
      const last = nodes[nodes.length - 1];
      const text = (last?.textContent ?? '').trim();
      return text.length > 0 && text !== '…' && !document.querySelector('.aipane__send--stop');
    },
    ms,
    'a settled assistant reply'
  );
  return lastAssistantText(page);
}

// ------------------------------------------------------------- editor buffer

/**
 * Visible Monaco text. Runs of spaces arrive as `&nbsp;` (U+00A0) and must be
 * normalised before any assertion — a rule this repo learned the hard way.
 */
export async function bufferText(page) {
  return page.evaluate(() => (document.querySelector('.view-lines')?.textContent ?? '').replace(/\u00a0/g, ' '));
}

/** Waits for the buffer to contain (`needle`) or lose (`!needle`) text. */
export async function bufferHas(page, needle, ms = 30000) {
  const want = !needle.startsWith('!');
  const text = needle.replace(/^!/, '');
  await poll(
    page,
    ({ text: t, want: w }) =>
      (document.querySelector('.view-lines')?.textContent ?? '').replace(/\u00a0/g, ' ').includes(t) === w,
    ms,
    `the buffer to ${want ? 'gain' : 'lose'} "${text}"`,
    { text, want }
  );
}

/** One question, waited out end to end. */
export async function sendAndWait(page, text, ms = 180000) {
  await sendChat(page, text);
  await waitIdle(page, ms);
  return waitReply(page, ms);
}

// ----------------------------------------------------------- model/provider
/**
 * Registers an OpenAI-compatible endpoint through the bridge's own API, the
 * same frame the providers dialog sends.
 */
export function wsRequest(message, want, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${HOST}:${PORT}/ai`);
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      reject(new Error(`WS request ${message.type} timed out`));
    }, timeoutMs);
    ws.on('open', () => ws.send(JSON.stringify(message)));
    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (want(msg, message)) {
        clearTimeout(timer);
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        resolve(msg);
      }
    });
    ws.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

export async function saveProvider({ label, baseUrl: url, model, apiKey, id = `e2e-${Date.now()}` }) {
  const msg = await wsRequest(
    { type: 'providerSave', id, label, baseUrl: url, apiKey, model },
    (m, sent) => (m.type === 'done' || m.type === 'error') && m.id === sent.id
  );
  if (msg.type === 'error') throw new Error(msg.message);
  return msg.provider;
}

/** Refreshes the pane's model list after a provider was added. */
export async function refreshModels(page) {
  await page.evaluate(() => window.dispatchEvent(new Event('spid3r:ai-models-changed')));
}

/** Chooses a chat model by a substring of its option text. */
export async function selectChatModel(page, needle, { waitReady = true } = {}) {
  await page.waitForSelector('.aipane__model-select', { timeout: 30000 });
  const deadline = Date.now() + 30000;
  let value = null;
  while (Date.now() < deadline) {
    value = await page.$$eval(
      '.aipane__model-select option',
      (opts, text) => {
        const hit = opts.find((o) => (o.textContent ?? '').includes(text) && !o.disabled);
        return hit ? hit.value : null;
      },
      needle
    );
    if (value) break;
    await sleep(200);
  }
  if (!value) throw new Error(`no selectable chat model matched "${needle}"`);
  await page.selectOption('.aipane__model-select', value);
  if (waitReady) await waitPhaseReady(page);
  return value;
}

// -------------------------------------------------------------- bridge REST

export async function bridgeInfo() {
  const res = await fetch(`http://${HOST}:${PORT}/api/info`);
  if (!res.ok) throw new Error(`/api/info answered ${res.status}`);
  return res.json();
}

export async function aiStatus() {
  const res = await fetch(`http://${HOST}:${PORT}/api/ai/status`);
  if (!res.ok) throw new Error(`/api/ai/status answered ${res.status}`);
  return res.json();
}

export async function activeRequests() {
  const body = await aiStatus();
  return Number(body?.status?.activeRequests ?? 0);
}

export async function readWorkspaceFile(file) {
  const res = await fetch(`http://${HOST}:${PORT}/api/fs/read?path=${encodeURIComponent(file)}`);
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.ok) throw new Error(body.error || `read answered ${res.status}`);
  return body.content;
}

export async function writeWorkspaceFile(file, content) {
  const res = await fetch(`http://${HOST}:${PORT}/api/fs/write`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: file, content }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.ok) throw new Error(body.error || `write answered ${res.status}`);
}

export async function deleteWorkspaceFile(file) {
  const res = await fetch(`http://${HOST}:${PORT}/api/fs/delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: file }),
  });
  return res.ok;
}

/** Asks the runner's control server to kill/restart the bridge. */
export async function control(pathname, body = undefined) {
  if (!CONTROL) throw new Error('this suite needs E2E_CONTROL; run it through scripts/e2e/run.mjs');
  const res = await fetch(`${CONTROL}${pathname}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `control ${pathname} answered ${res.status}`);
  return json;
}

// ------------------------------------------------------------- fake endpoint

/**
 * A deterministic OpenAI-compatible endpoint.
 *
 * `plan({ user, index, body })` decides what to stream for each request:
 *   { reply, delay, chunkSize, genTokens }   normal completion
 *   { hold: true, chunk, delay }             streams forever until aborted
 *
 * Non-streaming requests (the provider probe) always answer `p`, exactly like
 * the phase 12/13 fakes.
 */
export async function makeFake(opts = {}) {
  const model = opts.model ?? 'qa-e2e-model';
  const state = { requests: 0, streams: 0, active: 0, bodies: [], aborted: 0 };
  /** Live sockets, so `close()` cannot wait on a stream the suite left held. */
  const sockets = new Set();

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.method === 'GET' && /\/models$/.test(req.url ?? '')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: model, object: 'model' }] }));
        return;
      }
      if (!/\/chat\/completions$/.test(req.url ?? '')) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'not found' } }));
        return;
      }
      let parsed = {};
      try {
        parsed = JSON.parse(body || '{}');
      } catch {
        /* tolerate */
      }
      state.requests += 1;
      state.bodies.push(parsed);

      if (!parsed.stream) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'e2e-probe',
            object: 'chat.completion',
            model: parsed.model ?? model,
            choices: [{ index: 0, message: { role: 'assistant', content: 'p' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          })
        );
        return;
      }

      const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
      const user = String([...messages].reverse().find((m) => m?.role === 'user')?.content ?? '');
      state.streams += 1;
      const plan = opts.plan
        ? opts.plan({ user, index: state.streams, body: parsed })
        : { reply: opts.reply ?? 'ok' };

      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      state.active += 1;
      let closed = false;
      res.on('close', () => {
        if (closed) return;
        closed = true;
        state.active -= 1;
        if (plan.hold) state.aborted += 1;
      });

      const delay = plan.delay ?? 25;
      const chunk = plan.chunk ?? 'chunk ';
      if (plan.hold) {
        const loop = () => {
          if (closed) return;
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: chunk } }] })}\n\n`);
          setTimeout(loop, delay);
        };
        setTimeout(loop, 10);
        return;
      }

      const reply = String(plan.reply ?? '');
      const size = plan.chunkSize ?? 24;
      const parts = reply.match(new RegExp(`[\\s\\S]{1,${size}}`, 'g')) ?? [reply];
      let i = 0;
      const tick = () => {
        if (closed) return;
        if (i < parts.length) {
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: parts[i] } }] })}\n\n`);
          i += 1;
          setTimeout(tick, delay);
        } else {
          res.write(
            `data: ${JSON.stringify({
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
              usage: {
                prompt_tokens: 10,
                completion_tokens: plan.genTokens ?? 12,
                total_tokens: 10 + (plan.genTokens ?? 12),
              },
            })}\n\n`
          );
          res.write('data: [DONE]\n\n');
          res.end();
        }
      };
      setTimeout(tick, 10);
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, HOST, resolve);
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  const url = `http://${HOST}:${server.address().port}`;
  return {
    url,
    baseUrl: `${url}/v1`,
    state,
    close: () =>
      new Promise((resolve) => {
        // `server.close()` only stops accepting; it then waits for every open
        // connection to end. A `hold` plan streams until aborted, and a suite
        // that stops reading leaves that socket open — the old close() hung
        // there forever, so the suite printed every section and no results.
        for (const socket of sockets) socket.destroy();
        sockets.clear();
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

// ------------------------------------------------------------- frame recorder

/**
 * Records every non-token /ai frame and counts token frames, so a suite can
 * assert on the `done` payload (genTokens) without reaching into the bridge.
 * Installed before the page navigates.
 */
export async function installFrameRecorder(page) {
  await page.addInitScript(() => {
    const Native = window.WebSocket;
    window.__aiFrames = [];
    /** Outgoing /ai frames, so a suite can assert which request actually left the page. */
    window.__aiSent = [];
    window.__aiTokens = 0;
    const tap = (data) => {
      try {
        const msg = JSON.parse(String(data));
        if (!msg || !msg.type) return;
        if (msg.type === 'token') window.__aiTokens += 1;
        else window.__aiFrames.push(msg);
      } catch {
        /* not JSON */
      }
    };
    function Wrapped(url, protocols) {
      const ws = protocols === undefined ? new Native(url) : new Native(url, protocols);
      if (!String(url).includes('/ai')) return ws;
      const nativeSend = ws.send.bind(ws);
      ws.send = (data) => {
        try {
          const msg = JSON.parse(String(data));
          if (msg && msg.type) window.__aiSent.push({ type: msg.type, id: msg.id, modelId: msg.modelId, task: msg.task, chars: typeof msg.message === 'string' ? msg.message.length : undefined });
        } catch {
          /* not JSON */
        }
        return nativeSend(data);
      };
      const add = ws.addEventListener.bind(ws);
      ws.addEventListener = (type, fn, options) => {
        if (type === 'message' && typeof fn === 'function') {
          const wrapped = (ev) => {
            tap(ev.data);
            return fn(ev);
          };
          return add(type, wrapped, options);
        }
        return add(type, fn, options);
      };
      let current = null;
      Object.defineProperty(ws, 'onmessage', {
        configurable: true,
        get() {
          return current;
        },
        set(fn) {
          current = fn;
          add('message', (ev) => {
            tap(ev.data);
            if (typeof fn === 'function') fn.call(ws, ev);
          });
        },
      });
      return ws;
    }
    Wrapped.prototype = Native.prototype;
    for (const key of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) Wrapped[key] = Native[key];
    window.WebSocket = Wrapped;
  });
}

export async function readFrames(page) {
  return page.evaluate(() => ({ frames: window.__aiFrames ?? [], tokens: window.__aiTokens ?? 0 }));
}

export async function resetFrames(page) {
  await page.evaluate(() => {
    window.__aiFrames = [];
    window.__aiTokens = 0;
  });
}

// ------------------------------------------------------------------ browser

export async function launch() {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  return { browser, page, pageErrors };
}

export async function screenshot(page, name) {
  await page.screenshot({ path: path.join(SHOTS, `e2e-${name}.png`) }).catch(() => {});
}
