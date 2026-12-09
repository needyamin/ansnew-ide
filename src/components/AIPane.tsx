import { useEffect, useRef, useState } from 'react';
import { AiClient, type AiStatus, type Proposal } from '../lib/ai';
import { useIde } from '../state/ide';
import { DiffView, type ProposalStatus } from './DiffView';

/**
 * AI assistant pane — plan.md §11 (Features B–F) / Phase 6.
 *
 * Four actions, each mapping to one plan feature:
 *   Generate   (B) instruction → Spid3r, shown as a diff before applying
 *   Refactor   (E) region → diff, applied only after approval
 *   Explain    (C) selection → prose
 *   Fix        (D) real compiler diagnostics → cause + correction
 * plus the free-form chat (F) that Phase 4 shipped.
 *
 * Non-negotiable properties, all from the plan:
 * - Nothing is written without approval (§5B/§5E), and approval applies to the
 *   editor buffer through `onApplyProposal` — an undoable edit, not a file
 *   write, so model output has no privilege a keystroke lacks (§13).
 * - Model output is untrusted: a proposal the compiler rejects cannot be
 *   applied; the button is disabled, not merely discouraged.
 * - The pane never blocks the editor: generation streams in while the buffer
 *   stays editable.
 */

interface Props {
  /** The shared AI client owned by App. Null until connected. */
  ai: AiClient | null;
  /** Reads the current editor selection, or null. Provided by App. */
  onGetSelection: () => string | null;
  /** Inserts text at the active cursor. Provided by App. */
  onInsertCode: (text: string) => void;
  /**
   * The active buffer and, when there is a selection, its character range.
   * The range is what generate/refactor replace; without a selection the whole
   * file is the region.
   */
  onGetTarget: () => { path: string; text: string; start: number; end: number; cursor: number; selectionText: string } | null;
  /** Applies an approved proposal to the buffer. Returns false when it could not. */
  onApplyProposal: (proposal: Proposal) => boolean;
  /** Writes an approved new file (chat "Create <name>") and opens it. */
  onCreateFile: (path: string, content: string) => Promise<boolean>;
  /** Opens the first-run model manager (Phase 8). */
  onOpenSetup: () => void;
  onToast: (message: string, kind?: 'info' | 'error' | 'success' | 'warning') => void;
}

interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  streaming?: boolean;
  error?: boolean;
  /** Present when the reply is an approvable change (Features B/E). */
  proposal?: Proposal;
  proposalStatus?: ProposalStatus;
  /** True when approving this proposal creates a file instead of editing one. */
  newFile?: boolean;
  /** Small caption: which action produced this, and how long it took. */
  meta?: string;
}

/** Pulls the first fenced code block out of an assistant reply, if any. */
function extractCode(text: string): string | null {
  const match = /```(?:\w+)?\n([\s\S]*?)```/.exec(text);
  if (match) return match[1].trimEnd();
  return null;
}

/**
 * Last-resort filename detection inside a reply — for answers that name the
 * file themselves ("// yamin.matrix", "This creates yamin.matrix").
 */
function suggestFileName(text: string): string | null {
  return /\b([\w.-]+(?:\/[\w.-]+)*\.matrix)\b/.exec(text)?.[1] ?? null;
}

/**
 * The .matrix file a turn is about.
 *
 * The prompt is the reliable source: asked to "write yamin.matrix with hello
 * output" the model returns only the code block and never repeats the name, so
 * looking at the reply alone offered "Apply as diff" for what is plainly a new
 * file. The reply is still checked as a fallback, for answers that name a file
 * themselves.
 */
function suggestNewFile(promptText: string, reply: string): string | null {
  const wantsWrite = /\b(write|create|make|save|new file|add a file|generate)\b/i.test(promptText);
  const named = /\b([\w.-]+(?:\/[\w.-]+)*\.matrix)\b/.exec(promptText)?.[1] ?? null;
  if (wantsWrite && named) return named;
  return suggestFileName(reply);
}

