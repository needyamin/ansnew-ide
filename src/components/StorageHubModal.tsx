import { useCallback, useEffect, useRef, useState } from 'react';
import { AiClient, type AiModelInfo, type DownloadProgress, type ProviderInfo } from '../lib/ai';
import { api, type SdkEntryStatus, type SdkManagerState, type StorageOverviewResponse } from '../lib/api';
import { Codicon } from './icons';

export type StorageHubTab = 'storage' | 'sdks' | 'models';

interface Props {
  ai: AiClient | null;
  initialTab?: StorageHubTab;
  onClose: () => void;
  onToast: (message: string, kind?: 'info' | 'error' | 'success' | 'warning') => void;
  onOpenModelDownloader: () => void;
  onOpenToolchain?: () => void;
  onRefreshEcosystem?: () => Promise<void>;
}

function fmtBytes(n?: number): string {
  if (!n || n <= 0) return '0 B';
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(0)} KB`;
  return `${n} B`;
}

export function StorageHubModal({
  ai,
  initialTab = 'storage',
  onClose,
  onToast,
  onOpenModelDownloader,
  onOpenToolchain,
  onRefreshEcosystem,
}: Props) {
  const [tab, setTab] = useState<StorageHubTab>(initialTab);
  const [storage, setStorage] = useState<StorageOverviewResponse | null>(null);
  const [sdkState, setSdkState] = useState<SdkManagerState | null>(null);
  const [models, setModels] = useState<AiModelInfo[]>([]);
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [confirmProviderId, setConfirmProviderId] = useState<string | null>(null);
  const [modelsDir, setModelsDir] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Storage relocate inputs
  const [relocatePath, setRelocatePath] = useState('');
  const [relocateTarget, setRelocateTarget] = useState<'all' | 'models' | 'sdk' | 'toolchain'>('all');
  const [moveFiles, setMoveFiles] = useState(true);
  const [confirmPurge, setConfirmPurge] = useState(false);

  // SDK link & upload inputs keyed by SDK id
  const [linkInputs, setLinkInputs] = useState<Record<string, string>>({ appstudio: '', spid3r_web: '' });
  const [linkVersions, setLinkVersions] = useState<Record<string, string>>({ appstudio: '', spid3r_web: '' });
  const fileInputsRef = useRef<Record<string, HTMLInputElement | null>>({});

  // Two-step model delete confirm + inline verify/download state
  const [confirmModelId, setConfirmModelId] = useState<string | null>(null);
  const [modelVerdicts, setModelVerdicts] = useState<Record<string, string>>({});
  const [downloadingModelId, setDownloadingModelId] = useState<string | null>(null);
  const [dlProgress, setDlProgress] = useState<DownloadProgress | null>(null);
  const cancelDlRef = useRef<(() => void) | null>(null);

  const refreshAll = useCallback(async () => {
    try {
      const [st, sdk, mdl] = await Promise.all([
        api.storageStatus(),
        api.ecosystemSdkStatus(),
        AiClient.fetchModels().catch(() => null),
      ]);
      setStorage(st);
      setSdkState(sdk);
      if (mdl) {
        setModels(mdl.models);
        setProviders(mdl.providers ?? []);
        setModelsDir(mdl.dir);
      }
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const notifySdkChanged = async () => {
    window.dispatchEvent(new Event('spid3r:sdk-changed'));
    await onRefreshEcosystem?.();
  };

  const handleRelocate = async () => {
    if (!relocatePath.trim()) {
      onToast('Enter an absolute destination folder path.', 'warning');
      return;
    }
    setBusy('relocate');
    try {
      const next = await api.storageRelocate({
        targetRoot: relocatePath.trim(),
        target: relocateTarget,
        moveFiles,
      });
      setStorage(next);
      setRelocatePath('');
      await Promise.all([refreshAll(), notifySdkChanged()]);
      onToast(`Storage relocated to ${relocatePath.trim()}`, 'success');
    } catch (err) {
      onToast(`Relocation failed: ${(err as Error).message}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  const handleResetInsideIde = async () => {
    setBusy('reset');
    try {
      const next = await api.storageResetInsideIde(moveFiles);
      setStorage(next);
      await Promise.all([refreshAll(), notifySdkChanged()]);
      onToast('All IDE models & SDKs moved inside IDE folder.', 'success');
    } catch (err) {
      onToast(`Reset failed: ${(err as Error).message}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  const handleMigrateLegacy = async (deleteSource: boolean) => {
    setBusy('migrate');
    try {
      const res = await api.storageMigrateLegacy(deleteSource);
      setStorage(res.overview);
      await Promise.all([refreshAll(), notifySdkChanged()]);
      onToast(`Migrated ${res.movedCount} model(s) (${fmtBytes(res.movedBytes)}) inside IDE.`, 'success');
    } catch (err) {
      onToast(`Migration failed: ${(err as Error).message}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  const handlePurge = async () => {
    if (!confirmPurge) {
      setConfirmPurge(true);
      setTimeout(() => setConfirmPurge(false), 5000);
      return;
    }
    setConfirmPurge(false);
    setBusy('purge');
    try {
      const res = await api.storagePurge({
        includeModels: true,
        includeSdks: true,
        includeToolchain: true,
        includeCache: true,
        includeLegacy: false,
      });
      setStorage(res.overview);
      window.dispatchEvent(new Event('spid3r:ai-models-changed'));
      window.dispatchEvent(new Event('spid3r:toolchain-changed'));
      await Promise.all([refreshAll(), notifySdkChanged()]);
      onToast(`Cleaned IDE data — freed ${fmtBytes(res.freedBytes)}.`, 'success');
    } catch (err) {
      onToast(`Purge failed: ${(err as Error).message}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  const handleUploadSdk = async (id: 'appstudio' | 'spid3r_web', file: File) => {
    setBusy(`upload:${id}`);
    try {
      const res = await api.ecosystemSdkUpload({
        id,
        file,
        version: linkVersions[id] || undefined,
      });
      setSdkState(res.state);
      setLinkVersions((v) => ({ ...v, [id]: '' }));
      await Promise.all([refreshAll(), notifySdkChanged()]);
      onToast(`Uploaded & activated ${id} v${res.installed?.version}`, 'success');
    } catch (err) {
      onToast(`Upload failed: ${(err as Error).message}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  const handleLinkSdk = async (id: 'appstudio' | 'spid3r_web') => {
    const target = (linkInputs[id] || '').trim();
    if (!target) {
      onToast('Enter a local SDK folder path or HTTPS archive URL.', 'warning');
      return;
    }
    setBusy(`link:${id}`);
    try {
      const res = await api.ecosystemSdkLink({
        id,
        target,
        version: linkVersions[id]?.trim() || undefined,
      });
      setSdkState(res.state);
      setLinkInputs((v) => ({ ...v, [id]: '' }));
      setLinkVersions((v) => ({ ...v, [id]: '' }));
      await Promise.all([refreshAll(), notifySdkChanged()]);
      onToast(`Linked ${id} (${res.state.sdks[id].source})`, 'success');
    } catch (err) {
      onToast(`Link failed: ${(err as Error).message}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  const handleSwitchSdk = async (id: 'appstudio' | 'spid3r_web', version: string) => {
    setBusy(`switch:${id}`);
    try {
      const res = await api.ecosystemSdkSwitch({ id, version });
      setSdkState(res.state);
      await notifySdkChanged();
      onToast(`${id} switched to ${version}`, 'success');
    } catch (err) {
      onToast(`Switch failed: ${(err as Error).message}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  const handleDeleteSdkVersion = async (id: 'appstudio' | 'spid3r_web', version: string) => {
    setBusy(`del:${id}:${version}`);
    try {
      const res = await api.ecosystemSdkDelete({ id, version });
      setSdkState(res.state);
      await Promise.all([refreshAll(), notifySdkChanged()]);
      onToast(
        version === 'linked'
          ? `Unlinked ${id}`
          : `Deleted ${id} (${version}) — freed ${fmtBytes(res.freedBytes)}`,
        'info'
      );
    } catch (err) {
      onToast(`Delete failed: ${(err as Error).message}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  const handleDeleteModel = async (m: AiModelInfo) => {
    if (!ai) return;
    if (confirmModelId !== m.id) {
      setConfirmModelId(m.id);
      setTimeout(() => setConfirmModelId(null), 5000);
      return;
    }
    setConfirmModelId(null);
    setBusy(`del-model:${m.id}`);
    ai.deleteModel(m.id, {
      onDone: (res) => {
        setBusy(null);
        window.dispatchEvent(new Event('spid3r:ai-models-changed'));
        onToast(`Deleted ${m.id} — freed ${fmtBytes(res.deleted?.freedBytes)}`, 'success');
        void refreshAll();
      },
      onError: (msg) => {
        setBusy(null);
        onToast(`Delete failed: ${msg}`, 'error');
      },
      onCancelled: () => setBusy(null),
    });
  };

  const handleVerifyModel = async (m: AiModelInfo) => {
    if (!ai) return;
    setModelVerdicts((v) => ({ ...v, [m.id]: 'hashing SHA-256…' }));
    try {
      const res = await ai.verifyModel(m.id);
      setModelVerdicts((v) => ({
        ...v,
        [m.id]: res.ok
          ? 'SHA-256 matches the manifest'
          : `mismatch — ${res.reason ?? `${res.actual?.slice(0, 12)}… vs ${res.expected?.slice(0, 12)}…`}`,
      }));
    } catch (err) {
      setModelVerdicts((v) => ({ ...v, [m.id]: `verify failed: ${(err as Error).message}` }));
    }
  };

  const handleDownloadModel = (m: AiModelInfo) => {
    if (!ai || downloadingModelId) return;
    setDownloadingModelId(m.id);
    setDlProgress({ phase: 'downloading', receivedBytes: 0, totalBytes: m.manifestBytes });
    const handle = ai.download(m.id, {
      onProgress: (p) => setDlProgress(p),
      onDone: (res) => {
        setDownloadingModelId(null);
        setDlProgress(null);
        cancelDlRef.current = null;
        window.dispatchEvent(new Event('spid3r:ai-models-changed'));
        onToast(`${m.id} installed and verified (${fmtBytes(res.bytes)})`, 'success');
        void refreshAll();
      },
      onError: (msg) => {
        setDownloadingModelId(null);
        setDlProgress(null);
        cancelDlRef.current = null;
        onToast(`Download failed: ${msg}`, 'error');
        void refreshAll();
      },
      onCancelled: () => {
        setDownloadingModelId(null);
        setDlProgress(null);
        cancelDlRef.current = null;
        onToast('Download cancelled — partial file preserved.', 'info');
      },
    });
    cancelDlRef.current = handle.cancel;
  };

  const handleDeleteProvider = async (p: ProviderInfo) => {
    if (confirmProviderId !== p.id) {
      setConfirmProviderId(p.id);
      setTimeout(() => setConfirmProviderId(null), 5000);
      return;
    }
    setConfirmProviderId(null);
    setBusy(`del-provider:${p.id}`);
    try {
      const res = await api.deleteAiProvider(p.id);
      setProviders((res.providers as unknown as ProviderInfo[]) ?? []);
      window.dispatchEvent(new Event('spid3r:ai-models-changed'));
      onToast(`Deleted ${p.label}`, 'success');
      void refreshAll();
    } catch (err) {
      onToast(`Delete failed: ${(err as Error).message}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  const sdkList: SdkEntryStatus[] = sdkState ? [sdkState.sdks.appstudio, sdkState.sdks.spid3r_web] : [];

  return (
    <div className="scrim" onClick={onClose}>
      <div className="modal modal--hub" onClick={(e) => e.stopPropagation()} data-testid="storage-hub">
        <div className="modal__head">
          <div>
            <div className="modal__title">Storage, AI Models &amp; SDK Hub</div>
            <div className="modal__sub">
              Portable self-contained IDE storage — upload, link, switch, relocate, or cleanly purge everything in one place.
            </div>
          </div>
          <button className="mini" onClick={onClose}>
            Close
          </button>
        </div>

        <div className="hub__tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'storage'}
            className={`hub__tab${tab === 'storage' ? ' hub__tab--active' : ''}`}
            onClick={() => setTab('storage')}
          >
            <Codicon name="database" size={13} />
            <span>Storage &amp; Relocate</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'sdks'}
            className={`hub__tab${tab === 'sdks' ? ' hub__tab--active' : ''}`}
            onClick={() => setTab('sdks')}
          >
            <Codicon name="layers" size={13} />
            <span>AppStudio &amp; Web SDKs</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'models'}
            className={`hub__tab${tab === 'models' ? ' hub__tab--active' : ''}`}
            onClick={() => setTab('models')}
          >
            <Codicon name="hubot" size={13} />
            <span>Local AI Models</span>
          </button>
        </div>

        <div className="modal__body">
          {error && <div className="modal__error">{error}</div>}

          {tab === 'storage' && storage && (
            <>
              <div className="hub__summary">
                <div className="hub__stat">
                  <span className="hub__stat-label">Mode</span>
                  <span className={`hub__pill${storage.allInsideIde ? ' hub__pill--ok' : ' hub__pill--warn'}`}>
                    {storage.allInsideIde ? 'INSIDE IDE (PORTABLE)' : 'CUSTOM LOCATION'}
                  </span>
                </div>
                <div className="hub__stat">
                  <span className="hub__stat-label">AI Models</span>
                  <span className="hub__stat-val">{fmtBytes(storage.sizes.models)}</span>
                </div>
                <div className="hub__stat">
                  <span className="hub__stat-label">SDKs</span>
                  <span className="hub__stat-val">{fmtBytes(storage.sizes.sdk)}</span>
                </div>
                <div className="hub__stat">
                  <span className="hub__stat-label">Toolchain</span>
                  <span className="hub__stat-val">{fmtBytes(storage.sizes.toolchain)}</span>
                </div>
                <div className="hub__stat">
                  <span className="hub__stat-label">Total Used</span>
                  <span className="hub__stat-val">{fmtBytes(storage.sizes.total)}</span>
                </div>
              </div>

              <div className="hub__card">
                <div className="hub__row" style={{ justifyContent: 'space-between' }}>
                  <div className="hub__card-title" style={{ margin: 0 }}>Active Paths</div>
                  {onOpenToolchain && (
                    <button
                      className="mini"
                      onClick={() => {
                        onClose();
                        onOpenToolchain();
                      }}
                    >
                      Manage Spid3r Toolchain…
                    </button>
                  )}
                </div>
                <div className="hub__pathrow">
                  <span>Models:</span>
                  <code>{storage.modelsDir}</code>
                </div>
                <div className="hub__pathrow">
                  <span>SDKs:</span>
                  <code>{storage.sdkDir}</code>
                </div>
                <div className="hub__pathrow">
                  <span>Toolchain:</span>
                  <code>{storage.toolchainDir}</code>
                </div>
                <div className="hub__pathrow">
                  <span>Portable Root:</span>
                  <code>{storage.insideIdeRoot}</code>
                </div>
              </div>

              {storage.legacyModels.exists && (
                <div className="hub__legacy">
                  <div>
                    <strong>Existing AppData Models Detected ({fmtBytes(storage.legacyModels.bytes)})</strong>
                    <div className="hub__muted">{storage.legacyModels.path}</div>
                  </div>
                  <div className="hub__row">
                    <button
                      className="vsbutton"
                      disabled={Boolean(busy)}
                      onClick={() => void handleMigrateLegacy(true)}
                    >
                      Move Inside IDE Folder
                    </button>
                    <button
                      className="vsbutton vsbutton--secondary"
                      disabled={Boolean(busy)}
                      onClick={() => void handleMigrateLegacy(false)}
                    >
                      Copy Inside IDE
                    </button>
                  </div>
                </div>
              )}

              <div className="hub__card">
                <div className="hub__card-title">Relocate Storage Directory</div>
                <div className="hub__row">
                  <input
                    className="vsinput hub__grow"
                    placeholder="Absolute path (e.g. D:\Spid3rData or /opt/spid3r-data)"
                    value={relocatePath}
                    onChange={(e) => setRelocatePath(e.target.value)}
                    disabled={Boolean(busy)}
                  />
                  <select
                    className="vsselect"
                    aria-label="Relocation scope"
                    value={relocateTarget}
                    onChange={(e) => setRelocateTarget(e.target.value as 'all' | 'models' | 'sdk' | 'toolchain')}
                    disabled={Boolean(busy)}
                  >
                    <option value="all">All (Models + SDKs + Toolchain)</option>
                    <option value="models">AI Models Only</option>
                    <option value="sdk">SDKs Only</option>
                    <option value="toolchain">Spid3r Toolchain Only</option>
                  </select>
                </div>
                <label className="ecoview__toggle">
                  <input
                    type="checkbox"
                    checked={moveFiles}
                    onChange={(e) => setMoveFiles(e.target.checked)}
                    disabled={Boolean(busy)}
                  />
                  <span>Move existing weights &amp; SDK files to destination</span>
                </label>
                <div className="hub__row">
                  <button className="vsbutton" disabled={Boolean(busy)} onClick={() => void handleRelocate()}>
                    {busy === 'relocate' ? 'Relocating…' : 'Relocate Storage'}
                  </button>
                  {!storage.allInsideIde && (
                    <button
                      className="vsbutton vsbutton--secondary"
                      disabled={Boolean(busy)}
                      onClick={() => void handleResetInsideIde()}
                    >
                      {busy === 'reset' ? 'Moving Inside IDE…' : 'Move Back Inside IDE'}
                    </button>
                  )}
                </div>
              </div>

              <div className="hub__card hub__card--danger">
                <div className="hub__card-title">Clean Uninstall / Purge IDE Data</div>
                <div className="hub__muted">
                  Removes downloaded AI weights, uploaded/OTA SDK packages, and caches from active IDE storage so uninstall leaves no leftovers. Bundled SDKs remain intact.
                </div>
                <div className="hub__row">
                  <button
                    className={`vsbutton ${confirmPurge ? 'vsbutton--danger' : 'vsbutton--secondary'}`}
                    disabled={Boolean(busy)}
                    onClick={() => void handlePurge()}
                  >
                    <Codicon name="trash" size={13} />
                    <span>
                      {busy === 'purge'
                        ? 'Purging…'
                        : confirmPurge
                          ? `Confirm Clean Purge (${fmtBytes(storage.sizes.total)})`
                          : 'Purge All Downloaded Models & SDKs'}
                    </span>
                  </button>
                </div>
              </div>
              {providers.length > 0 && (
                <div style={{ marginTop: 8 }}>
                  <div className="runview__section-title" style={{ marginBottom: 6 }}>
                    CUSTOM APIs ({providers.length})
                  </div>
                  {providers.map((p) => (
                    <div key={p.id} className="model-row" style={{ marginBottom: 6 }}>
                      <div className="model-row__main">
                        <div className="model-row__title">
                          {p.label}
                          <span className="model-row__badge">api</span>
                        </div>
                        <div className="model-row__meta">
                          {p.model} · {p.hasKey ? `key ${p.keyHint}` : 'no key'}
                        </div>
                      </div>
                      <div className="model-row__actions">
                        <button
                          className="mini"
                          style={confirmProviderId === p.id ? { color: 'var(--error)' } : undefined}
                          disabled={Boolean(busy)}
                          onClick={() => void handleDeleteProvider(p)}
                        >
                          {confirmProviderId === p.id ? 'confirm delete' : 'Delete'}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}

          {tab === 'sdks' && (
            <>
              {sdkList.map((entry) => (
                <div key={entry.id} className="hub__card">
                  <div className="sdkcard__head">
                    <span className="hub__card-title" style={{ margin: 0 }}>
                      {entry.name} — v{entry.version}
                    </span>
                    <span className={`sdkcard__source sdkcard__source--${entry.source}`}>
                      {entry.source.toUpperCase()}
                    </span>
                  </div>
                  <div className="hub__pathrow">
                    <span>Active:</span>
                    <code>{entry.path}</code>
                  </div>

                  <div className="hub__row">
                    <input
                      ref={(el) => {
                        fileInputsRef.current[entry.id] = el;
                      }}
                      type="file"
                      accept=".tar.gz,.tgz,.zip"
                      style={{ display: 'none' }}
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        e.target.value = '';
                        if (f) void handleUploadSdk(entry.id, f);
                      }}
                    />
                    <input
                      className="vsinput"
                      style={{ width: 120 }}
                      placeholder="Version (opt)"
                      value={linkVersions[entry.id] || ''}
                      onChange={(e) => setLinkVersions((v) => ({ ...v, [entry.id]: e.target.value }))}
                      disabled={Boolean(busy)}
                    />
                    <button
                      className="vsbutton vsbutton--secondary"
                      disabled={Boolean(busy)}
                      onClick={() => fileInputsRef.current[entry.id]?.click()}
                    >
                      <Codicon name="cloud-upload" size={13} />
                      <span>{busy === `upload:${entry.id}` ? 'Uploading…' : 'Upload .zip / .tar.gz'}</span>
                    </button>
                    {entry.source !== 'bundled' && (
                      <button
                        className="vsbutton vsbutton--secondary"
                        disabled={Boolean(busy)}
                        onClick={() => void handleSwitchSdk(entry.id, 'bundled')}
                      >
                        Use Bundled (v{entry.bundledVersion})
                      </button>
                    )}
                  </div>

                  <div className="hub__row">
                    <input
                      className="vsinput hub__grow"
                      placeholder="Local SDK folder path or https://...tar.gz URL"
                      value={linkInputs[entry.id] || ''}
                      onChange={(e) => setLinkInputs((v) => ({ ...v, [entry.id]: e.target.value }))}
                      disabled={Boolean(busy)}
                    />
                    <button
                      className="vsbutton"
                      disabled={Boolean(busy)}
                      onClick={() => void handleLinkSdk(entry.id)}
                    >
                      <Codicon name="link" size={13} />
                      <span>{busy === `link:${entry.id}` ? 'Linking…' : 'Link SDK'}</span>
                    </button>
                    {entry.source === 'linked' && (
                      <button
                        className="vsbutton vsbutton--secondary"
                        disabled={Boolean(busy)}
                        onClick={() => void handleDeleteSdkVersion(entry.id, 'linked')}
                      >
                        Unlink
                      </button>
                    )}
                  </div>

                  {(entry.installedVersions?.length || 0) > 0 && (
                    <div className="hub__versions">
                      {entry.installedVersions!.map((ver) => (
                        <div key={ver.version} className="hub__ver-row">
                          <span>
                            v{ver.version} ({fmtBytes(ver.bytes)})
                            {ver.active && <strong className="hub__ver-active"> · ACTIVE</strong>}
                          </span>
                          <div className="hub__ver-actions">
                            {!ver.active && (
                              <button
                                className="mini"
                                disabled={Boolean(busy)}
                                onClick={() => void handleSwitchSdk(entry.id, ver.version)}
                              >
                                Use
                              </button>
                            )}
                            <button
                              className="mini"
                              disabled={Boolean(busy)}
                              onClick={() => void handleDeleteSdkVersion(entry.id, ver.version)}
                            >
                              Delete
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ))}
              {providers.length > 0 && (
                <div style={{ marginTop: 8 }}>
                  <div className="runview__section-title" style={{ marginBottom: 6 }}>
                    CUSTOM APIs ({providers.length})
                  </div>
                  {providers.map((p) => (
                    <div key={p.id} className="model-row" style={{ marginBottom: 6 }}>
                      <div className="model-row__main">
                        <div className="model-row__title">
                          {p.label}
                          <span className="model-row__badge">api</span>
                        </div>
                        <div className="model-row__meta">
                          {p.model} · {p.hasKey ? `key ${p.keyHint}` : 'no key'}
                        </div>
                      </div>
                      <div className="model-row__actions">
                        <button
                          className="mini"
                          style={confirmProviderId === p.id ? { color: 'var(--error)' } : undefined}
                          disabled={Boolean(busy)}
                          onClick={() => void handleDeleteProvider(p)}
                        >
                          {confirmProviderId === p.id ? 'confirm delete' : 'Delete'}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}

          {tab === 'models' && (
            <>
              <div className="hub__card">
                <div className="hub__row" style={{ justifyContent: 'space-between' }}>
                  <div>
                    <div className="hub__card-title" style={{ marginBottom: 2 }}>
                      Local AI Weights ({fmtBytes(storage?.sizes.models)})
                    </div>
                    <div className="hub__muted">{modelsDir || storage?.modelsDir || 'Unknown'}</div>
                  </div>
                  <button
                    className="vsbutton"
                    onClick={() => {
                      onClose();
                      onOpenModelDownloader();
                    }}
                  >
                    <Codicon name="cloud-download" size={13} />
                    <span>Open Model Downloader…</span>
                  </button>
                </div>
              </div>

              {models
                .filter((m) => m.backend !== 'remote' && !m.id.startsWith('custom:'))
                .map((m) => {
                const isDl = downloadingModelId === m.id;
                const dlPct = dlProgress?.totalBytes
                  ? Math.min(100, Math.round(((dlProgress.receivedBytes ?? 0) / dlProgress.totalBytes) * 100))
                  : null;
                return (
                <div key={m.id} className="model-row">
                  <div className="model-row__main">
                    <div className="model-row__title">
                      {m.id}
                      <span className="model-row__badge">{(m.tasks ?? [m.task]).join(' + ')}</span>
                      {m.quant && <span className="model-row__badge">{m.quant}</span>}
                    </div>
                    <div className="model-row__meta">
                      {fmtBytes(m.present ? m.sizeBytes : m.manifestBytes)} · ctx {m.contextTokens} ·{' '}
                      {m.present ? 'installed' : 'not installed'}
                    </div>
                    {modelVerdicts[m.id] && <div className="model-row__verdict">{modelVerdicts[m.id]}</div>}
                    {isDl && dlProgress && (
                      <div className="progress">
                        <div className="progress__bar" style={{ width: `${dlPct ?? 8}%` }} />
                        <span className="progress__label">
                          {dlProgress.phase === 'verifying'
                            ? 'verifying SHA-256…'
                            : `${dlPct != null ? `${dlPct}%` : fmtBytes(dlProgress.receivedBytes)} of ${fmtBytes(dlProgress.totalBytes)}`}
                        </span>
                      </div>
                    )}
                  </div>
                  <div className="model-row__actions">
                    {m.present ? (
                      <>
                        <button
                          className="mini"
                          disabled={Boolean(busy) || Boolean(downloadingModelId) || !ai}
                          onClick={() => void handleVerifyModel(m)}
                        >
                          Verify
                        </button>
                        <button
                          className="mini"
                          style={confirmModelId === m.id ? { color: 'var(--error)' } : undefined}
                          disabled={Boolean(busy) || Boolean(downloadingModelId)}
                          onClick={() => void handleDeleteModel(m)}
                        >
                          {confirmModelId === m.id ? 'confirm delete' : 'Delete'}
                        </button>
                      </>
                    ) : isDl ? (
                      <button className="mini" onClick={() => cancelDlRef.current?.()}>
                        Cancel
                      </button>
                    ) : (
                      <button
                        className="mini mini--primary"
                        disabled={Boolean(busy) || Boolean(downloadingModelId) || !ai}
                        onClick={() => handleDownloadModel(m)}
                      >
                        Download
                      </button>
                    )}
                  </div>
                </div>
                );
              })}
              {providers.length > 0 && (
                <div style={{ marginTop: 8 }}>
                  <div className="runview__section-title" style={{ marginBottom: 6 }}>
                    CUSTOM APIs ({providers.length})
                  </div>
                  {providers.map((p) => (
                    <div key={p.id} className="model-row" style={{ marginBottom: 6 }}>
                      <div className="model-row__main">
                        <div className="model-row__title">
                          {p.label}
                          <span className="model-row__badge">api</span>
                        </div>
                        <div className="model-row__meta">
                          {p.model} · {p.hasKey ? `key ${p.keyHint}` : 'no key'}
                        </div>
                      </div>
                      <div className="model-row__actions">
                        <button
                          className="mini"
                          style={confirmProviderId === p.id ? { color: 'var(--error)' } : undefined}
                          disabled={Boolean(busy)}
                          onClick={() => void handleDeleteProvider(p)}
                        >
                          {confirmProviderId === p.id ? 'confirm delete' : 'Delete'}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>

        <div className="modal__foot">
          <span className="modal__path">
            {storage
              ? `Storage: ${storage.allInsideIde ? 'Inside IDE (.spid3r-data)' : `Mixed / Custom (${storage.modelsDir})`}`
              : 'Loading storage…'}
          </span>
        </div>
      </div>
    </div>
  );
}
