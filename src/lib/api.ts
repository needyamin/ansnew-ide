/** Thin client for the local bridge's REST surface. */

export interface FsEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  mtime: number;
}

export interface InfoResponse {
  ok: boolean;
  spid3r: { bin: string | null; source: string; version: string | null; available: boolean };
  workspace: string;
  platform: string;
}

export interface ExecResult {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  argv: string[];
}

/** Error carrying the HTTP status so callers can branch on specific failures (e.g. 415 binary). */
export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

export interface BinaryFileInfo {
  ok: boolean;
  path: string;
  name: string;
  size: number;
  previewBase64: string;
  previewLength: number;
  truncated: boolean;
}

export interface ReferenceStatus {
  ok: boolean;
  installed: boolean;
  repo: string;
  branch: string;
  commit: string | null;
  shortCommit: string | null;
  commitUpdatedAt: string | null;
  syncedAt: string | null;
  docsCount: number;
  examplesCount: number;
  docsBytes: number;
  examplesBytes: number;
  syncing: boolean;
  lastError: string | null;
  lastCheckedAt: string | null;
  autoSyncMs: number;
  updated?: boolean;
}

async function parseJsonResponse<T extends { ok?: boolean; error?: string }>(res: Response, fallbackMsg: string): Promise<T> {
  const text = await res.text();
  let json: T;
  try {
    json = JSON.parse(text) as T;
  } catch {
    throw new ApiError(`${fallbackMsg} (HTTP ${res.status} ${res.statusText || 'error'})`, res.status);
  }
  if (!res.ok || json.ok === false) {
    throw new ApiError(json.error || `${fallbackMsg} (HTTP ${res.status})`, res.status);
  }
  return json;
}

async function get<T>(url: string): Promise<T> {
  // Every endpoint here returns live workspace state; the desktop shell keeps a
  // persistent browser profile, so never let a response be served from cache.
  const res = await fetch(url, { cache: 'no-store' });
  return parseJsonResponse<T & { ok?: boolean; error?: string }>(res, `request failed: ${url}`);
}

async function post<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    cache: 'no-store',
  });
  return parseJsonResponse<T & { ok?: boolean; error?: string }>(res, `request failed: ${url}`);
}

export type EcosystemMode = 'mobile' | 'native' | 'web' | 'combined' | 'blank' | 'workspace';

export interface EcosystemProjectMeta {
  slug: string;
  name: string;
  mode: EcosystemMode;
  path: string;
  hasAppStudio: boolean;
  hasSpid3rWeb: boolean;
  appDir: string | null;
  webDir: string | null;
  targets: string[];
  isDefault: boolean;
  /** True when the folder lives outside the managed `workspace/` + `projects/` area. */
  isExternal?: boolean;
}

/** A folder outside the managed workspace that was opened from the picker. */
export interface RecentFolder {
  path: string;
  name: string;
}

export interface FolderBrowseRoot {
  name: string;
  path: string;
  kind: 'drive' | 'root';
}

export interface FolderBrowseShortcut {
  name: string;
  path: string;
  icon?: string;
}

export interface FolderBrowseResponse {
  ok: boolean;
  platform: string;
  path: string;
  parent: string | null;
  home: string;
  roots: FolderBrowseRoot[];
  shortcuts: FolderBrowseShortcut[];
  dirs: Array<{ name: string; path: string }>;
  truncated?: boolean;
}

export interface InstalledSdkVersion {
  version: string;
  path: string;
  valid: boolean;
  bytes: number;
  active: boolean;
}

export interface SdkEntryStatus {
  id: 'appstudio' | 'spid3r_web';
  name: string;
  path: string;
  source: 'env' | 'ota' | 'uploaded' | 'linked' | 'bundled';
  version: string;
  commit: string;
  bundledVersion: string;
  hasPrevious: boolean;
  previousVersion?: string;
  available: boolean;
  bytes?: number;
  installedVersions?: InstalledSdkVersion[];
  latestVersion: string | null;
  latestReleaseNotes: string | null;
  latestSha256: string;
  compatible: boolean;
  updateAvailable: boolean;
}

