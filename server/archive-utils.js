/**
 * Safe cross-platform archive validation and extraction.
 *
 * Validates archive entries BEFORE extracting anything to disk (preventing
 * ZipSlip path traversal and symlink planting), and extracts `.zip` archives
 * natively in Node.js so Linux / Git-Bash GNU `tar` never fails on `.zip`.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { inflateRawSync } from 'node:zlib';

const execFileAsync = promisify(execFile);
const DEFAULT_MAX_UNCOMPRESSED_BYTES = 1024 * 1024 * 1024; // 1 GiB anti-zip-bomb cap

/** Rejects NUL bytes, absolute/drive paths, UNC prefixes, and `..` segments. */
export function assertSafeArchiveEntry(entryName) {
  const raw = String(entryName ?? '');
  if (!raw || raw.includes('\0')) {
    throw new Error('Archive contains empty or NUL-byte entry name.');
  }
  if (raw.startsWith('/') || raw.startsWith('\\') || /^[a-zA-Z]:/.test(raw)) {
    throw new Error(`Archive contains unsafe absolute entry: ${raw}`);
  }
  const segments = raw.replace(/\\/g, '/').split('/').filter(Boolean);
  for (const seg of segments) {
    if (seg === '..') {
      throw new Error(`Archive contains path traversal entry: ${raw}`);
    }
  }
  return segments;
}

/** Walks an extracted directory tree to guarantee zero symlinks or boundary escapes. */
export async function verifyTreeNoTraversalOrLinks(rootDir) {
  const realRoot = await fs.realpath(rootDir);
  async function walk(current) {
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      const lstat = await fs.lstat(full);
      if (lstat.isSymbolicLink()) {
        throw new Error(`Refusing archive containing symbolic link: ${entry.name}`);
      }
      const resolved = await fs.realpath(full);
      const rel = path.relative(realRoot, resolved);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Error(`Archive entry escapes target directory: ${entry.name}`);
      }
      if (lstat.isDirectory()) {
        await walk(full);
      }
    }
  }
  await walk(rootDir);
}

/** Parses and validates all Central Directory entries of a `.zip` buffer upfront. */
export function listAndValidateZip(buf, { maxUncompressedBytes = DEFAULT_MAX_UNCOMPRESSED_BYTES } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw new Error('Invalid or truncated ZIP archive.');
  }

  // Locate End of Central Directory (0x06054b50) scanning backward within max comment window
  const minOffset = Math.max(0, buf.length - 65557);
  let eocd = -1;
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) {
    throw new Error('ZIP End of Central Directory header not found.');
  }

  const totalEntries = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (cdOffset + cdSize > eocd) {
    throw new Error('Corrupt ZIP Central Directory offsets.');
  }

  const entries = [];
  let cursor = cdOffset;
  let totalUncompressed = 0;

  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (cursor + 46 > cdOffset + cdSize || buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('Corrupt ZIP Central Directory entry.');
    }
    const flags = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const extAttr = buf.readUInt32LE(cursor + 38);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > cdOffset + cdSize) {
      throw new Error('Truncated ZIP entry filename.');
    }
    const name = buf.toString('utf8', nameStart, nameEnd);
    cursor = nameEnd + extraLen + commentLen;

    // Reject symlinks (Unix mode 0120000 in upper 16 bits of external attributes)
    const unixMode = (extAttr >>> 16) & 0o170000;
    if (unixMode === 0o120000) {
      throw new Error(`Refusing archive containing symbolic link: ${name}`);
    }
    if (flags & 0x01) {
      throw new Error(`Encrypted ZIP entries are not supported: ${name}`);
    }

    const segments = assertSafeArchiveEntry(name);
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > maxUncompressedBytes) {
      throw new Error(`Archive uncompressed size exceeds ${maxUncompressedBytes} byte limit.`);
    }

    const isDir = name.endsWith('/') || name.endsWith('\\');
    entries.push({
      name,
      segments,
      isDir,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
  }

  return entries;
}

