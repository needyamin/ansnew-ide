import { useEffect, useRef, useState } from 'react';
import { DEFAULT_SETTINGS, normalizeIdeSettings, type IdeSettings } from '../lib/settings';
import { useFocusTrap } from '../lib/useFocusTrap';

interface Props {
  settings: IdeSettings;
  themeMode: 'dark' | 'light';
  onChange: (next: IdeSettings) => void;
  onThemeChange: (next: 'dark' | 'light') => void;
  onClose: () => void;
}

export function SettingsModal({ settings, themeMode, onChange, onThemeChange, onClose }: Props) {
  const [tab, setTab] = useState<'ui' | 'json'>('ui');
  const [jsonDraft, setJsonDraft] = useState(() => JSON.stringify(settings, null, 2));
  const [jsonError, setJsonError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  useFocusTrap(dialogRef);

  useEffect(() => {
    if (tab === 'json') {
      setJsonDraft(JSON.stringify(settings, null, 2));
      setJsonError(null);
    }
  }, [tab, settings]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const applyJson = () => {
    try {
      const parsed = JSON.parse(jsonDraft);
      const next = normalizeIdeSettings(parsed);
      onChange(next);
      setJsonDraft(JSON.stringify(next, null, 2));
      setJsonError(null);
    } catch (err) {
      setJsonError((err as Error).message || 'Invalid JSON syntax');
    }
  };

  return (
    <div
      className="scrim"
      role="dialog"
      aria-modal="true"
      aria-label="Settings"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="modal modal--hub"
        onMouseDown={(e) => e.stopPropagation()}
        data-testid="settings-modal"
      >
        <div className="modal__head">
          <div>
            <div className="modal__title">Settings</div>
            <div className="modal__sub">
              Editor preferences, Magic Fix, code suggestions, auto-save, and UI theme (Ctrl+,).
            </div>
          </div>
          <div className="modal__head-actions">
            <button
              type="button"
              className={`mini${tab === 'ui' ? ' is-active' : ''}`}
              data-testid="settings-tab-ui"
              onClick={() => setTab('ui')}
            >
              Preferences
            </button>
            <button
              type="button"
              className={`mini${tab === 'json' ? ' is-active' : ''}`}
              data-testid="settings-tab-json"
              onClick={() => {
                setJsonDraft(JSON.stringify(settings, null, 2));
                setJsonError(null);
                setTab('json');
              }}
            >
              settings.json
            </button>
            <button type="button" className="mini" onClick={onClose}>
              Close
            </button>
          </div>
        </div>

        <div className="modal__body">
          {tab === 'ui' ? (
            <div className="settings-grid">
              <label className="settings-row">
                <div>
                  <div className="settings-row__label">Color Theme</div>
                  <div className="settings-row__desc">Switch between Dark Modern and Light Modern UI + terminal themes.</div>
                </div>
                <select
                  className="vsselect"
                  data-testid="setting-theme"
                  value={themeMode}
                  onChange={(e) => onThemeChange(e.target.value === 'light' ? 'light' : 'dark')}
                >
                  <option value="dark">Dark Modern</option>
                  <option value="light">Light Modern</option>
                </select>
              </label>

              <label className="settings-row">
                <div>
                  <div className="settings-row__label">Editor: Font Size</div>
                  <div className="settings-row__desc">Controls Monaco font size in pixels (10–28).</div>
                </div>
                <input
                  type="number"
                  min={10}
                  max={28}
                  className="vsinput settings-input-sm"
                  data-testid="setting-fontSize"
                  value={settings.fontSize}
                  onChange={(e) =>
                    onChange(normalizeIdeSettings({ ...settings, fontSize: Number(e.target.value) || 14 }))
                  }
                />
              </label>

              <label className="settings-row">
                <div>
                  <div className="settings-row__label">Editor: Tab Size</div>
                  <div className="settings-row__desc">Number of spaces equal to one tab stop.</div>
                </div>
                <select
                  className="vsselect"
                  data-testid="setting-tabSize"
                  value={String(settings.tabSize)}
                  onChange={(e) =>
                    onChange(normalizeIdeSettings({ ...settings, tabSize: Number(e.target.value) }))
                  }
                >
                  <option value="2">2</option>
                  <option value="4">4</option>
                  <option value="8">8</option>
                </select>
              </label>

              <label className="settings-row">
                <div>
                  <div className="settings-row__label">Editor: Insert Spaces</div>
                  <div className="settings-row__desc">Insert spaces when pressing Tab instead of hard tab characters.</div>
                </div>
                <input
                  type="checkbox"
                  data-testid="setting-insertSpaces"
                  checked={settings.insertSpaces}
                  onChange={(e) => onChange({ ...settings, insertSpaces: e.target.checked })}
                />
              </label>

              <label className="settings-row">
                <div>
                  <div className="settings-row__label">Editor: Word Wrap (Alt+Z)</div>
                  <div className="settings-row__desc">Controls whether long lines wrap at the viewport boundary.</div>
                </div>
                <select
                  className="vsselect"
                  data-testid="setting-wordWrap"
                  value={settings.wordWrap}
                  onChange={(e) =>
                    onChange({ ...settings, wordWrap: e.target.value === 'on' ? 'on' : 'off' })
                  }
                >
                  <option value="off">off</option>
                  <option value="on">on</option>
                </select>
              </label>

              <label className="settings-row">
                <div>
                  <div className="settings-row__label">Editor: Minimap</div>
                  <div className="settings-row__desc">Show code overview minimap on wide editor panes.</div>
                </div>
                <input
                  type="checkbox"
                  data-testid="setting-minimap"
                  checked={settings.minimap}
                  onChange={(e) => onChange({ ...settings, minimap: e.target.checked })}
                />
              </label>

              <label className="settings-row">
                <div>
                  <div className="settings-row__label">Editor: Line Numbers</div>
                  <div className="settings-row__desc">Controls display of editor gutter line numbers.</div>
                </div>
                <select
                  className="vsselect"
                  data-testid="setting-lineNumbers"
                  value={settings.lineNumbers}
                  onChange={(e) =>
                    onChange(normalizeIdeSettings({ ...settings, lineNumbers: e.target.value }))
                  }
                >
                  <option value="on">on</option>
                  <option value="relative">relative</option>
                  <option value="off">off</option>
                </select>
              </label>

              <label className="settings-row">
                <div>
                  <div className="settings-row__label">Editor: Sticky Scroll</div>
                  <div className="settings-row__desc">Pin enclosing scopes at the top of the editor during scroll.</div>
                </div>
                <input
                  type="checkbox"
                  data-testid="setting-stickyScroll"
                  checked={settings.stickyScroll}
                  onChange={(e) => onChange({ ...settings, stickyScroll: e.target.checked })}
                />
              </label>

              <label className="settings-row">
                <div>
                  <div className="settings-row__label">Files: Auto Save</div>
                  <div className="settings-row__desc">Automatically save dirty editor buffers after typing stops.</div>
                </div>
                <select
                  className="vsselect"
                  data-testid="setting-autoSave"
                  value={settings.autoSave}
                  onChange={(e) =>
                    onChange({
                      ...settings,
                      autoSave: e.target.value === 'afterDelay' ? 'afterDelay' : 'off',
                    })
                  }
                >
                  <option value="off">off</option>
                  <option value="afterDelay">afterDelay</option>
                </select>
              </label>

              <label className="settings-row">
                <div>
                  <div className="settings-row__label">Files: Auto Save Delay (ms)</div>
                  <div className="settings-row__desc">Debounce delay when Auto Save is set to afterDelay (300–10000 ms).</div>
                </div>
                <input
                  type="number"
                  min={300}
                  max={10000}
                  step={100}
                  className="vsinput settings-input-sm"
                  data-testid="setting-autoSaveDelayMs"
                  value={settings.autoSaveDelayMs}
                  disabled={settings.autoSave === 'off'}
                  onChange={(e) =>
                    onChange(normalizeIdeSettings({ ...settings, autoSaveDelayMs: Number(e.target.value) || 1000 }))
                  }
                />
              </label>

              <label className="settings-row">
                <div>
                  <div className="settings-row__label">Editor: Format On Save</div>
                  <div className="settings-row__desc">Run document formatting before writing Spid3r files to disk.</div>
                </div>
                <input
                  type="checkbox"
                  data-testid="setting-formatOnSave"
                  checked={settings.formatOnSave}
                  onChange={(e) => onChange({ ...settings, formatOnSave: e.target.checked })}
                />
              </label>

              <label className="settings-row">
                <div>
                  <div className="settings-row__label">Editor &amp; AI: Magic Fix</div>
                  <div className="settings-row__desc">
                    Show Magic Fix CodeLens, Quick Fix lightbulbs, and right-click auto-fix actions in Editor and AI Chat.
                  </div>
                </div>
                <input
                  type="checkbox"
                  data-testid="setting-magicFixEnabled"
                  checked={settings.magicFixEnabled}
                  onChange={(e) => onChange({ ...settings, magicFixEnabled: e.target.checked })}
                />
              </label>

              <label className="settings-row">
                <div>
                  <div className="settings-row__label">Editor &amp; AI: Code Suggestions</div>
                  <div className="settings-row__desc">
                    Enable autocomplete popups, LSP/snippet suggestions, and inline AI ghost-text completions.
                  </div>
                </div>
                <input
                  type="checkbox"
                  data-testid="setting-codeSuggestionEnabled"
                  checked={settings.codeSuggestionEnabled}
                  onChange={(e) => onChange({ ...settings, codeSuggestionEnabled: e.target.checked })}
                />
              </label>
            </div>
          ) : (
            <div className="settings-json">
              <textarea
                className="vstextarea settings-json__area"
                data-testid="settings-json-textarea"
                value={jsonDraft}
                onChange={(e) => {
                  setJsonDraft(e.target.value);
                  setJsonError(null);
                }}
                spellCheck={false}
                rows={14}
              />
              {jsonError && <div className="settings-json__error">{jsonError}</div>}
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 8 }}>
                <button type="button" className="vsbutton" data-testid="settings-json-apply" onClick={applyJson}>
                  Apply JSON
                </button>
              </div>
            </div>
          )}
        </div>

        <div className="modal__foot">
          <span className="modal__path">Persisted in browser storage (spid3r.ide.settings.v1)</span>
          <button
            type="button"
            className="mini"
            data-testid="settings-reset"
            onClick={() => onChange({ ...DEFAULT_SETTINGS })}
          >
            Reset Defaults
          </button>
        </div>
      </div>
    </div>
  );
}
