/**
 * Which in-tab viewer a workspace file gets.
 *
 * Code/text files keep the Monaco editor, `.md` files get a rendered viewer
 * with a source toggle, and binary media is streamed from `/api/fs/media`
 * instead of being read as UTF-8 (which `/api/fs/read` refuses).
 */

export type MediaKind = 'image' | 'audio' | 'video' | 'pdf';

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'avif', 'svg']);
const AUDIO_EXTENSIONS = new Set(['mp3', 'wav', 'ogg', 'oga', 'm4a', 'aac', 'flac', 'opus', 'weba']);
const VIDEO_EXTENSIONS = new Set(['mp4', 'm4v', 'webm', 'ogv', 'mov', 'mkv']);
const PDF_EXTENSIONS = new Set(['pdf']);
const MARKDOWN_EXTENSIONS = new Set(['md', 'markdown']);
// Extensions that are always binary; opening them skips the text reader (and
// its 415 response) and goes straight to the read-only binary viewer.
const BINARY_EXTENSIONS = new Set([
  'wasm', 'exe', 'dll', 'so', 'dylib', 'bin', 'o', 'obj', 'a', 'lib',
  'class', 'pyc', 'pyo', 'zip', 'gz', 'tgz', 'tar', '7z', 'rar', 'jar',
  'whl', 'node', 'pdb', 'sqlite', 'woff', 'woff2', 'ttf', 'otf', 'eot',
]);

function extensionOf(path: string | null | undefined): string {
  if (!path) return '';
  const base = path.split(/[\\/]/).pop() || '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return '';
  return base.slice(dot + 1).toLowerCase();
}

export function mediaKindForPath(path: string | null | undefined): MediaKind | null {
  const ext = extensionOf(path);
  if (!ext) return null;
  if (IMAGE_EXTENSIONS.has(ext)) return 'image';
  if (AUDIO_EXTENSIONS.has(ext)) return 'audio';
  if (VIDEO_EXTENSIONS.has(ext)) return 'video';
  if (PDF_EXTENSIONS.has(ext)) return 'pdf';
  return null;
}

export function isMediaPath(path: string | null | undefined): boolean {
  return mediaKindForPath(path) !== null;
}

export function isMarkdownPath(path: string | null | undefined): boolean {
  return MARKDOWN_EXTENSIONS.has(extensionOf(path));
}

/** Known-binary extension check used to route straight to the binary viewer. */
export function isBinaryPath(path: string | null | undefined): boolean {
  return BINARY_EXTENSIONS.has(extensionOf(path));
}

/** URL for the bridge media stream, optionally cache-busted after a file change. */
export function mediaUrl(path: string, version?: string | number): string {
  const params = new URLSearchParams({ path });
  if (version !== undefined && version !== '') params.set('v', String(version));
  return `/api/fs/media?${params.toString()}`;
}

/** Raw byte download URL for binary files shown in the binary viewer. */
export function downloadUrl(path: string): string {
  return `/api/fs/download?${new URLSearchParams({ path }).toString()}`;
}

/**
 * Resolves a relative link/image inside a workspace file (e.g. `./img/a.png`
 * from `docs/README.md`) to a workspace-relative path. Returns null when the
 * target escapes the workspace root or is empty.
 */
export function resolveWorkspaceRelative(fromFile: string, href: string): string | null {
  const raw = String(href || '').trim();
  if (!raw) return null;
  const withoutSuffix = raw.split(/[?#]/)[0];
  if (!withoutSuffix) return null;
  let decoded = withoutSuffix;
  try {
    decoded = decodeURIComponent(withoutSuffix);
  } catch {
    /* keep the raw form if it is not valid percent-encoding */
  }
  const baseParts = decoded.startsWith('/') ? [] : fromFile.split(/[\\/]/).slice(0, -1);
  const parts = [...baseParts];
  for (const seg of decoded.split(/[\\/]/)) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (parts.length === 0) return null;
      parts.pop();
      continue;
    }
    parts.push(seg);
  }
  return parts.length ? parts.join('/') : null;
}