export interface SdkManagerState {
  ok: boolean;
  ideVersion: string;
  sdkHome: string;
  channel: 'stable' | 'beta';
  indexUrl: string;
  offline: boolean;
  lastCheckedAt: string | null;
  lastCheckError: string | null;
  sdks: {
    appstudio: SdkEntryStatus;
    spid3r_web: SdkEntryStatus;
  };
}

export interface SdkInstallResponse {
  ok: boolean;
  id: 'appstudio' | 'spid3r_web';
  installed?: { version: string; path: string; sha256: string; sha256Verified?: boolean };
  state: SdkManagerState;
}

export interface StorageOverviewResponse {
  ok: boolean;
  mode: 'inside-ide' | 'custom';
  insideIdeRoot: string;
  rootDir: string;
  modelsDir: string;
  sdkDir: string;
  toolchainDir: string;
  uploadsDir: string;
  allInsideIde: boolean;
  envOverrides: { models: boolean; sdk: boolean; toolchain: boolean };
  sizes: { models: number; sdk: number; toolchain: number; cache: number; total: number };
  legacyModels: {
    exists: boolean;
    active: boolean;
    path: string;
    bytes: number;
    files: Array<{ name: string; path: string; bytes: number }>;
  };
}

export interface StorageMigrateResponse {
  ok: boolean;
  movedCount: number;
  movedBytes: number;
  overview: StorageOverviewResponse;
}

export interface DiscoveredModelCandidate {
  path: string;
  dir: string;
  fileName: string;
  bytes: number;
  category: string;
  matchedModelId: string | null;
  matchedModelFile: string | null;
  exactNameMatch: boolean;
  exactSizeMatch: boolean;
  alreadyInActive: boolean;
}

export interface DiscoverModelsResponse {
  ok: boolean;
  platform: string;
  activeModelsDir: string;
  scannedDirs: Array<{ dir: string; category: string }>;
  candidates: DiscoveredModelCandidate[];
}

export interface AdoptModelResponse {
  ok: boolean;
  mode: 'move' | 'link' | 'use-in-place';
  transferMethod: 'hardlink' | 'copy' | 'rename' | 'copy-delete' | 'in-place' | 'already-in-place';
  sourcePath: string;
  targetPath: string;
  targetDir: string;
  bytes: number;
  storage: StorageOverviewResponse;
}

export interface StoragePurgeResponse {
  ok: boolean;
  freedBytes: number;
  purged: string[];
  overview: StorageOverviewResponse;
}

export interface ToolchainVersionEntry {
  version: string;
  dir: string;
  bytes: number;
  active: boolean;
}

export interface ToolchainStatusResponse {
  ok: boolean;
  available: boolean;
  bin: string | null;
  source: string;
  version: string | null;
  platform: string;
  arch: string;
  platformKey: string;
  toolchainDir: string;
  linkedPath: string | null;
  installedVersions: ToolchainVersionEntry[];
  latestRelease: {
    version: string;
    archiveUrl: string;
    sha256: string;
    source: string;
  } | null;
  updateAvailable: boolean;
  offline: boolean;
  lastCheckedAt: string | null;
  lastCheckError: string | null;
  officialRepo: string;
  releasesUrl: string;
}

export interface ToolchainActionResponse {
  ok: boolean;
  freedBytes?: number;
  linked?: string;
  status: ToolchainStatusResponse;
}

export interface SdkActionStateResponse {
  ok: boolean;
  id: 'appstudio' | 'spid3r_web';
  freedBytes?: number;
  linked?: string;
  state: SdkManagerState;
}

export interface SdkUpgradeProjectResponse {
  ok: boolean;
  upgraded: Array<{ sdk: string; version: string; dir: string }>;
  backupDirs: string[];
  sdkVersions: Record<string, string>;
}

