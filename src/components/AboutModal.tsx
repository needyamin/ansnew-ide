import { useEffect, useRef, useState } from 'react';
import { useFocusTrap } from '../lib/useFocusTrap';
import { Codicon } from './icons';

interface Props {
  version: string;
  spid3rAvailable: boolean;
  spid3rVersion?: string | null;
  projectName: string;
  mode: string;
  themeMode: string;
  onClose: () => void;
}

interface PlatformItem {
  name: string;
  kind: string;
  description: string;
  tags: string[];
  url: string;
  icon: string;
  tone: 'blue' | 'green' | 'violet';
}

interface ProductItem {
  name: string;
  kind: string;
  description: string;
  url: string;
  icon: string;
  tone: 'sky' | 'orange' | 'green' | 'amber';
}

const PLATFORM: PlatformItem[] = [
  {
    name: 'Spid3r',
    kind: 'Programming Language',
    description:
      'General-purpose language (.matrix / .mt) with one frontend, four backends and zero runtime dependencies.',
    tags: ['.matrix', '4 Backends', 'Zero Deps'],
    url: 'https://github.com/needyamin/spid3r',
    icon: 'code',
    tone: 'blue',
  },
  {
    name: 'Spid3rWeb',
    kind: 'Web Framework',
    description:
      'Lightweight MVC framework with an O(1) router, built-in ORM, migrations, auth, caching, queues and a full CLI.',
    tags: ['MVC', 'ORM', 'Zero Deps'],
    url: 'https://github.com/needyamin/spid3r_web',
    icon: 'globe',
    tone: 'green',
  },
  {
    name: 'Spid3r Studio',
    kind: 'UI Framework',
    description:
      'Declarative UI framework and scope-aware bundler: one .matrix codebase for Windows, macOS, Linux, Android, iOS and Web/PWA.',
    tags: ['6 Platforms', 'WASM', 'Declarative UI'],
    url: 'https://github.com/needyamin/spid3r-studio',
    icon: 'layers',
    tone: 'violet',
  },
];

const PRODUCTS: ProductItem[] = [
  {
    name: 'Media Downloader 4K',
    kind: 'Desktop App',
    description: 'Download queue, batch media conversion, OCR, PDF tools and screen recording in one desktop hub.',
    url: 'https://github.com/ansnew/media-downloader',
    icon: 'device-desktop',
    tone: 'sky',
  },
  {
    name: 'Advanced PDF Reader',
    kind: 'Desktop App',
    description: 'Native Rust PDF reader with PDFium rendering, annotations, form-fill and offline Bangla lookup.',
    url: 'https://github.com/ansnew/pdf-reader',
    icon: 'book',
    tone: 'orange',
  },
  {
    name: 'LingoLearn Phonetics',
    kind: 'Education',
    description: 'English pronunciation trainer with IPA phonetics, Bangla meanings and read-aloud scoring.',
    url: 'https://github.com/ansnew/lingolearn-phonetics',
    icon: 'sparkle',
    tone: 'green',
  },
  {
    name: 'Project YX',
    kind: 'Desktop App',
    description: 'Open-source Rust + Tauri video editor with a fast multi-track timeline and 4K / 9:16 export.',
    url: 'https://github.com/ansnew/project-yx',
    icon: 'rocket',
    tone: 'amber',
  },
];

const LINKS = [
  { label: 'ansnew.com', href: 'https://www.ansnew.com/', icon: 'globe' },
  { label: 'inside.ansnew.com', href: 'https://inside.ansnew.com', icon: 'organization' },
  { label: 'GitHub', href: 'https://github.com/ansnew', icon: 'github' },
  { label: 'info@ansnew.com', href: 'mailto:info@ansnew.com', icon: 'mail' },
];

