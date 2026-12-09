/**
 * Safe, dependency-free markdown code block and inline formatting helpers for
 * AI Chat replies. Produces structured segments and token lists for React
 * rendering (never raw HTML).
 */

export type ChatCodeAction = 'write' | 'edit' | 'run';

export type ChatSegment =
  | { kind: 'text'; text: string }
  | { kind: 'code'; lang: string; code: string; complete: boolean; action?: ChatCodeAction; path?: string };

export interface InlineRun {
  kind: 'text' | 'code' | 'bold';
  text: string;
}

export type TokenKind =
  | 'plain'
  | 'comment'
  | 'string'
  | 'number'
  | 'keyword'
  | 'type'
  | 'function'
  | 'operator';

export interface CodeToken {
  kind: TokenKind;
  text: string;
}

function parseFenceInfo(rawInfo: string): { lang: string; action?: ChatCodeAction; path?: string } {
  const info = rawInfo.trim();
  const actionMatch = /^spid3r:(write|edit|update|run)(?:\s+(?:path=)?["']?([^"'\s]+)["']?)?$/i.exec(info);
  if (actionMatch) {
    const rawKind = actionMatch[1].toLowerCase();
    const action: ChatCodeAction = rawKind === 'update' ? 'edit' : (rawKind as ChatCodeAction);
    return {
      lang: action === 'run' ? 'terminal' : 'spid3r',
      action,
      path: actionMatch[2] || undefined,
    };
  }
  return { lang: info };
}
/**
 * Splits an assistant message into prose segments and fenced code blocks.
 * Supports CRLF, language tags, action fences (`spid3r:write`, `spid3r:edit`,
 * `spid3r:run`), inline ```code``` spans, and unclosed fences while streaming.
 */
export function parseChatSegments(content: string): ChatSegment[] {
  const normalized = String(content ?? '').replace(/\r\n/g, '\n');
  if (!normalized) return [];

  const segments: ChatSegment[] = [];
  let cursor = 0;

  const pushText = (raw: string) => {
    const trimmed = raw.replace(/^\n+|\n+$/g, '');
    if (trimmed) segments.push({ kind: 'text', text: trimmed });
  };

  while (cursor < normalized.length) {
    const openIdx = normalized.indexOf('```', cursor);
    if (openIdx === -1) {
      pushText(normalized.slice(cursor));
      break;
    }

    if (openIdx > cursor) {
      pushText(normalized.slice(cursor, openIdx));
    }

    const afterOpen = normalized.slice(openIdx + 3);
    const headerMatch = /^([^\n]*)\n/.exec(afterOpen);

    if (headerMatch) {
      const { lang, action, path } = parseFenceInfo(headerMatch[1]);
      const codeStart = openIdx + 3 + headerMatch[0].length;
      const closeIdx = normalized.indexOf('```', codeStart);

      if (closeIdx !== -1) {
        const rawCode = normalized.slice(codeStart, closeIdx).replace(/\n[ \t]*$/, '');
        segments.push({ kind: 'code', lang, code: rawCode, complete: true, action, path });
        cursor = closeIdx + 3;
        if (normalized[cursor] === '\n') cursor += 1;
      } else {
        const rawCode = normalized.slice(codeStart).replace(/\n[ \t]*$/, '');
        segments.push({ kind: 'code', lang, code: rawCode, complete: false, action, path });
        cursor = normalized.length;
      }
      continue;
    }

    const sameLineClose = afterOpen.indexOf('```');
    if (sameLineClose !== -1 && !afterOpen.slice(0, sameLineClose).includes('\n')) {
      const inlineRaw = afterOpen.slice(0, sameLineClose).trim();
      const attrMatch =
        /^spid3r:(write|edit|update)\s+(?:path=)?["']?([^"'\s]+)["']?\s+containing=(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')$/i.exec(
          inlineRaw
        );
      if (attrMatch) {
        const rawKind = attrMatch[1].toLowerCase();
        const action: ChatCodeAction = rawKind === 'write' ? 'write' : 'edit';
        const unescaped = (attrMatch[3] ?? attrMatch[4] ?? '')
          .replace(/\\n/g, '\n')
          .replace(/\\"/g, '"')
          .replace(/\\'/g, "'")
          .replace(/\\\\/g, '\\');
        segments.push({ kind: 'code', lang: 'spid3r', code: unescaped, complete: true, action, path: attrMatch[2] });
      } else {
        segments.push({ kind: 'code', lang: '', code: inlineRaw, complete: true });
      }
      cursor = openIdx + 3 + sameLineClose + 3;
      continue;
    }

    // Streaming unclosed fence before the first newline has arrived.
    const { lang, action, path } = parseFenceInfo(afterOpen);
    segments.push({ kind: 'code', lang, code: '', complete: false, action, path });
    cursor = normalized.length;
  }

  return segments;
}

/** Splits prose into plain text, inline `code`, and **bold** runs. */
export function parseInlineRuns(text: string): InlineRun[] {
  const runs: InlineRun[] = [];
  const re = /(`[^`\n]+`|\*\*[^*\n]+\*\*)/g;
  let last = 0;
  let m: RegExpExecArray | null;

  while ((m = re.exec(text)) !== null) {
    if (m.index > last) {
      runs.push({ kind: 'text', text: text.slice(last, m.index) });
    }
    const token = m[0];
    if (token.startsWith('`')) {
      runs.push({ kind: 'code', text: token.slice(1, -1) });
    } else {
      runs.push({ kind: 'bold', text: token.slice(2, -2) });
    }
    last = m.index + token.length;
  }

  if (last < text.length) {
    runs.push({ kind: 'text', text: text.slice(last) });
  }
  return runs;
}

const CODE_TOKEN_RE =
  /(\/\/\/[^\n]*|\/\/[^\n]*)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|\b(0x[0-9a-fA-F]+|\d+(?:\.\d+)?)\b|(->|=>|==|!=|<=|>=|&&|\|\||\?\.|\?\?|\+=|-=|\*=|\/=)|\b(fn|let|const|class|interface|enum|implements|extends|struct|if|elif|else|while|for|in|return|break|continue|match|try|catch|throw|spawn|yield|import|from|as|new|public|private|static|abstract|async|await|true|false|null|self|super|test)\b|\b(int|float|string|bool|bytes|any|array|map|void|[A-Z][A-Za-z0-9_]*)\b|\b([a-z_][A-Za-z0-9_]*)(?=\s*\()/g;

/** Single-pass lexical tokenizer for Spid3r and C-like code blocks. */
export function tokenizeCode(code: string): CodeToken[] {
  const tokens: CodeToken[] = [];
  const re = new RegExp(CODE_TOKEN_RE.source, 'g');
  let last = 0;
  let m: RegExpExecArray | null;

  while ((m = re.exec(code)) !== null) {
    if (m.index > last) {
      tokens.push({ kind: 'plain', text: code.slice(last, m.index) });
    }
    const kind: TokenKind = m[1]
      ? 'comment'
      : m[2]
        ? 'string'
        : m[3]
          ? 'number'
          : m[4]
            ? 'operator'
            : m[5]
              ? 'keyword'
              : m[6]
                ? 'type'
                : 'function';
    tokens.push({ kind, text: m[0] });
    last = m.index + m[0].length;
  }

  if (last < code.length) {
    tokens.push({ kind: 'plain', text: code.slice(last) });
  }
  return tokens;
}
