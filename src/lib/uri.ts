/**
 * Path → file URI conversion, in one place.
 *
 * The LSP server rejects a bare `file:///C:/...` that is missing the extra
 * slash, and it needs forward slashes plus percent-encoding on Windows paths.
 * This used to be duplicated verbatim in `lib/lsp.ts` and `components/Editor.tsx`;
 * any divergence between the two would make the editor's Monaco model URI stop
 * matching the URI the language server reports diagnostics against, which
 * silently breaks marker placement. One implementation, imported by both.
 */
export function pathToUri(path: string): string {
  let p = path.replace(/\\/g, '/');
  if (!p.startsWith('/')) p = '/' + p;
  return (
    'file://' +
    p
      .split('/')
      .map((seg, i) => (i === 0 ? '' : encodeURIComponent(seg)))
      .join('/')
  );
}

/**
 * Inverse of pathToUri — decodes a file URI back into a workspace-relative path.
 * When `rootPath` is given, absolute workspace URIs returned by `spid3r lsp`
 * (e.g. `file:///C:/repo/workspace/src/main.mt`) are stripped down to `src/main.mt`.
 */
export function uriToPath(uri: string, rootPath?: string): string {
  let p = uri.replace(/^file:\/\//i, '');
  try {
    p = decodeURIComponent(p);
  } catch {
    /* leave as-is */
  }
  p = p.replace(/\\/g, '/').replace(/^\/+([A-Za-z]:\/)/, '$1');

  if (rootPath) {
    const rootNorm = rootPath.replace(/\\/g, '/').replace(/\/+$/, '');
    if (rootNorm) {
      const isWinDrive = /^[A-Za-z]:\//.test(rootNorm);
      const cmpPath = isWinDrive ? p.toLowerCase() : p;
      const cmpRoot = isWinDrive ? rootNorm.toLowerCase() : rootNorm;
      if (cmpPath === cmpRoot) return '';
      if (cmpPath.startsWith(`${cmpRoot}/`)) {
        return p.slice(rootNorm.length + 1);
      }
    }
  }

  if (!/^[A-Za-z]:\//.test(p)) {
    p = p.replace(/^\/+/, '');
  }
  return p;
}
