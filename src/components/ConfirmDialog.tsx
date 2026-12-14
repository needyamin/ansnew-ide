import { useEffect, useRef } from 'react';
import { useFocusTrap } from '../lib/useFocusTrap';
import { Codicon } from './icons';

export interface ConfirmDialogAction {
  label: string;
  variant?: 'primary' | 'danger' | 'secondary';
  onClick: () => void | Promise<void>;
}

export interface ConfirmDialogProps {
  title: string;
  message: string;
  items?: string[];
  actions: ConfirmDialogAction[];
  onClose: () => void;
}

/** Non-blocking confirmation modal replacing browser window.confirm prompts. */
export function ConfirmDialog({ title, message, items, actions, onClose }: ConfirmDialogProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useFocusTrap(dialogRef);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <div
      className="scrim scrim--center"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      data-testid="confirm-dialog"
      onClick={onClose}
    >
      <div ref={dialogRef} className="modal modal--confirm" onClick={(e) => e.stopPropagation()}>
        <div className="modal__head">
          <div>
            <div className="modal__title">{title}</div>
            <div className="modal__sub">{message}</div>
          </div>
          <button type="button" className="iconbtn" title="Close (Esc)" onClick={onClose}>
            <Codicon name="close" size={14} />
          </button>
        </div>

        {items && items.length > 0 && (
          <div className="modal__body">
            <ul className="confirm-dialog__list">
              {items.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </div>
        )}

        <div className="modal__foot">
          <div />
          <div className="confirm-dialog__actions">
            {actions.map((a) => (
              <button
                key={a.label}
                type="button"
                className={`mini${
                  a.variant === 'primary' ? ' mini--primary' : a.variant === 'danger' ? ' mini--danger' : ''
                }`}
                onClick={() => void a.onClick()}
              >
                {a.label}
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
