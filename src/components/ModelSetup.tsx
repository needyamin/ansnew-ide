import { useCallback, useEffect, useRef, useState } from 'react';
import { AiClient, type AiModelInfo, type DownloadProgress } from '../lib/ai';

/**
 * First-run model manager — plan.md §14 Phase 8 ("model manager in the
 * installer; first-run model download with resume + verification").
 *
 * This is the only place a model enters the machine, and it says out loud what
 * the plan requires:
 *   - the size before the transfer starts (§4),
 *   - the licence per model, including the Gemma redistribution gate (§4/R5),
 *   - progress that resumes rather than restarts (§4),
 *   - the SHA-256 verdict, and a refusal to install a file that fails it (§13).
 *
 * Nothing here talks to a server the user did not choose: `source` comes from
 * the manifest, and the only network traffic in the whole product is this
 * download.
 */

interface Props {
  ai: AiClient | null;
  onClose: () => void;
  onToast: (message: string, kind?: 'info' | 'error' | 'success' | 'warning') => void;
}

const mb = (n?: number) => (n ? `${(n / 1e6).toFixed(0)} MB` : '—');

/** Licence text, verbatim from the manifest's own values. */
function licenceNote(model: AiModelInfo): { short: string; detail: string; gated: boolean } {
  const licence = (model.license || '').toLowerCase();
  if (licence.includes('gemma')) {
    return {
      short: 'Gemma Terms',
      detail: 'Download only — redistribution requires the Gemma Terms compliance work (plan §4). Not bundled.',
      gated: true,
    };
  }
  if (licence.includes('apache')) {
    return { short: 'Apache-2.0', detail: 'Permissive — may be redistributed with the licence text.', gated: false };
  }
  return { short: model.license || 'unknown', detail: 'Check the licence before redistributing.', gated: true };
}

export function ModelSetup({ ai, onClose, onToast }: Props) {
  const [models, setModels] = useState<AiModelInfo[]>([]);
  const [dir, setDir] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [progress, setProgress] = useState<DownloadProgress | null>(null);
  const [verdicts, setVerdicts] = useState<Record<string, string>>({});
  const cancelRef = useRef<(() => void) | null>(null);

  const refresh = useCallback(() => {
    AiClient.fetchModels()
      .then((res) => {
        setModels(res.models);
        setDir(res.dir);
        setError(null);
      })
      .catch((err) => setError((err as Error).message));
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
    setBusyId(model.id);
    setProgress({ phase: 'downloading', receivedBytes: 0, totalBytes: model.manifestBytes });
    const handle = ai.download(model.id, {
      onProgress: (p) => setProgress(p),
      onDone: (result) => {
        setBusyId(null);
        setProgress(null);
        cancelRef.current = null;
        setModels(result.models.length ? result.models : models);
        window.dispatchEvent(new Event('spid3r:ai-models-changed'));
        onToast(`${model.id} installed and verified (${mb(result.bytes)}).`, 'success');
        refresh();
      },
      onError: (message) => {
        setBusyId(null);
        setProgress(null);
        cancelRef.current = null;
        onToast(`Download failed: ${message}`, 'error');
        refresh();
      },
      onCancelled: () => {
        setBusyId(null);
        setProgress(null);
        cancelRef.current = null;
        onToast('Download cancelled — the partial file is kept and will resume.', 'info');
      },
    });
    cancelRef.current = handle.cancel;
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

  const pct =
    progress?.totalBytes && progress.receivedBytes
      ? Math.min(100, Math.round((progress.receivedBytes / progress.totalBytes) * 100))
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
          {error && <div className="modal__error">{error}</div>}

          {models.map((m) => {
            const licence = licenceNote(m);
            const isBusy = busyId === m.id;
            return (
              <div key={m.id} className="model-row">
                <div className="model-row__main">
                  <div className="model-row__title">
                    {m.id}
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
                          : `${pct != null ? `${pct}%` : mb(progress.receivedBytes)} of ${mb(progress.totalBytes)}`}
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

          {!models.length && !error && <div className="empty">No models in the manifest.</div>}
        </div>

        <div className="modal__foot">
          <span className="modal__path" title={dir}>
            {dir ? `weights: ${dir}` : 'weights directory unknown'}
          </span>
        </div>
      </div>
    </div>
  );
}
