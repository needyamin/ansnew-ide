import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AiClient,
  shortModelName,
  type ActiveDownloadInfo,
  type AiModelInfo,
  type AiSettings,
  type DiskSpaceInfo,
  type DownloadProgress,
} from '../lib/ai';
import { api } from '../lib/api';
import { useFocusTrap } from '../lib/useFocusTrap';
import { DiscoveredModelsPanel } from './DiscoveredModelsPanel';
import type { StorageHubTab } from './StorageHubModal';

/**
 * Local AI model manager — download with resume + SHA-256 verification,
 * friendly labels, 1-click activation, disk-space preflight, and runtime settings.
 */

interface Props {
  ai: AiClient | null;
  /** Optional model id to highlight/focus in the list (never auto-downloads). */
  autoStartId?: string | null;
  activeModelId?: string | null;
  onClose: () => void;
  onToast: (message: string, kind?: 'info' | 'error' | 'success' | 'warning') => void;
  onOpenProviders: () => void;
  onOpenStorageHub?: (tab?: StorageHubTab) => void;
}

const mb = (n?: number) => (n ? `${(n / 1e6).toFixed(0)} MB` : '—');
const gb = (n?: number | null) => (n ? `${(n / 1e9).toFixed(1)} GB` : '—');
const fmtRate = (bps: number) => `${(bps / 1e6).toFixed(1)} MB/s`;
const fmtEta = (sec: number) => {
  if (!Number.isFinite(sec) || sec <= 0) return '—';
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}:${String(ss).padStart(2, '0')}`;
};

function licenceNote(model: AiModelInfo): { short: string; detail: string; gated: boolean } {
  const licence = (model.license || '').toLowerCase();
  if (licence.includes('apache')) {
    return { short: 'Apache-2.0', detail: 'Permissive — may be redistributed with the licence text.', gated: false };
  }
  return { short: model.license || 'unknown', detail: 'Check the licence before redistributing.', gated: true };
}

export function ModelSetup({ ai, autoStartId, activeModelId, onClose, onToast, onOpenProviders, onOpenStorageHub }: Props) {
  const [models, setModels] = useState<AiModelInfo[]>([]);
  const [dir, setDir] = useState('');
  const [diskSpace, setDiskSpace] = useState<DiskSpaceInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [activatingId, setActivatingId] = useState<string | null>(null);
  const [progress, setProgress] = useState<DownloadProgress | null>(null);
  const [remoteDownloads, setRemoteDownloads] = useState<ActiveDownloadInfo[]>([]);
  const [verdicts, setVerdicts] = useState<Record<string, string>>({});
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settings, setSettings] = useState<AiSettings>({
    threads: null,
    contextTokens: 32768,
    temperatureChat: 0.2,
    temperatureCode: 0.05,
    gpuLayers: 0,
    idleStopMinutes: 10,
    autoRepair: true,
  });
  const [savingSettings, setSavingSettings] = useState(false);
  const cancelRef = useRef<(() => void) | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const deleteTimer = useRef<number | null>(null);
  const rateRef = useRef<{ t: number; b: number; rate: number } | null>(null);
  const [rateBps, setRateBps] = useState(0);
  const retriedRef = useRef(false);
  const rowRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useFocusTrap(dialogRef);

  const isLocalModel = (m: AiModelInfo) => m.backend !== 'remote' && !m.id.startsWith('custom:');

  const refresh = useCallback(() => {
    setLoading(true);
    AiClient.fetchModels()
      .then((res) => {
        setModels(res.models.filter(isLocalModel));
        setDir(res.dir);
        if (res.diskSpace) setDiskSpace(res.diskSpace);
        if (res.activeDownloads) setRemoteDownloads(res.activeDownloads);
        if (res.settings) setSettings(res.settings);
        setError(null);
      })
      .catch((err) => {
        setError((err as Error).message);
        if (!retriedRef.current) {
          retriedRef.current = true;
          setTimeout(() => void refresh(), 1500);
        }
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    refresh();
    void api
      .aiSettings()
      .then((res) => {
        if (res?.ok && res.settings) setSettings(res.settings as unknown as AiSettings);
      })
      .catch(() => {});
  }, [refresh]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    if (!autoStartId || !models.length) return;
    rowRefs.current[autoStartId]?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }, [autoStartId, models.length]);

  const startDownload = (model: AiModelInfo) => {
    if (!ai || busyId || remoteDownloads.some((d) => d.modelId === model.id)) return;
    setConfirmDeleteId(null);
    setBusyId(model.id);
    rateRef.current = null;
    setRateBps(0);
    setProgress({ phase: 'downloading', receivedBytes: 0, totalBytes: model.manifestBytes });
    const handle = ai.download(model.id, {
      onProgress: (p) => {
        setProgress(p);
        if (p.phase === 'downloading' && p.receivedBytes != null) {
          const now = Date.now();
          const prev = rateRef.current;
          if (prev && now - prev.t >= 200 && p.receivedBytes >= prev.b) {
            const inst = (p.receivedBytes - prev.b) / ((now - prev.t) / 1000);
            const rate = prev.rate > 0 ? prev.rate * 0.6 + inst * 0.4 : inst;
            rateRef.current = { t: now, b: p.receivedBytes, rate };
            setRateBps(rate);
          } else if (!prev) {
            rateRef.current = { t: now, b: p.receivedBytes, rate: 0 };
          }
        }
      },
      onDone: (result) => {
        setBusyId(null);
        setProgress(null);
        rateRef.current = null;
        setRateBps(0);
        cancelRef.current = null;
        const localList = result.models.filter(isLocalModel);
        setModels(localList.length ? localList : models);
        window.dispatchEvent(new Event('spid3r:ai-models-changed'));
        onToast(`${shortModelName(model.id)} installed and verified (${mb(result.bytes)}).`, 'success');
        refresh();
      },
      onError: (message) => {
        setBusyId(null);
        setProgress(null);
        rateRef.current = null;
        setRateBps(0);
        cancelRef.current = null;
        onToast(`Download failed: ${message}`, 'error');
        refresh();
      },
      onCancelled: () => {
        setBusyId(null);
        setProgress(null);
        rateRef.current = null;
        setRateBps(0);
        cancelRef.current = null;
        onToast('Download cancelled — partial progress is kept and will resume.', 'info');
        refresh();
      },
    });
    cancelRef.current = handle.cancel;
  };

  const activateModel = (model: AiModelInfo) => {
    if (!ai || activatingId || !model.present) return;
    setActivatingId(model.id);
    ai.selectModel(model.id, {
      onDone: () => {
        setActivatingId(null);
        window.dispatchEvent(new Event('spid3r:ai-models-changed'));
        onToast(`Active chat model: ${shortModelName(model.id)}`, 'success');
      },
      onError: (message) => {
        setActivatingId(null);
        onToast(message, 'error');
        refresh();
      },
    });
  };

  const beginConfirmDelete = (id: string) => {
    setConfirmDeleteId(id);
    if (deleteTimer.current) window.clearTimeout(deleteTimer.current);
    deleteTimer.current = window.setTimeout(() => setConfirmDeleteId(null), 5000);
  };

  const removeModel = (model: AiModelInfo) => {
    if (!ai || busyId) return;
    setConfirmDeleteId(null);
    if (deleteTimer.current) window.clearTimeout(deleteTimer.current);
    setBusyId(model.id);
    ai.deleteModel(model.id, {
      onDone: (result) => {
        setBusyId(null);
        const localList = result.models.filter(isLocalModel);
        setModels(localList.length ? localList : models);
        window.dispatchEvent(new Event('spid3r:ai-models-changed'));
        onToast(`${shortModelName(model.id)} deleted — freed ${gb(result.deleted?.freedBytes ?? model.manifestBytes)}.`, 'success');
        refresh();
      },
      onError: (message) => {
        setBusyId(null);
        onToast(`Delete failed: ${message}`, 'error');
        refresh();
      },
      onCancelled: () => setBusyId(null),
    });
  };

  const verify = async (model: AiModelInfo) => {
    if (!ai) return;
    setVerdicts((v) => ({ ...v, [model.id]: 'hashing…' }));
    try {
      const result = await ai.verifyModel(model.id);
      setVerdicts((v) => ({
        ...v,
        [model.id]: result.ok
          ? 'SHA-256 matches the manifest'
          : `mismatch — ${result.reason ?? `${result.actual?.slice(0, 12)}… vs ${result.expected?.slice(0, 12)}…`}`,
      }));
    } catch (err) {
      setVerdicts((v) => ({ ...v, [model.id]: `verify failed: ${(err as Error).message}` }));
    }
  };

  const saveRuntimeSettings = async () => {
    if (savingSettings) return;
    setSavingSettings(true);
    try {
      const res = await api.saveAiSettings(settings as unknown as Record<string, unknown>);
      if (res?.settings) setSettings(res.settings as unknown as AiSettings);
      onToast('AI runtime settings saved (applied on next engine start).', 'success');
    } catch (err) {
      onToast(`Failed to save settings: ${(err as Error).message}`, 'error');
    } finally {
      setSavingSettings(false);
    }
  };

  const pct = progress?.totalBytes
    ? Math.min(100, Math.round(((progress.receivedBytes ?? 0) / progress.totalBytes) * 100))
    : null;
  const etaSec =
    rateBps > 0 && progress?.totalBytes && progress.receivedBytes != null
      ? (progress.totalBytes - progress.receivedBytes) / rateBps
      : null;

  const anyPresent = models.some((m) => m.present);

  return (
    <div
      className="scrim"
      role="dialog"
      aria-modal="true"
      aria-label="Local AI models"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div ref={dialogRef} className="modal" onMouseDown={(e) => e.stopPropagation()} data-testid="model-setup">
        <div className="modal__head">
          <div>
            <div className="modal__title">Local AI models</div>
            <div className="modal__sub">
              {anyPresent
                ? 'Installed models are verified before they load. Nothing leaves this machine.'
                : 'Download a model to enable local AI. Nothing leaves this machine.'}
            </div>
          </div>
          <div className="modal__head-actions">
            <button
              type="button"
              className={`mini${settingsOpen ? ' mini--primary' : ''}`}
              onClick={() => setSettingsOpen((v) => !v)}
              data-testid="model-settings-toggle"
            >
              Settings
            </button>
            <button className="mini" onClick={onClose}>
              Close
            </button>
          </div>
        </div>

        <div className="modal__body">
          {error && (
            <div className="modal__error">
              {error} <button className="mini" onClick={() => refresh()}>Retry</button>
            </div>
          )}

          {settingsOpen && (
            <div className="provider-form" data-testid="model-runtime-settings" style={{ marginBottom: 12 }}>
              <div className="provider-form__title">Engine Runtime Settings</div>
              <div className="provider-form__grid">
                <label className="provider-form__field">
                  <span>CPU Threads (blank = auto)</span>
                  <input
                    type="number"
                    min={1}
                    max={64}
                    value={settings.threads ?? ''}
                    placeholder="Auto"
                    onChange={(e) =>
                      setSettings((s) => ({ ...s, threads: e.target.value ? Number(e.target.value) : null }))
                    }
                  />
                </label>
                <label className="provider-form__field">
                  <span>Context Window</span>
                  <select
                    className="mini"
                    value={settings.contextTokens}
                    onChange={(e) => setSettings((s) => ({ ...s, contextTokens: Number(e.target.value) }))}
                  >
                    <option value={4096}>4,096 tokens</option>
                    <option value={8192}>8,192 tokens</option>
                    <option value={16384}>16,384 tokens</option>
                    <option value={32768}>32,768 tokens</option>
                  </select>
                </label>
                <label className="provider-form__field">
                  <span>Chat Temperature</span>
                  <input
                    type="number"
                    step={0.05}
                    min={0}
                    max={1}
                    value={settings.temperatureChat}
                    onChange={(e) => setSettings((s) => ({ ...s, temperatureChat: Number(e.target.value) }))}
                  />
                </label>
                <label className="provider-form__field">
                  <span>GPU Offload Layers (-ngl)</span>
                  <input
                    type="number"
                    min={0}
                    max={256}
                    value={settings.gpuLayers}
                    onChange={(e) => setSettings((s) => ({ ...s, gpuLayers: Number(e.target.value) || 0 }))}
                    title="0 = CPU-only (default). Set > 0 when using a GPU-enabled llama.cpp build."
                  />
                </label>
              </div>
              <div className="provider-form__actions">
                <button className="mini mini--primary" onClick={() => void saveRuntimeSettings()} disabled={savingSettings}>
                  {savingSettings ? 'Saving…' : 'Save Settings'}
                </button>
              </div>
            </div>
          )}

          <DiscoveredModelsPanel onAdopted={refresh} onToast={onToast} />

          {models.map((m) => {
            const licence = licenceNote(m);
            const activeRemoteDl = remoteDownloads.find((d) => d.modelId === m.id);
            const isBusy = busyId === m.id || Boolean(activeRemoteDl);
            const isActive = activeModelId === m.id;
            const isHighlighted = autoStartId === m.id && !m.present;
            const needBytes = m.manifestBytes ?? 0;
            const lowDisk = !m.present && diskSpace?.freeBytes != null && needBytes > 0 && diskSpace.freeBytes < needBytes + 50 * 1024 * 1024;
            const friendly = shortModelName(m.id);

            return (
              <div
                key={m.id}
                ref={(el) => {
                  rowRefs.current[m.id] = el;
                }}
                className={`model-row${isHighlighted ? ' model-row--highlight' : ''}`}
              >
                <div className="model-row__main">
                  <div className="model-row__title">
                    {friendly}
                    <span className="model-row__id-sub">{m.id}</span>
                    {isActive && <span className="model-row__badge model-row__badge--active">Active</span>}
                    {m.recommended && !isActive && <span className="model-row__badge model-row__badge--active">Recommended</span>}
                    {m.fit === 'heavy' && (
                      <span className="model-row__badge model-row__badge--gated">Heavy for this PC</span>
                    )}
                    {lowDisk && (
                      <span className="model-row__badge model-row__badge--gated" title={`Only ${gb(diskSpace?.freeBytes)} free`}>
                        Low disk space
                      </span>
                    )}
                    <span className="model-row__badge">{(m.tasks ?? [m.task]).join(' + ')}</span>
                    {m.quant && <span className="model-row__badge">{m.quant}</span>}
                    <span className={`model-row__badge${licence.gated ? ' model-row__badge--gated' : ''}`}>{licence.short}</span>
                  </div>
                  <div className="model-row__meta">
                    {mb(m.manifestBytes ?? m.sizeBytes)} · ctx {m.contextTokens.toLocaleString()} · {m.present ? 'installed' : 'not installed'}
                  </div>
                  <div className="model-row__note">{licence.detail}</div>
                  {verdicts[m.id] && <div className="model-row__verdict">{verdicts[m.id]}</div>}
                  {busyId === m.id && progress && (
                    <div className="progress">
                      <div className="progress__bar" style={{ width: `${pct ?? 8}%` }} />
                      <span className="progress__label">
                        {progress.phase === 'verifying'
                          ? 'verifying SHA-256…'
                          : `${pct != null ? `${pct}%` : mb(progress.receivedBytes)} of ${mb(progress.totalBytes)}` +
                            (rateBps > 0 && etaSec != null ? ` · ${fmtRate(rateBps)} · ${fmtEta(etaSec)} left` : '')}
                      </span>
                    </div>
                  )}
                  {busyId !== m.id && activeRemoteDl && (
                    <div className="progress">
                      <div
                        className="progress__bar"
                        style={{
                          width: `${
                            activeRemoteDl.totalBytes
                              ? Math.min(100, Math.round((activeRemoteDl.receivedBytes / activeRemoteDl.totalBytes) * 100))
                              : 12
                          }%`,
                        }}
                      />
                      <span className="progress__label">
                        {activeRemoteDl.phase === 'verifying'
                          ? 'verifying SHA-256…'
                          : `Download in progress (${mb(activeRemoteDl.receivedBytes)} of ${mb(activeRemoteDl.totalBytes)})`}
                      </span>
                    </div>
                  )}
                </div>
                <div className="model-row__actions">
                  {m.present ? (
                    <>
                      <button
                        className={`mini${isActive ? '' : ' mini--primary'}`}
                        onClick={() => activateModel(m)}
                        disabled={isActive || Boolean(activatingId) || Boolean(busyId)}
                      >
                        {activatingId === m.id ? 'Starting…' : isActive ? 'Active' : 'Use'}
                      </button>
                      <button className="mini" onClick={() => void verify(m)} disabled={Boolean(busyId)}>
                        Verify
                      </button>
                      {confirmDeleteId === m.id ? (
                        <button
                          className="mini"
                          style={{ color: 'var(--error)' }}
                          onClick={() => removeModel(m)}
                          title="Second click deletes the weights permanently (also frees any .part from an interrupted download)"
                        >
                          confirm delete
                        </button>
                      ) : (
                        <button
                          className="mini"
                          onClick={() => beginConfirmDelete(m.id)}
                          disabled={Boolean(busyId)}
                          title={`Delete the weights and free ~${gb(m.manifestBytes ?? m.sizeBytes)} of disk`}
                        >
                          Delete
                        </button>
                      )}
                    </>
                  ) : isBusy ? (
                    <button
                      className="mini"
                      onClick={() => {
                        if (cancelRef.current) cancelRef.current();
                        else ai?.cancelDownloadByModel(m.id);
                      }}
                    >
                      Cancel
                    </button>
                  ) : (
                    <button
                      className="mini mini--primary"
                      onClick={() => startDownload(m)}
                      disabled={Boolean(busyId) || lowDisk}
                      title={lowDisk ? 'Not enough free disk space for this model' : `Download ${friendly} (${gb(m.manifestBytes)})`}
                    >
                      Download
                    </button>
                  )}
                </div>
              </div>
            );
          })}

          {!models.length && !error && (
            <div className="empty">{loading ? 'loading the model manifest…' : 'No models in the manifest — is the bridge running?'}</div>
          )}

          <div className="provider-note">
            Have your own API? Chat and Explain (or Generate when enabled) can run on any OpenAI-compatible endpoint —{' '}
            <button className="linkbtn" onClick={onOpenProviders}>
              add it under AI providers
            </button>
            .
          </div>
        </div>

        <div className="modal__foot">
          <span className="modal__path" title={dir}>
            {dir ? `weights: ${dir}` : 'weights directory unknown'}
            {diskSpace?.freeBytes != null ? ` · ${gb(diskSpace.freeBytes)} free` : ''}
          </span>
          {onOpenStorageHub && (
            <button
              className="linkbtn"
              style={{ flexShrink: 0 }}
              onClick={() => {
                onClose();
                onOpenStorageHub('storage');
              }}
            >
              Relocate / Manage Storage…
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
