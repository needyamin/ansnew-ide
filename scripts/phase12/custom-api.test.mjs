/**
 * Custom (BYO) API endpoints — Phase 12.
 *
 * Proves the third backend family end to end without a network dependency:
 * a loopback server that impersonates an OpenAI-compatible endpoint, and the
 * real `AiRuntime` talking to it. Every case here maps to a way this feature
 * can silently break:
 *
 *   - the URL a user pastes is `/v1/chat/completions`, not a base (friction #1)
 *   - a proxy ignores `stream: true` and returns one JSON body (blank answer)
 *   - a wrong key must say "check the API key", not "HTTP 401"
 *   - a remote chat must not be evicted by the local-engine lifecycle
 *   - a code task with no local weights must explain itself
 *   - the key must never appear in a status frame the renderer can log
 *
 * Run: node scripts/phase12/custom-api.test.mjs
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spid3r-providers-'));
const configPath = path.join(tmpDir, 'config.json');
const manifestPath = path.join(tmpDir, 'models.json');

// Must be set before anything under server/ai is imported: config.js and
// models.js read their paths once, at module load.
process.env.SPID3R_AI_CONFIG = configPath;
process.env.SPID3R_AI_MANIFEST = manifestPath;
fs.writeFileSync(configPath, '{}');
fs.writeFileSync(
  manifestPath,
  JSON.stringify({
    models: [
      {
        id: 'absent-code-model',
        task: 'code',
        tasks: ['code'],
        license: 'test',
        file: 'absent.gguf',
        bytes: 1,
        sha256: '00',
        contextTokens: 2048,
      },
    ],
  })
);

const { normalizeBaseUrl, saveProvider, listProviders, publicProviders, maskKey, probeProvider } = await import(
  '../../server/ai/providers.js'
);
const { AiRuntime } = await import('../../server/ai/runtime.js');
const { getConfig, setConfigOverride, resetConfigCache } = await import('../../server/ai/config.js');

let pass = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) {
    pass += 1;
    console.log(`  ok   ${name}`);
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

// --------------------------------------------------------------- fake server

/**
 * One server, three behaviours selected by path, so each test owns its
 * scenario without racing a shared mode flag:
 *   /stream/v1/…      SSE chat completions
 *   /buffered/v1/…    one JSON body, ignoring `stream: true`
 *   /unauthorized/v1/ always 401
 */
const requests = [];
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let parsed = {};
    try {
      parsed = JSON.parse(body || '{}');
    } catch {
      /* the auth tests never send a body worth parsing */
    }
    requests.push({ url: req.url, auth: req.headers.authorization ?? null, body: parsed });

    if (req.url.startsWith('/unauthorized/')) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Invalid or missing API key.', type: 'authentication_error' } }));
      return;
    }

    if (req.url.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'test-model' }] }));
      return;
    }

    if (req.url.startsWith('/buffered/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-buffered',
          object: 'chat.completion',
          model: parsed.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'Buffered answer.' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 },
        })
      );
      return;
    }

    if (parsed.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      const chunks = [
        { choices: [{ index: 0, delta: { content: 'Hello' } }] },
        { choices: [{ index: 0, delta: { content: ' from' } }] },
        { choices: [{ index: 0, delta: { content: ' the endpoint' } }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      ];
      for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'chatcmpl-probe',
        choices: [{ index: 0, message: { role: 'assistant', content: 'p' }, finish_reason: 'length' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      })
    );
  });
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;
const KEY = 'sk-test-key-0123456789';

// ------------------------------------------------------------------- url shape

console.log('\nurl normalization');
check('bare origin gains /v1', normalizeBaseUrl('https://api.example.com') === 'https://api.example.com/v1');
check('full endpoint is stripped', normalizeBaseUrl('https://api.example.com/v1/chat/completions') === 'https://api.example.com/v1');
check('trailing slash is dropped', normalizeBaseUrl('https://api.example.com/v1/') === 'https://api.example.com/v1');
check(
  'gateway prefix is preserved',
  normalizeBaseUrl('https://api.example.com/openai/v1/chat/completions') === 'https://api.example.com/openai/v1'
);
check('query string survives', normalizeBaseUrl('https://api.example.com/v1?api-version=2024-01') === 'https://api.example.com/v1?api-version=2024-01');
check('file:// is refused', (() => {
  try {
    normalizeBaseUrl('file:///etc/passwd');
    return false;
  } catch {
    return true;
  }
})());