export function AboutModal({
  version,
  spid3rAvailable,
  spid3rVersion,
  projectName,
  mode,
  themeMode,
  onClose,
}: Props) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | null>(null);

  useFocusTrap(dialogRef);

  useEffect(() => {
    return () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    };
  }, []);

  const compilerLabel = spid3rAvailable ? `v${spid3rVersion || 'installed'}` : 'Not installed / not linked';
  const themeLabel = themeMode === 'dark' ? 'Dark Modern' : 'Light Modern';

  const handleCopy = () => {
    const summary = [
      `ANSNEW IDE ${version}`,
      'Publisher: ANSNEW TECH.',
      `Spid3r Compiler: ${compilerLabel}`,
      `Active Workspace: ${projectName} (${mode})`,
      `Theme: ${themeLabel}`,
      'Website: https://www.ansnew.com/',
    ].join('\n');
    const markCopied = () => {
      setCopied(true);
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(false), 1600);
    };
    try {
      void navigator.clipboard.writeText(summary).then(markCopied, () => {});
    } catch {
      /* clipboard unavailable */
    }
  };

  return (
    <div
      className="scrim scrim--center about-scrim"
      role="dialog"
      aria-modal="true"
      aria-label="About ANSNEW IDE"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="about" ref={dialogRef} onMouseDown={(e) => e.stopPropagation()} data-testid="about-modal">
        <header className="about__hero">
          <div className="about__hero-grid" aria-hidden="true" />
          <div className="about__hero-glow about__hero-glow--blue" aria-hidden="true" />
          <div className="about__hero-glow about__hero-glow--green" aria-hidden="true" />

          <div className="about__brand">
            <div className="about__logo-tile">
              <img src="/company_logo.png" alt="ANSNEW IDE Logo" className="about__logo" />
            </div>
            <div className="about__brand-text">
              <div className="about__eyebrow">
                <span>ANSNEW TECH.</span>
                <span className="about__eyebrow-dot" />
                <span>Spid3r Platform</span>
              </div>
              <h2 className="about__title">ANSNEW IDE</h2>
              <p className="about__tagline">
                Unified IDE for Spid3r, AppStudio &amp; Spid3rWeb — write, run, debug and ship from one place.
              </p>
              <div className="about__pills">
                <span className="about__pill about__pill--accent">v{version}</span>
                <span className="about__pill">Open Source</span>
                <span className="about__pill">Dhaka, Bangladesh</span>
              </div>
            </div>
          </div>

          <button className="about__close" onClick={onClose} aria-label="Close About dialog" title="Close (Esc)">
            <Codicon name="close" size={15} />
          </button>
        </header>

        <div className="about__body">
          <section className="about__section">
            <div className="about__section-head">
              <span className="about__section-icon">
                <Codicon name="info" size={13} />
              </span>
              <h3>This Installation</h3>
              <button
                type="button"
                className={`about__copy${copied ? ' about__copy--done' : ''}`}
                onClick={handleCopy}
                title="Copy version information"
              >
                <Codicon name={copied ? 'check' : 'copy'} size={12} />
                <span>{copied ? 'Copied' : 'Copy info'}</span>
              </button>
            </div>
            <div className="about__facts">
              <div className="about__fact">
                <span className="about__fact-label">IDE Version</span>
                <span className="about__fact-value about__fact-value--mono">{version}</span>
              </div>
              <div className="about__fact">
                <span className="about__fact-label">Publisher</span>
                <span className="about__fact-value">ANSNEW TECH.</span>
              </div>
              <div className="about__fact">
                <span className="about__fact-label">Spid3r Compiler</span>
                <span className="about__fact-value about__fact-value--mono">
                  <span
                    className={`about__status-dot${spid3rAvailable ? ' about__status-dot--ok' : ' about__status-dot--off'}`}
                    aria-hidden="true"
                  />
                  {compilerLabel}
                </span>
              </div>
              <div className="about__fact">
                <span className="about__fact-label">Active Workspace</span>
                <span className="about__fact-value" title={`${projectName} (${mode})`}>
                  {projectName} <span className="about__fact-muted">({mode})</span>
                </span>
              </div>
              <div className="about__fact">
                <span className="about__fact-label">Theme</span>
                <span className="about__fact-value">{themeLabel}</span>
              </div>
              <div className="about__fact">
                <span className="about__fact-label">Runtime</span>
                <span className="about__fact-value about__fact-value--mono">Spid3r + AppStudio</span>
              </div>
            </div>
          </section>

          <section className="about__section">
            <div className="about__section-head">
              <span className="about__section-icon">
                <Codicon name="organization" size={13} />
              </span>
              <h3>About ANSNEW TECH.</h3>
              <span className="about__section-note">Open-Source Creator · Est. 2021</span>
            </div>
            <p className="about__prose">
              Founded in 2021 in Dhaka, Bangladesh, ANSNEW TECH. is an open-source creator leading the development of
              transparent, high-performance software and self-contained technology ecosystems spanning programming
              languages, frameworks, native applications and data tools — all built in the open.
            </p>
            <div className="about__mission">
              <span className="about__mission-mark" aria-hidden="true">
                <Codicon name="sparkle" size={14} />
              </span>
              <div>
                <div className="about__mission-text">
                  Smart Software for Smarter Business — making technology smarter, simpler and more accessible.
                </div>
                <div className="about__mission-tag">Engineering Tomorrow. Building Today.</div>
              </div>
            </div>
            <div className="about__chips">
              <span className="about__chip">
                <Codicon name="calendar" size={12} /> Est. 2021
              </span>
              <span className="about__chip">
                <Codicon name="repo" size={12} /> 10 Open-Source Projects
              </span>
              <span className="about__chip">
                <Codicon name="code" size={12} /> Python · Rust · Java · PHP · TypeScript · SQL
              </span>
              <span className="about__chip">
                <Codicon name="verified" size={12} /> Microsoft Store · Chrome Web Store · SourceForge
              </span>
            </div>
          </section>

          <section className="about__section">
            <div className="about__section-head">
              <span className="about__section-icon">
                <Codicon name="layers" size={13} />
              </span>
              <h3>The Spid3r Platform</h3>
              <span className="about__section-note">In-house technology ecosystem</span>
            </div>
            <div className="about__grid about__grid--platform">
              {PLATFORM.map((item) => (
                <a
                  key={item.name}
                  className="about__card"
                  href={item.url}
                  target="_blank"
                  rel="noreferrer noopener"
                  title={`Open ${item.name} on GitHub`}
                >
                  <div className="about__card-top">
                    <span className={`about__card-icon about__tone--${item.tone}`}>
                      <Codicon name={item.icon} size={16} />
                    </span>
                    <Codicon name="link-external" size={12} className="about__card-ext" />
                  </div>
                  <div className="about__card-name">{item.name}</div>
                  <div className="about__card-kind">{item.kind}</div>
                  <p className="about__card-desc">{item.description}</p>
                  <div className="about__card-tags">
                    {item.tags.map((tag) => (
                      <span key={tag} className="about__tag">
                        {tag}
                      </span>
                    ))}
                  </div>
                </a>
              ))}
            </div>
          </section>

          <section className="about__section">
            <div className="about__section-head">
              <span className="about__section-icon">
                <Codicon name="package" size={13} />
              </span>
              <h3>More from ANSNEW</h3>
              <a
                className="about__section-link"
                href="https://inside.ansnew.com"
                target="_blank"
                rel="noreferrer noopener"
              >
                inside.ansnew.com
                <Codicon name="link-external" size={11} />
              </a>
            </div>
            <div className="about__grid about__grid--products">
              {PRODUCTS.map((item) => (
                <a
                  key={item.name}
                  className="about__product"
                  href={item.url}
                  target="_blank"
                  rel="noreferrer noopener"
                  title={`Open ${item.name} on GitHub`}
                >
                  <span className={`about__card-icon about__tone--${item.tone}`}>
                    <Codicon name={item.icon} size={15} />
                  </span>
                  <div className="about__product-text">
                    <div className="about__product-name">
                      {item.name}
                      <span className="about__product-kind">{item.kind}</span>
                    </div>
                    <div className="about__product-desc">{item.description}</div>
                  </div>
                  <Codicon name="link-external" size={12} className="about__card-ext" />
                </a>
              ))}
            </div>
          </section>
        </div>

        <footer className="about__foot">
          <div className="about__foot-links">
            {LINKS.map((link) => (
              <a
                key={link.label}
                className="about__foot-link"
                href={link.href}
                target={link.href.startsWith('mailto:') ? undefined : '_blank'}
                rel="noreferrer noopener"
              >
                <Codicon name={link.icon} size={12} />
                {link.label}
              </a>
            ))}
          </div>
          <div className="about__foot-meta">© 2026 ANSNEW TECH. · Engineering Tomorrow. Building Today.</div>
        </footer>
      </div>
    </div>
  );
}