export interface EcosystemStatusResponse {
  ok: boolean;
  active: EcosystemProjectMeta;
  projects: EcosystemProjectMeta[];
  workspaceArea?: {
    defaultRoot: string;
    projectsRoot: string;
  };
  recentFolders?: RecentFolder[];
  servers: {
    web: { running: boolean; port?: number; url?: string };
    mobilePreview: { running: boolean; port?: number; url?: string };
  };
  sdk: {
    appStudioAvailable: boolean;
    spid3rWebAvailable: boolean;
    state?: SdkManagerState;
  };
}

export interface EcosystemSwitchResponse {
  ok: boolean;
  workspace: string;
  project: EcosystemProjectMeta;
  openFiles: string[];
  activeFile: string | null;
}

export interface SearchMatch {
  path: string;
  line: number;
  col: number;
  text: string;
}

export interface EcosystemActionResponse {
  ok: boolean;
  commandOk?: boolean;
  code: number;
  stdout: string;
  stderr: string;
  launched?: boolean;
  artifactDir?: string;
  artifactAbs?: string;
}

export interface EcosystemServerResponse {
  ok: boolean;
  running?: boolean;
  stopped?: boolean;
  target?: 'web' | 'mobile-preview';
  port?: number;
  url?: string;
  logs?: string;
}

