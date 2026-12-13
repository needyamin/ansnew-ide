import { useCallback, useEffect, useRef, useState } from 'react';
import { AiClient, type ProbeResult, type ProviderInfo } from '../lib/ai';
import { api } from '../lib/api';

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
  const [deletingId, setDeletingId] = useState<string | null>(null);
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
    if (!ai) {
      setError('AI bridge is connecting — try again in a moment.');
      return;
    }
    setSwitchError(null);
    ai.selectModel(p.id, {
      onDone: () => {
        reconcile();
        onToast(`Active: ${p.label}`, 'success');
      },
      onError: (message) => {
        setSwitchError(message);
        reconcile();
        onToast(message, 'error');
      },
    });
  };

  const save = () => {
    if (saving) return;
    if (!ai) {
      setError('AI bridge is connecting — try again in a moment.');
      return;
    }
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
          reconcile();
          if (!saved) {
            onToast('API saved.', 'success');
            return;
          }
          onToast(`${saved.label} saved.`, 'success');
          if (!String(activeId ?? '').startsWith('custom:')) {
            ai.selectModel(saved.id, {
              onDone: () => reconcile(),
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
    if (testing) return;
    if (!ai) {
      setProbe({ ok: false, error: 'AI bridge is connecting.' });
      return;
    }
    setTesting(true);
    setProbe(null);
    setError(null);
    ai.testProvider({ ...form }, {
      onDone: (res) => {
        setTesting(false);
        setProbe(res.probe ?? { ok: false, error: 'No response' });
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

  const remove = async (p: ProviderInfo) => {
    if (deletingId) return;
    setConfirmDeleteId(null);
    if (deleteTimer.current) window.clearTimeout(deleteTimer.current);
    setDeletingId(p.id);
    setError(null);
    try {
      const res = await api.deleteAiProvider(p.id);
      setProviders((res.providers as unknown as ProviderInfo[]) ?? []);
      reconcile();
      onToast(`${p.label} deleted.`, 'success');
    } catch (err) {
      const message = (err as Error).message;
      setError(message);
      onToast(message, 'error');
    } finally {
      setDeletingId(null);
    }
  };

  const canSave = Boolean(form.baseUrl.trim() && form.model.trim()) && !saving;

  return (
    <div className="scrim" onClick={onClose}>
      <div className="modal modal--providers" onClick={(e) => e.stopPropagation()} data-testid="providers-setup">
        <div className="modal__head">
          <div>
            <div className="modal__title">Custom API</div>
            <div className="modal__sub">Add an OpenAI-compatible API for chat.</div>
          </div>
          <button className="mini" onClick={onClose}>
            Close
          </button>
        </div>

        <div className="modal__body">
          {switchError && <div className="modal__error">{switchError}</div>}
          {providers.map((p) => {
            const isActive = activeId === p.id;
            const isDeleting = deletingId === p.id;
            return (
              <div key={p.id} className="model-row">
                <div className="model-row__main">
                  <div className="model-row__title">
                    {p.label}
                    {isActive && <span className="model-row__badge model-row__badge--active">Active</span>}
                  </div>
                  <div className="model-row__meta">
                    {hostOf(p.baseUrl)} · {p.model}
                    {p.hasKey ? ` · ${p.keyHint}` : ''}
                  </div>
                </div>
                <div className="model-row__actions">
                  <button className="mini" onClick={() => useForChat(p)} disabled={isActive || isDeleting}>
                    {isActive ? 'Active' : 'Use'}
                  </button>
                  {isDeleting ? (
                    <button className="mini" disabled>
                      Removing…
                    </button>
                  ) : confirmDeleteId === p.id ? (
                    <button
                      className="mini"
                      style={{ color: 'var(--error)' }}
                      onClick={() => remove(p)}
                      title="Confirm delete"
                    >
                      Confirm
                    </button>
                  ) : (
                    <button
                      className="mini"
                      disabled={Boolean(deletingId)}
                      onClick={() => beginConfirmDelete(p.id)}
                      title="Delete endpoint"
                    >
                      Delete
                    </button>
                  )}
                </div>
              </div>
            );
          })}

          {!providers.length && !error && <div className="empty">No custom API added.</div>}

          <div className="provider-form">
            <div className="provider-form__title">Add API</div>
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
                <span>Model ID</span>
                <input
                  value={form.model}
                  onChange={(e) => set({ model: e.target.value })}
                  placeholder="gpt-4o-mini"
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
                <span>API Key</span>
                <input
                  type="password"
                  value={form.apiKey}
                  onChange={(e) => set({ apiKey: e.target.value })}
                  placeholder="Optional"
                  spellCheck={false}
                  autoComplete="off"
                  aria-label="API key"
                />
              </label>
            </div>
            <div className="provider-form__actions">
              <button className="mini" onClick={test} disabled={testing || !form.baseUrl.trim() || !form.model.trim()}>
                {testing ? 'Testing…' : 'Test'}
              </button>
              <button className="mini mini--primary" onClick={save} disabled={!canSave}>
                {saving ? 'Saving…' : 'Save'}
              </button>
            </div>
            {probe && (
              <div className={`provider-form__verdict${probe.ok ? ' provider-form__verdict--ok' : ' provider-form__verdict--bad'}`}>
                {probe.ok
                  ? `Connected (${probe.latencyMs ?? '?'} ms)${probe.modelFound === false ? ` — model “${form.model}” not listed` : ''}`
                  : probe.error}
              </div>
            )}
            {error && <div className="modal__error">{error}</div>}
          </div>
        </div>

        <div className="modal__foot">
          <button className="linkbtn" onClick={onOpenModels}>
            Local models
          </button>
        </div>
      </div>
    </div>
  );
}
