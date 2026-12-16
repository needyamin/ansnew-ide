import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, type BinaryFileInfo } from '../lib/api';
import { downloadUrl } from '../lib/file-viewers';
import type { OpenTab } from '../state/ide';
import { Codicon } from './icons';

interface Props {
  tab: OpenTab;
}

const HEX_COLUMNS = 16;

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = n / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2)} ${units[index]}`;
}

function decodeBase64(b64: string): Uint8Array {
  try {
    const binary = atob(b64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return new Uint8Array(0);
  }
}

/** Identifies common binary containers from magic bytes, falling back to the extension. */
function describeBinary(bytes: Uint8Array, name: string): string {
  const ascii = (start: number, len: number) =>
    String.fromCharCode(...Array.from(bytes.subarray(start, start + len)));
  const ext = (name.split('.').pop() || '').toLowerCase();
  if (bytes.length >= 8 && bytes[0] === 0x00 && bytes[1] === 0x61 && bytes[2] === 0x73 && bytes[3] === 0x6d) {
    const version = (bytes[4] | (bytes[5] << 8) | (bytes[6] << 16) | (bytes[7] << 24)) >>> 0;
    return `WebAssembly module (binary version ${version})`;
  }
  if (bytes.length >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a) return 'Windows executable / DLL (PE)';
  if (bytes.length >= 4 && bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) {
    return 'ELF binary';
  }
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && [3, 5, 7].includes(bytes[2])) return 'ZIP archive';
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) return 'GZIP archive';
  if (bytes.length >= 4 && ascii(0, 4) === 'RIFF') return 'RIFF container';
  if (bytes.length >= 4 && ascii(0, 4) === 'OggS') return 'Ogg container';
  if (bytes.length >= 4 && bytes[0] === 0x89 && ascii(1, 3) === 'PNG') return 'PNG image';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'JPEG image';
  if (bytes.length >= 5 && ascii(0, 5) === '%PDF-') return 'PDF document';
  if (bytes.length >= 12 && ascii(4, 4) === 'ftyp') return 'ISO media (MP4/MOV)';
  if (bytes.length >= 4 && bytes[0] === 0xca && bytes[1] === 0xfe && bytes[2] === 0xba && bytes[3] === 0xbe) {
    return 'Java class / Mach-O fat binary';
  }
  const known: Record<string, string> = {
    wasm: 'WebAssembly module',
    exe: 'Windows executable',
    dll: 'Windows library',
    so: 'Shared library',
    dylib: 'macOS library',
    bin: 'Binary data',
    o: 'Object file',
    obj: 'Object file',
    a: 'Static library',
    lib: 'Static library',
    class: 'Java class',
    pyc: 'Python bytecode',
    zip: 'ZIP archive',
    gz: 'GZIP archive',
    tar: 'TAR archive',
    '7z': '7-Zip archive',
    rar: 'RAR archive',
    jar: 'Java archive',
    whl: 'Python wheel',
    node: 'Native Node addon',
    pdb: 'Program database',
    sqlite: 'SQLite database',
    db: 'Database file',
    woff: 'Web font',
    woff2: 'Web font',
    ttf: 'TrueType font',
    otf: 'OpenType font',
  };
  if (known[ext]) return known[ext];
  return ext ? `Binary file (.${ext})` : 'Binary file';
}

/**
 * Read-only viewer for files `/api/fs/read` refuses as UTF-8 text (`.wasm`,
 * executables, archives, …). Shows metadata plus a hex dump of the first KiB
 * fetched from `/api/fs/binary`, and offers a raw download of the whole file.
 */
export function BinaryTabView({ tab }: Props) {
  const [info, setInfo] = useState<BinaryFileInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [nonce, setNonce] = useState(0);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await api.binaryInfo(tab.path);
      setInfo(next);
    } catch (err) {
      setInfo(null);
      setError((err as Error).message || 'Could not read file metadata');
    } finally {
      setLoading(false);
    }
  }, [tab.path]);

  useEffect(() => {
    void load();
  }, [load, nonce]);

  useEffect(() => {
    const onFsChanged = () => setNonce((n) => n + 1);
    window.addEventListener('spid3r:fs-changed', onFsChanged);
    return () => window.removeEventListener('spid3r:fs-changed', onFsChanged);
  }, []);

  const bytes = useMemo(() => (info ? decodeBase64(info.previewBase64) : new Uint8Array(0)), [info]);
  const kindLabel = useMemo(() => (info ? describeBinary(bytes, info.name) : 'Binary file'), [bytes, info]);
  const rows = useMemo(() => {
    const out: Array<{ offset: string; hex: string; ascii: string }> = [];
    for (let off = 0; off < bytes.length; off += HEX_COLUMNS) {
      const slice = bytes.subarray(off, off + HEX_COLUMNS);
      const hex = Array.from(slice, (c) => c.toString(16).padStart(2, '0')).join(' ');
      let ascii = '';
      for (const c of slice) ascii += c >= 0x20 && c <= 0x7e ? String.fromCharCode(c) : '.';
      out.push({ offset: off.toString(16).padStart(8, '0'), hex, ascii });
    }
    return out;
  }, [bytes]);

  return (
    <div className="binview" data-testid="binary-view">
      <div className="binview__bar">
        <span className="binview__name" title={tab.path}>
          <Codicon name="file-binary" size={14} />
          <span>{tab.name}</span>
        </span>
        <span className="binview__badge">BINARY</span>
        <div className="binview__actions">
          <button
            type="button"
            className="mini"
            data-testid="binary-reload"
            onClick={() => setNonce((n) => n + 1)}
            title="Reload file info"
          >
            Reload
          </button>
          <a className="mini binview__download" href={downloadUrl(tab.path)} download={tab.name} title="Download raw bytes">
            Download
          </a>
        </div>
      </div>

      <div className="binview__body">
        {loading && !info ? (
          <div className="binview__state">Reading binary metadata…</div>
        ) : error ? (
          <div className="binview__state binview__state--error" data-testid="binary-error">
            <Codicon name="warning" size={24} />
            <div>{error}</div>
          </div>
        ) : info ? (
          <>
            <dl className="binview__meta">
              <div>
                <dt>Type</dt>
                <dd data-testid="binary-kind">{kindLabel}</dd>
              </div>
              <div>
                <dt>Size</dt>
                <dd data-testid="binary-size">
                  {formatBytes(info.size)} <span className="binview__muted">({info.size.toLocaleString()} bytes)</span>
                </dd>
              </div>
              <div>
                <dt>Path</dt>
                <dd className="binview__path">{info.path}</dd>
              </div>
            </dl>

            <div className="binview__section-title">
              Hex preview
              <span className="binview__muted">
                {info.truncated
                  ? ` — first ${formatBytes(info.previewLength)} of ${formatBytes(info.size)}`
                  : ` — ${formatBytes(info.previewLength)}`}
              </span>
            </div>
            {rows.length === 0 ? (
              <div className="binview__state">This file is empty.</div>
            ) : (
              <div className="binview__hex" data-testid="binary-hex">
                {rows.map((row) => (
                  <div className="binview__hex-row" key={row.offset}>
                    <span className="binview__hex-offset">{row.offset}</span>
                    <span className="binview__hex-bytes">{row.hex}</span>
                    <span className="binview__hex-ascii">{row.ascii}</span>
                  </div>
                ))}
              </div>
            )}
            <div className="binview__note">
              This file contains binary data (NUL bytes), so it cannot be opened in the text editor. Use Download to inspect it
              with an external tool.
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
}
