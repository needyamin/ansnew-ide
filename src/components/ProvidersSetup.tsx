import { useCallback, useEffect, useRef, useState } from 'react';
import { AiClient, type ProbeResult, type ProviderInfo } from '../lib/ai';
import { api } from '../lib/api';
import { useFocusTrap } from '../lib/useFocusTrap';

interface Props {
  ai: AiClient | null;
  /** The chat model currently persisted (`custom:<id>` when one of these is live). */
  activeId?: string | null;
  onClose: () => void;
  onToast: (message: string, kind?: 'info' | 'error' | 'success' | 'warning') => void;
  onOpenModels: () => void;
}

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

interface ProviderForm {
  providerId?: string;
  label: string;
  baseUrl: string;
  apiKey: string;
  clearKey: boolean;
  model: string;
  contextTokens: number;
  supportsCode: boolean;
}

const EMPTY: ProviderForm = {
  providerId: undefined,
  label: '',
  baseUrl: '',
  apiKey: '',
  clearKey: false,
  model: '',
  contextTokens: 32768,
  supportsCode: false,
};

const PRESETS: Array<{ name: string; label: string; baseUrl: string; model: string; contextTokens: number }> = [
  { name: 'OpenAI', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', contextTokens: 128000 },
  { name: 'Ollama', label: 'Ollama (Local)', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5-coder:7b', contextTokens: 32768 },
  { name: 'OpenRouter', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'qwen/qwen-2.5-coder-32b-instruct', contextTokens: 32768 },
  { name: 'Groq', label: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile', contextTokens: 32768 },
  { name: 'DeepSeek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', contextTokens: 64000 },
];

export function ProvidersSetup({ ai, activeId, onClose, onToast, onOpenModels }: Props) {
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [form, setForm] = useState<ProviderForm>(EMPTY);
  const [showKey, setShowKey] = useState(false);
  const [activateOnSave, setActivateOnSave] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [advertisedModels, setAdvertisedModels] = useState<string[]>([]);
  const [probe, setProbe] = useState<ProbeResult | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const deleteTimer = useRef<number | null>(null);
  const retriedRef = useRef(false);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useFocusTrap(dialogRef);

  const reconcile = () => window.dispatchEvent(new Event('spid3r:ai-models-changed'));

  const refresh = useCallback(() => {
    AiClient.fetchModels()
      .then((res) => {
        setProviders(res.providers ?? []);
        setError(null);
      })
      .catch((err) => {
        setError((err as Error).message);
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

  const set = (patch: Partial<ProviderForm>) => {
    setForm((f) => ({ ...f, ...patch }));
    setProbe(null);
  };

  const applyPreset = (p: (typeof PRESETS)[number]) => {
    setForm({
      ...EMPTY,
      label: p.label,
      baseUrl: p.baseUrl,
      model: p.model,
      contextTokens: p.contextTokens,
    });
    setAdvertisedModels([]);
    setProbe(null);
    setError(null);
  };

  const startEdit = (p: ProviderInfo) => {
    setForm({
      providerId: p.id,
      label: p.label,
      baseUrl: p.baseUrl,
      apiKey: '',
      clearKey: false,
      model: p.model,
      contextTokens: p.contextTokens,
      supportsCode: Boolean(p.supportsCode),
    });
    setAdvertisedModels([]);
    setProbe(null);
    setError(null);
  };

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
    const isEditing = Boolean(form.providerId);
    const apiKeyPayload =
      isEditing && !form.apiKey.trim()
        ? form.clearKey
          ? ''
          : undefined
        : form.apiKey.trim();

    ai.saveProvider(
      {
        providerId: form.providerId,
        label: form.label,
        baseUrl: form.baseUrl,
        apiKey: apiKeyPayload,
        model: form.model,
        contextTokens: form.contextTokens,
        supportsCode: form.supportsCode,
      },
      {
        onDone: (res) => {
          setSaving(false);
          const saved = res.provider;
          setProviders(res.providers ?? []);
          setForm(EMPTY);
          setAdvertisedModels([]);
          setProbe(null);
          reconcile();
          if (!saved) {
            onToast('API saved.', 'success');
            return;
          }
          onToast(`${saved.label} ${isEditing ? 'updated' : 'saved'}.`, 'success');
          if (activateOnSave && !String(activeId ?? '').startsWith('custom:')) {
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
    ai.testProvider(
      {
        providerId: form.providerId,
        label: form.label,
        baseUrl: form.baseUrl,
        apiKey: form.apiKey.trim() || undefined,
        model: form.model,
      },
      {
        onDone: (res) => {
          setTesting(false);
          const verdict = res.probe ?? { ok: false, error: 'No response' };
          setProbe(verdict);
          if (verdict.models?.length) setAdvertisedModels(verdict.models);
        },
        onError: (message) => {
          setTesting(false);
          setProbe({ ok: false, error: message });
        },
      }
    );
  };

  const testSaved = (p: ProviderInfo) => {
    if (!ai || testingId) return;
    setTestingId(p.id);
    setSwitchError(null);
    ai.testProvider(
      { providerId: p.id },
      {
        onDone: (res) => {
          setTestingId(null);
          const v = res.probe;
          if (v?.ok) onToast(`${p.label}: Connected (${v.latencyMs ?? '?'} ms)`, 'success');
          else onToast(`${p.label}: ${v?.error ?? 'Test failed'}`, 'error');
        },
        onError: (message) => {
          setTestingId(null);
          onToast(`${p.label}: ${message}`, 'error');
        },
      }
    );
  };

  const fetchModelsList = () => {
    if (!ai || fetchingModels || !form.baseUrl.trim()) return;
    setFetchingModels(true);
    setError(null);
    ai.fetchProviderModels(
      {
        providerId: form.providerId,
        baseUrl: form.baseUrl,
        apiKey: form.apiKey.trim() || undefined,
      },
      {
        onDone: (res) => {
          setFetchingModels(false);
          const list = res.advertisedModels ?? [];
          setAdvertisedModels(list);
          if (list.length) {
            if (!form.model.trim()) set({ model: list[0] });
            onToast(`Found ${list.length} model${list.length === 1 ? '' : 's'} at endpoint.`, 'success');
          } else {
            onToast(res.note ?? 'Endpoint returned no /models list — enter model ID manually.', 'warning');
          }
        },
        onError: (message) => {
          setFetchingModels(false);
          setError(message);
        },
      }
    );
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
      if (form.providerId === p.id) setForm(EMPTY);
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
    <div
      className="scrim"
      role="dialog"
      aria-modal="true"
      aria-label="Custom API Providers"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div ref={dialogRef} className="modal modal--providers" onMouseDown={(e) => e.stopPropagation()} data-testid="providers-setup">
        <div className="modal__head">
          <div>
            <div className="modal__title">Custom API Providers</div>
            <div className="modal__sub">Add an OpenAI-compatible API endpoint for Chat, Explain, and optional code tasks.</div>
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
                    {p.supportsCode && <span className="model-row__badge">Code enabled</span>}
                  </div>
                  <div className="model-row__meta">
                    {hostOf(p.baseUrl)} · {p.model} · ctx {p.contextTokens.toLocaleString()}
                    {p.hasKey ? ` · ${p.keyHint}` : ''}
                  </div>
                </div>
                <div className="model-row__actions">
                  <button className="mini" onClick={() => useForChat(p)} disabled={isActive || isDeleting}>
                    {isActive ? 'Active' : 'Use'}
                  </button>
                  <button className="mini" onClick={() => testSaved(p)} disabled={Boolean(testingId) || isDeleting}>
                    {testingId === p.id ? 'Testing…' : 'Test'}
                  </button>
                  <button className="mini" onClick={() => startEdit(p)} disabled={isDeleting}>
                    Edit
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
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
              <div className="provider-form__title" style={{ marginBottom: 0 }}>
                {form.providerId ? 'Edit API' : 'Add API'}
              </div>
              {form.providerId && (
                <button className="mini" onClick={() => setForm(EMPTY)}>
                  Cancel Edit
                </button>
              )}
            </div>

            <div className="provider-presets" data-testid="provider-presets">
              {PRESETS.map((p) => (
                <button key={p.name} type="button" className="mini" onClick={() => applyPreset(p)}>
                  {p.name}
                </button>
              ))}
            </div>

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
                <span>Context Window</span>
                <input
                  type="number"
                  min={512}
                  max={200000}
                  value={form.contextTokens}
                  onChange={(e) => set({ contextTokens: Number(e.target.value) || 8192 })}
                  aria-label="Context window"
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
              <div className="provider-form__field provider-form__field--wide">
                <span>Model ID</span>
                <div style={{ display: 'flex', gap: 6 }}>
                  <input
                    style={{ flex: 1 }}
                    value={form.model}
                    onChange={(e) => set({ model: e.target.value })}
                    placeholder="gpt-4o-mini"
                    spellCheck={false}
                    aria-label="Model id"
                  />
                  <button
                    type="button"
                    className="mini"
                    onClick={fetchModelsList}
                    disabled={fetchingModels || !form.baseUrl.trim()}
                    title="Query GET /models on this endpoint"
                  >
                    {fetchingModels ? 'Fetching…' : 'Fetch models'}
                  </button>
                </div>
                {advertisedModels.length > 0 && (
                  <select
                    className="mini"
                    style={{ marginTop: 4 }}
                    value={advertisedModels.includes(form.model) ? form.model : ''}
                    onChange={(e) => {
                      if (e.target.value) set({ model: e.target.value });
                    }}
                    aria-label="Pick model from server"
                  >
                    <option value="">Pick an advertised model…</option>
                    {advertisedModels.map((id) => (
                      <option key={id} value={id}>
                        {id}
                      </option>
                    ))}
                  </select>
                )}
              </div>
              <div className="provider-form__field provider-form__field--wide">
                <span>API Key</span>
                <div style={{ display: 'flex', gap: 6 }}>
                  <input
                    style={{ flex: 1 }}
                    type={showKey ? 'text' : 'password'}
                    value={form.apiKey}
                    onChange={(e) => set({ apiKey: e.target.value, clearKey: false })}
                    placeholder={form.providerId ? 'Leave blank to keep saved key' : 'Optional'}
                    spellCheck={false}
                    autoComplete="off"
                    aria-label="API key"
                  />
                  <button
                    type="button"
                    className="mini"
                    onClick={() => setShowKey((v) => !v)}
                    aria-label={showKey ? 'Hide API key' : 'Show API key'}
                  >
                    {showKey ? 'Hide' : 'Show'}
                  </button>
                </div>
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8, fontSize: 12 }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <input
                  type="checkbox"
                  checked={form.supportsCode}
                  onChange={(e) => set({ supportsCode: e.target.checked })}
                />
                <span>Also allow this API for Generate, Refactor, Multi-file edits, and fallback code suggestions</span>
              </label>
              {!form.providerId && (
                <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <input
                    type="checkbox"
                    checked={activateOnSave}
                    onChange={(e) => setActivateOnSave(e.target.checked)}
                  />
                  <span>Activate immediately after saving (if no other custom API is active)</span>
                </label>
              )}
            </div>

            <div className="provider-form__actions">
              <button className="mini" onClick={test} disabled={testing || !form.baseUrl.trim() || !form.model.trim()}>
                {testing ? 'Testing…' : 'Test'}
              </button>
              <button className="mini mini--primary" onClick={save} disabled={!canSave}>
                {saving ? 'Saving…' : form.providerId ? 'Update' : 'Save'}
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
