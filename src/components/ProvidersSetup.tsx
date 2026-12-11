import { useCallback, useEffect, useRef, useState } from 'react';
import { AiClient, type ProbeResult, type ProviderInfo } from '../lib/ai';

/**
 * Custom AI endpoints — "bring your own API".
 *
 * Deliberately its own surface rather than a section inside `ModelSetup`: that
 * modal is titled "Local AI models" and promises "nothing leaves this machine",
 * and a bearer-token endpoint three rows below a 2.5 GB download would make
 * that promise a lie on the exact screen where the user is asked to trust it.
 *
 * What this screen can and cannot do is stated once, at the top, because the
 * distinction is load-bearing: a custom endpoint serves Chat and Explain.
 * Generate, Refactor, Multi-file and inline completion are local-weight
 * features and stay that way.
 */

interface Props {
  ai: AiClient | null;
  /** The chat model currently persisted (`custom:<id>` when one of these is live). */
  activeId?: string | null;
  onClose: () => void;
  onToast: (message: string, kind?: 'info' | 'error' | 'success' | 'warning') => void;
  /** Opens the local model manager — the answer to "but Generate stopped working". */
  onOpenModels: () => void;
}

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

const EMPTY = { label: '', baseUrl: '', apiKey: '', model: '' };

export function ProvidersSetup({ ai, activeId, onClose, onToast, onOpenModels }: Props) {
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [form, setForm] = useState(EMPTY);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [probe, setProbe] = useState<ProbeResult | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  /** Why the last switch failed — kept on screen, not only in a toast. */
  const [switchError, setSwitchError] = useState<string | null>(null);
  const deleteTimer = useRef<number | null>(null);
  const retriedRef = useRef(false);

  /**
   * Tells the chat pane to re-read status + inventory. A failed switch leaves
   * the header on "starting…" unless something reconciles it, and this modal
   * has no dispatcher of its own.
   */
  const reconcile = () => window.dispatchEvent(new Event('spid3r:ai-models-changed'));

  const refresh = useCallback(() => {
    AiClient.fetchModels()
      .then((res) => {
        setProviders(res.providers ?? []);
        setError(null);
      })
      .catch((err) => {
        setError((err as Error).message);
        // One silent retry: a half-open socket at open time must not read as
        // "no endpoints" — the same failure the model manager had in the field.
        if (!retriedRef.current) {
          retriedRef.current = true;
          setTimeout(() => refresh(), 1500);
        }
      });
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const set = (patch: Partial<typeof EMPTY>) => {
    setForm((f) => ({ ...f, ...patch }));
    // A verdict belongs to the values it was measured on.
    setProbe(null);
  };

  /**
   * No "switching…" toast on purpose: the pane's header already flips to
   * "starting…" within a frame, and a toast that is replaced by the real
   * verdict 150 ms later only buries that verdict.
   */
  const useForChat = (p: ProviderInfo) => {
    if (!ai) return;
    setSwitchError(null);
    ai.selectModel(p.id, {
      onDone: () => {
        reconcile();
        onToast(`Chat model: ${p.label}`, 'success');
      },
      onError: (message) => {
        setSwitchError(message);
        reconcile();
        onToast(message, 'error');
      },
    });
  };

  const save = () => {
    if (!ai || saving) return;
    setSaving(true);
    setError(null);
    ai.saveProvider(
      { label: form.label, baseUrl: form.baseUrl, apiKey: form.apiKey, model: form.model },
      {
        onDone: (res) => {
          setSaving(false);
          const saved = res.provider;
          setProviders(res.providers ?? []);
          setForm(EMPTY);
          setProbe(null);
          window.dispatchEvent(new Event('spid3r:ai-models-changed'));
          if (!saved) {
            onToast('Endpoint saved.', 'success');
            return;
          }
          onToast(`${saved.label} saved.`, 'success');
          // Adding an endpoint is intent to use it. If chat already runs on
          // another custom endpoint, leave that choice alone.
          if (!String(activeId ?? '').startsWith('custom:')) {
            ai.selectModel(saved.id, {
              onDone: () => {
                reconcile();
                onToast(`Chat model: ${saved.label}`, 'success');
              },
              onError: (message) => {
                setSwitchError(message);
                reconcile();
                onToast(message, 'error');
              },
            });
          }
        },
        onError: (message) => {
          setSaving(false);
          setError(message);
        },
      }
    );
  };

  const test = () => {
    if (!ai || testing) return;
    setTesting(true);
    setProbe(null);
    setError(null);
    ai.testProvider({ ...form }, {
      onDone: (res) => {
        setTesting(false);
        setProbe(res.probe ?? { ok: false, error: 'no verdict returned' });
      },
      onError: (message) => {
        setTesting(false);
        setProbe({ ok: false, error: message });
      },
    });
  };

  const beginConfirmDelete = (id: string) => {
    setConfirmDeleteId(id);
    if (deleteTimer.current) window.clearTimeout(deleteTimer.current);
    deleteTimer.current = window.setTimeout(() => setConfirmDeleteId(null), 5000);
  };

  const remove = (p: ProviderInfo) => {
    if (!ai) return;
    setConfirmDeleteId(null);
    if (deleteTimer.current) window.clearTimeout(deleteTimer.current);
    ai.deleteProvider(p.id, {
      onDone: (res) => {
        setProviders(res.providers ?? []);
        window.dispatchEvent(new Event('spid3r:ai-models-changed'));
        onToast(`${p.label} removed.`, 'success');
      },
      onError: (message) => onToast(message, 'error'),
    });
  };

  const canSave = Boolean(form.baseUrl.trim() && form.model.trim()) && !saving;
  const activeIsCustom = String(activeId ?? '').startsWith('custom:');

  return (
    <div className="scrim" onClick={onClose}>
      <div className="modal modal--providers" onClick={(e) => e.stopPropagation()} data-testid="providers-setup">
        <div className="modal__head">
          <div>
            <div className="modal__title">AI providers</div>
            <div className="modal__sub">
              Chat and Explain can run on any OpenAI-compatible endpoint you own. Generate, Refactor and inline completion still need
              local weights.
            </div>
          </div>
          <button className="mini" onClick={onClose}>
            Close
          </button>
        </div>

        <div className="modal__body">
          {switchError && <div className="modal__error">{switchError}</div>}
          {providers.map((p) => {
            const isActive = activeId === p.id;
            return (
              <div key={p.id} className="model-row">
                <div className="model-row__main">
                  <div className="model-row__title">
                    {p.label}
                    <span className="model-row__badge">api</span>
                    {isActive && <span className="model-row__badge model-row__badge--active">in use</span>}
                  </div>
                  <div className="model-row__meta">
                    {hostOf(p.baseUrl)} · {p.model}
                  </div>
                  <div className="model-row__note">
                    {p.hasKey ? `key ${p.keyHint}` : 'no key'} · requests leave this machine only while this endpoint is selected
                  </div>
                </div>
                <div className="model-row__actions">
                  <button className="mini" onClick={() => useForChat(p)} disabled={isActive} title="Use this endpoint for Chat and Explain">
                    {isActive ? 'in use' : 'Use for chat'}
                  </button>
                  {confirmDeleteId === p.id ? (
                    <button className="mini" style={{ color: 'var(--error)' }} onClick={() => remove(p)} title="Second click removes the endpoint and its stored key">
                      confirm delete
                    </button>
                  ) : (
                    <button className="mini" onClick={() => beginConfirmDelete(p.id)} title="Remove this endpoint and its stored key">
                      Delete
                    </button>
                  )}
                </div>
              </div>
            );
          })}

          {!providers.length && !error && (
            <div className="empty">
              No custom API yet. Add any OpenAI-compatible endpoint: base URL, API key, and the exact model id your server expects. Chat
              and Explain will use it — inline completion and Generate still need a local model.
            </div>
          )}

          <div className="provider-form">
            <div className="provider-form__title">Add an endpoint</div>
            <div className="provider-form__grid">
              <label className="provider-form__field">
                <span>Name</span>
                <input
                  value={form.label}
                  onChange={(e) => set({ label: e.target.value })}
                  placeholder="My API"
                  spellCheck={false}
                  aria-label="Endpoint name"
                />
              </label>
              <label className="provider-form__field">
                <span>Model</span>
                <input
                  value={form.model}
                  onChange={(e) => set({ model: e.target.value })}
                  placeholder="qwen2.5-coder-1.5b"
                  spellCheck={false}
                  aria-label="Model id"
                />
              </label>
              <label className="provider-form__field provider-form__field--wide">
                <span>Base URL</span>
                <input
                  value={form.baseUrl}
                  onChange={(e) => set({ baseUrl: e.target.value })}
                  placeholder="https://api.example.com/v1"
                  spellCheck={false}
                  aria-label="Base URL"
                />
              </label>
              <label className="provider-form__field provider-form__field--wide">
                <span>API key</span>
                <input
                  type="password"
                  value={form.apiKey}
                  onChange={(e) => set({ apiKey: e.target.value })}
                  placeholder="optional — leave empty for endpoints on your network"
                  spellCheck={false}
                  autoComplete="off"
                  aria-label="API key"
                />
              </label>
            </div>
            <div className="provider-form__hint">
              Paste the URL you would curl, with or without <code>/chat/completions</code> — it is normalized on save.
            </div>
            <div className="provider-form__actions">
              <button className="mini" onClick={test} disabled={testing || !form.baseUrl.trim() || !form.model.trim()}>
                {testing ? 'testing…' : 'Test'}
              </button>
              <button className="mini mini--primary" onClick={save} disabled={!canSave}>
                {saving ? 'saving…' : 'Save'}
              </button>
            </div>
            {probe && (
              <div className={`provider-form__verdict${probe.ok ? ' provider-form__verdict--ok' : ' provider-form__verdict--bad'}`}>
                {probe.ok
                  ? `Connected in ${probe.latencyMs ?? '?'} ms — one-token reply received.${
                      probe.modelFound === false
                        ? ` That server does not list “${form.model}”, so the model id may be wrong.`
                        : ''
                    }`
                  : probe.error}
              </div>
            )}
            {error && <div className="modal__error">{error}</div>}
          </div>
        </div>

        <div className="modal__foot">
          <span className="modal__path">
            {activeIsCustom
              ? 'Chat is on a custom endpoint — inline completion still runs locally.'
              : // Not a hard-coded path: SPID3R_AI_CONFIG can move the file, so
                // naming one would be wrong on a machine that sets it.
                'Keys are stored unencrypted in Spid3r’s local config file (gitignored).'}{' '}
            <button className="linkbtn" onClick={onOpenModels}>
              Local models
            </button>
          </span>
        </div>
      </div>
    </div>
  );
}
