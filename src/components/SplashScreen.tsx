import { useEffect, useRef, useState } from 'react';

interface Props {
  booted: boolean;
  offline?: boolean;
  onDone: () => void;
}

/**
 * Startup flash screen shown on IDE launch with `/company_logo.png` centered
 * dead-middle of the screen, styled in VS Code Dark Modern.
 */
export function SplashScreen({ booted, offline = false, onDone }: Props) {
  const [minElapsed, setMinElapsed] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;

  useEffect(() => {
    const t = setTimeout(() => setMinElapsed(true), 300);
    return () => clearTimeout(t);
  }, []);

  useEffect(() => {
    if (!booted || !minElapsed) return;
    setLeaving(true);
    const t = setTimeout(() => onDoneRef.current(), 220);
    return () => clearTimeout(t);
  }, [booted, minElapsed]);

  return (
    <div
      className={`splash${leaving ? ' splash--leaving' : ''}`}
      data-testid="ecosystem-splash"
      role="status"
      aria-label="Starting Spid3r Studio"
    >
      <div className="splash__card">
        <div className="splash__logo-wrap">
          <img src="/company_logo.png" alt="Spid3r Ecosystem Logo" className="splash__logo" />
        </div>
        <div className="splash__title">SPID3R STUDIO</div>
        <div className="splash__subtitle">Unified IDE &middot; Language &middot; AppStudio &middot; Spid3rWeb</div>
        <div className="splash__bar">
          <div className="splash__bar-fill" />
        </div>
        <div className="splash__status">
          {!booted
            ? 'Initializing Spid3r Ecosystem Workbench…'
            : offline
              ? 'Bridge offline — opening disconnected workspace…'
              : 'Workbench ready…'}
        </div>
      </div>
    </div>
  );
}
