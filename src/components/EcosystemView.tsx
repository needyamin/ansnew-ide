import { useCallback, useEffect, useState } from 'react';
import { api, type SdkEntryStatus, type SdkManagerState } from '../lib/api';
import type { StorageHubTab } from './StorageHubModal';
import { useIde } from '../state/ide';
import { Codicon } from './icons';

interface Props {
  onOpenWizard: () => void;
  onRefreshTree: () => Promise<void>;
  onToast: (message: string, kind?: 'info' | 'error' | 'success' | 'warning') => void;
  onOpenStorageHub?: (tab?: StorageHubTab) => void;
  onOpenPreviewTab: (target: 'web' | 'mobile-preview') => void;
}

const MODE_LABELS: Record<string, string> = {
  mobile: 'MOBILE · ANDROID & iOS',
  native: 'NATIVE DESKTOP',
  web: 'WEBSITE · SPID3RWEB',
  combined: 'FULL ECOSYSTEM',
  blank: 'BLANK WORKSPACE',
  workspace: 'SPID3R WORKSPACE',
};

export function EcosystemView({ onOpenWizard, onRefreshTree, onToast, onOpenStorageHub, onOpenPreviewTab }: Props) {
  const { state, dispatch } = useIde();
  const [busy, setBusy] = useState<string | null>(null);
  const [release, setRelease] = useState(false);
  const [entityName, setEntityName] = useState('Post');
  const [sdkState, setSdkState] = useState<SdkManagerState | null>(null);
  const [sdkBusy, setSdkBusy] = useState<string | null>(null);
  const [lastArtifact, setLastArtifact] = useState<{ label: string; dir: string } | null>(null);

  const eco = state.ecosystem;
  const showAppStudio = eco.mode === 'mobile' || eco.mode === 'native' || eco.mode === 'combined';
  const showWeb = eco.mode === 'web' || eco.mode === 'combined';

  useEffect(() => {
    setLastArtifact(null);
  }, [eco.slug]);

  const loadSdkStatus = useCallback(async (autoCheck = false) => {
    try {
      const initial = await api.ecosystemSdkStatus();
      setSdkState(initial);
      if (autoCheck && typeof navigator !== 'undefined' && !navigator.webdriver) {
        const checked = await api.ecosystemSdkCheck();
        setSdkState(checked);
      }
    } catch {
      /* ignore silent load errors */
    }
  }, []);

  useEffect(() => {
    void loadSdkStatus(true);
    const onSdkChanged = () => void loadSdkStatus(false);
    window.addEventListener('spid3r:sdk-changed', onSdkChanged);
    return () => window.removeEventListener('spid3r:sdk-changed', onSdkChanged);
  }, [loadSdkStatus]);

  const appendLog = (text: string, kind: 'info' | 'stdout' | 'stderr' | 'success' | 'error' = 'stdout') => {
    const lines = text
      .split(/\r?\n/)
      .filter((l) => l.length > 0)
      .map((l) => ({ kind, text: l }));
    if (lines.length) dispatch({ type: 'appendOutput', lines });
  };

  const runAction = async (
    label: string,
    payload: { action: string; target?: string; release?: boolean; subcommand?: string; entityName?: string },
    refreshAfter = false
  ) => {
    setBusy(label);
    dispatch({ type: 'setPanelVisible', visible: true });
    dispatch({ type: 'setPanelTab', tab: 'output' });
    appendLog(`$ ecosystem ${label}`, 'info');
    try {
      const res = await api.ecosystemAction(payload);
      const succeeded = res.commandOk !== undefined ? res.commandOk : res.code === 0;
      if (res.stdout) appendLog(res.stdout, 'stdout');
      if (res.stderr) appendLog(res.stderr, succeeded ? 'info' : 'stderr');
      appendLog(
        succeeded ? `✓ ${label} succeeded` : `✕ ${label} exited with code ${res.code}`,
        succeeded ? 'success' : 'error'
      );
      if (succeeded && res.artifactDir) {
        setLastArtifact({ label, dir: res.artifactDir });
        appendLog(`Artifact output: ${res.artifactDir}`, 'info');
      }
      onToast(succeeded ? `${label} completed` : `${label} failed (code ${res.code})`, succeeded ? 'success' : 'error');
      if (refreshAfter) {
        await onRefreshTree();
        window.dispatchEvent(new Event('spid3r:fs-changed'));
      }
    } catch (err) {
      const msg = (err as Error).message;
      appendLog(msg, 'error');
      onToast(`${label}: ${msg}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  const toggleServer = async (target: 'web' | 'mobile-preview') => {
    const currentlyRunning = target === 'web' ? Boolean(eco.webServerUrl) : Boolean(eco.mobilePreviewUrl);
    const label = target === 'web' ? 'Website Server' : 'Mobile / PWA Preview';
    setBusy(label);
    try {
      if (currentlyRunning) {
        await api.ecosystemServer({ target, action: 'stop' });
        const nextPreviewUrl =
          target === 'web'
            ? eco.mobilePreviewUrl
              ? '/eco-preview/mobile-preview/'
              : null
            : eco.webServerUrl
              ? '/eco-preview/web/'
              : null;
        dispatch({
          type: 'setEcosystem',
          patch:
            target === 'web'
              ? { webServerUrl: null, previewUrl: nextPreviewUrl }
              : { mobilePreviewUrl: null, previewUrl: nextPreviewUrl },
        });
        onToast(`Stopped ${label}`, 'info');
      } else {
        dispatch({ type: 'setPanelVisible', visible: true });
        dispatch({ type: 'setPanelTab', tab: 'output' });
        appendLog(`Starting ${label}…`, 'info');
        const res = await api.ecosystemServer({ target, action: 'start' });
        if (res.logs) appendLog(res.logs, 'stdout');
        const extUrl = res.url || null;
        const iframeUrl = extUrl ? `/eco-preview/${target}/` : null;
        dispatch({
          type: 'setEcosystem',
          patch:
            target === 'web'
              ? { webServerUrl: extUrl, previewUrl: iframeUrl, previewDevice: 'desktop' }
              : {
                  mobilePreviewUrl: extUrl,
                  previewUrl: iframeUrl,
                  previewDevice: eco.mode === 'mobile' ? 'mobile' : 'desktop',
                },
        });
        onOpenPreviewTab(target);
        onToast(`${label} live at ${extUrl}`, 'success');
      }
    } catch (err) {
      const msg = (err as Error).message;
      appendLog(msg, 'error');
      onToast(`${label}: ${msg}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  const handleCheckSdkUpdates = async () => {
    setSdkBusy('check');
    try {
      const res = await api.ecosystemSdkCheck();
      setSdkState(res);
      const updates = [res.sdks.appstudio, res.sdks.spid3r_web].filter((s) => s.updateAvailable);
      if (res.offline) {
        onToast('Offline: using bundled offline SDKs', 'warning');
      } else if (updates.length > 0) {
        onToast(
          `SDK update available: ${updates.map((u) => `${u.name} v${u.latestVersion}`).join(', ')}`,
          'info'
        );
      } else {
        onToast('All Ecosystem SDKs are up to date', 'success');
      }
    } catch (err) {
      onToast(`SDK check failed: ${(err as Error).message}`, 'error');
    } finally {
      setSdkBusy(null);
    }
  };

  const handleChannelChange = async (channel: 'stable' | 'beta') => {
    setSdkBusy('channel');
    try {
      const res = await api.ecosystemSdkChannel(channel);
      setSdkState(res);
    } catch (err) {
      onToast(`Channel switch failed: ${(err as Error).message}`, 'error');
    } finally {
      setSdkBusy(null);
    }
  };

  const handleInstallSdk = async (entry: SdkEntryStatus) => {
    setSdkBusy(`install:${entry.id}`);
    dispatch({ type: 'setPanelVisible', visible: true });
    dispatch({ type: 'setPanelTab', tab: 'output' });
    appendLog(`Downloading ${entry.name} v${entry.latestVersion || 'latest'} (${sdkState?.channel || 'stable'})…`, 'info');
    try {
      const res = await api.ecosystemSdkUpdate({ id: entry.id, channel: sdkState?.channel });
      setSdkState(res.state);
      const digestNote = res.installed?.sha256Verified ? ' (SHA-256 verified)' : '';
      appendLog(`✓ Installed ${entry.name} v${res.installed?.version}${digestNote}`, 'success');
      onToast(`${entry.name} updated to v${res.installed?.version}`, 'success');
    } catch (err) {
      const msg = (err as Error).message;
      appendLog(`✕ ${msg}`, 'error');
      onToast(`${entry.name} update failed: ${msg}`, 'error');
    } finally {
      setSdkBusy(null);
    }
  };

  const handleRollbackSdk = async (entry: SdkEntryStatus) => {
    setSdkBusy(`rollback:${entry.id}`);
    try {
      const res = await api.ecosystemSdkRollback(entry.id);
      setSdkState(res.state);
      const nextVer = res.state.sdks[entry.id].version;
      onToast(`${entry.name} rolled back to v${nextVer}`, 'info');
    } catch (err) {
      onToast(`Rollback failed: ${(err as Error).message}`, 'error');
    } finally {
      setSdkBusy(null);
    }
  };

  const handleUpgradeProject = async () => {
    setSdkBusy('upgrade-project');
    dispatch({ type: 'setPanelVisible', visible: true });
    dispatch({ type: 'setPanelTab', tab: 'output' });
    appendLog(`Upgrading active project SDK runtime…`, 'info');
    try {
      const res = await api.ecosystemSdkUpgradeProject();
      const summary = res.upgraded.map((u) => `${u.sdk}@${u.version}`).join(', ');
      appendLog(`✓ Upgraded project SDK (${summary}). Backup saved in .sdk-backup/`, 'success');
      onToast(`Project SDK upgraded (${summary})`, 'success');
      await onRefreshTree();
      window.dispatchEvent(new Event('spid3r:fs-changed'));
    } catch (err) {
      const msg = (err as Error).message;
      appendLog(`✕ Project SDK upgrade failed: ${msg}`, 'error');
      onToast(`Project upgrade failed: ${msg}`, 'error');
    } finally {
      setSdkBusy(null);
    }
  };

  const handleRestoreSdkBackup = async () => {
    setSdkBusy('restore-backup');
    dispatch({ type: 'setPanelVisible', visible: true });
    dispatch({ type: 'setPanelTab', tab: 'output' });
    appendLog('Restoring project SDK from .sdk-backup/…', 'info');
    try {
      const res = await api.ecosystemSdkRestoreBackup();
      const summary = res.restored.join(', ');
      appendLog(`✓ Restored backup: ${summary}`, 'success');
      onToast(`Restored SDK backup (${res.restored.length} item${res.restored.length === 1 ? '' : 's'})`, 'success');
      await onRefreshTree();
      window.dispatchEvent(new Event('spid3r:fs-changed'));
    } catch (err) {
      const msg = (err as Error).message;
      appendLog(`✕ Restore failed: ${msg}`, 'error');
      onToast(`Restore failed: ${msg}`, 'error');
    } finally {
      setSdkBusy(null);
    }
  };

  const trimmedEntity = entityName.trim();
  const buildGenName = (suffix: string) => {
    if (!trimmedEntity) return '';
    return trimmedEntity.toLowerCase().endsWith(suffix.toLowerCase()) ? trimmedEntity : `${trimmedEntity}${suffix}`;
  };

  const sdkEntries: SdkEntryStatus[] = sdkState ? [sdkState.sdks.appstudio, sdkState.sdks.spid3r_web] : [];

  return (
    <>
      <div className="sidebar__header">
        <span>Spid3r Ecosystem</span>
        <div className="sidebar__actions">
          <button className="iconbtn" title="Switch or create ecosystem project" onClick={onOpenWizard}>
            <Codicon name="add" size={14} />
          </button>
          <button className="iconbtn" title="Refresh workspace" onClick={() => void onRefreshTree()}>
            <Codicon name="refresh" size={14} />
          </button>
        </div>
      </div>

      <div className="sidebar__scroll ecoview">
        <div className="ecoview__summary">
          <div className="ecoview__summary-top">
            <img src="/company_logo.png" alt="" className="ecoview__logo" />
            <div className="ecoview__meta">
              <div className="ecoview__name">{eco.projectName}</div>
              <span className="ecoview__badge">
                {eco.isExternal ? 'EXTERNAL FOLDER' : MODE_LABELS[eco.mode] || eco.mode.toUpperCase()}
              </span>
            </div>
          </div>
          <button className="vsbutton vsbutton--secondary" onClick={onOpenWizard} disabled={Boolean(busy)}>
            <Codicon name="layers" size={14} />
            <span>New / Switch Ecosystem Project…</span>
          </button>
        </div>

        {lastArtifact && (
          <div className="ecoview__artifact" data-testid="eco-artifact-banner">
            <div className="ecoview__artifact-meta">
              <strong>Build ready:</strong> {lastArtifact.label} &rarr; <code>{lastArtifact.dir}</code>
            </div>
            <button
              className="vsbutton vsbutton--secondary"
              onClick={async () => {
                try {
                  await api.revealPath(lastArtifact.dir);
                  await onRefreshTree();
                  onToast(`Opened build folder: ${lastArtifact.dir}`, 'info');
                } catch (err) {
                  onToast(`Could not reveal folder: ${(err as Error).message}`, 'error');
                }
              }}
            >
              <Codicon name="folder-opened" size={13} />
              <span>Reveal Build Folder</span>
            </button>
          </div>
        )}

        <div className="runview__section">
          <div className="runview__section-title">
            APPSTUDIO {showAppStudio ? '(ACTIVE)' : '(INACTIVE)'}
          </div>
          {!showAppStudio && (
            <div className="ecoview__hint">
              Create or switch to a Mobile, Native Desktop, or Full Ecosystem project above to enable AppStudio actions.
            </div>
          )}
          <div className="ecoview__actions">
            <button
              className={`vsbutton${eco.mobilePreviewUrl ? ' vsbutton--danger' : ''}`}
              disabled={Boolean(busy) || !showAppStudio}
              onClick={() => void toggleServer('mobile-preview')}
            >
              <Codicon name={eco.mobilePreviewUrl ? 'debug-stop' : 'device-mobile'} size={14} />
              <span>{eco.mobilePreviewUrl ? 'Stop Mobile/Web Preview' : 'Live Mobile / Web Preview'}</span>
            </button>
            <button
              className="vsbutton vsbutton--secondary"
              disabled={Boolean(busy) || !showAppStudio}
              onClick={() => void runAction('Run Native Desktop Window', { action: 'studio-run-desktop' })}
            >
              <Codicon name="vm" size={14} />
              <span>Launch Native Desktop App</span>
            </button>
            <button
              className="vsbutton vsbutton--secondary"
              disabled={Boolean(busy) || !showAppStudio}
              onClick={() => void runAction('AppStudio Arch Check', { action: 'studio-check' })}
            >
              <Codicon name="check-all" size={14} />
              <span>Check MVC Architecture (--arch)</span>
            </button>

            <label className="ecoview__toggle">
              <input type="checkbox" checked={release} disabled={!showAppStudio} onChange={(e) => setRelease(e.target.checked)} />
              <span>Release build (--release)</span>
            </label>

            <div className="ecoview__grid2">
              <button
                className="vsbutton vsbutton--secondary"
                disabled={Boolean(busy) || !showAppStudio}
                onClick={() => void runAction('Export Android Project', { action: 'studio-build', target: 'android', release }, true)}
                title="Generate Android Gradle source project under build/android"
              >
                <span>Export Android Project</span>
              </button>
              <button
                className="vsbutton vsbutton--secondary"
                disabled={Boolean(busy) || !showAppStudio}
                onClick={() => void runAction('Export iOS Package', { action: 'studio-build', target: 'ios', release }, true)}
                title="Generate iOS SwiftPM source project under build/ios"
              >
                <span>Export iOS Package</span>
              </button>
              <button
                className="vsbutton vsbutton--secondary"
                disabled={Boolean(busy) || !showAppStudio}
                onClick={() => void runAction('Build Desktop', { action: 'studio-build', target: 'desktop', release }, true)}
              >
                <span>Desktop</span>
              </button>
              <button
                className="vsbutton vsbutton--secondary"
                disabled={Boolean(busy) || !showAppStudio}
                onClick={() => void runAction('Build Web PWA', { action: 'studio-build', target: 'web', release }, true)}
              >
                <span>Web PWA</span>
              </button>
              <button
                className="vsbutton vsbutton--secondary"
                disabled={Boolean(busy) || !showAppStudio}
                onClick={() => void runAction('AppStudio Doctor', { action: 'studio-doctor' })}
              >
                <span>Studio Doctor</span>
              </button>
              <button
                className="vsbutton vsbutton--secondary"
                disabled={Boolean(busy) || !showAppStudio}
                onClick={() => void runAction('AppStudio GUI', { action: 'studio-gui' })}
              >
                <span>AppStudio GUI</span>
              </button>
            </div>
          </div>
        </div>

        <div className="runview__section">
          <div className="runview__section-title">
            SPID3RWEB v2.0 {showWeb ? '(ACTIVE)' : '(INACTIVE)'}
          </div>
          {!showWeb && (
            <div className="ecoview__hint">
              Create or switch to a Website or Full Ecosystem project above to enable Spid3rWeb &amp; Magic CLI actions.
            </div>
          )}
          <div className="ecoview__actions">
            <button
              className={`vsbutton${eco.webServerUrl ? ' vsbutton--danger' : ''}`}
              disabled={Boolean(busy) || !showWeb}
              onClick={() => void toggleServer('web')}
            >
              <Codicon name={eco.webServerUrl ? 'debug-stop' : 'globe'} size={14} />
              <span>{eco.webServerUrl ? 'Stop Website Server' : 'Start Website Server & Preview'}</span>
            </button>
            <button
              className="vsbutton vsbutton--secondary"
              disabled={Boolean(busy) || !showWeb}
              onClick={() => void runAction('Spid3rWeb Task API Demo', { action: 'magic-task-demo' })}
            >
              <Codicon name="play" size={14} />
              <span>Run Task API Demo</span>
            </button>
            <div className="ecoview__grid2">
              <button
                className="vsbutton vsbutton--secondary"
                disabled={Boolean(busy) || !showWeb}
                onClick={() => void runAction('Magic route:list', { action: 'magic-cmd', subcommand: 'route:list' })}
              >
                <span>Routes</span>
              </button>
              <button
                className="vsbutton vsbutton--secondary"
                disabled={Boolean(busy) || !showWeb}
                onClick={() => void runAction('Magic migrate', { action: 'magic-cmd', subcommand: 'migrate' })}
              >
                <span>Migrate DB</span>
              </button>
              <button
                className="vsbutton vsbutton--secondary"
                disabled={Boolean(busy) || !showWeb}
                onClick={() => void runAction('Magic migrate:status', { action: 'magic-cmd', subcommand: 'migrate:status' })}
              >
                <span>Migrate Status</span>
              </button>
              <button
                className="vsbutton vsbutton--secondary"
                disabled={Boolean(busy) || !showWeb}
                onClick={() => void runAction('Magic db:seed', { action: 'magic-cmd', subcommand: 'db:seed' })}
              >
                <span>Seed DB</span>
              </button>
              <button
                className="vsbutton vsbutton--secondary"
                disabled={Boolean(busy) || !showWeb}
                onClick={() => void runAction('Magic test', { action: 'magic-cmd', subcommand: 'test' })}
              >
                <span>Web Tests</span>
              </button>
              <button
                className="vsbutton vsbutton--secondary"
                disabled={Boolean(busy) || !showWeb}
                onClick={() => void runAction('Magic doctor', { action: 'magic-cmd', subcommand: 'doctor' })}
              >
                <span>Web Doctor</span>
              </button>
              <button
                className="vsbutton vsbutton--secondary"
                disabled={Boolean(busy) || !showWeb}
                onClick={() => void runAction('Magic lint', { action: 'magic-cmd', subcommand: 'lint' })}
              >
                <span>Lint</span>
              </button>
              <button
                className="vsbutton vsbutton--secondary"
                disabled={Boolean(busy) || !showWeb}
                onClick={() => void runAction('Magic config:check', { action: 'magic-cmd', subcommand: 'config:check' })}
              >
                <span>Config Check</span>
              </button>
              <button
                className="vsbutton vsbutton--secondary"
                disabled={Boolean(busy) || !showWeb}
                onClick={() => void runAction('Magic build', { action: 'magic-cmd', subcommand: 'build', release }, true)}
              >
                <span>Build Web Binary</span>
              </button>
            </div>

            <div className="ecoview__gen">
              <div className="ecoview__gen-title">Magic Code Generator</div>
              <input
                className="vsinput"
                value={entityName}
                disabled={!showWeb}
                onChange={(e) => setEntityName(e.target.value)}
                placeholder="Entity name (e.g. Post)"
                aria-label="Magic generator name"
              />
              <div className="ecoview__grid2">
                <button
                  className="vsbutton vsbutton--secondary"
                  disabled={Boolean(busy) || !showWeb || !trimmedEntity}
                  onClick={() => {
                    const targetName = buildGenName('Controller');
                    void runAction(
                      `make:controller ${targetName}`,
                      { action: 'magic-make', subcommand: 'make:controller', entityName: targetName },
                      true
                    );
                  }}
                >
                  <span>+ Controller</span>
                </button>
                <button
                  className="vsbutton vsbutton--secondary"
                  disabled={Boolean(busy) || !showWeb || !trimmedEntity}
                  onClick={() =>
                    void runAction(
                      `make:model ${trimmedEntity}`,
                      { action: 'magic-make', subcommand: 'make:model', entityName: trimmedEntity },
                      true
                    )
                  }
                >
                  <span>+ Model -m</span>
                </button>
                <button
                  className="vsbutton vsbutton--secondary"
                  disabled={Boolean(busy) || !showWeb || !trimmedEntity}
                  onClick={() => {
                    const targetName = buildGenName('Middleware');
                    void runAction(
                      `make:middleware ${targetName}`,
                      { action: 'magic-make', subcommand: 'make:middleware', entityName: targetName },
                      true
                    );
                  }}
                >
                  <span>+ Middleware</span>
                </button>
                <button
                  className="vsbutton vsbutton--secondary"
                  disabled={Boolean(busy) || !showWeb || !trimmedEntity}
                  onClick={() =>
                    void runAction(
                      `make:service ${trimmedEntity.toLowerCase()}`,
                      { action: 'magic-make', subcommand: 'make:service', entityName: trimmedEntity.toLowerCase() },
                      true
                    )
                  }
                >
                  <span>+ Service</span>
                </button>
              </div>
            </div>
          </div>
        </div>

        <div className="runview__section">
          <div className="runview__section-title">SDK MANAGER (OTA · WORLDWIDE)</div>
          <div className="sdkmgr">
            <div className="sdkmgr__toolbar">
              <select
                className="vsselect sdkmgr__channel"
                aria-label="SDK release channel"
                value={sdkState?.channel || 'stable'}
                disabled={Boolean(sdkBusy)}
                onChange={(e) => void handleChannelChange(e.target.value as 'stable' | 'beta')}
              >
                <option value="stable">Stable Channel</option>
                <option value="beta">Beta Channel</option>
              </select>
              <button
                className="vsbutton vsbutton--secondary sdkmgr__check"
                disabled={Boolean(sdkBusy)}
                onClick={() => void handleCheckSdkUpdates()}
              >
                <Codicon name={sdkBusy === 'check' ? 'loading' : 'cloud-download'} size={13} />
                <span>{sdkBusy === 'check' ? 'Checking…' : 'Check Updates'}</span>
              </button>
            </div>

            <div className="sdkmgr__status">
              {sdkState?.offline
                ? 'Offline mode · using bundled SDK snapshot'
                : sdkState?.lastCheckedAt
                  ? `Checked ${new Date(sdkState.lastCheckedAt).toLocaleTimeString()}`
                  : 'Offline-first · bundled SDKs ready'}
            </div>

            {sdkEntries.map((entry) => {
              const sourceLabel =
                entry.source === 'ota'
                  ? 'OTA'
                  : entry.source === 'uploaded'
                    ? 'UPLOADED'
                    : entry.source === 'linked'
                      ? 'LINKED'
                      : entry.source === 'env'
                        ? 'LOCAL'
                        : 'BUNDLED';
              return (
                <div key={entry.id} className="sdkcard">
                  <div className="sdkcard__head">
                    <span className="sdkcard__name">{entry.name}</span>
                    <span className={`sdkcard__source sdkcard__source--${entry.source}`}>{sourceLabel}</span>
                  </div>
                  <div className="sdkcard__ver">
                    <span>Installed: v{entry.version}</span>
                    {entry.updateAvailable && entry.latestVersion && (
                      <span className="sdkcard__avail">→ v{entry.latestVersion} available</span>
                    )}
                  </div>
                  {(entry.updateAvailable || entry.hasPrevious) && (
                    <div className="sdkcard__actions">
                      {entry.updateAvailable && (
                        <button
                          className="vsbutton"
                          disabled={Boolean(sdkBusy)}
                          onClick={() => void handleInstallSdk(entry)}
                        >
                          <Codicon name="arrow-up" size={12} />
                          <span>{sdkBusy === `install:${entry.id}` ? 'Updating…' : `Update v${entry.latestVersion}`}</span>
                        </button>
                      )}
                      {entry.hasPrevious && (
                        <button
                          className="vsbutton vsbutton--secondary"
                          disabled={Boolean(sdkBusy)}
                          onClick={() => void handleRollbackSdk(entry)}
                        >
                          <Codicon name="discard" size={12} />
                          <span>Rollback{entry.previousVersion ? ` (v${entry.previousVersion})` : ''}</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}

            {(showAppStudio || showWeb) && (
              <>
                <button
                  className="vsbutton vsbutton--secondary sdkmgr__upgrade"
                  disabled={Boolean(sdkBusy) || Boolean(busy)}
                  onClick={() => void handleUpgradeProject()}
                >
                  <Codicon name="sync" size={13} />
                  <span>{sdkBusy === 'upgrade-project' ? 'Upgrading Project…' : 'Upgrade Project SDK'}</span>
                </button>
                <button
                  className="vsbutton vsbutton--secondary sdkmgr__upgrade"
                  disabled={Boolean(sdkBusy) || Boolean(busy)}
                  onClick={() => void handleRestoreSdkBackup()}
                >
                  <Codicon name="history" size={13} />
                  <span>{sdkBusy === 'restore-backup' ? 'Restoring Backup…' : 'Restore .sdk-backup Snapshot'}</span>
                </button>
              </>
            )}

            {onOpenStorageHub && (
              <button
                className="vsbutton vsbutton--secondary sdkmgr__upgrade"
                disabled={Boolean(sdkBusy)}
                onClick={() => onOpenStorageHub('sdks')}
              >
                <Codicon name="folder-library" size={13} />
                <span>Storage, Models &amp; SDK Hub…</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
