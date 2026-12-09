/**
 * Safe, dependency-free markdown code block and inline formatting helpers for
 * AI Chat replies. Produces structured segments and token lists for React
 * rendering (never raw HTML).
 */

export type ChatSegment =
  | { kind: 'text'; text: string }
  | { kind: 'code'; lang: string; code: string; complete: boolean };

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

/**
 * Splits an assistant message into prose segments and fenced code blocks.
 * Supports CRLF, language tags, inline ```code``` spans, and unclosed fences
 * while tokens are still streaming.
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
    const headerMatch = /^([a-zA-Z0-9_.+-]*)[ \t]*\n/.exec(afterOpen);

    if (headerMatch) {
      const lang = headerMatch[1] || '';
      const codeStart = openIdx + 3 + headerMatch[0].length;
      const closeIdx = normalized.indexOf('```', codeStart);

      if (closeIdx !== -1) {
        const rawCode = normalized.slice(codeStart, closeIdx).replace(/\n[ \t]*$/, '');
        segments.push({ kind: 'code', lang, code: rawCode, complete: true });
        cursor = closeIdx + 3;
        if (normalized[cursor] === '\n') cursor += 1;
      } else {
        const rawCode = normalized.slice(codeStart).replace(/\n[ \t]*$/, '');
        segments.push({ kind: 'code', lang, code: rawCode, complete: false });
        cursor = normalized.length;
      }
      continue;
    }

    const sameLineClose = afterOpen.indexOf('```');
    if (sameLineClose !== -1 && !afterOpen.slice(0, sameLineClose).includes('\n')) {
      const inlineCode = afterOpen.slice(0, sameLineClose).trim();
      segments.push({ kind: 'code', lang: '', code: inlineCode, complete: true });
      cursor = openIdx + 3 + sameLineClose + 3;
      continue;
    }

    // Streaming unclosed fence before the first newline has arrived.
    segments.push({ kind: 'code', lang: afterOpen.trim(), code: '', complete: false });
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
