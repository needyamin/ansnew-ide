/**
 * Small, dependency-free Markdown → HTML renderer for the in-tab `.md` viewer.
 *
 * Security posture: raw HTML in the document is escaped, never executed, and
 * every URL passes a scheme allow-list (`javascript:`/`data:text/html` are
 * dropped). That keeps a workspace README from scripting the IDE when rendered
 * with `dangerouslySetInnerHTML`.
 *
 * Supports the CommonMark/GFM subset that READMEs actually use: ATX & setext
 * headings, fenced code, blockquotes, ordered/unordered/task lists, tables,
 * rules, links, images, emphasis, strikethrough and inline code.
 */

export interface MarkdownRenderOptions {
  /**
   * Maps an image `src` from the document to a URL the browser can load
   * (workspace-relative images go through `/api/fs/media`). Return null to
   * render the alt text only.
   */
  resolveImage?: (src: string) => string | null;
}

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(value: string): string {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]);
}

function sanitizeHref(raw: string): string | null {
  const url = String(raw || '').trim();
  if (!url) return null;
  if (/^(javascript|vbscript|file):/i.test(url)) return null;
  if (/^data:/i.test(url)) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return /^(https?:|mailto:)/i.test(url) ? url : null;
  return url; // relative path or #anchor
}

function sanitizeImageSrc(raw: string): string | null {
  const url = String(raw || '').trim();
  if (!url) return null;
  if (/^(javascript|vbscript|file):/i.test(url)) return null;
  if (/^data:image\/(png|jpe?g|gif|webp|bmp|avif);base64,/i.test(url)) return url;
  if (/^data:/i.test(url)) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return /^https?:/i.test(url) ? url : null;
  return url;
}

function stripInlineSyntax(text: string): string {
  return String(text || '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/[*_~]/g, '')
    .trim();
}

function slugify(text: string, counts: Map<string, number>): string {
  const base =
    stripInlineSyntax(text)
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s-]/gu, '')
      .trim()
      .replace(/\s+/g, '-') || 'section';
  const seen = counts.get(base) ?? 0;
  counts.set(base, seen + 1);
  return seen === 0 ? base : `${base}-${seen}`;
}

function renderInline(raw: string, opts: MarkdownRenderOptions, depth = 0): string {
  if (!raw) return '';
  const tokens: string[] = [];
  const prefix = `\u0000${depth}_`;
  const stash = (html: string) => `${prefix}${tokens.push(html) - 1}\u0000`;

  // 1. Code spans are literal and must be captured before anything else.
  let text = raw.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (_m, _ticks, code) =>
    stash(`<code>${escapeHtml(String(code).trim())}</code>`)
  );

  // 2. Images.
  text = text.replace(/!\[([^\]]*)\]\(\s*([^\s)]+)(?:\s+["']([^"']*)["'])?\s*\)/g, (_m, alt, src, title) => {
    const safe = sanitizeImageSrc(String(src));
    const resolved = safe ? (opts.resolveImage ? opts.resolveImage(safe) : safe) : null;
    if (!resolved) return stash(escapeHtml(String(alt || '')));
    const titleAttr = title ? ` title="${escapeHtml(String(title))}"` : '';
    return stash(
      `<img src="${escapeHtml(resolved)}" alt="${escapeHtml(String(alt || ''))}"${titleAttr} loading="lazy" />`
    );
  });

  // 3. Links (labels may carry emphasis, code spans or images).
  if (depth < 4) {
    text = text.replace(/\[([^\]]+)\]\(\s*([^\s)]+)(?:\s+["']([^"']*)["'])?\s*\)/g, (_m, label, href, title) => {
      const safe = sanitizeHref(String(href));
      if (!safe) return stash(renderInline(String(label), opts, depth + 1));
      const external = /^https?:/i.test(safe);
      const titleAttr = title ? ` title="${escapeHtml(String(title))}"` : '';
      const extra = external ? ' target="_blank" rel="noopener noreferrer"' : '';
      return stash(`<a href="${escapeHtml(safe)}"${titleAttr}${extra}>${renderInline(String(label), opts, depth + 1)}</a>`);
    });
  }

  // 4. Autolinks: <https://example.com> / <mailto:...>.
  text = text.replace(/<((?:https?:\/\/|mailto:)[^\s<>]+)>/g, (_m, url) =>
    stash(`<a href="${escapeHtml(String(url))}" target="_blank" rel="noopener noreferrer">${escapeHtml(String(url))}</a>`)
  );

  // 5. Escape every remaining raw HTML character.
  text = escapeHtml(text);

  // 6. Emphasis.
  text = text.replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>');
  text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/__([^_]+)__/g, '<strong>$1</strong>');
  text = text.replace(/(^|[^*])\*([^*\s][^*]*?)\*(?!\*)/g, '$1<em>$2</em>');
  text = text.replace(/(^|[^_\w])_([^_\s][^_]*?)_(?![\w_])/g, '$1<em>$2</em>');
  text = text.replace(/~~([^~]+)~~/g, '<del>$1</del>');

  // 7. Hard line breaks: two trailing spaces or a trailing backslash.
  text = text.replace(/(?: {2,}|\\)\n/g, '<br />\n');

  // 8. Restore this level's placeholders.
  const restore = new RegExp(`\\u0000${depth}_(\\d+)\\u0000`, 'g');
  return text.replace(restore, (_m, idx) => tokens[Number(idx)] ?? '');
}

