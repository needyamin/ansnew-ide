import { useEffect, useState } from 'react';

interface Props {
  booted: boolean;
  onDone: () => void;
}

/**
 * Startup flash screen shown on IDE launch with `/company_logo.png` centered
 * dead-middle of the screen, styled in VS Code Dark Modern.
 */
export function SplashScreen({ booted, onDone }: Props) {
  const [minElapsed, setMinElapsed] = useState(false);
  const [leaving, setLeaving] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => setMinElapsed(true), 1450);
    return () => clearTimeout(t);
  }, []);

  useEffect(() => {
    if (!booted || !minElapsed) return;
    setLeaving(true);
    const t = setTimeout(onDone, 280);
    return () => clearTimeout(t);
  }, [booted, minElapsed, onDone]);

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
          {booted ? 'Ecosystem & Language Server ready…' : 'Initializing Spid3r Ecosystem Workbench…'}
        </div>
      </div>
    </div>
  );
}
