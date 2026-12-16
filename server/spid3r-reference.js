/**
 * Live-synced local Spid3r language reference.
 *
 * Source of truth: https://github.com/needyamin/spid3r — `docs/` and `examples/`.
 *
 * Why this exists: the AI pane (both the bundled local GGUF models and
 * third-party OpenAI-compatible endpoints) must answer from the official
 * language docs and runnable examples instead of remembering them. The static
 * guides in `ai/ecosystem-knowledge.js` were hand-distilled from those repos;
 * this module keeps the real files on disk and refreshes them whenever the
 * machine is online.
 *
 * How it stays current without hitting the GitHub API rate limit:
 *   1. read the commits Atom feed (no auth, no API quota) for the latest sha
 *   2. when the sha differs from the stored manifest (or nothing is stored),
 *      download the branch tarball from codeload.github.com (also no API quota)
 *   3. stream-extract only `docs/**\/*.md` (excluding docs/html) and
 *      `examples/**` text files, then atomically swap the local mirror
 *   4. write `manifest.json` last — its commit is the "installed version"
 *
 * Offline behaviour: failures never touch the existing mirror. The last good
 * copy keeps serving prompts, and the auto-sync timer retries later.
 *
 * Prompt delivery: `referencePrimer()` selects the most relevant doc sections
 * and examples for the current request (token overlap + topic weights) inside
 * a character budget, so a 1.5B local model gets a focused excerpt while a
 * high-context / third-party model gets a broader one.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createReadStream, createWriteStream, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { getInsideIdeDataRoot } from './storage-manager.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

export const REFERENCE_REPO = 'needyamin/spid3r';
const REFERENCE_BRANCH = 'main';

function envStr(name, fallback) {
  const v = String(process.env[name] ?? '').trim();
  return v || fallback;
}

const ATOM_URL = () => envStr('SPID3R_REFERENCE_ATOM_URL', `https://github.com/${REFERENCE_REPO}/commits/${REFERENCE_BRANCH}.atom`);
const TARBALL_URL = () =>
  envStr('SPID3R_REFERENCE_TARBALL_URL', `https://codeload.github.com/${REFERENCE_REPO}/tar.gz/refs/heads/${REFERENCE_BRANCH}`);
const SYNC_INTERVAL_MS = () => {
  const raw = process.env.SPID3R_REFERENCE_SYNC_MS;
  if (raw === undefined || raw === '') return 15 * 60 * 1000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 15 * 60 * 1000;
};
const FIRST_DELAY_MS = () => {
  const n = Number(process.env.SPID3R_REFERENCE_FIRST_DELAY_MS ?? 5000);
  return Number.isFinite(n) && n >= 0 ? n : 5000;
};

const MAX_TARBALL_BYTES = 80 * 1024 * 1024;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_SECTION_CHARS = 4000;
const MAX_EXAMPLE_CHARS = 6000;
const FETCH_TIMEOUT_MS = 120_000;
const ATOM_TIMEOUT_MS = 12_000;

const DOC_EXT = /\.md$/i;
const EXAMPLE_EXT = /\.(matrix|mt|md|json|txt)$/i;
const DOC_SKIP_PREFIXES = ['docs/html/', 'docs/diagrams/'];

export function referenceRoot() {
  return path.join(getInsideIdeDataRoot(PROJECT_ROOT), 'spid3r-reference');
}
const manifestPath = () => path.join(referenceRoot(), 'manifest.json');

/** In-memory sync state (not persisted; manifest is the source of truth). */
const state = {
  syncing: false,
  lastError: null,
  lastCheckedAt: 0,
  inflight: null,
  autoTimer: null,
  autoFirstTimer: null,
};

let indexCache = { key: null, sections: [], examples: [], manifest: null };

// ---------------------------------------------------------------- manifest