function isBlank(line: string): boolean {
  return !line || !line.trim();
}

function splitTableRow(line: string): string[] {
  let row = line.trim();
  if (row.startsWith('|')) row = row.slice(1);
  if (row.endsWith('|') && !row.endsWith('\\|')) row = row.slice(0, -1);
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < row.length; i += 1) {
    const ch = row[i];
    if (ch === '\\' && row[i + 1] === '|') {
      current += '|';
      i += 1;
      continue;
    }
    if (ch === '|') {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

const TABLE_DELIMITER_RE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;

function parseAlignment(cell: string): 'left' | 'center' | 'right' | null {
  const left = cell.startsWith(':');
  const right = cell.endsWith(':');
  if (left && right) return 'center';
  if (right) return 'right';
  if (left) return 'left';
  return null;
}

function renderTable(lines: string[], start: number, opts: MarkdownRenderOptions): { html: string; next: number } {
  const header = splitTableRow(lines[start]);
  const alignments = splitTableRow(lines[start + 1]).map(parseAlignment);
  let i = start + 2;
  const rows: string[][] = [];
  while (i < lines.length && !isBlank(lines[i]) && lines[i].includes('|')) {
    if (/^\s{0,3}(#{1,6}\s|>|```|~~~)/.test(lines[i])) break;
    rows.push(splitTableRow(lines[i]));
    i += 1;
  }
  const cell = (tag: 'th' | 'td', content: string, idx: number) => {
    const align = alignments[idx];
    const style = align ? ` style="text-align:${align}"` : '';
    return `<${tag}${style}>${renderInline(content, opts)}</${tag}>`;
  };
  const headHtml = `<thead><tr>${header.map((c, idx) => cell('th', c, idx)).join('')}</tr></thead>`;
  const bodyHtml = rows.length
    ? `<tbody>${rows
        .map((r) => {
          const padded = [...r];
          while (padded.length < header.length) padded.push('');
          return `<tr>${padded.slice(0, header.length).map((c, idx) => cell('td', c, idx)).join('')}</tr>`;
        })
        .join('')}</tbody>`
    : '';
  return { html: `<table>${headHtml}${bodyHtml}</table>`, next: i };
}

interface ListItem {
  text: string;
  nested: string[];
}

const LIST_ITEM_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;

function renderList(
  lines: string[],
  start: number,
  opts: MarkdownRenderOptions,
  slugCounts: Map<string, number>
): { html: string; next: number } {
  const first = LIST_ITEM_RE.exec(lines[start]);
  const baseIndent = first ? first[1].length : 0;
  const ordered = first ? /^\d/.test(first[2]) : false;
  const items: ListItem[] = [];
  let i = start;

  while (i < lines.length) {
    const match = LIST_ITEM_RE.exec(lines[i]);
    if (!match) break;
    const indent = match[1].length;
    if (indent !== baseIndent) break;
    if (/^\d/.test(match[2]) !== ordered) break;

    const body: string[] = [match[3]];
    const nested: string[] = [];
    i += 1;
    while (i < lines.length) {
      const line = lines[i];
      if (isBlank(line)) {
        const next = lines[i + 1];
        // A blank line only continues the list when the next line is indented.
        if (next !== undefined && /^\s{2,}/.test(next)) {
          i += 1;
          continue;
        }
        break;
      }
      const lineIndent = (line.match(/^\s*/) || [''])[0].length;
      if (lineIndent > baseIndent) {
        // Strip the item's content indentation so nested blocks parse at col 0.
        const strip = Math.min(lineIndent, baseIndent + 2);
        nested.push(line.slice(strip));
        i += 1;
        continue;
      }
      if (LIST_ITEM_RE.test(line)) break;
      if (/^\s{0,3}(#{1,6}\s|>|```|~~~|[-*_]{3,}\s*$)/.test(line)) break;
      // Lazy continuation of the item's own text.
      body.push(line.trim());
      i += 1;
    }
    items.push({ text: body.join('\n'), nested });
  }

  const html = items
    .map((item) => {
      let text = item.text;
      let checkbox = '';
      const task = /^\[([ xX])\]\s+(.*)$/s.exec(text);
      if (task) {
        const checked = task[1].toLowerCase() === 'x';
        checkbox = `<input type="checkbox" disabled${checked ? ' checked' : ''} /> `;
        text = task[2];
      }
      const nestedHtml = item.nested.length ? renderBlocks(item.nested, opts, slugCounts, 1) : '';
      return `<li${task ? ' class="md-task"' : ''}>${checkbox}${renderInline(text, opts)}${nestedHtml}</li>`;
    })
    .join('');

  return { html: ordered ? `<ol>${html}</ol>` : `<ul>${html}</ul>`, next: i };
}

const FENCE_RE = /^\s{0,3}(`{3,}|~{3,})\s*([A-Za-z0-9_+-]*)\s*$/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const HR_RE = /^\s{0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;
const QUOTE_RE = /^\s{0,3}>\s?/;

function startsBlock(line: string, nextLine?: string): boolean {
  if (FENCE_RE.test(line)) return true;
  if (HEADING_RE.test(line)) return true;
  if (HR_RE.test(line)) return true;
  if (QUOTE_RE.test(line)) return true;
  if (LIST_ITEM_RE.test(line)) return true;
  if (line.includes('|') && nextLine !== undefined && TABLE_DELIMITER_RE.test(nextLine) && line.includes('-')) {
    return true;
  }
  if (line.includes('|') && nextLine !== undefined && TABLE_DELIMITER_RE.test(nextLine)) return true;
  return false;
}

function renderBlocks(
  lines: string[],
  opts: MarkdownRenderOptions,
  slugCounts: Map<string, number>,
  depth: number
): string {
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) {
      i += 1;
      continue;
    }

    // Fenced code block.
    const fence = FENCE_RE.exec(line);
    if (fence) {
      const marker = fence[1][0];
      const fenceLen = fence[1].length;
      const lang = fence[2] || '';
      const closing = new RegExp(`^\\s{0,3}${marker === '`' ? '`' : '~'}{${fenceLen},}\\s*$`);
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !closing.test(lines[i])) {
        body.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1; // consume closing fence
      const code = escapeHtml(body.join('\n'));
      out.push(
        `<pre class="md-code"${lang ? ` data-lang="${escapeHtml(lang)}"` : ''}><code${
          lang ? ` class="language-${escapeHtml(lang)}"` : ''
        }>${code}</code></pre>`
      );
      continue;
    }

    // ATX heading.
    const heading = HEADING_RE.exec(line);
    if (heading) {
      const level = heading[1].length;
      const text = heading[2];
      const id = slugify(text, slugCounts);
      out.push(`<h${level} id="${escapeHtml(id)}">${renderInline(text, opts)}</h${level}>`);
      i += 1;
      continue;
    }

    // Horizontal rule.
    if (HR_RE.test(line)) {
      out.push('<hr />');
      i += 1;
      continue;
    }

    // Blockquote (recursive).
    if (QUOTE_RE.test(line)) {
      const quoted: string[] = [];
      while (i < lines.length && (QUOTE_RE.test(lines[i]) || (!isBlank(lines[i]) && quoted.length > 0 && !startsBlock(lines[i], lines[i + 1])))) {
        quoted.push(lines[i].replace(QUOTE_RE, ''));
        i += 1;
      }
      out.push(`<blockquote>${renderBlocks(quoted, opts, slugCounts, depth + 1)}</blockquote>`);
      continue;
    }

    // Table.
    if (line.includes('|') && i + 1 < lines.length && TABLE_DELIMITER_RE.test(lines[i + 1])) {
      const table = renderTable(lines, i, opts);
      out.push(table.html);
      i = table.next;
      continue;
    }

    // Lists.
    if (LIST_ITEM_RE.test(line)) {
      const list = renderList(lines, i, opts, slugCounts);
      out.push(list.html);
      i = list.next;
      continue;
    }

    // Setext heading: a paragraph line underlined by === or ---.
    if (i + 1 < lines.length && /^\s{0,3}(=+|-+)\s*$/.test(lines[i + 1]) && !isBlank(line)) {
      const level = lines[i + 1].trim().startsWith('=') ? 1 : 2;
      const id = slugify(line, slugCounts);
      out.push(`<h${level} id="${escapeHtml(id)}">${renderInline(line.trim(), opts)}</h${level}>`);
      i += 2;
      continue;
    }

    // Paragraph.
    const para: string[] = [line];
    i += 1;
    while (i < lines.length && !isBlank(lines[i]) && !startsBlock(lines[i], lines[i + 1])) {
      // A setext underline ends the paragraph and is handled on the next pass.
      if (/^\s{0,3}(=+|-+)\s*$/.test(lines[i])) break;
      para.push(lines[i]);
      i += 1;
    }
    out.push(`<p>${renderInline(para.join('\n'), opts)}</p>`);
  }

  return out.join('\n');
}

export function renderMarkdown(source: string, opts: MarkdownRenderOptions = {}): string {
  const lines = String(source ?? '').replace(/\r\n?/g, '\n').split('\n');
  return renderBlocks(lines, opts, new Map(), 0);
}