export const api = {
  info: () => get<InfoResponse>('/api/info'),

  referenceStatus: () => get<ReferenceStatus>('/api/reference/status'),

  referenceSync: (force = false) => post<ReferenceStatus>('/api/reference/sync', { force }),

  listDir: (path: string, showHidden = false) =>
    get<{ ok: boolean; path: string; items: FsEntry[] }>(
      `/api/fs/list?path=${encodeURIComponent(path)}${showHidden ? '&showHidden=1' : ''}`
    ),

  /** Lists subdirectories of any local folder for the Open Project Folder picker. */
  browseFolders: (path?: string) =>
    get<FolderBrowseResponse>(
      path && path.trim() ? `/api/fs/browse?path=${encodeURIComponent(path.trim())}` : '/api/fs/browse'
    ),

  listFiles: (showHidden = false) =>
    get<{ ok: boolean; files: Array<{ path: string; name: string }>; truncated?: boolean }>(
      `/api/fs/files${showHidden ? '?showHidden=1' : ''}`
    ),

  readFile: (path: string) =>
    get<{ ok: boolean; path: string; content: string }>(`/api/fs/read?path=${encodeURIComponent(path)}`),

  binaryInfo: (path: string) =>
    get<BinaryFileInfo>(`/api/fs/binary?path=${encodeURIComponent(path)}`),

  writeFile: (path: string, content: string) => post<{ ok: boolean }>('/api/fs/write', { path, content }),

  mkdir: (path: string) => post<{ ok: boolean }>('/api/fs/mkdir', { path }),

  rename: (from: string, to: string) => post<{ ok: boolean }>('/api/fs/rename', { from, to }),

  remove: (path: string) => post<{ ok: boolean }>('/api/fs/delete', { path }),

  search: (
    q: string,
    opts?: { caseSensitive?: boolean; wholeWord?: boolean; regex?: boolean; include?: string; exclude?: string }
  ) => {
    const params = new URLSearchParams({ q });
    if (opts?.caseSensitive) params.set('case', '1');
    if (opts?.wholeWord) params.set('word', '1');
    if (opts?.regex) params.set('regex', '1');
    if (opts?.include) params.set('include', opts.include);
    if (opts?.exclude) params.set('exclude', opts.exclude);
    return get<{ ok: boolean; query: string; matches: SearchMatch[]; truncated?: boolean }>(
      `/api/fs/search?${params.toString()}`
    );
  },

  replace: (body: {
    query: string;
    replacement: string;
    caseSensitive?: boolean;
    wholeWord?: boolean;
    regex?: boolean;
    include?: string;
    exclude?: string;
    paths?: string[];
  }) =>
    post<{ ok: boolean; filesChanged: number; replacements: number; updatedPaths: string[] }>(
      '/api/fs/replace',
      body
    ),

  revealPath: (path: string) =>
    post<{ ok: boolean; path: string; abs: string }>('/api/fs/reveal', { path }),

  exec: (body: {
    action: string;
    file?: string;
    engine?: string;
    jit?: string;
    extra?: string[];
    env?: Record<string, string>;
  }) => post<ExecResult>('/api/exec', body),

  ecosystemStatus: () => get<EcosystemStatusResponse>('/api/ecosystem/status'),

  ecosystemCreate: (body: { mode: EcosystemMode; name?: string }) =>
    post<EcosystemSwitchResponse>('/api/ecosystem/create', body),

  ecosystemSelect: (body: { slug: string }) => post<EcosystemSwitchResponse>('/api/ecosystem/select', body),

  ecosystemDelete: (slug: string) =>
    post<{
      ok: boolean;
      deletedSlug: string;
      switchedToDefault: boolean;
      projects?: EcosystemProjectMeta[];
      workspace?: string;
      project?: EcosystemProjectMeta;
      openFiles?: string[];
      activeFile?: string | null;
    }>('/api/ecosystem/delete', { slug }),

  ecosystemRename: (body: { slug: string; newName: string }) =>
    post<{
      ok: boolean;
      renamedActive: boolean;
      workspace: string;
      project: EcosystemProjectMeta;
      projects: EcosystemProjectMeta[];
    }>('/api/ecosystem/rename', body),

  ecosystemOpenFolder: (folderPath: string) =>
    post<EcosystemSwitchResponse>('/api/ecosystem/open-folder', { folderPath }),

  ecosystemAction: (body: {
    action: string;
    target?: string;
    release?: boolean;
    subcommand?: string;
    entityName?: string;
  }) => post<EcosystemActionResponse>('/api/ecosystem/action', body),

  ecosystemServer: (body: { target: 'web' | 'mobile-preview'; action: 'start' | 'stop'; port?: number }) =>
    post<EcosystemServerResponse>('/api/ecosystem/server', body),

  ecosystemServerLogs: (target: 'web' | 'mobile-preview') =>
    get<{ ok: boolean; target: 'web' | 'mobile-preview'; running: boolean; logs: string }>(
      `/api/ecosystem/server/logs?target=${encodeURIComponent(target)}`
    ),

  ecosystemSdkStatus: () => get<SdkManagerState>('/api/ecosystem/sdk/status'),

  ecosystemSdkCheck: (indexUrl?: string) => post<SdkManagerState>('/api/ecosystem/sdk/check', { indexUrl }),

  ecosystemSdkUpdate: (body: { id: 'appstudio' | 'spid3r_web'; channel?: 'stable' | 'beta' }) =>
    post<SdkInstallResponse>('/api/ecosystem/sdk/update', body),

  ecosystemSdkRollback: (id: 'appstudio' | 'spid3r_web') =>
    post<SdkInstallResponse>('/api/ecosystem/sdk/rollback', { id }),

  ecosystemSdkChannel: (channel: 'stable' | 'beta') =>
    post<SdkManagerState>('/api/ecosystem/sdk/channel', { channel }),

  ecosystemSdkUpgradeProject: () =>
    post<SdkUpgradeProjectResponse>('/api/ecosystem/sdk/upgrade-project', {}),

  ecosystemSdkRestoreBackup: () =>
    post<{ ok: boolean; restored: string[] }>('/api/ecosystem/sdk/restore-backup', {}),

  ecosystemSdkUpload: async (body: { id: 'appstudio' | 'spid3r_web'; file: File; version?: string }) => {
    const qs = new URLSearchParams({ id: body.id, filename: body.file.name });
    if (body.version?.trim()) qs.set('version', body.version.trim());
    const res = await fetch(`/api/ecosystem/sdk/upload?${qs.toString()}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: body.file,
    });
    return parseJsonResponse<SdkInstallResponse>(res, 'SDK upload failed');
  },

  ecosystemSdkLink: (body: { id: 'appstudio' | 'spid3r_web'; target: string; version?: string }) =>
    post<SdkActionStateResponse>('/api/ecosystem/sdk/link', body),

  ecosystemSdkSwitch: (body: { id: 'appstudio' | 'spid3r_web'; version: string }) =>
    post<SdkActionStateResponse>('/api/ecosystem/sdk/switch', body),

  ecosystemSdkDelete: (body: { id: 'appstudio' | 'spid3r_web'; version?: string }) =>
    post<SdkActionStateResponse>('/api/ecosystem/sdk/delete', body),

  storageStatus: () => get<StorageOverviewResponse>('/api/storage/status'),

  storageRelocate: (body: { targetRoot: string; target?: 'all' | 'models' | 'sdk' | 'toolchain'; moveFiles?: boolean }) =>
    post<StorageOverviewResponse>('/api/storage/relocate', body),

  storageResetInsideIde: (moveFiles = true) =>
    post<StorageOverviewResponse>('/api/storage/reset-inside-ide', { moveFiles }),

  storageMigrateLegacy: (deleteSource = false) =>
    post<StorageMigrateResponse>('/api/storage/migrate-legacy', { deleteSource }),

  storageDiscoverModels: (dir?: string) =>
    get<DiscoverModelsResponse>(
      dir && dir.trim() ? `/api/storage/discover-models?dir=${encodeURIComponent(dir.trim())}` : '/api/storage/discover-models'
    ),

  storageAdoptModel: (body: {
    sourcePath: string;
    modelId?: string | null;
    mode: 'move' | 'link' | 'use-in-place';
    overwrite?: boolean;
  }) => post<AdoptModelResponse>('/api/storage/adopt-model', body),

  storagePurge: (body: {
    includeModels?: boolean;
    includeSdks?: boolean;
    includeToolchain?: boolean;
    includeCache?: boolean;
    includeLegacy?: boolean;
  }) => post<StoragePurgeResponse>('/api/storage/purge', body),

  toolchainStatus: () => get<ToolchainStatusResponse>('/api/toolchain/status'),

  toolchainRescan: () => post<ToolchainStatusResponse>('/api/toolchain/rescan', {}),

  toolchainCheck: (indexUrl?: string) => post<ToolchainStatusResponse>('/api/toolchain/check', { indexUrl }),

  toolchainInstall: (body: { url?: string; version?: string; sha256?: string; indexUrl?: string }) =>
    post<ToolchainActionResponse>('/api/toolchain/install', body),

  toolchainUpload: async (body: { file: File; version?: string }) => {
    const qs = new URLSearchParams({ filename: body.file.name });
    if (body.version?.trim()) qs.set('version', body.version.trim());
    const res = await fetch(`/api/toolchain/upload?${qs.toString()}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: body.file,
    });
    return parseJsonResponse<ToolchainActionResponse>(res, 'Toolchain upload failed');
  },

  toolchainLink: (targetPath: string) => post<ToolchainActionResponse>('/api/toolchain/link', { targetPath }),

  toolchainSwitch: (version: string) => post<ToolchainActionResponse>('/api/toolchain/switch', { version }),

  toolchainDelete: (version?: string) => post<ToolchainActionResponse>('/api/toolchain/delete', { version }),

  deleteAiProvider: (providerId: string) =>
    post<{ ok: boolean; providers?: Array<Record<string, unknown>> }>('/api/ai/providers/delete', { providerId }),

  aiSettings: () => get<{ ok: boolean; settings: Record<string, unknown> }>('/api/ai/settings'),

  saveAiSettings: (patch: Record<string, unknown>) =>
    post<{ ok: boolean; settings: Record<string, unknown> }>('/api/ai/settings', patch),

  aiPatch: async (body: { baseline: string; proposed: string; hintStart?: number; hintEnd?: number; mode?: string }) => {
    const res = await fetch('/api/ai/patch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    try {
      return JSON.parse(text) as {
        ok: boolean;
        text?: string;
        start?: number;
        end?: number;
        original?: string;
        replacement?: string;
        strategy?: string;
        error?: string;
      };
    } catch {
      throw new Error(`Patch failed (HTTP ${res.status} ${res.statusText || 'error'})`);
    }
  },

  gitStatus: () => get<GitStatusResponse>('/api/git/status'),

  gitDiff: (path: string, staged = false) =>
    get<GitDiffResponse>(`/api/git/diff?path=${encodeURIComponent(path)}&staged=${staged ? '1' : '0'}`),

  gitStage: (paths?: string | string[], all = false) =>
    post<GitStatusResponse>('/api/git/stage', { paths, all }),

  gitUnstage: (paths?: string | string[], all = false) =>
    post<GitStatusResponse>('/api/git/unstage', { paths, all }),

  gitDiscard: (path: string) =>
    post<GitStatusResponse>('/api/git/discard', { path }),

  gitCommit: (message: string) =>
    post<GitStatusResponse>('/api/git/commit', { message }),

  gitInit: () =>
    post<GitStatusResponse>('/api/git/init', {}),
};

