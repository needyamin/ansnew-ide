import { useCallback, useEffect, useRef, useState } from 'react';
import { AiClient, type AiModelInfo, type DownloadProgress } from '../lib/ai';
import type { StorageHubTab } from './StorageHubModal';

/**
 * First-run model manager — plan.md §14 Phase 8 ("model manager in the
 * installer; first-run model download with resume + verification").
 *
 * This is the only place a model enters the machine, and it says out loud what
 * the plan requires:
 *   - the size before the transfer starts (§4),
 *   - the licence per model, and a gate on redistribution when it is unclear (§4/R5),
 *   - progress that resumes rather than restarts (§4),
 *   - the SHA-256 verdict, and a refusal to install a file that fails it (§13).
 *
 * Nothing here talks to a server the user did not choose: `source` comes from
 * the manifest, and the only network traffic in the whole product is this
 * download.
 */

interface Props {
  ai: AiClient | null;
  /** When set, this model's download starts the moment the inventory arrives. */
  autoStartId?: string | null;
  onClose: () => void;
  onToast: (message: string, kind?: 'info' | 'error' | 'success' | 'warning') => void;
  /** Opens the custom-endpoint manager. Kept separate on purpose — see below. */
  onOpenProviders: () => void;
  onOpenStorageHub?: (tab?: StorageHubTab) => void;
}

