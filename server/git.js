/**
 * Bounded, workspace-scoped Git helpers for Spid3r Studio Source Control.
 *
 * Uses `execFile('git', ...)` without shell interpolation, normalizes all paths
 * strictly relative to the active workspace root, and passes `--` before every
 * path argument to prevent flag injection.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import path from 'node:path';

const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;
const MAX_DIFF_BYTES = 1024 * 1024;

function withStatus(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function realpathNearest(target) {
  let current = path.resolve(target);
  const tail = [];
  for (let i = 0; i < 64; i += 1) {
    try {
      const real = realpathSync.native ? realpathSync.native(current) : realpathSync(current);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(target);
      tail.push(path.basename(current));
      current = parent;
    }
  }
  return path.resolve(target);
}

function execGit(args, cwd) {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      {
        cwd,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
        windowsHide: true,
        encoding: 'utf8',
      },
      (err, stdout, stderr) => {
        if (err) {
          const e = new Error((stderr || err.message || 'git command failed').trim());
          e.code = err.code;
          e.stderr = stderr;
          e.stdout = stdout;
          reject(e);
          return;
        }
        resolve({ stdout, stderr });
      }
    );
  });
}

async function resolveRepoContext(workspaceRoot) {
  const realRoot = realpathNearest(workspaceRoot);
  try {
    const { stdout } = await execGit(['rev-parse', '--show-toplevel'], realRoot);
    const topLevel = realpathNearest(stdout.trim());
    const rel = path.relative(topLevel, realRoot);
    // Guard against unexpected external symlinked roots outside topLevel
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      return { gitAvailable: true, isRepo: false, realRoot, topLevel: realRoot, prefix: '' };
    }
    const prefix = rel ? rel.replace(/\\/g, '/') : '';
    return { gitAvailable: true, isRepo: true, realRoot, topLevel, prefix };
  } catch (err) {
    const msg = String(err?.message || '');
    const gitMissing = err?.code === 'ENOENT' || /not recognized|not found/i.test(msg);
    return { gitAvailable: !gitMissing, isRepo: false, realRoot, topLevel: realRoot, prefix: '' };
  }
}

function normalizeWorkspaceRelPath(relPath, workspaceRoot, safeResolve) {
  if (typeof relPath !== 'string' || !relPath.trim()) {
    throw withStatus('path is required', 400);
  }
  if (relPath.startsWith('-')) {
    throw withStatus('invalid path argument', 400);
  }
  const resolved = realpathNearest(safeResolve(relPath));
  const realRoot = realpathNearest(workspaceRoot);
  const rel = path.relative(realRoot, resolved).replace(/\\/g, '/');
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw withStatus('path must point inside the workspace', 403);
  }
  return { abs: resolved, wsRel: rel };
}

function toRepoRelPath(wsRel, ctx) {
  return ctx.prefix ? `${ctx.prefix}/${wsRel}` : wsRel;
}

function toWorkspaceRelPath(repoRelPath, ctx) {
  const norm = repoRelPath.replace(/\\/g, '/');
  if (!ctx.prefix) return norm;
  const pref = `${ctx.prefix}/`;
  if (!norm.startsWith(pref)) return null;
  return norm.slice(pref.length);
}

function parseBranchHeader(headerLine) {
  const text = headerLine.replace(/^##\s*/, '').trim();
  let branch = 'HEAD';
  let upstream = null;
  let ahead = 0;
  let behind = 0;

  const unborn = /^No commits yet on (.+)$/.exec(text) || /^Initial commit on (.+)$/.exec(text);
  if (unborn) {
    return { branch: unborn[1].trim(), upstream, ahead, behind };
  }
  if (/^HEAD \(no branch\)/.test(text)) {
    return { branch: 'HEAD (detached)', upstream, ahead, behind };
  }

  const bracket = /\s*\[([^\]]+)\]\s*$/.exec(text);
  const mainPart = bracket ? text.slice(0, bracket.index).trim() : text;
  if (bracket) {
    const aheadM = /ahead\s+(\d+)/.exec(bracket[1]);
    const behindM = /behind\s+(\d+)/.exec(bracket[1]);
    if (aheadM) ahead = Number(aheadM[1]);
    if (behindM) behind = Number(behindM[1]);
  }
  const dotsIdx = mainPart.indexOf('...');
  if (dotsIdx !== -1) {
    branch = mainPart.slice(0, dotsIdx).trim();
    upstream = mainPart.slice(dotsIdx + 3).trim();
  } else {
    branch = mainPart || 'HEAD';
  }
  return { branch, upstream, ahead, behind };
}