export interface GitFileEntry {
  path: string;
  code: string;
  x: string;
  y: string;
}

export interface GitStatusResponse {
  ok: boolean;
  isRepo: boolean;
  gitAvailable: boolean;
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  staged: GitFileEntry[];
  unstaged: GitFileEntry[];
  untracked: GitFileEntry[];
  totalChanges: number;
  output?: string;
}

export interface GitDiffResponse {
  ok: boolean;
  path: string;
  staged: boolean;
  original: string;
  modified: string;
  diff: string;
}

/** WebSocket URL for a bridge endpoint, matching the page's host. */
export function wsUrl(path: string): string {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  // In dev the Vite server proxies these paths to the bridge.
  return `${proto}//${location.host}${path}`;
}

export interface StreamHandlers {
  onStart?: (argv: string[]) => void;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  onExit?: (code: number, durationMs?: number) => void;
}

/** Streaming execution with cancellation, for long-running programs. */
export function streamExec(
  request: {
    action: string;
    file: string;
    engine?: string;
    jit?: string;
    extra?: string[];
    env?: Record<string, string>;
  },
  handlers: StreamHandlers
): { kill: () => void; close: () => void } {
  const ws = new WebSocket(wsUrl('/exec'));
  let exited = false;

  ws.onopen = () => ws.send(JSON.stringify({ type: 'start', ...request }));
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    switch (msg.type) {
      case 'start':
        handlers.onStart?.(msg.argv || []);
        break;
      case 'stdout':
        handlers.onStdout?.(msg.data);
        break;
      case 'stderr':
        handlers.onStderr?.(msg.data);
        break;
      case 'exit':
        exited = true;
        handlers.onExit?.(msg.code, msg.durationMs);
        try {
          ws.close();
        } catch {
          /* already closing */
        }
        break;
    }
  };
  ws.onerror = () => {
    if (!exited) {
      exited = true;
      handlers.onStderr?.('Execution connection error — is the bridge running?\n');
      handlers.onExit?.(-1);
    }
  };
  ws.onclose = () => {
    if (!exited) {
      exited = true;
      handlers.onStderr?.('Execution connection closed unexpectedly.\n');
      handlers.onExit?.(-1);
    }
  };

  return {
    kill: () => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ type: 'kill' })),
    close: () => ws.close(),
  };
}

