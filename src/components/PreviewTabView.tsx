import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api';
import { useIde } from '../state/ide';
import { Codicon } from './icons';

interface Props {
  target: 'web' | 'mobile-preview';
  onSwitchTarget?: (next: 'web' | 'mobile-preview') => void;
  onToast?: (message: string, kind?: 'info' | 'error' | 'success' | 'warning') => void;
}

export function PreviewTabView({ target, onSwitchTarget, onToast }: Props) {
  const { state, dispatch } = useIde();
  const [nonce, setNonce] = useState(0);
  const [starting, setStarting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const [logsText, setLogsText] = useState('');

  const eco = state.ecosystem;
  const externalUrl = target === 'web' ? eco.webServerUrl : eco.mobilePreviewUrl;
  const iframeUrl = externalUrl ? `/eco-preview/${target}/` : null;

  const loadLogs = useCallback(async () => {
    try {
      const res = await api.ecosystemServerLogs(target);
      setLogsText(res.logs || (res.running ? '(no logs yet)' : '(server stopped)'));
    } catch (err) {
      setLogsText((err as Error).message);
    }
  }, [target]);

  useEffect(() => {
    if (!logsOpen) return;
    void loadLogs();
    const id = window.setInterval(() => void loadLogs(), 2000);
    return () => window.clearInterval(id);
  }, [logsOpen, loadLogs]);

  const startTarget = async (nextTarget: 'web' | 'mobile-preview') => {
    setStarting(true);
    try {
      const res = await api.ecosystemServer({ target: nextTarget, action: 'start' });
      const extUrl = res.url || null;
      const nextIframeUrl = extUrl ? `/eco-preview/${nextTarget}/` : null;
      dispatch({
        type: 'setEcosystem',
        patch:
          nextTarget === 'web'
            ? { webServerUrl: extUrl, previewUrl: nextIframeUrl, previewDevice: 'desktop' }
            : {
                mobilePreviewUrl: extUrl,
                previewUrl: nextIframeUrl,
                previewDevice: eco.mode === 'mobile' ? 'mobile' : 'desktop',
              },
      });
      setNonce((n) => n + 1);
      onToast?.(`${nextTarget === 'web' ? 'Website Server' : 'Mobile / PWA Preview'} live at ${extUrl}`, 'success');
    } catch (err) {
      const msg = (err as Error).message;
      dispatch({ type: 'appendOutput', lines: [{ kind: 'error', text: msg, channel: 'run' }] });
      dispatch({ type: 'setPanelVisible', visible: true });
      dispatch({ type: 'setPanelTab', tab: 'output' });
      onToast?.(msg, 'error');
    } finally {
      setStarting(false);
    }
  };

  const stopTarget = async () => {
    setStopping(true);
    try {
      await api.ecosystemServer({ target, action: 'stop' });
      const remainingPreviewUrl =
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
            ? { webServerUrl: null, previewUrl: remainingPreviewUrl }
            : { mobilePreviewUrl: null, previewUrl: remainingPreviewUrl },
      });
      setLogsOpen(false);
      onToast?.(`Stopped ${target === 'web' ? 'Website Server' : 'Mobile / PWA Preview'}`, 'info');
    } catch (err) {
      onToast?.(`Stop failed: ${(err as Error).message}`, 'error');
    } finally {
      setStopping(false);
    }
  };

  const showSwitcher =
    eco.mode === 'combined' && Boolean(onSwitchTarget);

  return (
    <div className="preview preview-tab" data-testid={`preview-tab-${target}`}>
      <div className="preview__bar preview-tab__bar">
        <div className="preview__url">
          <Codicon name={target === 'web' ? 'globe' : 'device-mobile'} size={13} />
          <span>{externalUrl ? `${externalUrl} (proxied)` : `${target === 'web' ? 'Website' : 'Mobile / PWA'} server stopped`}</span>
        </div>
        <div className="preview__controls">
          {showSwitcher && (
            <div className="preview-tab__switcher" role="group" aria-label="Preview target">
              <button
                type="button"
                className={`mini${target === 'web' ? ' mini--active' : ''}`}
                onClick={() => onSwitchTarget?.('web')}
              >
                Website
              </button>
              <button
                type="button"
                className={`mini${target === 'mobile-preview' ? ' mini--active' : ''}`}
                onClick={() => onSwitchTarget?.('mobile-preview')}
              >
                Mobile
              </button>
            </div>
          )}
          <button
            type="button"
            className={`mini${eco.previewDevice === 'desktop' ? ' mini--active' : ''}`}
            onClick={() => dispatch({ type: 'setEcosystem', patch: { previewDevice: 'desktop' } })}
            title="Desktop viewport"
          >
            Desktop
          </button>
          <button
            type="button"
            className={`mini${eco.previewDevice === 'tablet' ? ' mini--active' : ''}`}
            onClick={() => dispatch({ type: 'setEcosystem', patch: { previewDevice: 'tablet' } })}
            title="Tablet viewport"
          >
            Tablet
          </button>
          <button
            type="button"
            className={`mini${eco.previewDevice === 'mobile' ? ' mini--active' : ''}`}
            onClick={() => dispatch({ type: 'setEcosystem', patch: { previewDevice: 'mobile' } })}
            title="Mobile phone viewport"
          >
            Mobile
          </button>
          <button
            type="button"
            className={`mini${logsOpen ? ' mini--active' : ''}`}
            data-testid="preview-logs-btn"
            onClick={() => setLogsOpen((v) => !v)}
            title="Toggle Live Server Logs"
          >
            Logs
          </button>
          {iframeUrl && (
            <>
              <button
                type="button"
                className="iconbtn"
                data-testid="preview-reload-btn"
                onClick={() => setNonce((n) => n + 1)}
                title="Reload preview"
              >
                <Codicon name="refresh" size={14} />
              </button>
              <a
                className="iconbtn"
                href={externalUrl || iframeUrl}
                target="_blank"
                rel="noreferrer"
                title="Open in External Browser"
              >
                <Codicon name="link-external" size={14} />
              </a>
              <button
                type="button"
                className="mini mini--danger"
                data-testid="preview-stop-btn"
                disabled={stopping}
                onClick={() => void stopTarget()}
                title="Stop Preview Server"
              >
                {stopping ? 'Stopping…' : 'Stop'}
              </button>
            </>
          )}
        </div>
      </div>

      {logsOpen && (
        <div className="preview-tab__logs" data-testid="preview-logs-pane">
          <div className="preview-tab__logs-head">
            <span>Server Logs ({target})</span>
            <button type="button" className="mini" onClick={() => void loadLogs()}>
              Refresh
            </button>
          </div>
          <pre className="preview-tab__logs-body">{logsText || '(waiting for logs…)'}</pre>
        </div>
      )}

      {!iframeUrl ? (
        <div className="empty preview__empty" data-testid="preview-empty-state">
          <p>
            {target === 'web'
              ? 'Spid3rWeb server is not running. Start it below or from the Ecosystem sidebar.'
              : 'AppStudio Mobile / Web preview server is not running.'}
          </p>
          <div className="preview__launchers">
            {(eco.mode === 'web' || eco.mode === 'combined' || target === 'web') && (
              <button
                type="button"
                className="vsbutton"
                disabled={starting}
                onClick={() => void startTarget('web')}
              >
                <Codicon name="globe" size={14} />
                <span>{starting ? 'Starting Server…' : 'Start Website Server'}</span>
              </button>
            )}
            {(eco.mode === 'mobile' || eco.mode === 'native' || eco.mode === 'combined' || target === 'mobile-preview') && (
              <button
                type="button"
                className="vsbutton vsbutton--secondary"
                disabled={starting}
                onClick={() => void startTarget('mobile-preview')}
              >
                <Codicon name="device-mobile" size={14} />
                <span>{starting ? 'Building Preview…' : 'Start Mobile / PWA Preview'}</span>
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="preview__stage">
          <div className={`preview__frame-wrap preview__frame-wrap--${eco.previewDevice}`}>
            <iframe
              key={`${iframeUrl}-${nonce}`}
              src={iframeUrl}
              className="preview__iframe"
              title={`Ecosystem Live Preview (${target})`}
            />
          </div>
        </div>
      )}
    </div>
  );
}
