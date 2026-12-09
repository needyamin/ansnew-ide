import { parseChatSegments } from './chat-format';

export type Spid3rExecAction =
  | 'run'
  | 'run-prof'
  | 'run-coverage'
  | 'check'
  | 'build'
  | 'compile'
  | 'disasm'
  | 'bundle-wasm'
  | 'fmt'
  | 'test'
  | 'version';

export type ParsedSpid3rCommand =
  | {
      valid: true;
      displayCommand: string;
      action: Spid3rExecAction;
      file?: string;
      engine?: 'tree' | 'vm' | 'native';
      jit?: 'off' | 'auto' | 'eager';
    }
  | {
      valid: false;
      displayCommand: string;
      reason: string;
    };

export type ProposedAction =
  | {
      id: string;
      kind: 'write_file';
      path: string;
      content: string;
      summary: string;
    }
  | {
      id: string;
      kind: 'edit_file';
      path: string;
      content: string;
      summary: string;
    }
  | {
      id: string;
      kind: 'run_command';
      parsed: ParsedSpid3rCommand;
      summary: string;
    };

const SHELL_META_RE = /[;|&><$`\n\r]/;
const SHELL_LANGS = new Set(['bash', 'sh', 'shell', 'terminal', 'cmd', 'powershell', 'ps1', 'zsh', 'console']);

/** Validates that a path stays relative inside the workspace. */
export function isSafeWorkspacePath(p: string): boolean {
  if (!p || p.includes('\0')) return false;
  if (p.startsWith('/') || p.startsWith('\\')) return false;
  if (/^[a-zA-Z]:/.test(p)) return false;
  const parts = p.split(/[\\/]+/);
  return parts.every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

function splitArgs(line: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) {
    out.push(m[1] ?? m[2] ?? m[3]);
  }
  return out;
}

/**
 * Validates and parses a Spid3r CLI command (`spid3r ...`) into structured
 * bridge `/api/exec` parameters. Never allows arbitrary shell commands or
 * metacharacters.
 */
export function parseSpid3rCommand(raw: string): ParsedSpid3rCommand {
  const trimmed = String(raw ?? '').trim().replace(/^[$>]\s+/, '').trim();
  const displayCommand = trimmed || '(empty command)';

  if (!trimmed) {
    return { valid: false, displayCommand, reason: 'Empty command' };
  }
  if (SHELL_META_RE.test(trimmed)) {
    return { valid: false, displayCommand, reason: 'Shell operators or multi-line commands are not allowed' };
  }

  const tokens = splitArgs(trimmed);
  if (tokens[0] !== 'spid3r') {
    return { valid: false, displayCommand, reason: 'Only `spid3r ...` toolchain commands are allowed' };
  }

  const sub = tokens[1];
  if (!sub) {
    return { valid: false, displayCommand, reason: 'Missing spid3r subcommand (run, check, build, test, ...)' };
  }

  if (sub === '--version' || sub === 'version') {
    if (tokens.length > 2) return { valid: false, displayCommand, reason: 'Unexpected arguments for version' };
    return { valid: true, displayCommand, action: 'version' };
  }

  if (sub === 'test') {
    for (let i = 2; i < tokens.length; i++) {
      const t = tokens[i];
      if (t === '--format=json') continue;
      if (t === '--format' && tokens[i + 1] === 'json') {
        i++;
        continue;
      }
      return { valid: false, displayCommand, reason: `Unsupported flag for test: ${t}` };
    }
    return { valid: true, displayCommand, action: 'test' };
  }

  if (sub === 'run') {
    let engine: 'tree' | 'vm' | 'native' | undefined;
    let jit: 'off' | 'auto' | 'eager' | undefined;
    let prof = false;
    let cov = false;
    let file: string | undefined;

    for (let i = 2; i < tokens.length; i++) {
      const t = tokens[i];
      if (t.startsWith('--engine=')) {
        const val = t.slice(9);
        if (val !== 'tree' && val !== 'vm' && val !== 'native') {
          return { valid: false, displayCommand, reason: `Invalid engine: ${val}` };
        }
        engine = val;
      } else if (t === '--engine' && tokens[i + 1]) {
        const val = tokens[++i];
        if (val !== 'tree' && val !== 'vm' && val !== 'native') {
          return { valid: false, displayCommand, reason: `Invalid engine: ${val}` };
        }
        engine = val;
      } else if (t.startsWith('--jit=')) {
        const val = t.slice(6);
        if (val !== 'off' && val !== 'auto' && val !== 'eager') {
          return { valid: false, displayCommand, reason: `Invalid jit mode: ${val}` };
        }
        jit = val;
      } else if (t === '--jit' && tokens[i + 1]) {
        const val = tokens[++i];
        if (val !== 'off' && val !== 'auto' && val !== 'eager') {
          return { valid: false, displayCommand, reason: `Invalid jit mode: ${val}` };
        }
        jit = val;
      } else if (t === '--prof') {
        prof = true;
      } else if (t === '--coverage') {
        cov = true;
      } else if (t.startsWith('-')) {
        return { valid: false, displayCommand, reason: `Unsupported flag for run: ${t}` };
      } else if (!file) {
        file = t;
      } else {
        return { valid: false, displayCommand, reason: `Unexpected argument: ${t}` };
      }
    }

    if (!file) return { valid: false, displayCommand, reason: 'Missing file path for `spid3r run`' };
    if (!isSafeWorkspacePath(file)) return { valid: false, displayCommand, reason: `Unsafe path: ${file}` };
    return {
      valid: true,
      displayCommand,
      action: prof ? 'run-prof' : cov ? 'run-coverage' : 'run',
      file,
      engine,
      jit,
    };
  }

  if (sub === 'check' || sub === 'build' || sub === 'compile' || sub === 'disasm' || sub === 'fmt' || sub === 'bundle') {
    let file: string | undefined;
    for (let i = 2; i < tokens.length; i++) {
      const t = tokens[i];
      if (sub === 'check' && t === '--json') continue;
      if (sub === 'build' && t === '--release') continue;
      if (sub === 'bundle' && (t === '--target=wasm' || (t === '--target' && tokens[i + 1] === 'wasm'))) {
        if (t === '--target') i++;
        continue;
      }
      if (t.startsWith('-')) {
        return { valid: false, displayCommand, reason: `Unsupported flag for ${sub}: ${t}` };
      }
      if (!file) file = t;
      else return { valid: false, displayCommand, reason: `Unexpected argument: ${t}` };
    }
    if (!file) return { valid: false, displayCommand, reason: `Missing file path for spid3r ${sub}` };
    if (!isSafeWorkspacePath(file)) return { valid: false, displayCommand, reason: `Unsafe path: ${file}` };
    return {
      valid: true,
      displayCommand,
      action: sub === 'bundle' ? 'bundle-wasm' : sub,
      file,
    };
  }

  return { valid: false, displayCommand, reason: `Unsupported spid3r subcommand: ${sub}` };
}

function findNamedMatrixFile(text: string): string | null {
  const m = /\b([\w.-]+(?:\/[\w.-]+)*\.(?:matrix|mt))\b/.exec(text);
  return m ? m[1] : null;
}

function stripFileDirective(code: string): { fileDirectivePath: string | null; cleanCode: string } {
  const lines = code.replace(/\r\n/g, '\n').split('\n');
  const first = lines[0]?.trim() ?? '';
  const m = /^\/\/\s*file:\s*([\w.-]+(?:\/[\w.-]+)*\.(?:matrix|mt))\s*$/i.exec(first);
  if (!m) return { fileDirectivePath: null, cleanCode: code };
  return {
    fileDirectivePath: m[1],
    cleanCode: lines.slice(1).join('\n').replace(/^\n+/, ''),
  };
}

/**
 * Extracts permission-gated file and Spid3r command actions from an assistant
 * reply (with smart fallbacks for small models that omit `spid3r:*` tags).
 */
export function extractProposedActions(
  promptText: string,
  reply: string,
  activePath: string | null,
  knownPaths: Set<string>
): ProposedAction[] {
  const segments = parseChatSegments(reply);
  const actions: ProposedAction[] = [];
  let seq = 1;

  const promptFile = findNamedMatrixFile(promptText);
  const replyFile =
    /(?:^|\n)\s*\/\/\s*([\w.-]+(?:\/[\w.-]+)*\.(?:matrix|mt))\b/.exec(reply)?.[1] ??
    /\b(?:creat(?:e|es|ing)|writ(?:e|es|ing)|edit(?:ing)?|updat(?:e|es|ing)|sav(?:e|es|ing)|modif(?:y|ying)|file)\s+[`'"*]?([\w.-]+(?:\/[\w.-]+)*\.(?:matrix|mt))[`'"*]?\b/i.exec(
      reply
    )?.[1] ??
    null;

  const wantsWrite = /\b(write|create|make|new file|add a file|save)\b/i.test(promptText);
  const wantsEdit = /\b(edit|update|modify|change|fix|refactor|rewrite|replace|append)\b/i.test(promptText);
  const wantsRun = /\b(run|execute|compile|build|check|test)\b/i.test(promptText);

  let hasExplicitAction = false;

  for (const seg of segments) {
    if (seg.kind !== 'code' || !seg.action) continue;
    hasExplicitAction = true;

    if (seg.action === 'run') {
      const lines = seg.code
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      for (const line of lines) {
        const parsed = parseSpid3rCommand(line);
        actions.push({
          id: `act-${seq++}`,
          kind: 'run_command',
          parsed,
          summary: `Run \`${parsed.displayCommand}\``,
        });
      }
      continue;
    }

    const targetPath = seg.path || promptFile || replyFile || activePath || 'hello.matrix';
    if (!isSafeWorkspacePath(targetPath)) continue;

    if (seg.action === 'write' && !knownPaths.has(targetPath)) {
      actions.push({
        id: `act-${seq++}`,
        kind: 'write_file',
        path: targetPath,
        content: seg.code,
        summary: `Create new file ${targetPath}`,
      });
    } else {
      actions.push({
        id: `act-${seq++}`,
        kind: knownPaths.has(targetPath) ? 'edit_file' : seg.action === 'edit' ? 'edit_file' : 'write_file',
        path: targetPath,
        content: seg.code,
        summary: knownPaths.has(targetPath) || seg.action === 'edit' ? `Update ${targetPath}` : `Create new file ${targetPath}`,
      });
    }
  }

  // Fallback for plain ```matrix / ```bash blocks when model did not emit spid3r:* tags.
  if (!hasExplicitAction) {
    for (const seg of segments) {
      if (seg.kind !== 'code') continue;
      const body = seg.code.trim();
      if (!body) continue;

      const isShellBlock = SHELL_LANGS.has(seg.lang.toLowerCase()) || /^[$>]?\s*spid3r\s+/m.test(body);
      if (isShellBlock) {
        for (const line of body.split('\n').map((l) => l.trim()).filter(Boolean)) {
          if (/^[$>]?\s*spid3r\s+/.test(line)) {
            const parsed = parseSpid3rCommand(line);
            actions.push({
              id: `act-${seq++}`,
              kind: 'run_command',
              parsed,
              summary: `Run \`${parsed.displayCommand}\``,
            });
          }
        }
        continue;
      }

      if (wantsWrite || wantsEdit) {
        const { fileDirectivePath, cleanCode } = stripFileDirective(seg.code);
        const target = promptFile || fileDirectivePath || replyFile || (wantsEdit ? activePath : null);
        if (target && isSafeWorkspacePath(target)) {
          const exists = knownPaths.has(target) || (target === activePath && !wantsWrite);
          actions.push({
            id: `act-${seq++}`,
            kind: exists || (wantsEdit && !wantsWrite) ? 'edit_file' : 'write_file',
            path: target,
            content: cleanCode,
            summary: exists || (wantsEdit && !wantsWrite) ? `Update ${target}` : `Create new file ${target}`,
          });
        } else if (wantsWrite && !activePath) {
          actions.push({
            id: `act-${seq++}`,
            kind: 'write_file',
            path: 'hello.matrix',
            content: cleanCode,
            summary: 'Create new file hello.matrix',
          });
        }
      }
    }
  }

  // If the user explicitly asked to run/check/build/test and no run_command was proposed yet,
  // offer a permission card for the relevant Spid3r command.
  const hasRun = actions.some((a) => a.kind === 'run_command');
  if (wantsRun && !hasRun) {
    const fileAction = actions.find((a) => a.kind === 'write_file' || a.kind === 'edit_file');
    const targetFile = (fileAction && 'path' in fileAction ? fileAction.path : null) || promptFile || activePath;
    if (/\brun tests?\b|\bspid3r test\b/i.test(promptText) && !targetFile) {
      const parsed = parseSpid3rCommand('spid3r test');
      actions.push({ id: `act-${seq++}`, kind: 'run_command', parsed, summary: 'Run `spid3r test`' });
    } else if (targetFile && isSafeWorkspacePath(targetFile)) {
      const sub = /\bbuild\b/i.test(promptText)
        ? 'build'
        : /\bcheck\b/i.test(promptText)
          ? 'check'
          : /\bcompile\b/i.test(promptText)
            ? 'compile'
            : 'run';
      const cmd = sub === 'build' ? `spid3r build ${targetFile} --release` : `spid3r ${sub} ${targetFile}`;
      const parsed = parseSpid3rCommand(cmd);
      actions.push({ id: `act-${seq++}`, kind: 'run_command', parsed, summary: `Run \`${cmd}\`` });
    }
  }

  return actions;
}
