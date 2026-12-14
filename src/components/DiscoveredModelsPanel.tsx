import { useCallback, useEffect, useState } from 'react';
import { shortModelName } from '../lib/ai';
import { api, type DiscoveredModelCandidate } from '../lib/api';

interface Props {
  onAdopted: () => Promise<void> | void;
  onToast: (message: string, kind?: 'info' | 'error' | 'success' | 'warning') => void;
}

function fmtSize(bytes: number): string {
  if (!bytes || bytes <= 0) return '—';
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(2)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(0)} MB`;
  return `${(bytes / 1e3).toFixed(0)} KB`;
}

export function DiscoveredModelsPanel({ onAdopted, onToast }: Props) {
  const [candidates, setCandidates] = useState<DiscoveredModelCandidate[]>([]);
  const [scanDir, setScanDir] = useState('');
  const [scanning, setScanning] = useState(false);
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);

  const runScan = useCallback(async (customDir = '') => {
    setScanning(true);
    setScanError(null);
    try {
      const res = await api.storageDiscoverModels(customDir);
      setCandidates(res.candidates ?? []);
    } catch (err) {
      setScanError((err as Error).message);
    } finally {
      setScanning(false);
    }
  }, []);

  useEffect(() => {
    void runScan('');
  }, [runScan]);

  const adopt = async (c: DiscoveredModelCandidate, mode: 'link' | 'move' | 'use-in-place') => {
    setBusyPath(`${c.path}:${mode}`);
    try {
      const res = await api.storageAdoptModel({
        sourcePath: c.path,
        modelId: c.matchedModelId,
        mode,
      });
      window.dispatchEvent(new Event('spid3r:ai-models-changed'));
      const label = c.matchedModelId ? shortModelName(c.matchedModelId) : c.fileName;
      if (res.transferMethod === 'hardlink') {
        onToast(`Linked ${label} into active models folder (0 extra disk space).`, 'success');
      } else if (res.transferMethod === 'copy') {
        onToast(`Copied ${label} into active models folder.`, 'success');
      } else if (res.mode === 'move') {
        onToast(`Moved ${label} into active models folder.`, 'success');
      } else if (res.mode === 'use-in-place') {
        onToast(`Active models folder switched to ${res.targetDir}`, 'success');
      } else {
        onToast(`${label} is already ready in the active folder.`, 'info');
      }
      await onAdopted();
      await runScan(scanDir);
    } catch (err) {
      onToast(`Could not adopt model: ${(err as Error).message}`, 'error');
    } finally {
      setBusyPath(null);
    }
  };

  return (
    <div
      className="hub__card"
      data-testid="discovered-models-section"
      style={{ marginBottom: 12, padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 8 }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
        <div>
          <div style={{ fontWeight: 600, fontSize: 12 }}>Existing Models on This Computer</div>
          <div style={{ fontSize: 11, color: 'var(--fg-muted)' }}>
            Checks Downloads, User Models, LM Studio, Hugging Face cache &amp; legacy IDE folders — move, link, or use in-place without re-downloading.
          </div>
        </div>
        <button
          type="button"
          className="mini"
          disabled={scanning || Boolean(busyPath)}
          onClick={() => void runScan(scanDir)}
        >
          {scanning ? 'Scanning…' : 'Rescan'}
        </button>
      </div>

      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
        <input
          className="vsinput"
          style={{ flex: '1 1 220px', minWidth: 0 }}
          placeholder="Scan another folder for .gguf (e.g. D:\\AI\\models, ~/Downloads, /mnt/models)"
          value={scanDir}
          onChange={(e) => setScanDir(e.target.value)}
          disabled={scanning || Boolean(busyPath)}
          aria-label="Scan custom model folder"
        />
        <button
          type="button"
          className="mini"
          disabled={scanning || Boolean(busyPath) || !scanDir.trim()}
          onClick={() => void runScan(scanDir)}
        >
          Scan folder
        </button>
      </div>

      {scanError && (
        <div style={{ fontSize: 11, color: 'var(--error)' }}>{scanError}</div>
      )}

      {candidates.length > 0 && (
        <div data-testid="discovered-models-panel" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {candidates.map((c) => {
            const busyHere = busyPath?.startsWith(`${c.path}:`) ?? false;
            const friendly = c.matchedModelId ? shortModelName(c.matchedModelId) : c.fileName;
            return (
              <div
                key={c.path}
                data-testid="discovered-model-row"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: 8,
                  padding: '8px 10px',
                  border: '1px solid var(--border)',
                  borderRadius: 6,
                  background: 'var(--panel-2)',
                }}
              >
                <div style={{ minWidth: 0, flex: '1 1 260px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontSize: 12, fontWeight: 600 }}>
                    <span style={{ wordBreak: 'break-word' }}>{friendly}</span>
                    <span className="model-row__badge">{c.category}</span>
                    <span className="model-row__badge">{fmtSize(c.bytes)}</span>
                    {c.matchedModelId && (
                      <span className="model-row__badge model-row__badge--active">Manifest match</span>
                    )}
                    {c.alreadyInActive && (
                      <span className="model-row__badge">Already in active folder</span>
                    )}
                  </div>
                  <div
                    style={{
                      fontSize: 11,
                      color: 'var(--fg-muted)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                    title={c.path}
                  >
                    {c.path}
                  </div>
                </div>

                {!c.alreadyInActive && (
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="mini mini--primary"
                      disabled={Boolean(busyPath)}
                      onClick={() => void adopt(c, 'link')}
                      title="Instant hard-link with 0 extra disk space on the same drive, or copy across drives"
                    >
                      {busyPath === `${c.path}:link` ? 'Linking…' : 'Link / Copy'}
                    </button>
                    <button
                      type="button"
                      className="mini"
                      disabled={Boolean(busyPath)}
                      onClick={() => void adopt(c, 'move')}
                      title="Move file into active ANSNEW IDE models folder"
                    >
                      {busyPath === `${c.path}:move` ? 'Moving…' : 'Move here'}
                    </button>
                    <button
                      type="button"
                      className="mini"
                      disabled={Boolean(busyPath)}
                      onClick={() => void adopt(c, 'use-in-place')}
                      title="Use this folder directly as ANSNEW IDE's active models directory"
                    >
                      {busyPath === `${c.path}:use-in-place` ? 'Switching…' : 'Use folder'}
                    </button>
                  </div>
                )}
                {c.alreadyInActive && busyHere === false && (
                  <button
                    type="button"
                    className="mini"
                    disabled={Boolean(busyPath)}
                    onClick={() => void adopt(c, 'use-in-place')}
                  >
                    Use folder
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
