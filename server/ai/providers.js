/**
 * Custom AI providers — user-supplied OpenAI-compatible endpoints.
 *
 * The IDE ships with one local engine (llama-server running the bundled
 * Qwen2.5-Coder weights) and no way to point the assistant anywhere else. This
 * module is that way: a short list of endpoints the user brings, stored in the
 * same gitignored override file as the rest of the machine-specific config, and
 * served by the runtime as a second backend family (`remote`).
 *
 * Rules that matter here:
 * - A key is a secret. It goes to disk, is never returned to the renderer in
 *   clear, never logged, and never embedded in an error message.
 * - A URL is user input. Only http/https is accepted — anything else is a
 *   configuration error, not a feature.
 * - The endpoint speaks the OpenAI chat shape. Nothing else is promised, so
 *   nothing else is assumed.
 *
 * Storage shape (inside server/ai/config.local.json):
 *   customProviders: [
 *     { id, label, baseUrl, apiKey, model, contextTokens, addedAt }
 *   ]
 */
import { getConfig, setConfigOverride } from './config.js';

/** A handful is plenty; the picker must stay scannable. */
const MAX_PROVIDERS = 8;

/** Chat-only by design: FIM/inline completion stays on the local code model. */
const DEFAULT_CONTEXT_TOKENS = 8192;

const bad = (message) => Object.assign(new Error(message), { name: 'ConfigError' });

/** Hostname for messages — a full URL with a key in a query string must not leak. */
export function hostOf(baseUrl) {
  try {
    return new URL(baseUrl).host;
  } catch {
    return String(baseUrl);
  }
}

/**
 * Turns whatever the user pasted into a base the runtime can append
 * `/chat/completions` to.
 *
 * Accepted, all equivalent:
 *   https://host                     → https://host/v1
 *   https://host/v1                  → https://host/v1
 *   https://host/v1/                 → https://host/v1
 *   https://host/v1/chat/completions → https://host/v1
 *   https://host/openai/v1           → https://host/openai/v1   (gateway prefixes kept)
 *
 * The `/v1` append only happens when the path is empty: a gateway mounted at
 * `/openai/v1` or `/api/v3` knows its own layout better than we do.
 */