function readManifestSync() {
  try {
    const parsed = JSON.parse(readFileSync(manifestPath(), 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !parsed.commit) return null;
    return parsed;
  } catch {
    return null;
  }
}

function sumBytes(list) {
  return (list || []).reduce((acc, f) => acc + (Number(f.bytes) || 0), 0);
}

export function referenceStatus() {
  const m = readManifestSync();
  return {
    ok: true,
    installed: Boolean(m),
    repo: REFERENCE_REPO,
    branch: REFERENCE_BRANCH,
    commit: m?.commit || null,
    shortCommit: m?.commit ? String(m.commit).slice(0, 7) : null,
    commitUpdatedAt: m?.commitUpdatedAt || null,
    syncedAt: m?.syncedAt || null,
    docsCount: m?.docs?.length || 0,
    examplesCount: m?.examples?.length || 0,
    docsBytes: sumBytes(m?.docs),
    examplesBytes: sumBytes(m?.examples),
    syncing: state.syncing,
    lastError: state.lastError,
    lastCheckedAt: state.lastCheckedAt ? new Date(state.lastCheckedAt).toISOString() : null,
    autoSyncMs: SYNC_INTERVAL_MS(),
  };
}

// ---------------------------------------------------------------- network

async function fetchLatestCommit() {
  const res = await fetch(ATOM_URL(), {
    headers: { 'User-Agent': 'spid3r-ide-reference-sync', Accept: 'application/atom+xml, application/xml, text/xml, */*' },
    signal: AbortSignal.timeout(ATOM_TIMEOUT_MS),
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(`commit feed responded HTTP ${res.status}`);
  const xml = await res.text();
  const shaMatch = /Grit::Commit\/([0-9a-f]{7,40})/i.exec(xml) || /\/commit\/([0-9a-f]{7,40})/i.exec(xml);
  if (!shaMatch) throw new Error('could not parse the latest commit from the feed');
  const updatedMatch = /<entry>[\s\S]*?<updated>([^<]+)<\/updated>/.exec(xml);
  return { sha: shaMatch[1].toLowerCase(), updatedAt: updatedMatch ? updatedMatch[1].trim() : null };
}

async function downloadTarball(dest) {
  const res = await fetch(TARBALL_URL(), {
    headers: { 'User-Agent': 'spid3r-ide-reference-sync', Accept: 'application/gzip, application/octet-stream, */*' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    cache: 'no-store',
  });
  if (!res.ok || !res.body) throw new Error(`reference tarball responded HTTP ${res.status}`);
  const declared = Number(res.headers.get('content-length') || 0);
  if (declared > MAX_TARBALL_BYTES) throw new Error('reference tarball exceeds the size limit');
  let total = 0;
  const limiter = new Transform({
    transform(chunk, _enc, cb) {
      total += chunk.length;
      if (total > MAX_TARBALL_BYTES) cb(new Error('reference tarball exceeds the size limit'));
      else cb(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(res.body), limiter, createWriteStream(dest));
}

// ---------------------------------------------------------------- tar extraction

/** Reads a NUL-padded ASCII field from a 512-byte tar header. */
function tarString(header, offset, length) {
  const slice = header.subarray(offset, offset + length);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? slice.length : end).toString('utf8');
}

/**
 * Maps a tar entry path (e.g. `spid3r-main/docs/LANGUAGE_SPEC.md`) to a
 * workspace-safe mirror path, or null when the entry is not part of the
 * reference corpus. Rejects traversal segments outright.
 */
function mirrorPathFor(entryName) {
  const segments = String(entryName || '').replace(/\\/g, '/').split('/').filter(Boolean);
  if (segments.length < 3) return null;
  // Drop the archive root folder (`spid3r-main/`), whatever GitHub named it.
  const relSegments = segments.slice(1);
  if (relSegments.some((seg) => seg === '..' || seg === '.')) return null;
  const rel = relSegments.join('/');
  if (rel.startsWith('docs/')) {
    if (DOC_SKIP_PREFIXES.some((p) => rel.startsWith(p))) return null;
    if (!DOC_EXT.test(rel)) return null;
    return { rel, kind: 'docs' };
  }
  if (rel.startsWith('examples/')) {
    if (!EXAMPLE_EXT.test(rel)) return null;
    return { rel, kind: 'examples' };
  }
  return null;
}

/**
 * Incremental tar parser: extracts regular files accepted by `mirrorPathFor`
 * into memory (bounded by MAX_FILE_BYTES per file) and skips everything else
 * while still consuming its bytes so the stream stays aligned.
 */
function createTarCollector() {
  const files = [];
  let pending = Buffer.alloc(0);
  let current = null;
  let zeroBlocks = 0;

  function startEntry(header) {
    const name = tarString(header, 0, 100);
    const prefix = tarString(header, 345, 155);
    const fullName = prefix ? `${prefix}/${name}` : name;
    const sizeRaw = tarString(header, 124, 12).trim();
    const size = parseInt(sizeRaw || '0', 8) || 0;
    const type = String.fromCharCode(header[156] || 0);
    const isRegular = type === '0' || type === '\u0000';
    const mapped = isRegular && size > 0 && size <= MAX_FILE_BYTES ? mirrorPathFor(fullName) : null;
    current = {
      size,
      dataRemaining: size,
      paddedRemaining: Math.ceil(size / 512) * 512,
      mapped,
      chunks: [],
    };
  }

  function finishEntry() {
    if (current?.mapped) {
      const buf = Buffer.concat(current.chunks, current.size);
      files.push({ rel: current.mapped.rel, kind: current.mapped.kind, buffer: buf });
    }
    current = null;
  }

  return {
    files,
    push(chunk) {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      for (;;) {
        if (!current) {
          if (pending.length < 512) return;
          const header = pending.subarray(0, 512);
          pending = pending.subarray(512);
          if (header.every((b) => b === 0)) {
            zeroBlocks += 1;
            if (zeroBlocks >= 2) return;
            continue;
          }
          zeroBlocks = 0;
          startEntry(header);
          continue;
        }
        if (current.paddedRemaining === 0) {
          finishEntry();
          continue;
        }
        if (pending.length === 0) return;
        const take = Math.min(pending.length, current.paddedRemaining);
        const dataTake = Math.min(take, current.dataRemaining);
        if (current.mapped && dataTake > 0) {
          // Copy: the pending buffer is a slice of a shared gunzip chunk.
          current.chunks.push(Buffer.from(pending.subarray(0, dataTake)));
        }
        current.dataRemaining -= dataTake;
        current.paddedRemaining -= take;
        pending = pending.subarray(take);
        if (current.paddedRemaining === 0) finishEntry();
      }
    },
  };
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function extractTarball(tarPath, stageDir) {
  const collector = createTarCollector();
  const sink = new Writable({
    write(chunk, _enc, cb) {
      try {
        collector.push(chunk);
        cb();
      } catch (err) {
        cb(err);
      }
    },
  });
  await pipeline(createReadStream(tarPath), zlib.createGunzip(), sink);

  await fs.mkdir(path.join(stageDir, 'docs'), { recursive: true });
  await fs.mkdir(path.join(stageDir, 'examples'), { recursive: true });

  const docs = [];
  const examples = [];
  for (const file of collector.files) {
    const dest = path.join(stageDir, file.rel);
    // Defense in depth: the mapped path must stay inside the staging dir.
    if (!path.resolve(dest).startsWith(path.resolve(stageDir) + path.sep)) continue;
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, file.buffer);
    const entry = { path: file.rel, bytes: file.buffer.length, sha256: sha256(file.buffer) };
    if (file.kind === 'docs') docs.push(entry);
    else examples.push(entry);
  }
  docs.sort((a, b) => a.path.localeCompare(b.path));
  examples.sort((a, b) => a.path.localeCompare(b.path));
  return { docs, examples };
}

// ---------------------------------------------------------------- sync

async function performSync({ force = false } = {}) {
  const root = referenceRoot();
  await fs.mkdir(root, { recursive: true });
  state.syncing = true;
  state.lastError = null;
  const stamp = `${process.pid}-${Date.now()}`;
  const tarPath = path.join(root, `.download-${stamp}.tgz`);
  const stageDir = path.join(root, `.staging-${stamp}`);
  try {
    const latest = await fetchLatestCommit();
    state.lastCheckedAt = Date.now();
    const existing = readManifestSync();
    if (!force && existing?.commit === latest.sha) {
      state.syncing = false;
      return { ...referenceStatus(), updated: false };
    }

    await downloadTarball(tarPath);
    const { docs, examples } = await extractTarball(tarPath, stageDir);
    if (docs.length === 0 && examples.length === 0) {
      throw new Error('reference tarball contained no docs/ or examples/ files');
    }

    // Swap the mirror in place; manifest is written last so a half-finished
    // swap is never mistaken for a valid install.
    for (const sub of ['docs', 'examples']) {
      const target = path.join(root, sub);
      const backup = path.join(root, `.old-${sub}-${stamp}`);
      let moved = false;
      try {
        await fs.rename(target, backup);
        moved = true;
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
      await fs.rename(path.join(stageDir, sub), target);
      if (moved) await fs.rm(backup, { recursive: true, force: true }).catch(() => {});
    }

    const manifest = {
      schema: 1,
      repo: REFERENCE_REPO,
      branch: REFERENCE_BRANCH,
      commit: latest.sha,
      commitUpdatedAt: latest.updatedAt,
      syncedAt: new Date().toISOString(),
      docs,
      examples,
    };
    const tmpManifest = path.join(root, `.manifest-${stamp}.json`);
    await fs.writeFile(tmpManifest, JSON.stringify(manifest, null, 2), 'utf8');
    await fs.rename(tmpManifest, manifestPath());

    indexCache = { key: null, sections: [], examples: [], manifest: null };
    // Clear the flag BEFORE building the response: the API returns
    // referenceStatus(), and a stale `syncing: true` leaves the UI chip stuck.
    state.syncing = false;
    return { ...referenceStatus(), updated: true };
  } catch (err) {
    state.lastError = String(err?.message || err);
    throw err;
  } finally {
    state.syncing = false;
    await fs.rm(tarPath, { force: true }).catch(() => {});
    await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Checks the upstream commit and downloads docs/ + examples/ when it changed.
 * Concurrent callers share one in-flight run. Throws on network/extract error
 * after recording it in `referenceStatus().lastError`; the previous mirror is
 * left untouched.
 */
export async function syncReference({ force = false } = {}) {
  if (state.inflight) return state.inflight;
  state.inflight = performSync({ force }).finally(() => {
    state.inflight = null;
  });
  return state.inflight;
}

/**
 * Background updater: one check shortly after startup, then every
 * `SYNC_INTERVAL_MS` (default 15 min). Timers are unref'd so they never keep
 * the bridge process alive, and any failure is swallowed (kept in status) so
 * an offline machine simply keeps using the cached mirror.
 */
export function startReferenceAutoSync() {
  const interval = SYNC_INTERVAL_MS();
  if (interval <= 0 || state.autoTimer) return;
  const tick = async () => {
    try {
      await syncReference({ force: false });
    } catch {
      /* recorded in state.lastError; the cached mirror stays in use */
    }
  };
  state.autoFirstTimer = setTimeout(() => void tick(), FIRST_DELAY_MS());
  state.autoFirstTimer.unref?.();
  state.autoTimer = setInterval(() => void tick(), interval);
  state.autoTimer.unref?.();
}

export function stopReferenceAutoSync() {
  if (state.autoFirstTimer) clearTimeout(state.autoFirstTimer);
  if (state.autoTimer) clearInterval(state.autoTimer);
  state.autoFirstTimer = null;
  state.autoTimer = null;
}

// ---------------------------------------------------------------- index & retrieval

/** Doc weight: core language docs outrank process/planning documents. */
function docWeight(docPath) {
  const p = docPath.toLowerCase();
  const base = path.posix.basename(p);
  const map = [
    ['language_spec.md', 1.9],
    ['grammar.md', 1.8],
    ['keywords.md', 1.7],
    ['data_structures.md', 1.55],
    ['standard_library.md', 1.6],
    ['gui.md', 1.45],
    ['ffi.md', 1.3],
    ['concurrency.md', 1.35],
    ['generics_design.md', 1.25],
    ['ecosystem.md', 1.2],
    ['native.md', 1.0],
    ['building.md', 1.1],
    ['environment.md', 1.05],
    ['security.md', 1.0],
    ['bytecode.md', 0.7],
    ['gc.md', 0.55],
    ['jit.md', 0.6],
    ['lsp.md', 0.6],
    ['embedding.md', 0.6],
    ['registry.md', 0.6],
    ['engine_contract.md', 0.6],
    ['api_boundaries.md', 0.5],
    ['bytecode_stability.md', 0.4],
    ['vm_notes.md', 0.4],
    ['selfhost/', 0.4],
    ['roadmap.md', 0.3],
    ['audit_report.md', 0.25],
    ['audit_status.md', 0.25],
    ['improvement_plan.md', 0.25],
    ['perf_target_retirement.md', 0.2],
    ['enterprise_readiness.md', 0.3],
    ['stability_report.md', 0.3],
    ['aot_scratch_slab_spike.md', 0.3],
  ];
  for (const [needle, weight] of map) {
    if (needle.endsWith('/') ? p.includes(needle) : base === needle) return weight;
  }
  return 0.6;
}

/**
 * Spid3r's canonical source extension is .mt. Upstream docs/examples still
 * carry the legacy .matrix suffix, so every reference excerpt served to the AI
 * (and to search) is rewritten to .mt — the model must always emit .mt files.
 */
export function toMtExtension(text) {
  return String(text ?? '').replace(/\.matrix\b/gi, '.mt');
}

/** Splits a markdown doc into heading-scoped sections. */
function splitMarkdownSections(docPath, text, weight) {
  const lines = text.split(/\r?\n/);
  const sections = [];
  let current = null;
  const flush = () => {
    if (!current) return;
    const body = current.lines.join('\n').trim();
    if (!body) return;
    const clipped = body.length > MAX_SECTION_CHARS ? `${body.slice(0, MAX_SECTION_CHARS)}\n…` : body;
    const heading = current.heading || path.posix.basename(docPath);
    // Doc-path terms join the heading bucket (weaker than a real heading hit)
    // so "standard library" queries favour STANDARD_LIBRARY.md sections.
    const headingTerms = collectTerms(docPath, 2);
    for (const [term, count] of collectTerms(heading, 2)) {
      headingTerms.set(term, Math.min(3, (headingTerms.get(term) || 0) + count));
    }
    sections.push({
      doc: docPath,
      heading,
      text: clipped,
      terms: { heading: headingTerms, body: collectTerms(clipped) },
      weight,
    });
  };
  for (const line of lines) {
    const m = /^(#{1,3})\s+(.+?)\s*#*\s*$/.exec(line);
    if (m) {
      flush();
      current = { heading: m[2].trim(), lines: [line] };
    } else {
      if (!current) current = { heading: '', lines: [] };
      current.lines.push(line);
    }
  }
  flush();
  return sections;
}

async function ensureIndex() {
  const manifest = readManifestSync();
  if (!manifest) {
    indexCache = { key: null, sections: [], examples: [], manifest: null };
    return indexCache;
  }
  const key = `${manifest.commit}:${manifest.syncedAt}`;
  if (indexCache.key === key) return indexCache;

  const root = referenceRoot();
  const sections = [];
  for (const entry of manifest.docs || []) {
    let text = '';
    try {
      text = toMtExtension(await fs.readFile(path.join(root, entry.path), 'utf8'));
    } catch {
      continue;
    }
    sections.push(...splitMarkdownSections(entry.path, text, docWeight(entry.path)));
  }

  const examples = [];
  for (const entry of manifest.examples || []) {
    let text = '';
    try {
      text = await fs.readFile(path.join(root, entry.path), 'utf8');
    } catch {
      continue;
    }
    const normalized = toMtExtension(text);
    const clipped = normalized.length > MAX_EXAMPLE_CHARS ? `${normalized.slice(0, MAX_EXAMPLE_CHARS)}\n…` : normalized;
    const displayPath = toMtExtension(entry.path);
    const isReadme = /\.md$/i.test(entry.path);
    examples.push({
      path: displayPath,
      text: clipped,
      terms: { heading: collectTerms(path.posix.basename(displayPath)), body: collectTerms(clipped) },
      weight: isReadme ? 0.8 : 1.0,
    });
  }

  indexCache = { key, sections, examples, manifest };
  return indexCache;
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'how', 'use', 'using', 'with', 'from', 'that', 'this', 'what', 'does', 'are', 'can',
  'you', 'your', 'have', 'has', 'was', 'were', 'will', 'would', 'should', 'could', 'into', 'when', 'then',
  'than', 'there', 'their', 'them', 'they', 'its', 'not', 'but', 'all', 'any', 'some', 'more', 'most',
  'also', 'just', 'like', 'want', 'need', 'make', 'made', 'please', 'about', 'which', 'where', 'why',
  'who', 'one', 'two', 'get', 'new', 'value', 'values', 'example', 'examples', 'program',
  'spid3r', 'write', 'writing', 'code', 'help', 'explain', 'show', 'give', 'over', 'under',
  'these', 'those', 'here', 'such', 'only', 'very', 'much', 'many', 'each', 'other', 'same', 'doing',
  'to', 'of', 'in', 'on', 'is', 'it', 'be', 'by', 'as', 'at', 'or', 'if', 'we', 'my', 'me', 'our', 'us',
  'so', 'no', 'up', 'out', 'do', 'did', 'an', 'am',
]);

/** Light suffix stemming so "classes"/"class" and "implements"/"implement" match. */
function stem(word) {
  let w = word.toLowerCase();
  if (w.length > 4 && w.endsWith('ies')) return `${w.slice(0, -3)}y`;
  if (w.length > 5 && w.endsWith('ing')) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith('ed')) w = w.slice(0, -2);
  else if (w.length > 4 && w.endsWith('es') && /(ss|sh|ch|x|z)es$/.test(w)) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1);
  return w;
}

/**
 * Builds a stem -> occurrence map for a piece of text. Exact token matching
 * (not substring search) keeps `gui` from matching `guide` and `read` from
 * matching `already`.
 */
function collectTerms(text, cap = 6) {
  const map = new Map();
  const raw = String(text || '').match(/[A-Za-z_][A-Za-z0-9_]{1,}/g) || [];
  const add = (term) => {
    if (term.length < 2 || STOP_WORDS.has(term)) return;
    const next = (map.get(term) || 0) + 1;
    map.set(term, next > cap ? cap : next);
  };
  for (const word of raw) {
    const lower = word.toLowerCase();
    add(stem(lower));
    // camelCase / snake_case sub-parts (e.g. `readFileSync` -> read, file, sync)
    const parts = word
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .split(/[_\s]+/)
      .map((p) => p.toLowerCase());
    if (parts.length > 1) {
      for (const part of parts) {
        if (part !== lower) add(stem(part));
      }
    }
  }
  return map;
}

/** Query terms as stems (raw tokens + identifier parts), capped for speed. */
function tokenizeQuery(text) {
  const terms = new Set();
  const raw = String(text || '').match(/[A-Za-z_][A-Za-z0-9_]{1,}/g) || [];
  for (const word of raw) {
    const lower = word.toLowerCase();
    const add = (w) => {
      if (w.length < 2 || STOP_WORDS.has(w)) return;
      terms.add(stem(w));
    };
    add(lower);
    const parts = word
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .split(/[_\s]+/)
      .map((p) => p.toLowerCase());
    if (parts.length > 1) {
      for (const part of parts) if (part !== lower) add(part);
    }
    if (terms.size >= 48) break;
  }
  return [...terms];
}

function scoreEntry(entry, queryTerms) {
  const heading = entry.terms?.heading;
  const body = entry.terms?.body;
  if (!heading || !body) return 0;
  let score = 0;
  for (const t of queryTerms) {
    const h = heading.get(t) || 0;
    const b = body.get(t) || 0;
    if (h || b) score += Math.min(h, 3) * 8 + Math.min(b, 6);
  }
  return score * (entry.weight || 1);
}

function fitText(text, max) {
  if (max <= 0) return '';
  if (text.length <= max) return text;
  const cut = text.slice(0, Math.max(0, max - 1));
  const lastNl = cut.lastIndexOf('\n');
  return `${lastNl > max * 0.5 ? cut.slice(0, lastNl) : cut}…`;
}

/**
 * Picks the most relevant official docs/examples for a request.
 * Returns '' when no reference mirror is installed yet.
 */
export async function referencePrimer({ instruction = '', code = '', path: openPath = '', includeAll = false, maxChars } = {}) {
  const idx = await ensureIndex();
  const manifest = idx.manifest;
  if (!manifest || (idx.sections.length === 0 && idx.examples.length === 0)) return '';

  const budget = Math.max(600, Number(maxChars) || (includeAll ? 14000 : 2800));
  const queryText = `${instruction}\n${openPath}\n${String(code || '').slice(0, 3000)}`;
  const tokens = tokenizeQuery(queryText);

  const scoredSections = idx.sections
    .map((s) => ({ entry: s, score: scoreEntry(s, tokens) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.entry.doc.localeCompare(b.entry.doc) || a.entry.heading.localeCompare(b.entry.heading));

  // With no query signal (or full-context mode) fall back to the core docs.
  let pool = scoredSections;
  if (pool.length === 0 || includeAll) {
    const fallback = idx.sections
      .map((s) => ({ entry: s, score: s.weight * 10 + scoreEntry(s, tokens) }))
      .sort((a, b) => b.score - a.score || a.entry.doc.localeCompare(b.entry.doc) || a.entry.heading.localeCompare(b.entry.heading));
    pool = includeAll ? [...scoredSections, ...fallback] : fallback;
  }

  const shortSha = String(manifest.commit).slice(0, 7);
  const syncedDate = manifest.syncedAt ? String(manifest.syncedAt).slice(0, 10) : '';
  let out =
    `OFFICIAL SPID3R REFERENCE (live-synced from github.com/${REFERENCE_REPO} @ ${shortSha}, ${syncedDate}; ` +
    `the docs/ and examples/ excerpts below are authoritative — follow their syntax, types, stdlib functions and CLI commands exactly; ` +
    `do not invent anything beyond them):`;

  // Reserve a slice of the budget for runnable examples: they are the strongest
  // anchor against invented syntax, so one long doc section must not eat the
  // whole allowance (that previously starved examples out entirely).
  const exampleReserve = Math.min(Math.floor(budget * 0.35), includeAll ? 4200 : 800);
  const docsBudget = Math.max(320, budget - exampleReserve);
  const maxPerSection = includeAll ? 2000 : 520;

  const perDocLimit = includeAll ? 4 : 2;
  const perDocCount = new Map();
  const pickedKeys = new Set();
  const pickedSections = [];
  for (const { entry } of pool) {
    if (pickedSections.length >= (includeAll ? 24 : 5)) break;
    const count = perDocCount.get(entry.doc) || 0;
    if (count >= perDocLimit) continue;
    const key = `${entry.doc}::${entry.heading}`;
    if (pickedKeys.has(key)) continue;
    const header = `\n\n=== ${entry.doc} — ${entry.heading}\n`;
    const body = fitText(entry.text.trim(), maxPerSection);
    if (out.length + header.length + body.length <= docsBudget) {
      out += header + body;
      pickedSections.push(entry);
      perDocCount.set(entry.doc, count + 1);
      pickedKeys.add(key);
      continue;
    }
    const remaining = docsBudget - out.length - header.length;
    if (remaining > 260) {
      const clipped = fitText(entry.text.trim(), remaining);
      if (clipped) {
        out += header + clipped;
        pickedSections.push(entry);
        perDocCount.set(entry.doc, count + 1);
        pickedKeys.add(key);
      }
    }
  }

  // Examples: full runnable sources are the strongest anti-hallucination anchor.
  const scoredExamples = idx.examples
    .map((ex) => ({ entry: ex, score: scoreEntry(ex, tokens) }))
    .filter((x) => x.score > 0 || includeAll)
    .sort((a, b) => b.score - a.score || a.entry.path.localeCompare(b.entry.path));
  const maxExamples = includeAll ? 5 : 2;
  let exampleCount = 0;
  for (const { entry } of scoredExamples) {
    if (exampleCount >= maxExamples) break;
    if (/readme\.md$/i.test(entry.path) && pickedSections.length > 0) continue;
    const body = includeAll ? entry.text.trim() : fitText(entry.text.trim(), 760);
    const fence = /\.matrix$|\.mt$/i.test(entry.path) ? 'mt' : '';
    const head = `\n\n=== ${entry.path} (official example)`;
    const block = `${head}\n\`\`\`${fence}\n${body}\n\`\`\``;
    if (out.length + block.length > budget) {
      const remaining = budget - out.length - head.length - 12;
      if (remaining > 200) {
        out += `${head}\n\`\`\`${fence}\n${fitText(body, remaining)}\n\`\`\``;
        exampleCount += 1;
      }
      if (out.length >= budget - 120) break;
      continue;
    }
    out += block;
    exampleCount += 1;
  }

  return out;
}

/** Keyword search over the synced mirror — used by /api/reference/search. */
export async function searchReference(query, { limit = 8 } = {}) {
  const idx = await ensureIndex();
  if (!idx.manifest) return { installed: false, docs: [], examples: [] };
  const tokens = tokenizeQuery(query);
  const docs = idx.sections
    .map((s) => ({ entry: s, score: scoreEntry(s, tokens) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ entry, score }) => ({
      path: entry.doc,
      heading: entry.heading,
      score: Math.round(score * 100) / 100,
      snippet: entry.text.slice(0, 320),
    }));
  const examples = idx.examples
    .map((ex) => ({ entry: ex, score: scoreEntry(ex, tokens) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ entry, score }) => ({ path: entry.path, score: Math.round(score * 100) / 100, snippet: entry.text.slice(0, 240) }));
  return {
    installed: true,
    commit: idx.manifest.commit,
    docs,
    examples,
  };
}

/** Test hook: drop cached index/state so the next call re-reads disk. */
export function resetReferenceCache() {
  indexCache = { key: null, sections: [], examples: [], manifest: null };
  state.lastError = null;
  state.lastCheckedAt = 0;
}