// ---------------------------------------------------------------- store rules

console.log('\nprovider store');
const saved = saveProvider({ label: 'Local Test API', baseUrl: `${base}/stream/v1/chat/completions`, apiKey: KEY, model: 'test-model' });
check('id is namespaced', saved.id === 'custom:local-test-api', saved.id);
check('key is masked in the public shape', saved.keyHint === maskKey(KEY) && !JSON.stringify(saved).includes(KEY));
check(
  'the mask reveals no prefix',
  !saved.keyHint.includes(KEY.slice(0, 4)) && saved.keyHint.endsWith(KEY.slice(-3)),
  saved.keyHint
);
check('key is present in storage', listProviders()[0].apiKey === KEY);
check('public list carries no key', !JSON.stringify(publicProviders()).includes(KEY));
const second = saveProvider({ label: 'Local Test API', baseUrl: `${base}/buffered/v1`, model: 'test-model' });
check('duplicate labels get distinct ids', second.id === 'custom:local-test-api-2', second.id);
check('missing model is refused', (() => {
  try {
    saveProvider({ label: 'x', baseUrl: `${base}/stream/v1`, model: '  ' });
    return false;
  } catch (err) {
    return /model id is required/.test(err.message);
  }
})());

// ---------------------------------------------------------------------- probe

console.log('\nprobe');
const streamProvider = listProviders().find((p) => p.baseUrl.includes('/stream/'));
const probeOk = await probeProvider(streamProvider, { timeoutMs: 5000 });
check('reachable endpoint reports ok', probeOk.ok === true, probeOk.error);
check('advertised model is matched', probeOk.modelFound === true, String(probeOk.modelFound));

const unauthorized = saveProvider({ label: 'Unauthorized', baseUrl: `${base}/unauthorized/v1`, apiKey: 'wrong', model: 'test-model' });
const probeBad = await probeProvider(listProviders().find((p) => p.id === unauthorized.id), { timeoutMs: 5000 });
check('401 becomes an auth message', probeBad.ok === false && /check the API key/.test(probeBad.error), probeBad.error);

// -------------------------------------------------------------------- runtime

console.log('\nruntime: remote chat');
const logs = [];
const runtime = new AiRuntime({ onLog: (l) => logs.push(l) });
setConfigOverride({ chatModelId: streamProvider.id });

const status = await runtime.ensureStarted('chat');
check('phase is ready', status.phase === 'ready', status.phase);
check('backend is remote', status.backend === 'remote', status.backend);
check('endpoint host is reported', status.endpoint?.host === `127.0.0.1:${port}`, JSON.stringify(status.endpoint));
check('no key in the status frame', !JSON.stringify(status).includes(KEY));
check('no loopback engine port is claimed', status.port === null, String(status.port));

const streamed = await runtime.generate({
  requestId: 't1',
  messages: [{ role: 'user', content: 'hi' }],
  maxTokens: 32,
  temperature: 0,
});
check('streamed reply is complete', streamed.text === 'Hello from the endpoint', JSON.stringify(streamed.text));
check('finish reason is stop', streamed.finishReason === 'stop', String(streamed.finishReason));

const lastStreamReq = [...requests].reverse().find((r) => r.body.stream === true);
check('model id is sent', lastStreamReq?.body.model === 'test-model', JSON.stringify(lastStreamReq?.body.model));
check('llama-only fields are absent', lastStreamReq && !('cache_prompt' in lastStreamReq.body) && !('stream_options' in lastStreamReq.body));
check('bearer token is sent', lastStreamReq?.auth === `Bearer ${KEY}`);