/** Parses `spid3r check --json` output (JSON Lines, one diagnostic per line). */
export interface Diagnostic {
  severity: 'error' | 'warning' | 'info' | 'hint';
  code: string;
  phase: string;
  lint: string | null;
  message: string;
  file: string;
  line: number;
  col: number;
  len: number;
  help: string | null;
  /**
   * Which producer reported this. The language server and the compiler's
   * `check` pass are independent and disagree on details (the LSP sees the
   * unsaved buffer, `check` sees what is on disk), so they are kept in
   * separate buckets instead of overwriting each other.
   */
  source?: 'lsp' | 'check';
}

/**
 * Parses `spid3r check --json` output.
 *
 * Two shapes exist: current Spid3r (1.7+) emits ONE envelope object
 * `{ ok, diagnostics: [...] }`, while older builds emitted JSON Lines, one
 * diagnostic per line. Treating the envelope as a diagnostic pushed an object
 * with no `message` into the reducer, which threw on `.replace` and unmounted
 * the whole IDE on save. Both shapes are accepted and normalised here.
 */
export function parseCheckJsonl(stdout: string): Diagnostic[] {
  const out: Diagnostic[] = [];
  const pushDiagnostic = (raw: unknown) => {
    if (!raw || typeof raw !== 'object') return;
    const d = raw as Record<string, unknown>;
    if (typeof d.message !== 'string') return;
    out.push({
      severity:
        d.severity === 'warning' || d.severity === 'info' || d.severity === 'hint'
          ? d.severity
          : 'error',
      code: String(d.code ?? ''),
      phase: String(d.phase ?? 'parser'),
      lint: d.lint == null ? null : String(d.lint),
      message: d.message,
      file: String(d.file ?? ''),
      line: Number(d.line) || 1,
      col: Number(d.col) || 1,
      len: Number(d.len) || 0,
      help: d.help == null ? null : String(d.help),
      ...(d.source === 'lsp' || d.source === 'check' ? { source: d.source } : {}),
    });
  };
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.diagnostics)) {
        for (const d of parsed.diagnostics) pushDiagnostic(d);
      } else {
        pushDiagnostic(parsed);
      }
    } catch {
      /* partial line from a killed process */
    }
  }
  return out;
}