const mb = (n?: number) => (n ? `${(n / 1e6).toFixed(0)} MB` : '—');
const gb = (n?: number) => (n ? `${(n / 1e9).toFixed(1)} GB` : '—');
const fmtRate = (bps: number) => `${(bps / 1e6).toFixed(1)} MB/s`;
/** mm:ss under an hour, h mm beyond — a download ETA never needs more. */
const fmtEta = (sec: number) => {
  if (!Number.isFinite(sec) || sec <= 0) return '—';
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}:${String(ss).padStart(2, '0')}`;
};

/** Licence text, verbatim from the manifest's own values. */
function licenceNote(model: AiModelInfo): { short: string; detail: string; gated: boolean } {
  const licence = (model.license || '').toLowerCase();
  if (licence.includes('apache')) {
    return { short: 'Apache-2.0', detail: 'Permissive — may be redistributed with the licence text.', gated: false };
  }
  // Anything unrecognised is treated as redistribution-gated: the conservative
  // reading is the only safe one when the terms have not been read.
  return { short: model.license || 'unknown', detail: 'Check the licence before redistributing.', gated: true };
}

export function ModelSetup({ ai, autoStartId, onClose, onToast, onOpenProviders, onOpenStorageHub }: Props) {
  const [models, setModels] = useState<AiModelInfo[]>([]);
  const [dir, setDir] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [progress, setProgress] = useState<DownloadProgress | null>(null);
  const [verdicts, setVerdicts] = useState<Record<string, string>>({});
  const cancelRef = useRef<(() => void) | null>(null);
  /** Delete uses a two-step confirm armed in-row; it disarms itself after 5 s. */
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const deleteTimer = useRef<number | null>(null);
  /** Smoothed transfer rate (bytes/s) from successive progress frames. */
  const rateRef = useRef<{ t: number; b: number; rate: number } | null>(null);
  const [rateBps, setRateBps] = useState(0);
  /** One silent retry: a half-open WS at open time must not read as "no models". */
  const retriedRef = useRef(false);
  /** The named-model auto-download fires once per mount, whatever the outcome. */
  const autoStartedRef = useRef(false);

  const isLocalModel = (m: AiModelInfo) => m.backend !== 'remote' && !m.id.startsWith('custom:');

  const refresh = useCallback(() => {
    setLoading(true);
    AiClient.fetchModels()
      .then((res) => {
        setModels(res.models.filter(isLocalModel));
        setDir(res.dir);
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
  }, [refresh]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const startDownload = (model: AiModelInfo) => {
    if (!ai || busyId) return;
    setConfirmDeleteId(null);
    setBusyId(model.id);
    rateRef.current = null;
    setRateBps(0);
    setProgress({ phase: 'downloading', receivedBytes: 0, totalBytes: model.manifestBytes });
    const handle = ai.download(model.id, {
      onProgress: (p) => {
        setProgress(p);
        // Speed + ETA: EMA over successive frames (the bridge emits ~4/s), so
        // a single slow or bursty chunk cannot whipsaw the number shown.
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
        onToast(`${model.id} installed and verified (${mb(result.bytes)}).`, 'success');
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
        onToast('Download cancelled — the partial file is kept and will resume.', 'info');
      },
    });
    cancelRef.current = handle.cancel;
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
        onToast(`${model.id} deleted — freed ${gb(result.deleted?.freedBytes ?? model.manifestBytes)}.`, 'success');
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

  // One-click flow: the caller named a model (the pane's "…— download" button),
  // so opening this manager IS the setup — the download starts itself instead
  // of waiting for a second click on the right row.
  useEffect(() => {
    if (!autoStartId || autoStartedRef.current || !models.length) return;
    const target = models.find((m) => m.id === autoStartId);
    if (!target || target.present || !ai) return;
    autoStartedRef.current = true;
    startDownload(target);
    // startDownload is stable enough for a once-guarded effect; the ref makes
    // re-runs no-ops by design.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [models, autoStartId, ai]);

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

  const pct = progress?.totalBytes
    ? Math.min(100, Math.round(((progress.receivedBytes ?? 0) / progress.totalBytes) * 100))
    : null;
  const etaSec =
    rateBps > 0 && progress?.totalBytes && progress.receivedBytes != null
      ? (progress.totalBytes - progress.receivedBytes) / rateBps
      : null;

  const anyPresent = models.some((m) => m.present);

  return (
    <div className="scrim" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()} data-testid="model-setup">
        <div className="modal__head">
          <div>
            <div className="modal__title">Local AI models</div>
            <div className="modal__sub">
              {anyPresent ? 'Installed models are verified before they load.' : 'Download a model to enable the assistant. Nothing leaves this machine.'}
            </div>
          </div>
          <button className="mini" onClick={onClose}>
            Close
          </button>
        </div>

        <div className="modal__body">
          {error && (
            <div className="modal__error">
              {error} <button className="mini" onClick={() => refresh()}>Retry</button>
            </div>
          )}

          {models.map((m) => {
            const licence = licenceNote(m);
            const isBusy = busyId === m.id;
            return (
              <div key={m.id} className="model-row">
                <div className="model-row__main">
                  <div className="model-row__title">
                    {m.id}
                    {m.recommended && <span className="model-row__badge model-row__badge--active">Recommended</span>}
                    {m.fit === 'heavy' && (
                      <span className="model-row__badge model-row__badge--gated">Heavy for this PC</span>
                    )}
                    <span className="model-row__badge">{(m.tasks ?? [m.task]).join(' + ')}</span>
                    {m.quant && <span className="model-row__badge">{m.quant}</span>}
                    <span className={`model-row__badge${licence.gated ? ' model-row__badge--gated' : ''}`}>{licence.short}</span>
                  </div>
                  <div className="model-row__meta">
                    {mb(m.manifestBytes ?? m.sizeBytes)} · ctx {m.contextTokens} · {m.present ? 'installed' : 'not installed'}
                  </div>
                  <div className="model-row__note">{licence.detail}</div>
                  {verdicts[m.id] && <div className="model-row__verdict">{verdicts[m.id]}</div>}
                  {isBusy && progress && (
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
                </div>
                <div className="model-row__actions">
                  {m.present ? (
                    <>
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
                    <button className="mini" onClick={() => cancelRef.current?.()}>
                      Cancel
                    </button>
                  ) : (
                    <button className="mini mini--primary" onClick={() => startDownload(m)} disabled={Boolean(busyId)}>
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

          {/* A custom endpoint is a different promise from the one this modal
              makes ("nothing leaves this machine"), so it lives in its own
              surface. This line is the only pointer needed. */}
          <div className="provider-note">
            Have your own API? Chat and Explain can run on any OpenAI-compatible endpoint —{' '}
            <button className="linkbtn" onClick={onOpenProviders}>
              add it under AI providers
            </button>
            . Generate and inline completion still need local weights.
          </div>
        </div>

        <div className="modal__foot">
          <span className="modal__path" title={dir}>
            {dir ? `weights: ${dir}` : 'weights directory unknown'}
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