export function AIPane({ ai, onGetSelection, onInsertCode, onGetTarget, onApplyProposal, onCreateFile, onOpenSetup, onToast }: Props) {
  const { state, dispatch } = useIde();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [models, setModels] = useState<Array<{ id: string; task: string; present: boolean }>>([]);
  const [busy, setBusy] = useState(false);
  /** Index of the message being turned into a diff, so its button can wait. */
  const [proposing, setProposing] = useState<number | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const idRef = useRef(0);
  const cancelRef = useRef<(() => void) | null>(null);
  const consumedRef = useRef<number | null>(null);

  const activeDiagnostics = state.activePath ? state.diagnostics[state.activePath] ?? [] : [];
  const problemCount = activeDiagnostics.length;

  useEffect(() => {
    let cancelled = false;
    AiClient.fetchStatus()
      .then(({ status, models: list }) => {
        if (cancelled) return;
        setModels(list);
        dispatch({ type: 'setAiStatus', phase: status.phase, modelId: status.model?.id ?? null });
      })
      .catch(() => {
        if (!cancelled) dispatch({ type: 'setAiStatus', phase: 'error', modelId: null });
      });
    return () => {
      cancelled = true;
    };
  }, [dispatch, state.ai.phase]);

  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight;
  }, [messages]);

  /**
   * Ask the panel for room the first time a diff appears. The approval card is
   * the whole point of Features B/E; opening it below the fold of a short panel
   * makes it look like nothing happened.
   */
  const grownRef = useRef(false);
  useEffect(() => {
    if (grownRef.current) return;
    if (!messages.some((m) => m.proposal)) return;
    grownRef.current = true;
    window.dispatchEvent(new CustomEvent('spid3r:panelheight', { detail: { height: 430 } }));
  }, [messages]);

  /** Appends to the streaming assistant message at the tail. */
  const appendToken = (delta: string) =>
    setMessages((prev) => {
      const next = [...prev];
      const last = next[next.length - 1];
      if (last?.role === 'assistant') next[next.length - 1] = { ...last, content: last.content + delta };
      return next;
    });

  /** Replaces the streaming tail with a finished (or failed) message. */
  const finishMessage = (patch: Partial<ChatMessage>) =>
    setMessages((prev) => {
      const next = [...prev];
      const last = next[next.length - 1];
      if (last?.role === 'assistant') next[next.length - 1] = { ...last, streaming: false, ...patch };
      return next;
    });

  const begin = (label: string, meta: string) => {
    idRef.current += 1;
    setMessages((prev) => [
      ...prev,
      { role: 'user', content: label },
      { role: 'assistant', content: '', streaming: true, meta },
    ]);
    setBusy(true);
    dispatch({ type: 'setAiStatus', phase: 'starting', modelId: state.ai.modelId });
  };

  const settle = () => {
    setBusy(false);
    cancelRef.current = null;
    AiClient.fetchStatus()
      .then(({ status }) => dispatch({ type: 'setAiStatus', phase: status.phase, modelId: status.model?.id ?? null }))
      .catch(() => {});
  };

  // ---------------------------------------------------------------- chat

  const sendChat = (raw: string) => {
    if (!ai || !state.ai.enabled || busy) return;
    const text = raw.trim();
    if (!text) return;
    setInput('');
    // Follow-up questions need the earlier turns, otherwise every message is
    // answered as if it were the first one. Bounded: the last 6 settled turns,
    // 2000 chars each, so a long session cannot push the prompt past the
    // context window. Proposal cards are excluded — a diff is not conversation.
    const history = messages
      .filter((m) => !m.error && !m.streaming && !m.proposal && m.content.trim())
      .slice(-6)
      .map((m) => ({ role: m.role, content: m.content.slice(0, 2000) }));
    begin(text, 'chat');
    // Ground the question in what the user is looking at: the selection when
    // there is one, otherwise the open buffer, plus the project index when the
    // toggle is on. Without this the chat answered from thin air while the
    // Generate/Refactor path had real context.
    const target = onGetTarget();
    const selection = onGetSelection() ?? '';
    cancelRef.current = ai.chat(
      {
        message: text,
        messages: history.length ? [...history, { role: 'user', content: text }] : undefined,
        path: target?.path,
        text: selection.trim() ? undefined : target?.text,
        selection: selection.trim() ? selection : undefined,
        project: state.ai.projectContext,
        maxTokens: 512,
      },
      {
        onToken: appendToken,
        onDone: (result) => {
          finishMessage({ content: result.text.trim() || '(empty response)' });
          settle();
        },
        onError: (message) => {
          finishMessage({ content: message, error: true });
          settle();
        },
      }
    ).cancel;
  };

  /**
   * Chat reply → approval card. The model already wrote the code; this asks the
   * bridge to diff it against the live buffer and run `spidr check` on the
   * candidate file, so a chat snippet gets the same gate as Generate.
   *
   * Region semantics are deliberately conservative: replace the selection when
   * there is one, otherwise insert at the cursor. A chat answer is a snippet,
   * so it must never be allowed to overwrite the whole buffer the way Generate
   * does when nothing is selected.
   */
  const proposeChatCode = (index: number, code: string) => {
    if (!ai || !state.ai.enabled) return;
    const target = onGetTarget();
    if (!target) {
      onToast('Open a file first.', 'warning');
      return;
    }
    const hasSelection = (onGetSelection() ?? '').trim().length > 0;
    const start = hasSelection ? target.start : target.cursor;
    const end = hasSelection ? target.end : target.cursor;
    setProposing(index);
    ai.propose(
      { text: target.text, path: target.path, regionStart: start, regionEnd: end, proposed: code },
      {
        onDone: (result) => {
          setProposing(null);
          if (!result.proposal) {
            onToast('The bridge returned no proposal.', 'error');
            return;
          }
          setMessages((prev) =>
            prev.map((m, i) =>
              i === index ? { ...m, proposal: result.proposal ?? undefined, proposalStatus: 'pending' } : m
            )
          );
        },
        onError: (message) => {
          setProposing(null);
          onToast(message, 'error');
        },
      }
    );
  };

  /**
   * Chat reply describing a NEW file → same gate, different destination.
   * Validated as a whole program (empty baseline, so the parser judges the
   * snippet as a file), then written by App on approval — never by the model.
   */
  const proposeNewFile = (index: number, name: string, code: string) => {
    if (!ai || !state.ai.enabled) return;
    setProposing(index);
    ai.propose(
      { text: '', path: name, regionStart: 0, regionEnd: 0, proposed: code },
      {
        onDone: (result) => {
          setProposing(null);
          if (!result.proposal) {
            onToast('The bridge returned no proposal.', 'error');
            return;
          }
          setMessages((prev) =>
            prev.map((m, i) =>
              i === index
                ? { ...m, proposal: result.proposal ?? undefined, proposalStatus: 'pending', newFile: true }
                : m
            )
          );
        },
        onError: (message) => {
          setProposing(null);
          onToast(message, 'error');
        },
      }
    );
  };

  // ------------------------------------------------- generate / refactor
  const runCodeTask = (kind: 'generate' | 'refactor', instruction: string) => {
    if (!ai || !state.ai.enabled || busy) return;
    const target = onGetTarget();
    if (!target) {
      onToast('Open a file first.', 'warning');
      return;
    }
    const hasSelection = target.selectionText.trim().length > 0;
    const start = hasSelection ? target.start : 0;
    const end = hasSelection ? target.end : target.text.length;
    if (!target.text.slice(start, end).trim()) {
      onToast('The target region is empty — select some code first.', 'warning');
      return;
    }

    setInput('');
    const label = instruction.trim()
      ? instruction.trim()
      : kind === 'generate'
        ? 'Generate code for this region'
        : 'Refactor this region';
    begin(label, `${kind} · ${hasSelection ? 'selection' : 'whole file'}`);

    const handlers = {
      onToken: appendToken,
      onDone: (result: any) => {
        finishMessage({
          content: result.text.trim() || '(empty response)',
          proposal: result.proposal ?? undefined,
          proposalStatus: result.proposal ? 'pending' : undefined,
          meta: `${kind} · ${result.totalMs ?? '?'} ms${result.proposal ? (result.proposal.valid ? '' : ' · check failed') : ''}`,
        });
        settle();
      },
      onError: (message: string) => {
        finishMessage({ content: message, error: true });
        settle();
      },
    };

    const request = {
      instruction,
      text: target.text,
      path: target.path,
      regionStart: start,
      regionEnd: end,
      project: state.ai.projectContext,
    };
    const handle = kind === 'generate' ? ai.generate(request, handlers) : ai.refactor(request, handlers);
    cancelRef.current = handle.cancel;
  };

  // ------------------------------------------------------ explain / diagnose

  const runExplain = (question?: string) => {
    if (!ai || !state.ai.enabled || busy) return;
    const target = onGetTarget();
    const selection = onGetSelection();
    const code = selection ?? target?.text ?? '';
    if (!code.trim()) {
      onToast('Select code to explain, or open a file.', 'warning');
      return;
    }
    begin(question?.trim() || 'Explain this code', 'explain');
    cancelRef.current = ai.explain(
      {
        question,
        selection: code.slice(0, 6000),
        path: target?.path,
        text: target?.text,
        project: state.ai.projectContext,
      },
      {
        onToken: appendToken,
        onDone: (result) => {
          finishMessage({ content: result.text.trim() || '(empty response)' });
          settle();
        },
        onError: (message) => {
          finishMessage({ content: message, error: true });
          settle();
        },
      }
    ).cancel;
  };

  const runDiagnose = (diagnostics: Array<Record<string, unknown>>, path?: string, text?: string) => {
    if (!ai || !state.ai.enabled || busy) return;
    if (!diagnostics.length) {
      onToast('No diagnostics to explain. Save the file (Ctrl+S) to run the compiler check.', 'info');
      return;
    }
    begin(`Explain: ${String(diagnostics[0].message ?? 'this problem')}`, 'diagnose');
    cancelRef.current = ai.diagnose(
      { diagnostics, path, text, project: state.ai.projectContext },
      {
        onToken: appendToken,
        onDone: (result) => {
          finishMessage({ content: result.text.trim() || '(empty response)' });
          settle();
        },
        onError: (message) => {
          finishMessage({ content: message, error: true });
          settle();
        },
      }
    ).cancel;
  };

  const fixProblems = () => {
    if (!activeDiagnostics.length) {
      onToast('No problems in this file. Save (Ctrl+S) to run the compiler check.', 'info');
      return;
    }
    const target = onGetTarget();
    // Feed the structured diagnostics verbatim (§5D) — the fields carry the
    // line, column and help text that a flattened string would lose.
    runDiagnose(
      activeDiagnostics.slice(0, 5).map((d) => ({
        severity: d.severity,
        code: d.code,
        phase: d.phase,
        message: d.message,
        line: d.line,
        col: d.col,
        help: d.help,
        source: d.source,
      })),
      target?.path ?? state.activePath ?? undefined,
      target?.text
    );
  };

  // -------------------------------------------- requests queued elsewhere

  useEffect(() => {
    const req = state.aiRequest;
    if (!req || consumedRef.current === req.nonce) return;
    consumedRef.current = req.nonce;
    dispatch({ type: 'consumeAiRequest' });

    if (req.kind === 'diagnose') {
      const diagnostics = (req.payload.diagnostics as Array<Record<string, unknown>>) ?? [];
      runDiagnose(diagnostics, req.payload.path as string, req.payload.text as string);
    } else if (req.kind === 'explain') {
      runExplain(String(req.payload.question ?? ''));
    } else if (req.kind === 'generate' || req.kind === 'refactor') {
      runCodeTask(req.kind, String(req.payload.instruction ?? ''));
    }
    // The handlers close over current state by design: the effect runs after
    // render, so `busy` and `state.ai` are the values this request should see.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.aiRequest]);

  // ---------------------------------------------------------------- render

  const insert = (text: string) => {
    const code = extractCode(text) ?? text;
    if (code) onInsertCode(code);
  };

  const applyProposal = (index: number, proposal: Proposal) => {
    // A "new file" proposal writes a path, it does not edit a buffer — routing
    // it through onApplyProposal would look for a model that does not exist yet
    // and silently fail.
    if (messages[index]?.newFile) {
      void onCreateFile(proposal.path, proposal.proposed).then((ok) => {
        setMessages((prev) =>
          prev.map((m, i) => (i === index ? { ...m, proposalStatus: ok ? 'applied' : 'rejected' } : m))
        );
      });
      return;
    }
    const ok = onApplyProposal(proposal);
    // By index, not by object identity: a token arriving between render and
    // click replaces the message objects, and an identity match would then
    // silently miss and leave the card showing "pending" after it was applied.
    setMessages((prev) =>
      prev.map((m, i) => (i === index ? { ...m, proposalStatus: ok ? 'applied' : 'rejected' } : m))
    );
    if (ok) onToast('Applied to the buffer — Ctrl+S to save.', 'success');
    else onToast('Could not apply: the buffer changed since the proposal was made.', 'error');
  };

  const rejectProposal = (index: number) => {
    setMessages((prev) => prev.map((m, i) => (i === index ? { ...m, proposalStatus: 'rejected' } : m)));
  };

  const chatModel = models.find((m) => m.task === 'chat');
  const codeModel = models.find((m) => m.task === 'completion');
  /** The file currently open, so a reply about it uses Apply rather than Create. */
  const activePath = onGetTarget()?.path ?? null;
  const phaseLabel =
    state.ai.phase === 'ready'
      ? `ready — ${state.ai.modelId ?? chatModel?.id ?? ''}`
      : state.ai.phase === 'error'
        ? 'error'
        : state.ai.phase === 'stopped'
          ? 'off (starts on first use)'
          : 'starting…';

  return (
    <div className="aipane">
      <div className="aipane__header">
        <span className={`status-dot status-dot--${state.ai.phase === 'ready' ? 'ready' : state.ai.phase === 'error' ? 'error' : 'connecting'}`} />
        <span style={{ color: 'var(--fg-tertiary)' }}>{phaseLabel}</span>
        {(chatModel && !chatModel.present) || (codeModel && !codeModel.present) ? (
          <button className="mini" style={{ color: 'var(--warning)' }} onClick={onOpenSetup} title="Open the model manager">
            model weights missing — set up
          </button>
        ) : null}
        <div style={{ flex: 1 }} />
        <button
          className={`mini${state.ai.projectContext ? ' mini--active' : ''}`}
          onClick={() => dispatch({ type: 'toggleAiProjectContext' })}
          title="Include a real index of this project's .matrix files in every request, chat included (plan §5F: only when permitted). The open file and any selection are always sent."
          aria-pressed={state.ai.projectContext}
        >
          Project context
        </button>
        <button className="mini" onClick={() => dispatch({ type: 'toggleAi' })}>
          {state.ai.enabled ? 'Disable AI' : 'Enable AI'}
        </button>
      </div>

      {!state.ai.enabled && <div className="empty">AI is disabled. The IDE works fine without it — enable to use the assistant.</div>}

      {state.ai.enabled && (
        <>
          <div className="aipane__list" ref={listRef}>
            {messages.length === 0 && (
              <div className="empty">
                Local assistant — nothing leaves this machine.
                <br />
                Select code and use <strong>Refactor</strong>, describe a change and use <strong>Generate</strong>, or just ask.
              </div>
            )}
            {messages.map((m, i) => {
              const code = extractCode(m.content);
              // The prompt names the file more reliably than the reply does;
              // a *different* .matrix file means "create", not "splice into
              // whatever buffer happens to be open".
              const promptText = i > 0 && messages[i - 1]?.role === 'user' ? messages[i - 1].content : '';
              const named = code ? suggestNewFile(promptText, m.content) : null;
              const asNewFile = Boolean(named && named !== activePath);
              return (
              <div key={i} className={`aipane__msg aipane__msg--${m.role}${m.error ? ' aipane__msg--error' : ''}`}>
                {m.meta && <div className="aipane__msg-meta">{m.meta}</div>}
                {m.proposal ? (
                  <>
                    {m.content && (
                      <details className="aipane__raw">
                        <summary>model reply</summary>
                        <div className="aipane__msg-text">{m.content}</div>
                      </details>
                    )}
                    <DiffView
                      proposal={m.proposal}
                      status={m.proposalStatus ?? 'pending'}
                      onApprove={(p) => applyProposal(i, p)}
                      onReject={() => rejectProposal(i)}
                    />
                  </>
                ) : (
                  <div className="aipane__msg-text">{m.content || (m.streaming ? '…' : '')}</div>
                )}
                {m.role === 'assistant' && !m.streaming && m.content && !m.proposal && (
                  <div className="aipane__msg-actions">
                    {code && asNewFile && (
                      <button
                        className="mini"
                        disabled={proposing === i}
                        onClick={() => proposeNewFile(i, named as string, code)}
                        title={`Create ${named} with this code — the compiler checks it first, then the file is written only if you approve`}
                      >
                        {proposing === i ? 'Checking…' : `Create ${named}`}
                      </button>
                    )}
                    {code && !asNewFile && (
                      <button
                        className="mini"
                        disabled={proposing === i}
                        onClick={() => proposeChatCode(i, code)}
                        title="Diff this code against the editor and check it with the compiler before applying (replaces the selection, or inserts at the cursor)"
                      >
                        {proposing === i ? 'Diffing…' : 'Apply as diff'}
                      </button>
                    )}
                    <button className="mini" onClick={() => void navigator.clipboard.writeText(code ?? m.content)}>
                      Copy
                    </button>
                    <button className="mini" onClick={() => insert(m.content)} title="Insert the code block at the cursor">
                      Insert at cursor
                    </button>
                  </div>
                )}
              </div>
              );
            })}
          </div>

          <div className="aipane__actions">
            <button
              className="mini"
              disabled={busy}
              onClick={() => runCodeTask('generate', input)}
              title="Replace the selection (or the whole file) with code generated from the instruction"
            >
              Generate
            </button>
            <button
              className="mini"
              disabled={busy}
              onClick={() => runCodeTask('refactor', input)}
              title="Refactor the selection (or the whole file) — shown as a diff first"
            >
              Refactor
            </button>
            <button className="mini" disabled={busy} onClick={() => runExplain()} title="Explain the selected code">
              Explain
            </button>
            <button
              className="mini"
              disabled={busy}
              onClick={fixProblems}
              title="Send this file's compiler diagnostics to the assistant"
            >
              Fix problems{problemCount ? ` (${problemCount})` : ''}
            </button>
            {busy && (
              <button
                className="mini"
                onClick={() => {
                  cancelRef.current?.();
                  finishMessage({ content: 'Cancelled.' });
                  settle();
                }}
              >
                Stop
              </button>
            )}
          </div>

          <div className="aipane__input">
            <textarea
              value={input}
              placeholder={
                busy
                  ? 'Generating…'
                  : 'Ask about Spid3r, or describe the change you want… (Enter to send, Shift+Enter for a newline)'
              }
              disabled={busy}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  sendChat(input);
                }
              }}
              rows={2}
            />
          </div>
        </>
      )}
    </div>
  );
}
