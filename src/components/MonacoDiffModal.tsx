import { useEffect, useRef, useState } from 'react';
import * as monaco from 'monaco-editor';
import { languageForPath } from './Editor';
import { useFocusTrap } from '../lib/useFocusTrap';
import { Codicon } from './icons';

export interface DiffModalRequest {
  title: string;
  subtitle?: string;
  path: string;
  original: string;
  modified: string;
}

interface Props {
  request: DiffModalRequest;
  onClose: () => void;
}

/**
 * Full Monaco side-by-side / inline DiffEditor modal used for comparing AI
 * proposals, unsaved changes against disk, or two open split tabs.
 */
export function MonacoDiffModal({ request, onClose }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useFocusTrap(dialogRef);
  const diffEditorRef = useRef<monaco.editor.IStandaloneDiffEditor | null>(null);
  const [sideBySide, setSideBySide] = useState(true);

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

  useEffect(() => {
    if (!hostRef.current) return;
    const currentTheme =
      document.documentElement.getAttribute('data-theme') === 'light' ? 'spid3r-light' : 'spid3r-dark';
    const lang = languageForPath(request.path);
    const origModel = monaco.editor.createModel(request.original, lang);
    const modModel = monaco.editor.createModel(request.modified, lang);

    const diffEditor = monaco.editor.createDiffEditor(hostRef.current, {
      theme: currentTheme,
      readOnly: true,
      renderSideBySide: sideBySide,
      automaticLayout: true,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      fontSize: 13,
      fontFamily: "Consolas, 'Cascadia Mono', 'Courier New', monospace",
      enableSplitViewResizing: true,
      ignoreTrimWhitespace: false,
    });
    diffEditorRef.current = diffEditor;
    diffEditor.setModel({ original: origModel, modified: modModel });

    return () => {
      diffEditorRef.current = null;
      // Clear model references first; defer model disposal past DiffEditorWidget's
      // internal setTimeout(..., 0) view-model disposal so its worker diff cancels cleanly.
      diffEditor.setModel(null);
      diffEditor.dispose();
      setTimeout(() => {
        if (!origModel.isDisposed()) origModel.dispose();
        if (!modModel.isDisposed()) modModel.dispose();
      }, 50);
    };
  }, [request.path, request.original, request.modified]);

  useEffect(() => {
    diffEditorRef.current?.updateOptions({ renderSideBySide: sideBySide });
  }, [sideBySide]);

  return (
    <div
      className="scrim scrim--center"
      role="dialog"
      aria-modal="true"
      aria-label={`Diff Editor: ${request.title}`}
      data-testid="monaco-diff-modal"
      onClick={onClose}
    >
      <div ref={dialogRef} className="modal modal--diff" onClick={(e) => e.stopPropagation()}>
        <div className="modal__head">
          <div>
            <div className="modal__title">{request.title}</div>
            {request.subtitle && <div className="modal__sub">{request.subtitle}</div>}
          </div>
          <div className="diff-modal__head-actions">
            <button
              type="button"
              className="mini"
              data-testid="monaco-diff-toggle"
              onClick={() => setSideBySide((s) => !s)}
            >
              {sideBySide ? 'Inline View' : 'Side-by-Side'}
            </button>
            <button type="button" className="iconbtn" title="Close Diff Editor (Esc)" onClick={onClose}>
              <Codicon name="close" size={14} />
            </button>
          </div>
        </div>
        <div className="diff-modal__body">
          <div ref={hostRef} className="diff-modal__host" />
        </div>
      </div>
    </div>
  );
}
