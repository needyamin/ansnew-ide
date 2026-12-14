/**
 * Safe, dependency-free markdown code block and inline formatting helpers for
 * AI Chat replies. Produces structured segments and token lists for React
 * rendering (never raw HTML).
 */

export type ChatCodeAction = 'write' | 'edit' | 'run';

export type ChatSegment =
  | { kind: 'text'; text: string }
  | { kind: 'code'; lang: string; code: string; complete: boolean; action?: ChatCodeAction; path?: string };

export type InlineRun =
  | { kind: 'text' | 'code' | 'bold' | 'italic'; text: string }
  | { kind: 'link'; text: string; href: string };

export type MarkdownBlock =
  | { kind: 'heading'; level: 1 | 2 | 3 | 4; text: string }
  | { kind: 'ul'; items: string[] }
  | { kind: 'ol'; items: string[] }
  | { kind: 'blockquote'; lines: string[] }
  | { kind: 'table'; headers: string[]; rows: string[][] }
  | { kind: 'paragraph'; text: string };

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

/** Splits prose into safe Markdown blocks (headings, lists, blockquotes, tables, paragraphs). */
export function parseMarkdownBlocks(text: string): MarkdownBlock[] {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }

    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(line.trim());
    if (headingMatch) {
      blocks.push({
        kind: 'heading',
        level: Math.min(4, headingMatch[1].length) as 1 | 2 | 3 | 4,
        text: headingMatch[2].trim(),
      });
      i += 1;
      continue;
    }

    if (/^>\s?/.test(line.trim())) {
      const qLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        qLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i += 1;
      }
      blocks.push({ kind: 'blockquote', lines: qLines });
      continue;
    }

    // Markdown table: header line | separator line (|---|---|) | body rows
    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(lines[i + 1])
    ) {
      const splitCells = (row: string) =>
        row
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((c) => c.trim());
      const headers = splitCells(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        rows.push(splitCells(lines[i]));
        i += 1;
      }
      blocks.push({ kind: 'table', headers, rows });
      continue;
    }

    if (/^\s*[-*•]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*•]\s+/, '').trim());
        i += 1;
      }
      blocks.push({ kind: 'ul', items });
      continue;
    }

    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+[.)]\s+/, '').trim());
        i += 1;
      }
      blocks.push({ kind: 'ol', items });
      continue;
    }

    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(#{1,4})\s+/.test(lines[i].trim()) &&
      !/^>\s?/.test(lines[i].trim()) &&
      !/^\s*[-*•]\s+/.test(lines[i]) &&
      !/^\s*\d+[.)]\s+/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    if (paraLines.length) {
      blocks.push({ kind: 'paragraph', text: paraLines.join('\n') });
    }
  }

  return blocks;
}

/** Splits prose into plain text, inline `code`, **bold**, *italic*, and safe http/https links. */
export function parseInlineRuns(text: string): InlineRun[] {
  const runs: InlineRun[] = [];
  const re = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\(https?:\/\/[^)\s]+\)|\*[^*\s][^*\n]*\*)/g;
  let last = 0;
  let m: RegExpExecArray | null;

  while ((m = re.exec(text)) !== null) {
    if (m.index > last) {
      runs.push({ kind: 'text', text: text.slice(last, m.index) });
    }
    const token = m[0];
    if (token.startsWith('`')) {
      runs.push({ kind: 'code', text: token.slice(1, -1) });
    } else if (token.startsWith('**')) {
      runs.push({ kind: 'bold', text: token.slice(2, -2) });
    } else if (token.startsWith('[')) {
      const lm = /^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/.exec(token);
      if (lm) {
        runs.push({ kind: 'link', text: lm[1], href: lm[2] });
      } else {
        runs.push({ kind: 'text', text: token });
      }
    } else {
      runs.push({ kind: 'italic', text: token.slice(1, -1) });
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

const BASH_TOKEN_RE =
  /(#[^\n]*)|("(?:\\.|[^"\\])*"|'[^'\n]*')|\b(\d+)\b|(\|\||&&|>>|>|<|\|)|\b(spid3r|cd|ls|mkdir|rm|cp|mv|cat|echo|export|set|if|then|else|fi|for|do|done|grep|find|node|npm|npx)\b|\b(--?[a-zA-Z0-9_-]+)\b|(\$\w+)/g;

const JSON_TOKEN_RE =
  /("(?:\\.|[^"\\])*")(?=\s*:)|("(?:\\.|[^"\\])*")|\b(-?\d+(?:\.\d+)?)\b|\b(true|false|null)\b|([{}\[\]:,])/g;

const JS_TOKEN_RE =
  /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\b(0x[0-9a-fA-F]+|\d+(?:\.\d+)?)\b|(=>|===|!==|==|!=|<=|>=|&&|\|\||\?\?)|\b(function|const|let|var|class|interface|type|export|import|from|as|return|if|else|for|while|switch|case|break|continue|try|catch|finally|throw|async|await|new|true|false|null|undefined|this|typeof|void)\b|\b(number|string|boolean|any|unknown|never|Promise|Record|Array|[A-Z][A-Za-z0-9_]*)\b|\b([a-zA-Z_$][a-zA-Z0-9_$]*)(?=\s*\()/g;

/** Single-pass lexical tokenizer supporting Spid3r, JSON, shell, and JS/TS code blocks. */
export function tokenizeCode(code: string, lang?: string): CodeToken[] {
  const norm = String(lang ?? '').trim().toLowerCase();
  const tokens: CodeToken[] = [];

  if (norm === 'json' || norm === 'jsonc') {
    const re = new RegExp(JSON_TOKEN_RE.source, 'g');
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(code)) !== null) {
      if (m.index > last) tokens.push({ kind: 'plain', text: code.slice(last, m.index) });
      const kind: TokenKind = m[1]
        ? 'type'
        : m[2]
          ? 'string'
          : m[3]
            ? 'number'
            : m[4]
              ? 'keyword'
              : 'operator';
      tokens.push({ kind, text: m[0] });
      last = m.index + m[0].length;
    }
    if (last < code.length) tokens.push({ kind: 'plain', text: code.slice(last) });
    return tokens;
  }

  if (norm === 'bash' || norm === 'sh' || norm === 'shell' || norm === 'terminal' || norm === 'zsh' || norm === 'cmd' || norm === 'powershell') {
    const re = new RegExp(BASH_TOKEN_RE.source, 'g');
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(code)) !== null) {
      if (m.index > last) tokens.push({ kind: 'plain', text: code.slice(last, m.index) });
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
    if (last < code.length) tokens.push({ kind: 'plain', text: code.slice(last) });
    return tokens;
  }

  const baseRe =
    norm === 'js' || norm === 'javascript' || norm === 'ts' || norm === 'typescript' || norm === 'tsx' || norm === 'jsx'
      ? JS_TOKEN_RE
      : CODE_TOKEN_RE;
  const re = new RegExp(baseRe.source, 'g');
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