export interface ProfileRow {
  count: number;
  percent: number;
  opcode: string;
}

/** Parses the `--prof` table into rows. */
export function parseProfile(stdout: string): { instructions: number; rows: ProfileRow[] } {
  const rows: ProfileRow[] = [];
  let instructions = 0;
  // Only trust rows after the profiler header. Program output can contain lines
  // that look like table rows ("5 10.0% foo") and would otherwise be counted as
  // opcodes.
  let inTable = false;

  for (const line of stdout.split('\n')) {
    if (/^=+\s*.*profile\s*=+/i.test(line.trim())) {
      inTable = true;
      continue;
    }
    if (!inTable) continue;

    const ins = /^instructions:\s*(\d+)/.exec(line);
    if (ins) {
      instructions = Number(ins[1]);
      continue;
    }
    const m = /^\s*(\d+)\s+([\d.]+)%\s+(\S+)\s*$/.exec(line);
    if (m) rows.push({ count: Number(m[1]), percent: Number(m[2]), opcode: m[3] });
  }

  return { instructions, rows };
}

/** Parses `--coverage` output: file-level totals only. */
export function parseCoverage(stdout: string): Array<{ file: string; percent: number; covered: number; total: number }> {
  const out: Array<{ file: string; percent: number; covered: number; total: number }> = [];
  for (const line of stdout.split('\n')) {
    const m = /^\s*([\d.]+)%\s+(\d+)\/(\d+)\s+(.+?)\s*$/.exec(line);
    if (m) {
      out.push({ percent: Number(m[1]), covered: Number(m[2]), total: Number(m[3]), file: m[4] });
    }
  }
  return out;
}

export interface DisasmSection {
  title: string;
  bytes: number;
  instructions: Array<{ offset: string; text: string }>;
}

/** Parses `spid3r disasm` output into sections of instructions. */
export function parseDisasm(stdout: string): DisasmSection[] {
  const sections: DisasmSection[] = [];
  let current: DisasmSection | null = null;

  for (const line of stdout.split('\n')) {
    const header = /^==\s+(.+?)\s+\((\d+)\s+bytes\)\s+==$/.exec(line.trim());
    if (header) {
      // The compiler prints a full path; the pane only needs the file name.
      const raw = header[1];
      const name = raw.split(/[\\/]/).pop() || raw;
      current = { title: name, bytes: Number(header[2]), instructions: [] };
      sections.push(current);
      continue;
    }
    const inst = /^\s*([0-9a-fA-F]+):\s+(.*)$/.exec(line);
    if (inst && current) {
      current.instructions.push({ offset: inst[1], text: inst[2] });
    }
  }

  return sections;
}
