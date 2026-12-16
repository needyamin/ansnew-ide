import { useEffect, useState } from 'react';
import { mediaKindForPath, mediaUrl } from '../lib/file-viewers';
import type { OpenTab } from '../state/ide';
import { Codicon } from './icons';

interface Props {
  tab: OpenTab;
}

/**
 * In-tab viewer for binary media (images, audio, video, PDF).
 *
 * The bytes come from `/api/fs/media` rather than the text reader, so the tab
 * model stays empty (not dirty, never written back). A filesystem change event
 * re-requests the stream with a cache-buster so replaced files refresh in place.
 */
export function MediaTabView({ tab }: Props) {
  const kind = mediaKindForPath(tab.path);
  const [bust, setBust] = useState(0);
  const [error, setError] = useState(false);
  const [actualSize, setActualSize] = useState(false);

  useEffect(() => {
    setError(false);
    setActualSize(false);
    setBust(0);
  }, [tab.path]);

  useEffect(() => {
    const onFsChanged = () => {
      setError(false);
      setBust(Date.now());
    };
    window.addEventListener('spid3r:fs-changed', onFsChanged);
    return () => window.removeEventListener('spid3r:fs-changed', onFsChanged);
  }, []);

  const src = mediaUrl(tab.path, bust || undefined);
  const label = kind ? kind.toUpperCase() : 'MEDIA';

  return (
    <div className="mediaview" data-testid="media-view" data-media-kind={kind || 'unknown'}>
      <div className="mediaview__bar">
        <span className="mediaview__name" title={tab.path}>
          <Codicon name={kind === 'pdf' ? 'file-pdf' : 'file-media'} size={14} />
          <span>{tab.name}</span>
        </span>
        <span className="mediaview__badge">{label}</span>
        <div className="mediaview__actions">
          {kind === 'image' && (
            <button
              type="button"
              className="mini"
              data-testid="media-zoom-toggle"
              onClick={() => setActualSize((v) => !v)}
              title={actualSize ? 'Fit image to pane' : 'Show image at 100%'}
            >
              {actualSize ? 'Fit' : '100%'}
            </button>
          )}
          <button
            type="button"
            className="mini"
            data-testid="media-reload"
            onClick={() => {
              setError(false);
              setBust(Date.now());
            }}
            title="Reload media"
          >
            Reload
          </button>
          <a className="mini mediaview__open" href={src} target="_blank" rel="noopener noreferrer" title="Open media in a new window">
            Open
          </a>
        </div>
      </div>

      <div className={`mediaview__body${actualSize ? ' is-actual' : ''}`}>
        {error ? (
          <div className="mediaview__error" data-testid="media-error">
            <Codicon name="warning" size={28} />
            <div className="mediaview__error-title">Preview unavailable for this file</div>
            <div className="mediaview__error-sub">
              The browser could not decode <code>{tab.name}</code>. It may use a codec this engine does not support.
            </div>
            <a className="vsbutton vsbutton--secondary" href={src} target="_blank" rel="noopener noreferrer">
              Open media directly
            </a>
          </div>
        ) : kind === 'image' ? (
          <img
            key={src}
            className="mediaview__img"
            data-testid="media-image"
            src={src}
            alt={tab.name}
            onError={() => setError(true)}
          />
        ) : kind === 'video' ? (
          <video
            key={src}
            className="mediaview__video"
            data-testid="media-video"
            src={src}
            controls
            preload="metadata"
            onError={() => setError(true)}
          />
        ) : kind === 'audio' ? (
          <div className="mediaview__audio-wrap" data-testid="media-audio">
            <Codicon name="play-circle" size={56} />
            <div className="mediaview__audio-name">{tab.name}</div>
            <audio key={src} className="mediaview__audio" src={src} controls preload="metadata" onError={() => setError(true)} />
          </div>
        ) : kind === 'pdf' ? (
          <iframe key={src} className="mediaview__pdf" data-testid="media-pdf" src={src} title={tab.name} />
        ) : (
          <div className="mediaview__error">
            <Codicon name="warning" size={28} />
            <div className="mediaview__error-title">No previewer for this file type</div>
          </div>
        )}
      </div>
    </div>
  );
}
