import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type ToolchainStatusResponse } from '../lib/api';
import { useFocusTrap } from '../lib/useFocusTrap';
import { Codicon } from './icons';

interface Props {
  onClose: () => void;
  onToast: (message: string, kind?: 'info' | 'error' | 'success' | 'warning') => void;
}

function fmtBytes(n?: number): string {
  if (!n || n <= 0) return '0 B';
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(0)} KB`;
  return `${n} B`;
}

export function ToolchainSetupModal({ onClose, onToast }: Props) {
  const [status, setStatus] = useState<ToolchainStatusResponse | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [linkInput, setLinkInput] = useState('');
  const [customUrl, setCustomUrl] = useState('');
  const [uploadVer, setUploadVer] = useState('');
  const [confirmDel, setConfirmDel] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useFocusTrap(dialogRef);

  const loadStatus = useCallback(async () => {
    try {
      const s = await api.toolchainStatus();
      setStatus(s);
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const notifyChanged = () => {
    window.dispatchEvent(new Event('spid3r:toolchain-changed'));
  };

  const handleRescan = async () => {
    setBusy('rescan');
    try {
      const s = await api.toolchainRescan();
      setStatus(s);
      notifyChanged();
      onToast(
        s.available ? `Found Spid3r v${s.version || '?'} (${s.source})` : 'Spid3r executable still not found on system',
        s.available ? 'success' : 'warning'
      );
    } catch (err) {
      onToast(`Re-scan failed: ${(err as Error).message}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  const handleCheckLatest = async () => {
    setBusy('check');
    try {
      const s = await api.toolchainCheck();
      setStatus(s);
      if (s.offline) {
        onToast(s.lastCheckError || 'Could not fetch online release manifest — upload archive or link locally.', 'warning');
      } else if (s.latestRelease) {
        onToast(`Latest release: Spid3r v${s.latestRelease.version} (${s.platformKey})`, 'info');
      }
    } catch (err) {
      onToast(`Release check failed: ${(err as Error).message}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  const handleInstallUrl = async (explicitUrl?: string) => {
    setBusy('install');
    try {
      const res = await api.toolchainInstall(
        explicitUrl?.trim() ? { url: explicitUrl.trim() } : {}
      );
      setStatus(res.status);
      setCustomUrl('');
      notifyChanged();
      onToast(`Installed Spid3r v${res.status.version || '?'} inside IDE`, 'success');
    } catch (err) {
      onToast(`Install failed: ${(err as Error).message}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  const handleUpload = async (file: File) => {
    setBusy('upload');
    try {
      const res = await api.toolchainUpload({ file, version: uploadVer || undefined });
      setStatus(res.status);
      setUploadVer('');
      notifyChanged();
      onToast(`Uploaded & activated Spid3r v${res.status.version || '?'}`, 'success');
    } catch (err) {
      onToast(`Upload failed: ${(err as Error).message}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  const handleLink = async () => {
    const clean = linkInput.trim();
    if (!clean) {
      onToast('Enter a path to spid3r(.exe) or its install folder.', 'warning');
      return;
    }
    setBusy('link');
    try {
      const res = await api.toolchainLink(clean);
      setStatus(res.status);
      setLinkInput('');
      notifyChanged();
      onToast(`Linked Spid3r toolchain (${res.linked})`, 'success');
    } catch (err) {
      onToast(`Link failed: ${(err as Error).message}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  const handleSwitchVersion = async (version: string) => {
    setBusy(`use:${version}`);
    try {
      const res = await api.toolchainSwitch(version);
      setStatus(res.status);
      notifyChanged();
      onToast(`Switched active Spid3r toolchain to v${version}`, 'success');
    } catch (err) {
      onToast(`Switch failed: ${(err as Error).message}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  const handleDelete = async (version: string) => {
    if (confirmDel !== version) {
      setConfirmDel(version);
      setTimeout(() => setConfirmDel((cur) => (cur === version ? null : cur)), 5000);
      return;
    }
    setConfirmDel(null);
    setBusy(`del:${version}`);
    try {
      const res = await api.toolchainDelete(version);
      setStatus(res.status);
      notifyChanged();
      onToast(
        version === 'linked'
          ? 'Unlinked custom Spid3r binary'
          : `Deleted Spid3r v${version} — freed ${fmtBytes(res.freedBytes)}`,
        'info'
      );
    } catch (err) {
      onToast(`Delete failed: ${(err as Error).message}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div
      className="scrim"
      role="dialog"
      aria-modal="true"
      aria-label="Spid3r Language Toolchain"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div ref={dialogRef} className="modal modal--hub" onMouseDown={(e) => e.stopPropagation()} data-testid="toolchain-setup">
        <div className="modal__head">
          <div>
            <div className="modal__title">Spid3r Language Toolchain</div>
            <div className="modal__sub">
              Compiler, VM engine, LSP language server &amp; DAP debugger — installs cleanly inside IDE storage or links an existing install.
            </div>
          </div>
          <button className="mini" onClick={onClose}>
            Close
          </button>
        </div>

        <div className="modal__body">
          {error && <div className="modal__error">{error}</div>}

          {status && (
            <div className="hub__card">
              <div className="sdkcard__head">
                <span className="hub__card-title" style={{ margin: 0 }}>
                  {status.available
                    ? `Spid3r v${status.version || 'ready'} Detected`
                    : 'Spid3r Language Not Installed'}
                </span>
                <span className={`hub__pill ${status.available ? 'hub__pill--ok' : 'hub__pill--warn'}`}>
                  {status.available ? status.source.toUpperCase() : 'MISSING'}
                </span>
              </div>
              <div className="hub__pathrow">
                <span>Platform:</span>
                <code>{status.platformKey}</code>
              </div>
              <div className="hub__pathrow">
                <span>Executable:</span>
                <code>{status.bin || 'Not found — install, upload, or link below'}</code>
              </div>
              <div className="hub__row">
                <button
                  className="vsbutton vsbutton--secondary"
                  disabled={Boolean(busy)}
                  onClick={() => void handleRescan()}
                >
                  <Codicon name="refresh" size={13} />
                  <span>{busy === 'rescan' ? 'Scanning…' : 'Re-scan System PATH'}</span>
                </button>
                <a
                  className="vsbutton vsbutton--secondary"
                  href={status.releasesUrl}
                  target="_blank"
                  rel="noreferrer"
                  style={{ textDecoration: 'none' }}
                >
                  <Codicon name="link-external" size={13} />
                  <span>Official Releases ({status.officialRepo.replace('https://github.com/', '')})</span>
                </a>
              </div>
            </div>
          )}

          <div className="hub__card">
            <div className="hub__card-title">1-Click Install Inside IDE (.spid3r-data/toolchain)</div>
            <div className="hub__muted">
              {status?.latestRelease
                ? `Latest manifest release: Spid3r v${status.latestRelease.version} (${status.platformKey})`
                : 'Fetch the official archive into the IDE folder (delete anytime on uninstall).'}
            </div>
            {status?.updateAvailable && status.latestRelease && (
              <div className="hub__env-banner" data-testid="toolchain-update-banner">
                <strong>Update Available:</strong> Spid3r v{status.latestRelease.version} ({status.platformKey}) — currently v{status.version || 'none'}.
              </div>
            )}
            <div className="hub__row">
              <button
                className="vsbutton"
                disabled={Boolean(busy)}
                onClick={() => void handleInstallUrl()}
              >
                <Codicon name="cloud-download" size={13} />
                <span>{busy === 'install' ? 'Installing…' : 'Auto-Install Inside IDE'}</span>
              </button>
              <button
                className="vsbutton vsbutton--secondary"
                disabled={Boolean(busy)}
                onClick={() => void handleCheckLatest()}
              >
                <Codicon name="sync" size={13} />
                <span>{busy === 'check' ? 'Checking…' : 'Check Releases'}</span>
              </button>
            </div>
            <div className="hub__row">
              <input
                className="vsinput hub__grow"
                placeholder="Or install from direct HTTPS archive URL (.zip / .tar.gz)"
                value={customUrl}
                onChange={(e) => setCustomUrl(e.target.value)}
                disabled={Boolean(busy)}
              />
              <button
                className="vsbutton vsbutton--secondary"
                disabled={Boolean(busy) || !customUrl.trim()}
                onClick={() => void handleInstallUrl(customUrl)}
              >
                <span>Install URL</span>
              </button>
            </div>
          </div>

          <div className="hub__card">
            <div className="hub__card-title">Upload Offline Archive or Link Existing Folder / Binary</div>
            <div className="hub__row">
              <input
                ref={fileRef}
                type="file"
                accept=".zip,.tar.gz,.tgz"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = '';
                  if (f) void handleUpload(f);
                }}
              />
              <input
                className="vsinput"
                style={{ width: 120 }}
                placeholder="Version (opt)"
                value={uploadVer}
                onChange={(e) => setUploadVer(e.target.value)}
                disabled={Boolean(busy)}
              />
              <button
                className="vsbutton vsbutton--secondary"
                disabled={Boolean(busy)}
                onClick={() => fileRef.current?.click()}
              >
                <Codicon name="cloud-upload" size={13} />
                <span>{busy === 'upload' ? 'Uploading…' : 'Upload .zip / .tar.gz'}</span>
              </button>
            </div>

            <div className="hub__row">
              <input
                className="vsinput hub__grow"
                placeholder="Path to existing spid3r(.exe) or install folder (e.g. C:\Spid3r or /opt/spid3r)"
                value={linkInput}
                onChange={(e) => setLinkInput(e.target.value)}
                disabled={Boolean(busy)}
              />
              <button
                className="vsbutton"
                disabled={Boolean(busy)}
                onClick={() => void handleLink()}
              >
                <Codicon name="link" size={13} />
                <span>{busy === 'link' ? 'Linking…' : 'Link Binary'}</span>
              </button>
              {status?.linkedPath && (
                <button
                  className="vsbutton vsbutton--secondary"
                  style={confirmDel === 'linked' ? { color: 'var(--error)' } : undefined}
                  disabled={Boolean(busy)}
                  onClick={() => void handleDelete('linked')}
                >
                  {confirmDel === 'linked' ? 'Confirm Unlink' : 'Unlink'}
                </button>
              )}
            </div>

            {(status?.installedVersions?.length || 0) > 0 && (
              <div className="hub__versions">
                {status!.installedVersions.map((v) => {
                  const confirming = confirmDel === v.version;
                  return (
                    <div key={v.version} className="hub__ver-row">
                      <span>
                        v{v.version} ({fmtBytes(v.bytes)})
                        {v.active && <strong className="hub__ver-active"> · ACTIVE</strong>}
                      </span>
                      <div className="hub__ver-actions">
                        {!v.active && (
                          <button
                            className="mini"
                            disabled={Boolean(busy)}
                            onClick={() => void handleSwitchVersion(v.version)}
                          >
                            Use
                          </button>
                        )}
                        <button
                          className="mini"
                          style={confirming ? { color: 'var(--error)' } : undefined}
                          disabled={Boolean(busy)}
                          onClick={() => void handleDelete(v.version)}
                        >
                          {confirming ? 'confirm delete' : 'Delete'}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        <div className="modal__foot">
          <span className="modal__path" title={status?.toolchainDir}>
            {status ? `IDE Toolchain Dir: ${status.toolchainDir}` : 'Loading toolchain status…'}
          </span>
        </div>
      </div>
    </div>
  );
}
