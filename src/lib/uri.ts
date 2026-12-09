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

/** Inverse of pathToUri — decodes a file URI back into a workspace path. */
export function uriToPath(uri: string): string {
  let p = uri.replace(/^file:\/\//, '');
  try {
    p = decodeURIComponent(p);
  } catch {
    /* leave as-is */
  }
  return p.replace(/^\/([A-Za-z]:)/, '$1').replace(/\\/g, '/');
}