export function normalizeBaseUrl(raw) {
  const text = String(raw ?? '').trim();
  if (!text) throw bad('base URL is required — e.g. https://api.example.com/v1');
  if (!/^https?:\/\//i.test(text)) {
    throw bad('base URL must start with http:// or https://');
  }
  let url;
  try {
    url = new URL(text);
  } catch {
    throw bad(`base URL is not a valid URL: ${text.slice(0, 80)}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw bad('base URL must start with http:// or https://');
  }
  // Drop the endpoint suffix the user copied from a curl example.
  let path = url.pathname.replace(/\/+$/, '');
  path = path.replace(/\/(chat\/)?completions$/i, '');
  if (!path) path = '/v1';
  // Keep a query string (Azure-style `?api-version=…` gateways need it) but
  // drop the fragment, which is never sent to a server.
  url.pathname = path;
  url.hash = '';
  return url.toString().replace(/\/+$/, '');
}

/**
 * `…0c5` — the tail only.
 *
 * A key *prefix* is the part that survives into screenshots, bug reports and
 * support threads, and on many issuers it identifies the account (`sk-proj-…`).
 * The tail is enough to answer "which key is this" without handing anyone the
 * half that matters.
 */
export function maskKey(key) {
  const k = String(key ?? '');
  if (!k) return '';
  if (k.length <= 6) return '…';
  return `…${k.slice(-3)}`;
}

/**
 * Masks query-string secrets (e.g., `?api-key=...` or `?token=...`) before a
 * provider URL crosses the socket or REST status surface to the renderer, while
 * keeping benign routing params like `?api-version=2024-01`.
 */
export function sanitizePublicUrl(rawUrl) {
  const text = String(rawUrl ?? '');
  if (!text) return '';
  try {
    const url = new URL(text);
    if (!url.search) return text;
    for (const key of [...url.searchParams.keys()]) {
      if (key.toLowerCase() !== 'api-version') {
        url.searchParams.set(key, '***');
      }
    }
    return url.toString();
  } catch {
    return text.replace(/([?&](?!api-version=)[^=&]+=)[^&#]*/gi, '$1***');
  }
}

/** The only shape a key ever leaves this module in. */
function publicProvider(p) {
  return {
    id: p.id,
    label: p.label,
    baseUrl: sanitizePublicUrl(p.baseUrl),
    model: p.model,
    contextTokens: p.contextTokens,
    supportsCode: Boolean(p.supportsCode),
    addedAt: p.addedAt ?? null,
    hasKey: Boolean(p.apiKey),
    keyHint: maskKey(p.apiKey),
  };
}

/** Internal readers — these carry the key, so they never cross the socket. */
export function listProviders() {
  const list = getConfig().customProviders;
  if (!Array.isArray(list)) return [];
  return list.filter((p) => p && typeof p === 'object' && typeof p.id === 'string');
}

export function publicProviders() {
  return listProviders().map(publicProvider);
}

export function providerForId(id) {
  if (typeof id !== 'string') return null;
  return listProviders().find((p) => p.id === id) ?? null;
}

export function isCustomModelId(id) {
  return typeof id === 'string' && id.startsWith('custom:');
}

/** Slug from the label, deduped — `custom:spid3r-api`, `custom:spid3r-api-2`. */
function nextId(label, host) {
  const base =
    String(label || host || 'endpoint')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'endpoint';
  const taken = new Set(listProviders().map((p) => p.id));
  let candidate = `custom:${base}`;
  let n = 2;
  while (taken.has(candidate)) candidate = `custom:${base}-${n++}`;
  return candidate;
}

/**
 * Creates or updates a provider.
 *
 * `apiKey === undefined` on an edit means "unchanged" — the form never echoes
 * the stored key back, so an untouched field must not erase it. An explicit
 * empty string clears it (endpoints on the LAN often need no auth).
 */
export function saveProvider(input = {}) {
  const baseUrl = normalizeBaseUrl(input.baseUrl);
  const model = String(input.model ?? '').trim();
  if (!model) throw bad('model id is required — it is the name your endpoint expects, e.g. qwen2.5-coder-1.5b');

  const existing = input.id ? providerForId(String(input.id)) : null;
  if (input.id && !existing) throw bad(`unknown custom endpoint: ${input.id}`);

  const host = hostOf(baseUrl);
  const label = String(input.label ?? '').trim().slice(0, 48) || host;

  let apiKey;
  if (input.apiKey === undefined) apiKey = existing?.apiKey ?? '';
  else apiKey = String(input.apiKey).trim();

  const ctxRaw = Number(input.contextTokens);
  const contextTokens = Number.isFinite(ctxRaw) && ctxRaw >= 512 ? Math.min(Math.round(ctxRaw), 200000) : DEFAULT_CONTEXT_TOKENS;

  const next = {
    id: existing?.id ?? nextId(label, host),
    label,
    baseUrl,
    apiKey,
    model,
    contextTokens,
    supportsCode:
      typeof input.supportsCode === 'boolean' ? input.supportsCode : Boolean(existing?.supportsCode ?? false),
    addedAt: existing?.addedAt ?? Date.now(),
  };

  if (!existing && listProviders().length >= MAX_PROVIDERS) {
    throw bad(`at most ${MAX_PROVIDERS} custom endpoints — delete one before adding another`);
  }

  const list = listProviders().filter((p) => p.id !== next.id);
  setConfigOverride({ customProviders: [...list, next] });
  return publicProvider(next);
}

export function deleteProvider(id) {
  const target = providerForId(String(id ?? ''));
  if (!target) throw bad(`unknown custom endpoint: ${id}`);
  setConfigOverride({ customProviders: listProviders().filter((p) => p.id !== target.id) });
  return publicProvider(target);
}

/**
 * Builds an endpoint under the provider's base while preserving any query
 * string the user pasted (`https://host/v1?api-version=2024-01` is a real
 * shape on Azure-hosted gateways).
 */
export function endpointFor(provider, suffix) {
  const url = new URL(provider.baseUrl);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}${suffix}`;
  return url.toString();
}

export function chatEndpointFor(provider) {
  return endpointFor(provider, '/chat/completions');
}

/**
 * A provider as the picker sees it: one `AiModelInfo`, identical in shape to a
 * manifest model so the composer `<select>` lists it with no special casing.
 */
export function remoteModelInfo(p) {
  return {
    id: p.id,
    task: 'chat',
    tasks: p.supportsCode ? ['chat', 'code'] : ['chat'],
    backend: 'remote',
    license: 'custom endpoint',
    quant: null,
    fimTokens: [],
    contextTokens: p.contextTokens,
    manifestBytes: 0,
    sizeBytes: 0,
    present: true,
    imported: true,
    usable: true,
    verified: null,
    // Extra fields the renderer uses for display only.
    label: p.label,
    baseUrl: sanitizePublicUrl(p.baseUrl),
    model: p.model,
    supportsCode: Boolean(p.supportsCode),
  };
}

function authHeaders(provider, extra = {}) {
  const headers = { Accept: 'application/json', ...extra };
  if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`;
  return headers;
}

/**
 * Turns an HTTP failure into something a user can act on.
 *
 * A raw "HTTP 401" tells the user nothing about which of the three things they
 * typed — key, URL, model — is wrong, and all three fail the same way at the
 * socket. This is the only place that distinction is available.
 */
export function describeEndpointHttp(status, detail) {
  const tail = detail ? `: ${detail}` : '';
  if (status === 401 || status === 403) return `authentication failed (HTTP ${status}) — check the API key`;
  if (status === 404) return `nothing at /chat/completions on that server (HTTP 404) — check the base URL`;
  if (status === 429) return `the endpoint is rate limiting (HTTP 429) — reachable, but busy`;
  if (status >= 500) return `the endpoint failed with HTTP ${status}${tail}`;
  return `the endpoint answered HTTP ${status}${tail}`;
}

/**
 * Cheapest honest check that an endpoint works with this key and model.
 *
 * It sends a real one-token completion rather than `GET /models`: plenty of
 * self-hosted gateways expose no model list at all, and the model list does not
 * prove that generation works. Only after that succeeds do we look at /models —
 * purely to warn about a model id the server does not advertise, which is the
 * one mistake a 200 cannot reveal.
 *
 * Never throws for "reachable but unhappy": the caller wants a verdict to
 * render, not an exception to unwrap.
 */
export async function probeProvider(provider, { timeoutMs = 20000 } = {}) {
  const host = hostOf(provider.baseUrl);
  const started = Date.now();

  let res;
  try {
    res = await fetch(chatEndpointFor(provider), {
      method: 'POST',
      headers: authHeaders(provider, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        model: provider.model,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 1,
        stream: false,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const reason = err?.cause?.code || err?.cause?.message || err.message;
    const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    return {
      ok: false,
      latencyMs: Date.now() - started,
      error: timedOut ? `${host} did not answer within ${Math.round(timeoutMs / 1000)} s` : `cannot reach ${host} (${reason})`,
    };
  }

  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 200).replace(/\s+/g, ' ').trim();
    return { ok: false, status: res.status, latencyMs: Date.now() - started, error: describeEndpointHttp(res.status, detail) };
  }

  const body = await res.json().catch(() => null);
  if (!body || !Array.isArray(body.choices)) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      error: `that URL answered, but not with an OpenAI chat completion — check the base URL (expected /chat/completions)`,
    };
  }

  // Optional: does the server advertise this model id? Absence is a warning,
  // not a failure — a gateway may serve models it does not list.
  let modelFound = null;
  let advertised = [];
  try {
    const list = await fetch(endpointFor(provider, '/models'), {
      headers: authHeaders(provider),
      signal: AbortSignal.timeout(4000),
    });
    if (list.ok) {
      const parsed = await list.json().catch(() => null);
      advertised = Array.isArray(parsed?.data)
        ? parsed.data.map((m) => (typeof m === 'string' ? m : m?.id)).filter(Boolean)
        : [];
      if (advertised.length) modelFound = advertised.includes(provider.model);
    }
  } catch {
    /* advisory only */
  }

  return {
    ok: true,
    latencyMs: Date.now() - started,
    modelFound,
    models: advertised,
    reply: body.choices[0]?.message?.content ?? null,
  };
}

/** Fetches the model list advertised at GET /models on a custom endpoint. */
export async function fetchProviderModels(provider, { timeoutMs = 8000 } = {}) {
  const host = hostOf(provider.baseUrl);
  try {
    const res = await fetch(endpointFor(provider, '/models'), {
      headers: authHeaders(provider),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 160).replace(/\s+/g, ' ').trim();
      return { ok: false, models: [], error: describeEndpointHttp(res.status, detail) };
    }
    const parsed = await res.json().catch(() => null);
    const list = Array.isArray(parsed?.data)
      ? parsed.data.map((m) => (typeof m === 'string' ? m : m?.id)).filter(Boolean)
      : Array.isArray(parsed?.models)
        ? parsed.models.map((m) => (typeof m === 'string' ? m : m?.id ?? m?.name)).filter(Boolean)
        : [];
    return { ok: true, models: list };
  } catch (err) {
    const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    return {
      ok: false,
      models: [],
      error: timedOut
        ? `${host} did not answer /models within ${Math.round(timeoutMs / 1000)} s`
        : `cannot reach ${host} (${err?.cause?.code || err?.message})`,
    };
  }
}
