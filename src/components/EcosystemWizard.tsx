import { useEffect, useState } from 'react';
import type { EcosystemMode, EcosystemProjectMeta } from '../lib/api';
import { Codicon } from './icons';

interface ModeDef {
  id: EcosystemMode;
  title: string;
  badge: string;
  icon: string;
  defaultName: string;
  description: string;
  highlights: string[];
}

const MODES: ModeDef[] = [
  {
    id: 'mobile',
    title: 'Mobile App (Android & iOS)',
    badge: 'AppStudio Mobile',
    icon: 'device-mobile',
    defaultName: 'mobile-app',
    description: 'Cross-platform mobile UI in Spid3r (.mt) with Android Gradle/APK and iOS SwiftPM / xtool builds.',
    highlights: ['app.mt + MVC architecture', 'Live Mobile Frame Preview', 'Android APK & iOS .ipa'],
  },
  {
    id: 'native',
    title: 'Native App (Desktop GUI)',
    badge: 'AppStudio Native',
    icon: 'vm',
    defaultName: 'native-app',
    description: 'Standalone desktop application targeting Windows, macOS & Linux via AppStudio + LLVM AOT.',
    highlights: ['Multi-page Studio Demo', 'Native WebView (spid3r gui)', 'Single-file .exe / binary'],
  },
  {
    id: 'web',
    title: 'Website (Spid3rWeb Framework)',
    badge: 'Spid3rWeb v2.0',
    icon: 'globe',
    defaultName: 'web-app',
    description: 'Full-stack MVC web framework, REST API toolkit, ORM, SpiderBD v3 templates & Magic CLI.',
    highlights: ['routes/web.mt + server.mt', 'Live Embedded Site Preview', 'Magic CLI generators'],
  },
  {
    id: 'combined',
    title: 'Combine All Apps (Full Ecosystem)',
    badge: 'All-in-One Monorepo',
    icon: 'layers',
    defaultName: 'fullstack-app',
    description: 'Unified workspace combining AppStudio (Android, iOS, Desktop, PWA) + Spid3rWeb backend in one IDE.',
    highlights: ['app/ (Mobile + Desktop)', 'web/ (Spid3rWeb API & UI)', 'Shared ecosystem tools'],
  },
  {
    id: 'blank',
    title: 'Blank Workspace',
    badge: 'Fresh Code',
    icon: 'file-code',
    defaultName: 'blank-app',
    description: 'Clean fresh Spid3r project with minimal main.mt and spider.toml — start writing code immediately.',
    highlights: ['Zero boilerplate', 'Instant Tree/VM/Native run', 'Full LSP + AI support'],
  },
];

interface Props {
  projects: EcosystemProjectMeta[];
  activeSlug: string;
  busy: boolean;
  onCreate: (mode: EcosystemMode, name: string) => Promise<void>;
  onSelect: (slug: string) => Promise<void>;
  onSkip: () => void;
}

export function EcosystemWizard({ projects, activeSlug, busy, onCreate, onSelect, onSkip }: Props) {
  const [selected, setSelected] = useState<EcosystemMode>('combined');
  const [name, setName] = useState('fullstack-app');
  const [dirtyName, setDirtyName] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault();
        onSkip();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onSkip]);

  const chooseMode = (mode: ModeDef) => {
    setSelected(mode.id);
    if (!dirtyName) setName(mode.defaultName);
  };

  const selectedDef = MODES.find((m) => m.id === selected) ?? MODES[0];

  return (
    <div
      className="scrim ecowizard__scrim"
      data-testid="ecosystem-wizard"
      role="dialog"
      aria-modal="true"
      aria-label="Choose Spid3r Ecosystem Project"
    >
      <div className="ecowizard" onMouseDown={(e) => e.stopPropagation()}>
        <div className="ecowizard__head">
          <div className="ecowizard__brand">
            <img src="/company_logo.png" alt="Spid3r Logo" className="ecowizard__logo" />
            <div>
              <h2 className="ecowizard__title">Welcome to Spid3r Studio</h2>
              <p className="ecowizard__sub">
                Choose what you want to build — demo code or a blank workspace opens immediately in VS Code.
              </p>
            </div>
          </div>
          <button className="iconbtn" onClick={onSkip} disabled={busy} title="Close and continue current workspace">
            <Codicon name="close" size={16} />
          </button>
        </div>

        <div className="ecowizard__body">
          <div className="ecowizard__grid" role="radiogroup" aria-label="Ecosystem project type">
            {MODES.map((m) => {
              const active = selected === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  data-testid={`wizard-mode-${m.id}`}
                  className={`ecowizard__card${active ? ' ecowizard__card--active' : ''}`}
                  onClick={() => chooseMode(m)}
                  disabled={busy}
                >
                  <div className="ecowizard__card-top">
                    <span className="ecowizard__card-icon">
                      <Codicon name={m.icon} size={20} />
                    </span>
                    <span className="ecowizard__badge">{m.badge}</span>
                  </div>
                  <div className="ecowizard__card-title">{m.title}</div>
                  <div className="ecowizard__card-desc">{m.description}</div>
                  <ul className="ecowizard__card-list">
                    {m.highlights.map((h) => (
                      <li key={h}>
                        <Codicon name="check" size={12} /> {h}
                      </li>
                    ))}
                  </ul>
                </button>
              );
            })}
          </div>

          <div className="ecowizard__form">
            <label className="ecowizard__field">
              <span>Project Folder Name</span>
              <input
                className="vsinput"
                value={name}
                disabled={busy}
                onChange={(e) => {
                  setDirtyName(true);
                  setName(e.target.value);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !busy) {
                    e.preventDefault();
                    void onCreate(selected, name);
                  }
                }}
                placeholder={selectedDef.defaultName}
                aria-label="Project Folder Name"
              />
            </label>
            <div className="ecowizard__actions">
              <button
                type="button"
                className="vsbutton vsbutton--secondary"
                onClick={onSkip}
                disabled={busy}
                data-testid="wizard-skip"
              >
                Continue Current Workspace
              </button>
              <button
                type="button"
                className="vsbutton"
                onClick={() => void onCreate(selected, name)}
                disabled={busy}
                data-testid="wizard-create"
              >
                <Codicon name={busy ? 'sync' : 'rocket'} size={14} className={busy ? 'codicon-modifier-spin' : ''} />
                <span>{busy ? 'Scaffolding Ecosystem…' : `Create ${selectedDef.title.split(' (')[0]} & Open`}</span>
              </button>
            </div>
          </div>

          {projects.length > 0 && (
            <div className="ecowizard__recent">
              <div className="ecowizard__recent-label">Existing Workspaces &amp; Projects:</div>
              <div className="ecowizard__recent-list">
                {projects.map((p) => (
                  <button
                    key={p.slug}
                    type="button"
                    disabled={busy}
                    className={`ecowizard__pill${p.slug === activeSlug ? ' ecowizard__pill--active' : ''}`}
                    onClick={() => void onSelect(p.slug)}
                    title={p.path}
                  >
                    <Codicon
                      name={
                        p.mode === 'mobile'
                          ? 'device-mobile'
                          : p.mode === 'native'
                            ? 'vm'
                            : p.mode === 'web'
                              ? 'globe'
                              : p.mode === 'combined'
                                ? 'layers'
                                : 'folder'
                      }
                      size={13}
                    />
                    <span>{p.name}</span>
                    <span className="ecowizard__pill-mode">{p.mode}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
