import { useMemo } from 'react';
import { parseDiff } from '../lib/diff';
import type { Proposal } from '../lib/ai';

/**
 * The approval surface for a generated or refactored region — plan.md §5B/§5E:
 * "show generated changes before applying them", "user approves before anything
 * is written".
 *
 * Three facts are always visible together, because any one alone misleads:
 * what changed (the diff), whether it compiles (the `spid3r check` verdict),
 * and that nothing has happened yet (the Apply button's state).
 *
 * After approval the same card keeps the receipt: the diff stays on screen and
 * gains Undo / Revert (and Redo once undone), so a change can be taken back
 * from the place it was made instead of from the editor's undo stack — which
 * knows nothing about which edits were the assistant's.
 */

/**
 * `reverted` is distinct from `undone` on purpose. Undo is one step back on a
 * stack the user can walk forward again; Revert throws the stack away
 * (`markReverted` clears both directions), so a card that reused `undone` for
 * it offered a Redo button that could only ever do nothing.
 */
export type ProposalStatus = 'pending' | 'applied' | 'rejected' | 'undone' | 'reverted';

interface Props {
  proposal: Proposal;
  status: ProposalStatus;
  isNewFile?: boolean;
  /** True when approving writes the file, not just the open buffer. */
  writesToDisk?: boolean;
  onApprove: (proposal: Proposal) => void;
  onReject: () => void;
  /** One-click repair for a compiler-rejected proposal: routes the diagnostic
   *  and the rejected code back through the chat, where the result is checked
   *  again before anything can be applied. */
  onFix?: (proposal: Proposal) => void;
  /** Takes back this change (the last AI change to the file). */
  onUndo?: () => void;
  /** Re-applies it after an undo. */
  onRedo?: () => void;
  /** Puts the whole file back to its state before the assistant touched it. */
  onRevert?: () => void;
}

export function DiffView({
  proposal,
  status,
  isNewFile = false,
  writesToDisk = false,
  onApprove,
  onReject,
  onFix,
  onUndo,
  onRedo,
  onRevert,
}: Props) {
  const lines = useMemo(() => parseDiff(proposal.diff), [proposal.diff]);
  const hasCode = proposal.proposed.trim().length > 0;
  const canApply = status === 'pending' && proposal.valid && hasCode;
  // A card the compiler rejected is fixable — and so is one that parses but
  // still carries a semantic diagnostic (E1302 and friends). Without this, a
  // "Parses, but the compiler still reports E1302" card had a warning and no
  // way to act on it: the Apply button worked, Fix did not exist.
  const canFix = status === 'pending' && hasCode && Boolean(onFix) && (!proposal.valid || Boolean(proposal.semantic));

  return (
    <div className="diff" data-testid="ai-diff">
      <div className="diff__head">
        <span className="diff__path" title={proposal.path}>
          {proposal.path || 'current buffer'}
        </span>
        {hasCode && (
          <span className="diff__stat">
            <span className="diff__stat-add">+{proposal.added}</span>
            <span className="diff__stat-del">−{proposal.removed}</span>
          </span>
        )}
        <span className={`diff__badge diff__badge--${proposal.valid && hasCode ? 'ok' : 'bad'}`}>
          {!hasCode
            ? 'no code returned'
            : proposal.valid
              ? 'parses'
              : `check failed${proposal.invalidReason ? `: ${proposal.invalidReason}` : ''}`}
        </span>
      </div>

      {proposal.strategy === 'compiler-fix' && proposal.reason && (
        <div className="diff__source">
          Found by the compiler, not the model — {proposal.reason}
        </div>
      )}

      {proposal.semantic && proposal.valid && (
        <div className="perm-card__warn">
          Parses, but the compiler still reports {proposal.semantic.code ?? 'an error'}: {proposal.semantic.message}
        </div>
      )}

      {lines.length > 0 ? (
        <div className="diff__body">
          {lines.map((line, i) => (
            <div key={i} className={`diff__line diff__line--${line.kind}`}>
              <span className="diff__sign">
                {line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : line.kind === 'hunk' ? '@' : ' '}
              </span>
              <span className="diff__text">{line.text}</span>
            </div>
          ))}
        </div>
      ) : (
        <div className="diff__empty">
          The model's reply contained no code block. Nothing can be applied.
        </div>
      )}

      <div className="diff__foot">
        {status === 'pending' ? (
          <>
            <button
              className="mini mini--primary"
              disabled={!canApply}
              onClick={() => onApprove(proposal)}
              title={
                canApply
                  ? isNewFile
                    ? `Create ${proposal.path} on disk and open it`
                    : 'Apply this region to the editor buffer (undoable)'
                  : 'A proposal that fails the compiler check cannot be applied'
              }
            >
              Apply
            </button>
            <button className="mini" onClick={onReject}>
              Reject
            </button>
            {canFix && (
              <button
                className="mini"
                onClick={() => onFix!(proposal)}
                title="Send the compiler diagnostic and this code back to the model; the fixed result is checked again before anything is applied"
              >
                Fix with AI
              </button>
            )}
            <span className="diff__note">
              {isNewFile
                ? `Creates ${proposal.path} on disk and opens it in the editor.`
                : writesToDisk
                  ? `Writes ${proposal.path} and runs the compiler check.`
                  : 'Applies to the editor buffer only — nothing is written to disk until you save.'}
            </span>
          </>
        ) : status === 'applied' ? (
          <>
            <span className="diff__note diff__note--ok">
              {isNewFile
                ? `Created ${proposal.path} and opened in the editor.`
                : writesToDisk
                  ? `Written — ${proposal.path} is saved.`
                  : 'Applied to the buffer — Ctrl+S to save.'}
            </span>
            {/* The receipt: the change can be taken back from here, after any
                amount of further typing, and without hunting for Ctrl+Z. */}
            {!isNewFile && onUndo && (
              <button
                className="mini"
                onClick={onUndo}
                title="Take back this AI change to the file (restores the text from before it was applied)"
              >
                Undo
              </button>
            )}
            {!isNewFile && onRevert && (
              <button
                className="mini"
                onClick={onRevert}
                title="Restore the file to the state it had before the assistant first changed it"
              >
                Revert
              </button>
            )}
          </>
        ) : status === 'undone' ? (
          <>
            <span className="diff__note">
              {isNewFile ? `Undone — ${proposal.path} is back to how it was.` : 'Undone — the buffer is back to its previous text.'}
            </span>
            {!isNewFile && onRedo && (
              <button className="mini" onClick={onRedo} title="Apply this AI change again">
                Redo
              </button>
            )}
          </>
        ) : status === 'reverted' ? (
          <>
            <span className="diff__note">
              {isNewFile
                ? `Reverted — ${proposal.path} is back to how it was.`
                : 'Reverted — the file is back to how it was before the assistant changed it.'}
            </span>
          </>
        ) : (
          <span className="diff__note">
            {isNewFile ? `Rejected — ${proposal.path} was not created.` : 'Rejected — the buffer is unchanged.'}
          </span>
        )}
      </div>
    </div>
  );
}