/** Validates and extracts a `.zip` file natively without spawning `tar`. */
export async function extractZipSafe(zipFilePath, destDir, opts = {}) {
  const buf = await fs.readFile(zipFilePath);
  const entries = listAndValidateZip(buf, opts);
  const absDest = path.resolve(destDir);
  await fs.mkdir(absDest, { recursive: true });
  const realDest = await fs.realpath(absDest);

  for (const entry of entries) {
    if (entry.segments.length === 0) continue;
    const target = path.resolve(realDest, ...entry.segments);
    const rel = path.relative(realDest, target);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`Archive entry escapes target directory: ${entry.name}`);
    }

    if (entry.isDir) {
      await fs.mkdir(target, { recursive: true });
      continue;
    }

    const lho = entry.localHeaderOffset;
    if (lho + 30 > buf.length || buf.readUInt32LE(lho) !== 0x04034b50) {
      throw new Error(`Corrupt ZIP local header for ${entry.name}`);
    }
    const localNameLen = buf.readUInt16LE(lho + 26);
    const localExtraLen = buf.readUInt16LE(lho + 28);
    const dataStart = lho + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > buf.length) {
      throw new Error(`Truncated ZIP entry payload: ${entry.name}`);
    }
    const slice = buf.subarray(dataStart, dataEnd);

    let out;
    if (entry.method === 0) {
      out = slice;
    } else if (entry.method === 8) {
      out = inflateRawSync(slice);
    } else {
      throw new Error(`Unsupported ZIP compression method (${entry.method}) for ${entry.name}`);
    }

    if (out.length !== entry.uncompressedSize) {
      throw new Error(`ZIP entry size mismatch for ${entry.name}`);
    }

    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, out);
  }
}

/** Lists and validates all tar archive entries BEFORE calling `tar -xf`. */
export async function validateTarBeforeExtract(stagingDir, archiveName) {
  let listing = '';
  let verbose = true;
  try {
    const res = await execFileAsync('tar', ['-tvf', archiveName], {
      cwd: stagingDir,
      windowsHide: true,
      timeout: 60000,
      maxBuffer: 16 * 1024 * 1024,
    });
    listing = res.stdout || '';
  } catch {
    verbose = false;
    const res = await execFileAsync('tar', ['-tf', archiveName], {
      cwd: stagingDir,
      windowsHide: true,
      timeout: 60000,
      maxBuffer: 16 * 1024 * 1024,
    });
    listing = res.stdout || '';
  }

  for (const rawLine of listing.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let entryName = line;
    if (verbose) {
      const modeChar = line[0];
      if (modeChar === 'l' || modeChar === 'h') {
        throw new Error(`Refusing archive containing link entry: ${line}`);
      }
      // `tar -tvf` outputs 8+ whitespace-delimited columns before path (Windows bsdtar / GNU tar)
      const match = /^(?:[-dlcbps][rwxstST-]{9}\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+)(.+)$/.exec(line)
        || /^(?:[-dlcbps][rwxstST-]{9}\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+)(.+)$/.exec(line);
      if (match) {
        entryName = match[1].replace(/\s+->\s+.*$/, '');
      }
    }
    if (entryName === '.' || entryName === './') continue;
    assertSafeArchiveEntry(entryName);
  }
}

/** Validates archive entries upfront and extracts `.zip` or `.tar.gz`/`.tar` safely. */
export async function extractArchiveSafely({ stagingDir, archiveName, extractedDir, timeoutMs = 180000 }) {
  const lower = String(archiveName || '').toLowerCase();
  const archivePath = path.join(stagingDir, archiveName);

  if (lower.endsWith('.zip')) {
    await extractZipSafe(archivePath, extractedDir);
  } else {
    await validateTarBeforeExtract(stagingDir, archiveName);
    await execFileAsync('tar', ['-xf', archiveName, '-C', path.relative(stagingDir, extractedDir) || 'extracted'], {
      cwd: stagingDir,
      windowsHide: true,
      timeout: timeoutMs,
    });
  }

  await verifyTreeNoTraversalOrLinks(extractedDir);
}
