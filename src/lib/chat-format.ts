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

/** Splits a flat lexical token array by newline boundaries into 1 row per source line. */
export function splitTokensByLine(tokens: CodeToken[]): CodeToken[][] {
  const rows: CodeToken[][] = [[]];
  for (const tok of tokens) {
    if (!tok.text.includes('\n')) {
      rows[rows.length - 1].push(tok);
      continue;
    }
    const parts = tok.text.split('\n');
    for (let i = 0; i < parts.length; i += 1) {
      if (parts[i].length > 0) {
        rows[rows.length - 1].push({ kind: tok.kind, text: parts[i] });
      }
      if (i < parts.length - 1) {
        rows.push([]);
      }
    }
  }
  return rows;
}

export interface CodeBlockSpan {
  codeIndex: number;
  start: number;
  end: number;
  codeStart: number;
  codeEnd: number;
  fenceHeader: string;
  lang: string;
  code: string;
  action?: ChatCodeAction;
  path?: string;
}

/**
 * Locates exact character offsets for every completed fenced code block in a
 * markdown string so individual code blocks can be updated or reordered in place.
 */
export function parseCodeBlockSpans(content: string): CodeBlockSpan[] {
  const normalized = String(content ?? '').replace(/\r\n/g, '\n');
  const spans: CodeBlockSpan[] = [];
  let cursor = 0;
  let codeIndex = 0;

  while (cursor < normalized.length) {
    const openIdx = normalized.indexOf('```', cursor);
    if (openIdx === -1) break;
    const afterOpen = normalized.slice(openIdx + 3);
    const headerMatch = /^([^\n]*)\n/.exec(afterOpen);
    if (headerMatch) {
      const fenceHeader = headerMatch[1];
      const { lang, action, path } = parseFenceInfo(fenceHeader);
      const codeStart = openIdx + 3 + headerMatch[0].length;
      const closeIdx = normalized.indexOf('```', codeStart);
      if (closeIdx === -1) break;
      const rawBody = normalized.slice(codeStart, closeIdx);
      const code = rawBody.replace(/\n[ \t]*$/, '');
      spans.push({
        codeIndex: codeIndex++,
        start: openIdx,
        end: closeIdx + 3,
        codeStart,
        codeEnd: closeIdx,
        fenceHeader,
        lang,
        code,
        action,
        path,
      });
      cursor = closeIdx + 3;
      if (normalized[cursor] === '\n') cursor += 1;
      continue;
    }

    const sameLineClose = afterOpen.indexOf('```');
    if (sameLineClose !== -1 && !afterOpen.slice(0, sameLineClose).includes('\n')) {
      const inlineRaw = afterOpen.slice(0, sameLineClose).trim();
      spans.push({
        codeIndex: codeIndex++,
        start: openIdx,
        end: openIdx + 3 + sameLineClose + 3,
        codeStart: openIdx + 3,
        codeEnd: openIdx + 3 + sameLineClose,
        fenceHeader: '',
        lang: '',
        code: inlineRaw,
      });
      cursor = openIdx + 3 + sameLineClose + 3;
      continue;
    }
    break;
  }
  return spans;
}

/** Replaces the body of a single fenced code block in place without altering surrounding prose. */
export function replaceCodeBlockInMarkdown(content: string, codeIndex: number, nextCode: string): string {
  const eol = String(content ?? '').includes('\r\n') ? '\r\n' : '\n';
  const normalized = String(content ?? '').replace(/\r\n/g, '\n');
  const spans = parseCodeBlockSpans(normalized);
  const target = spans.find((s) => s.codeIndex === codeIndex);
  if (!target) return content;

  const cleanCode = String(nextCode ?? '').replace(/\r\n/g, '\n').replace(/\n+$/, '');
  const replacement = `\`\`\`${target.fenceHeader}\n${cleanCode}\n\`\`\``;
  const updated = normalized.slice(0, target.start) + replacement + normalized.slice(target.end);
  return eol === '\r\n' ? updated.replace(/\n/g, '\r\n') : updated;
}

/**
 * Repositions one fenced code block (`fromCodeIndex` -> `toCodeIndex`) inside a
 * single message by swapping its rendered fence block across the existing code-block
 * slots while keeping intervening prose slots fixed.
 */
export function reorderCodeBlocksInMarkdown(
  content: string,
  fromCodeIndex: number,
  toCodeIndex: number
): string {
  if (fromCodeIndex === toCodeIndex) return content;
  const eol = String(content ?? '').includes('\r\n') ? '\r\n' : '\n';
  const normalized = String(content ?? '').replace(/\r\n/g, '\n');
  const spans = parseCodeBlockSpans(normalized);
  if (
    fromCodeIndex < 0 ||
    toCodeIndex < 0 ||
    fromCodeIndex >= spans.length ||
    toCodeIndex >= spans.length
  ) {
    return content;
  }

  const rawBlocks = spans.map((s) => normalized.slice(s.start, s.end));
  const [moved] = rawBlocks.splice(fromCodeIndex, 1);
  rawBlocks.splice(toCodeIndex, 0, moved);

  let out = '';
  let prevEnd = 0;
  for (let i = 0; i < spans.length; i += 1) {
    out += normalized.slice(prevEnd, spans[i].start);
    out += rawBlocks[i];
    prevEnd = spans[i].end;
  }
  out += normalized.slice(prevEnd);
  return eol === '\r\n' ? out.replace(/\n/g, '\r\n') : out;
}

/** Moves a fenced code block from one chat message into another message in place. */
export function moveCodeBlockBetweenMessages(
  fromContent: string,
  fromCodeIndex: number,
  toContent: string,
  toCodeIndex?: number
): { nextFrom: string; nextTo: string } {
  const fromNorm = String(fromContent ?? '').replace(/\r\n/g, '\n');
  const toNorm = String(toContent ?? '').replace(/\r\n/g, '\n');
  const fromSpans = parseCodeBlockSpans(fromNorm);
  const movedSpan = fromSpans.find((s) => s.codeIndex === fromCodeIndex);
  if (!movedSpan) return { nextFrom: fromContent, nextTo: toContent };

  const blockMarkdown = fromNorm.slice(movedSpan.start, movedSpan.end);
  const nextFromRaw = (fromNorm.slice(0, movedSpan.start) + fromNorm.slice(movedSpan.end))
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const toSpans = parseCodeBlockSpans(toNorm);
  let nextToRaw: string;
  if (typeof toCodeIndex === 'number' && toCodeIndex >= 0 && toCodeIndex < toSpans.length) {
    const anchor = toSpans[toCodeIndex].start;
    const before = toNorm.slice(0, anchor);
    const after = toNorm.slice(anchor);
    nextToRaw = `${before}${before && !before.endsWith('\n') ? '\n' : ''}${blockMarkdown}\n\n${after}`.trim();
  } else {
    nextToRaw = toNorm.trim() ? `${toNorm.trim()}\n\n${blockMarkdown}` : blockMarkdown;
  }

  return {
    nextFrom: nextFromRaw || '(code block moved)',
    nextTo: nextToRaw,
  };
}