// A proxy that ignores stream:true must still produce a full answer.
const bufferedProvider = listProviders().find((p) => p.id === second.id);
setConfigOverride({ chatModelId: bufferedProvider.id });
await runtime.ensureStarted('chat');
const buffered = await runtime.generate({
  requestId: 't2',
  messages: [{ role: 'user', content: 'hi' }],
  maxTokens: 32,
  temperature: 0,
});
check('non-streaming endpoint still answers', buffered.text === 'Buffered answer.', JSON.stringify(buffered.text));

// A dead endpoint must fail the switch, not the first question.
setConfigOverride({ chatModelId: unauthorized.id });
let switchError = null;
try {
  await runtime.ensureStarted('chat');
} catch (err) {
  switchError = err;
}
check('bad key fails the switch', /check the API key/.test(switchError?.message ?? ''), switchError?.message);
check('failed switch leaves an error phase', runtime.status().phase === 'error', runtime.status().phase);

// ------------------------------------------------------- local-only surfaces

console.log('\nlocal-only surfaces');
setConfigOverride({ chatModelId: streamProvider.id });
await runtime.ensureStarted('chat');
let codeError = null;
try {
  await runtime.ensureStarted('code');
} catch (err) {
  codeError = err;
}
check('code task refuses without weights', Boolean(codeError), 'expected a throw');
check(
  'the refusal explains the custom endpoint',
  /custom API, which serves chat only/.test(codeError?.message ?? ''),
  codeError?.message
);

// Inline completion fires on every keystroke; on a machine that keeps no local
// weights it must fail as a *cancellation*, not an error, or the status chip
// flips to "error" while the user types.
let completionError = null;
try {
  await runtime.ensureStarted('completion');
} catch (err) {
  completionError = err;
}
check('inline completion fails as a silent cancellation', completionError?.name === 'AbortError', completionError?.name);

// The remote engine must survive a failed local start — this is the P0 where a
// local spawn used to clobber `baseUrl` and the endpoint looked broken.
const recovered = await runtime.ensureStarted('chat');
check(
  'chat recovers after a failed code task',
  recovered.phase === 'ready' && recovered.backend === 'remote',
  JSON.stringify({ phase: recovered.phase, backend: recovered.backend })
);

// When a provider enables `supportsCode: true` and no local weights exist,
// both `code` and `completion` tasks route cleanly to the remote provider so
// 3rd-party APIs can serve inline code suggestions + code actions.
const codeEnabledProvider = saveProvider({
  label: 'Code-Enabled API',
  baseUrl: streamProvider.baseUrl,
  apiKey: KEY,
  model: 'test-model',
  contextTokens: 32768,
  supportsCode: true,
});
setConfigOverride({ chatModelId: codeEnabledProvider.id });
const codeReady = await runtime.ensureStarted('code');
check('code-enabled custom provider starts for code task', codeReady.backend === 'remote' && codeReady.phase === 'ready');
const compReady = await runtime.ensureStarted('completion');
check('code-enabled custom provider falls back cleanly for inline completion', compReady.backend === 'remote' && compReady.phase === 'ready');

const fimDone = await runtime.generate({
  requestId: 't-fim',
  messages: [{ role: 'user', content: 'complete code' }],
  maxTokens: 32,
  temperature: 0,
});
check('code-enabled custom provider generates remote completion via chat messages', fimDone.text === 'Hello from the endpoint', fimDone.text);

// ------------------------------------------------------------- ground truth

console.log('\nleaks');
const allLogs = logs.join('\n');
check('log lines never carry the key', !allLogs.includes(KEY), allLogs.split('\n').find((l) => l.includes(KEY)) ?? '');
check('config file holds the key in plain text (documented)', fs.readFileSync(configPath, 'utf8').includes(KEY));

runtime.shutdown();
server.close();
fs.rmSync(tmpDir, { recursive: true, force: true });
resetConfigCache();
void getConfig;

console.log(`\n${pass} passed, ${failures.length} failed`);
if (failures.length) {
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