export async function getGitStatus(workspaceRoot) {
  const ctx = await resolveRepoContext(workspaceRoot);
  if (!ctx.isRepo) {
    return {
      ok: true,
      isRepo: false,
      gitAvailable: ctx.gitAvailable,
      branch: null,
      upstream: null,
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [],
      untracked: [],
      totalChanges: 0,
    };
  }

  const { stdout } = await execGit(['status', '--porcelain=v1', '-b', '-uall', '-z', '--', '.'], ctx.realRoot);
  const tokens = stdout.split('\0');
  let branchInfo = { branch: 'HEAD', upstream: null, ahead: 0, behind: 0 };
  const staged = [];
  const unstaged = [];
  const untracked = [];

  let i = 0;
  if (tokens[0]?.startsWith('## ')) {
    branchInfo = parseBranchHeader(tokens[0]);
    i = 1;
  }

  while (i < tokens.length) {
    const entry = tokens[i++];
    if (!entry) continue;
    if (entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    const rawPath = entry.slice(3);
    // In porcelain v1 -z, renames/copies include a second NUL-delimited path (the orig path)
    if ((x === 'R' || x === 'C' || y === 'R' || y === 'C') && i < tokens.length) {
      i += 1;
    }

    const wsRel = toWorkspaceRelPath(rawPath, ctx);
    if (!wsRel) continue;

    if (x === '?' && y === '?') {
      untracked.push({ path: wsRel, code: 'U', x, y });
      continue;
    }
    if (x === '!' && y === '!') continue;

    if (x !== ' ' && x !== '?') {
      staged.push({ path: wsRel, code: x, x, y });
    }
    if (y !== ' ' && y !== '?') {
      unstaged.push({ path: wsRel, code: y, x, y });
    }
  }

  const changedPaths = new Set([
    ...staged.map((f) => f.path),
    ...unstaged.map((f) => f.path),
    ...untracked.map((f) => f.path),
  ]);

  return {
    ok: true,
    isRepo: true,
    gitAvailable: ctx.gitAvailable,
    branch: branchInfo.branch,
    upstream: branchInfo.upstream,
    ahead: branchInfo.ahead,
    behind: branchInfo.behind,
    staged,
    unstaged,
    untracked,
    totalChanges: changedPaths.size,
  };
}

async function readGitObjectText(spec, cwd) {
  try {
    const { stdout } = await execGit(['show', spec], cwd);
    return stdout.slice(0, MAX_DIFF_BYTES);
  } catch {
    return '';
  }
}

export async function getGitDiff(workspaceRoot, safeResolve, relPath, staged = false) {
  const ctx = await resolveRepoContext(workspaceRoot);
  if (!ctx.isRepo) throw withStatus('Workspace is not a Git repository', 400);
  const { abs, wsRel } = normalizeWorkspaceRelPath(relPath, workspaceRoot, safeResolve);
  const repoRel = toRepoRelPath(wsRel, ctx);

  let original = '';
  let modified = '';
  let diff = '';

  if (staged) {
    original = await readGitObjectText(`HEAD:${repoRel}`, ctx.topLevel);
    modified = await readGitObjectText(`:${repoRel}`, ctx.topLevel);
    try {
      const { stdout } = await execGit(['diff', '--cached', '--', repoRel], ctx.topLevel);
      diff = stdout.slice(0, MAX_DIFF_BYTES);
    } catch {
      diff = '';
    }
  } else {
    original = await readGitObjectText(`:${repoRel}`, ctx.topLevel);
    if (!original) {
      original = await readGitObjectText(`HEAD:${repoRel}`, ctx.topLevel);
    }
    try {
      const buf = await fs.readFile(abs);
      if (buf.subarray(0, 8192).includes(0)) {
        throw withStatus('Binary files cannot be diffed as text', 415);
      }
      modified = buf.toString('utf8', 0, MAX_DIFF_BYTES);
    } catch (err) {
      if (err?.statusCode) throw err;
      modified = '';
    }
    try {
      const { stdout } = await execGit(['diff', '--', repoRel], ctx.topLevel);
      diff = stdout.slice(0, MAX_DIFF_BYTES);
    } catch {
      diff = '';
    }
  }

  return { ok: true, path: wsRel, staged: Boolean(staged), original, modified, diff };
}

export async function gitStage(workspaceRoot, safeResolve, paths, all = false) {
  const ctx = await resolveRepoContext(workspaceRoot);
  if (!ctx.isRepo) throw withStatus('Workspace is not a Git repository', 400);

  if (all) {
    await execGit(['add', '-A', '--', '.'], ctx.realRoot);
    return getGitStatus(workspaceRoot);
  }

  const list = Array.isArray(paths) ? paths : typeof paths === 'string' ? [paths] : [];
  if (list.length === 0) throw withStatus('paths or all=true is required', 400);
  const args = ['add', '-A', '--'];
  for (const p of list) {
    const { wsRel } = normalizeWorkspaceRelPath(p, workspaceRoot, safeResolve);
    args.push(wsRel);
  }
  await execGit(args, ctx.realRoot);
  return getGitStatus(workspaceRoot);
}

export async function gitUnstage(workspaceRoot, safeResolve, paths, all = false) {
  const ctx = await resolveRepoContext(workspaceRoot);
  if (!ctx.isRepo) throw withStatus('Workspace is not a Git repository', 400);

  let targetArgs;
  if (all) {
    targetArgs = ['.'];
  } else {
    const list = Array.isArray(paths) ? paths : typeof paths === 'string' ? [paths] : [];
    if (list.length === 0) throw withStatus('paths or all=true is required', 400);
    targetArgs = list.map((p) => normalizeWorkspaceRelPath(p, workspaceRoot, safeResolve).wsRel);
  }

  try {
    await execGit(['reset', '-q', 'HEAD', '--', ...targetArgs], ctx.realRoot);
  } catch {
    // Unborn repository (no HEAD commit yet): remove staged entries from index only.
    await execGit(['rm', '--cached', '-r', '--ignore-unmatch', '--', ...targetArgs], ctx.realRoot);
  }
  return getGitStatus(workspaceRoot);
}

export async function gitDiscard(workspaceRoot, safeResolve, relPath) {
  const ctx = await resolveRepoContext(workspaceRoot);
  if (!ctx.isRepo) throw withStatus('Workspace is not a Git repository', 400);
  const { abs, wsRel } = normalizeWorkspaceRelPath(relPath, workspaceRoot, safeResolve);
  try {
    await execGit(['checkout', '--', wsRel], ctx.realRoot);
  } catch (err) {
    // If untracked file isn't in index, caller can remove from Explorer or verify cleanly
    throw withStatus(`Cannot discard ${path.basename(abs)}: ${(err?.message || '').split('\n')[0]}`, 400);
  }
  return getGitStatus(workspaceRoot);
}

export async function gitCommit(workspaceRoot, message) {
  const ctx = await resolveRepoContext(workspaceRoot);
  if (!ctx.isRepo) throw withStatus('Workspace is not a Git repository', 400);
  const msg = typeof message === 'string' ? message.trim() : '';
  if (!msg) throw withStatus('Commit message is required', 400);
  if (msg.includes('\0')) throw withStatus('Invalid commit message', 400);

  try {
    const { stdout } = await execGit(['commit', '-m', msg], ctx.realRoot);
    const status = await getGitStatus(workspaceRoot);
    return { ...status, output: stdout.trim() };
  } catch (err) {
    const detail = String(err?.stderr || err?.stdout || err?.message || 'git commit failed').trim();
    throw withStatus(detail, 400);
  }
}

export async function gitInit(workspaceRoot) {
  await execGit(['init'], realpathNearest(workspaceRoot));
  return getGitStatus(workspaceRoot);
}
