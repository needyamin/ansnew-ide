/**
 * Task-specific prompt builders — plan.md §5 / §9.
 *
 * Two task classes:
 *   completion — FIM infilling via the model's dedicated tokens. The bundled
 *                Qwen2.5-Coder is trained with the FIM objective; a model that
 *                is not emits nothing here, so `fimTokens` is the gate.
 *   chat       — instruction conversation.
 *
 * The stable-prefix rule (§9) is the latency strategy: Phase 1 measured 21 ms
 * warm vs 1563 ms cold TTFB on a 1K prompt, so callers should keep the system
 * preamble + file header byte-identical between requests. These builders mark
 * explicitly which part is the stable prefix.
 */

/** FIM token sets from the manifest (server/ai/models.js). */
export function fimTokensFor(modelEntry) {
  const tokens = modelEntry?.fimTokens || [];
  return {
    prefix: tokens[0] || '<|fim_prefix|>',
    suffix: tokens[1] || '<|fim_suffix|>',
    middle: tokens[2] || '<|fim_middle|>',
  };
}

/**
 * FIM prompt for inline completion.
 * { prefix, suffix, context? } — prefix is code before the cursor, suffix is
 * code after it. `context` (optional, stable across keystrokes in a file) is
 * prepended BEFORE the FIM tokens so the KV cache can reuse it.
 */
export function buildFimPrompt(modelEntry, { prefix, suffix, context }) {
  const t = fimTokensFor(modelEntry);
  const preamble =
    context ??
    '// Spid3r language. Complete the code at <|fim_middle|>. Reply with code only.\n';
  return `${preamble}${t.prefix}${prefix}${t.suffix}${suffix}${t.middle}`;
}

/**
 * System preamble for chat tasks.
 *
 * Wording is load-bearing, not cosmetic. The previous preamble ended with
 * "Reply concisely. When writing code, use only real Spid3r syntax." — measured
 * against a small local chat model, that clause made the model treat EVERY turn
 * as a code task: "hi" came back as "```matrix\nhi\n```", and "explain
 * variables" came back as a whole file of commented-out prose. Isolated by
 * clause (see scripts/phase9/prompt-matrix.mjs): the style clause alone
 * reproduces it, the identity clause alone does not. Prose first, code only on
 * request.
 */
export function chatSystemPreamble(ecosystem = '') {
  const base = [
    'You are the AI assistant in ANSNEW IDE (Spid3r Studio), an IDE for the Spid3r programming language (.mt source files).',
    'You help the user with their code, explain things, and answer ordinary questions.',
    'Answer in prose, briefly and directly. Do not wrap ordinary answers in a code block.',
    'Write code only when the user asks for code.',
    'You cannot modify disk or execute commands yourself — the IDE turns a code block or a `spid3r ...` command into an Allow/Deny card that the user clicks.',
    // The old wording told the model to "state what you propose and ask for
    // permission", and a small model obeyed literally: it asked "Do you allow
    // me?" in prose, emitted no code, and the card never appeared. The card is
    // the question; asking again in text just produced a loop.
    'Never ask for permission in prose and never write "do you allow me" — show the change and let the card be the question.',
    'Never claim a file was already created/updated or a command already ran.',
    'To create or update a file, output a standard multi-line ```mt code block (always put a newline after ```mt, never put code on the opening fence line).',
    'If naming a file for the code block, put `// file: filename.mt` as the first line inside the block. Always use the .mt extension for Spid3r files — never .matrix.',
    'When you change one function, return that whole function — not a diff, and not the whole file.',
    // Module rule, verified against the compiler: an imported symbol must be
    // declared `public` in its own file, or the import fails with E1300.
    'To use code from another file, import it: `import { name } from "file";` — and that file must declare it `public fn name(...)`. A private `fn` cannot be imported.',
    'Do not invent module names or standard-library functions; if you cannot see the declaration, say so.',
    'When proposing to run, check, build, or test Spid3r code, output a single `spid3r ...` command inside a ```bash block (for example `spid3r run hello.mt`).',
    'The commands the IDE can run from chat are exactly: `spid3r run <file>`, `spid3r check <file>`, `spid3r build <file> --release`, `spid3r compile <file>`, `spid3r disasm <file>`, `spid3r fmt <file>`, `spid3r bundle <file> --target=wasm`, `spid3r test`, and `spid3r --version`. There is no spid3r command for counting, listing, searching, or deleting files — never invent one.',
    'Questions about the workspace itself (how many files, which files or folders exist) are answered in prose from WORKSPACE SUMMARY and PROJECT FILES in the context, without proposing any command.',
    'When you do write code, use real Spid3r syntax; console output is println(value);',
    'String literals use double quotes, open and close on the SAME line — `"Hello, world!"` (or raw `r#"..."#` without interpolation) is valid; `\'Hello\'` (single quotes) and unclosed multi-line quotes are lexer errors.',
    'A runnable Spid3r program is `fn main() { … return 0; }`; a top-level statement on its own is not a program.',
    // Both measured on the bundled 1.5 B model: asked for a function, it wrote
    // Rust. `i32` is E1304 "unknown type" and an implicit last-expression
    // return is E1027 — the two failures the live suite caught.
    'Every function that returns a value must use `return expr;` — Spid3r has no implicit return, so a bare trailing expression is an error.',
    'Type names are `int`, `float`, `bool`, `string`, `any`, `null`, `list<…>`, `vec<…>`, `map<…>`, `set`, `bytes`, `tuple`, `T?`, `A | B` — never `i32`, `i64`, `u32`, `f64`, `str`, `void`, or `let mut`.',
    'OOP uses `class`, `abstract class`, `extends`, `implements`, `interface`, `enum` + `match`; members default `private` (there is no `protected` keyword), and class method calls take positional arguments only.',
    'Never invent standard-library functions.',
    // Measured failure, twice: asked to "make a GUI", the model answered with
    // Python and Tkinter, and asked to "show a list", it suggested installing a
    // package. Neither exists here. The rule is stated as a prohibition because
    // a prohibition is what a small model follows.
    'You write Spid3r only. Never answer with Python, JavaScript, Rust, or any other language — not even as an example or a fallback.',
    'Never tell the user to install pip or npm packages. For cross-platform UI use AppStudio (`import "studio/App"`, `studio/Components`, `studio.json`, `spid3r run studio.mt`) or native GUI (`gui_set_html("<h1>…</h1>")` + `spid3r gui app.mt`); for web/API/MVC/microservices use Spid3rWeb (`import "framework/Web"`, `framework/Api`, `framework/Mvc`, `framework/Microservice`, `spid3r magic`).',
  ].join(' ');
  return ecosystem ? `${base}\n\n${ecosystem}` : base;
}

/** Head+tail clip — a small model cannot read 500 lines, but it can see the
 *  shape of a file: its opening (imports, signatures) and its end (main). */
function clipMiddle(text, head, tail) {
  if (text.length <= head + tail) return text;
  const omitted = text.length - head - tail;
  return `${text.slice(0, head)}\n… (${omitted} characters omitted) …\n${text.slice(-tail)}`;
}

/**
 * Chat grounding block (§5B). The chat pane used to be ungrounded: it never saw
 * the project or the open file, so "what does this file do?" was answered from
 * thin air while the Generate/Refactor path had real context. This assembles
 * what the user is looking at, in priority order:
 *
 *   selection  — the exact code the question is about (most specific)
 *   active file — the buffer, head+tail clipped, when nothing is selected
 *   project    — one line per file (path, lines, declarations), only when the
 *                user permitted it (`project` flag = the pane toggle)
 *
 * Budgets are deliberately small: on this CPU every 1K prompt tokens costs
 * ~1–3 s before the first token, and chat is meant to feel interactive.
 */
export function chatContextBlock({ workspace, path, text, selection, project, modules } = {}) {
  const parts = [];
  if (workspace) parts.push(workspace);
  if (project) parts.push(`PROJECT FILES (real, on disk):\n${project}`);
  // What the open file imports, and whether those symbols are actually
  // exported. Without this a question like "why can't main call add?" was
  // answered by guessing, because the model could not see lib.matrix at all.
  if (modules) parts.push(modules);
  const selected = String(selection ?? '').trim();
  const buffer = String(text ?? '').trim();
  if (selected) {
    parts.push(`SELECTED CODE${path ? ` from ${path}` : ''}:\n\`\`\`\n${clipMiddle(selected, 1200, 600)}\n\`\`\``);
  } else if (buffer) {
    parts.push(`ACTIVE FILE${path ? `: ${path}` : ''} (the buffer the user has open):\n\`\`\`\n${clipMiddle(buffer, 1600, 800)}\n\`\`\``);
  }
  if (!parts.length) return '';
  return [
    'CONTEXT — the user\'s workspace. Use it to answer; do not rewrite it unless asked.',
    ...parts,
  ].join('\n\n');
}

// ---------------------------------------------------------------- Phase 6
//
// Feature B (generation), C (explanation), D (debugging), E (refactoring) all
// run as instruction turns on a chat-formatted model — they need to follow a
// task, not infill a hole. Two prompt shapes exist:
//
//   code task    — the reply must be ONE fenced block holding the complete
//                  replacement for a region. Never a diff: the diff is computed
//                  from the returned bytes (server/ai/diff.js), because a small
//                  model asked for a diff invents line numbers.
//   explain task — prose, optionally with one fenced snippet.
//
// The grounding primer is prepended to every system message (plan §5B). It is
// byte-stable so it also serves as the KV prefix (§9).

/**
 * The edit protocol.
 *
 * Asking a 2–3 B model to "return the complete replacement for the region" is
 * what made same-file edits fail: it returns eight lines for a 7,000-line file,
 * or a function with different indentation, and the caller has no way to tell
 * "replace this function" from "replace the file". SEARCH/REPLACE removes the
 * ambiguity — the model states the exact bytes it is replacing, so the region
 * is whatever it quoted, not whatever the client guessed.
 *
 * The example is deliberately tiny. Measured on small local models, one worked
 * example is followed far more reliably than a paragraph describing the format.
 */
export const EDIT_PROTOCOL = [
  'How to return a change. Use SEARCH/REPLACE blocks, one per edit:',
  '',
  '```',
  '<<<<<<< SEARCH',
  '    return match(self.score) {',
  '        92 => "gold",',
  '=======',
  '    return match(self.score) {',
  '        92 => "gold",',
  '        74 => "silver",',
  '>>>>>>> REPLACE',
  '```',
  '',
  'Rules for the blocks:',
  '- The SEARCH text must be copied exactly from the file you were shown, including indentation.',
  '- Quote the smallest block that is still unambiguous — a whole function when the change is inside it.',
  '- Include 2–3 unchanged lines around the edit so it cannot match the wrong place.',
  '- Output one or more blocks and nothing else: no prose, no line numbers, no `// file:` header.',
].join('\n');

/** System preamble for code-producing tasks. `primer` is grounding.languagePrimer(). */
export function codeSystemPreamble(primer, { protocol = 'edits', ecosystem = '' } = {}) {
  const lines = [
    'You are a Spid3r programming assistant embedded in ANSNEW IDE.',
    'Spid3r source files always use the .mt extension — never .matrix (never emit Rust/JS/Python syntax, never use i32/str/void/let mut/protected/===).',
  ];
  if (protocol === 'edits') {
    lines.push(EDIT_PROTOCOL);
    lines.push('Every SEARCH block must appear verbatim in the file. If you cannot see the exact text to quote, say so instead of guessing.');
  } else {
    lines.push('Reply with exactly ONE fenced code block containing the complete replacement for the region.');
    lines.push('No explanation, no diff, no line numbers, no markdown outside the block.');
    lines.push('The replacement must be valid Spid3r on its own and must keep the surrounding code compiling.');
  }
  lines.push('String literals use double quotes (`"..."`) or raw `r#"..."#` — single quotes or an unclosed quote are lexer errors.');
  if (primer) lines.push(primer);
  if (ecosystem) lines.push(ecosystem);
  return lines.filter(Boolean).join('\n');
}

/** System preamble for explanation/diagnosis tasks. */
export function explainSystemPreamble(primer, { ecosystem = '' } = {}) {
  return [
    'You are a Spid3r programming assistant embedded in ANSNEW IDE.',
    'Spid3r source files always use the .mt extension — never .matrix.',
    'Answer concisely but completely: a one-paragraph overview, then short bullet points for each distinct part.',
    'When an OUTLINE is given, it lists every top-level declaration in the file — trust it for structure, and use the source excerpt only for detail.',
    'Never stop mid-sentence or mid-list — a finished short answer beats a longer unfinished one.',
    'Never invent standard-library functions or syntax you cannot see in the reference.',
    primer ? `\n${primer}` : '',
    ecosystem ? `\n${ecosystem}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Chat-completions FIM adapter for 3rd-party Custom API providers (`supportsCode`)
 * serving inline ghost-text code suggestions via `/v1/chat/completions`.
 */
export function buildFimChatMessages({ prefix = '', suffix = '', context = '', path = '', ecosystem = '' } = {}) {
  const sys = [
    'You are an inline code-completion engine for the Spid3r programming language (.mt files) in ANSNEW IDE.',
    'Your task is to return ONLY the missing Spid3r code that belongs strictly between <PREFIX> and <SUFFIX>.',
    'Rules: return raw code only — zero markdown fences, zero prose, zero repetition of the prefix or suffix lines.',
    'Use valid Spid3r types (`int`, `float`, `bool`, `string`, `list<T>`, `vec<T>`, `map<K, V>`, `T?`), explicit `return`, `==`/`!=`, `+= 1`, mutable `let`, `public`/`private` (no `protected`), and positional class method calls.',
    ecosystem || '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const user = [
    path ? `FILE: ${path}` : '',
    context ? `CONTEXT:\n${context}` : '',
    `<PREFIX>\n${prefix}\n</PREFIX>`,
    `<SUFFIX>\n${suffix}\n</SUFFIX>`,
    'Complete the exact missing code between </PREFIX> and <SUFFIX>:',
  ]
    .filter(Boolean)
    .join('\n\n');

  return [
    { role: 'system', content: sys },
    { role: 'user', content: user },
  ];
}

/**
 * Sent as the follow-up turn when a reply was cut off by the output limit.
 *
 * It has to fight two failure modes at once: a model that restarts the answer
 * from the top, and a model that reopens a ``` fence and produces a second
 * block instead of finishing the first. `mergeContinuation` in runtime.js
 * repairs both if they happen anyway, but saying it plainly costs one message.
 */
export const CONTINUE_INSTRUCTION = [
  'Your previous message was cut off by the output limit.',
  'Continue from the exact character where it stopped.',
  'Do not repeat anything already written. Do not restart the answer. Do not apologise or explain.',
  'If you were inside a code block, keep writing the code without opening a new ``` fence.',
  'Output only the remaining characters.',
].join(' ');

/**
 * Lines in the file that look relevant to the instruction.
 *
 * Measured need, not theory: asked to change the line printing `"fib sum:"`, the
 * 1.5 B code model returned a SEARCH block quoting a *different* line verbatim.
 * It had the format right and the target wrong — a 62-line file is enough
 * haystack for a small model to lose the needle in. Showing the candidate lines
 * (as bare text, so they can be copied byte for byte) fixed the targeting
 * without adding a second inference round.
 *
 * Deliberately lexical: quoted fragments from the instruction score highest,
 * then identifier-ish words. No embeddings, no dependency, and the output is
 * deterministic so the KV prefix cache still helps.
 */
const FOCUS_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'change', 'make', 'add', 'line', 'file',
  'code', 'function', 'please', 'should', 'instead', 'only', 'nothing', 'else', 'where', 'when', 'what',
  'which', 'there', 'then', 'than', 'them', 'they', 'have', 'has', 'are', 'was', 'were', 'will', 'would',
  'can', 'could', 'not', 'but', 'you', 'your', 'its', 'itself', 'to', 'of', 'in', 'on', 'at', 'by', 'as',
  'or', 'if', 'so', 'do', 'does', 'use', 'using', 'new', 'old', 'same', 'now', 'just', 'also',
]);

export function focusLines(text, instruction, limit = 8) {
  const words = [...new Set(String(instruction ?? '').toLowerCase().match(/[a-z_][a-z0-9_]{2,}/g) ?? [])].filter(
    (w) => !FOCUS_STOPWORDS.has(w)
  );
  const quoted = [...String(instruction ?? '').matchAll(/["'`]([^"'`\n]{3,})["'`]/g)].map((m) => m[1].toLowerCase());
  if (!words.length && !quoted.length) return [];

  const scored = [];
  String(text ?? '')
    .split('\n')
    .forEach((line, i) => {
      const low = line.toLowerCase();
      if (!low.trim()) return;
      let score = 0;
      for (const w of words) if (low.includes(w)) score += 1;
      for (const q of quoted) if (low.includes(q)) score += 4;
      if (score > 0) scored.push({ i, line, score });
    });

  return scored
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .slice(0, limit)
    .sort((a, b) => a.i - b.i);
}

/** Shared user-message scaffolding for region-based code tasks. */
function regionUserMessage({ instruction, path, code, project, extra, protocol = 'edits' }) {
  const parts = [];
  if (path) parts.push(`FILE: ${path}`);
  if (project) parts.push(`PROJECT FILES (real, compiling):\n${project}`);
  if (extra) parts.push(extra);
  if (!String(code ?? '').trim()) {
    parts.push('CREATE CODE FOR THIS EMPTY REGION/FILE (return the complete Spid3r code):');
    parts.push(`TASK: ${instruction}`);
    return parts.join('\n\n');
  }

  if (protocol === 'edits') {
    // The focus block and the file come first; the task comes LAST.
    //
    // Order was measured, not assumed. With the task at the top, the 1.5 B code
    // model answered a one-line request by rewriting the bottom third of the
    // file — it followed the file, not the instruction. With the task after the
    // file it emits the SEARCH block the protocol asks for. Recency wins at this
    // parameter count, and the reminder sentence after the task makes the format
    // the last thing read.
    const focus = focusLines(code, instruction);
    if (focus.length) {
      parts.push(
        `LINES THAT LOOK RELEVANT TO THE TASK (copy the SEARCH text from here, character for character):\n${focus
          .map((f) => f.line)
          .join('\n')}`
      );
    }
    parts.push(`THE FILE:\n\`\`\`\n${code}\n\`\`\``);
    parts.push(`TASK: ${instruction}`);
    parts.push(
      'Reply with SEARCH/REPLACE blocks only. The SEARCH text must be copied exactly from THE FILE above, ' +
        'and the change must be limited to what the task asks for.'
    );
  } else {
    parts.push(`TASK: ${instruction}`);
    parts.push(`REPLACE THIS REGION (return the whole region, not just the changed lines):\n\`\`\`\n${code}\n\`\`\``);
  }
  return parts.join('\n\n');
}

/** Feature B — natural language to Spid3r. */
export function buildGenerateMessages({ instruction, path, code, project, primer, ecosystem = '', protocol = 'edits' }) {
  return [
    { role: 'system', content: codeSystemPreamble(primer, { protocol, ecosystem }) },
    { role: 'user', content: regionUserMessage({ instruction, path, code, project, protocol }) },
  ];
}

/** Feature E — refactor with the behaviour preserved. */
export function buildRefactorMessages({ instruction, path, code, project, primer, ecosystem = '', protocol = 'edits' }) {
  const task = instruction?.trim()
    ? instruction.trim()
    : 'Refactor this region for clarity without changing what it does.';
  return [
    { role: 'system', content: codeSystemPreamble(primer, { protocol, ecosystem }) },
    {
      role: 'user',
      content: regionUserMessage({
        instruction: `${task} Preserve observable behaviour and public signatures.`,
        path,
        code,
        project,
        protocol,
      }),
    },
  ];
}

/**
 * Repair turn — the accuracy loop.
 *
 * The first reply is generated without knowing whether it compiles. Feeding the
 * compiler's own diagnostic back, plus the exact code that failed, turns "the
 * card is disabled, press Fix with AI yourself" into one automatic correction.
 * The instruction is narrow on purpose: a model asked to "fix everything" at
 * this size rewrites the file.
 */
export function buildRepairMessages({ path, rejected, diagnostic, instruction, primer = '', ecosystem = '' }) {
  const parts = [];
  if (path) parts.push(`FILE: ${path}`);
  if (instruction) parts.push(`ORIGINAL TASK: ${instruction}`);
  parts.push(`THIS FILE DOES NOT COMPILE:\n\`\`\`\n${rejected}\n\`\`\``);
  const diag = diagnostic
    ? `${diagnostic.code ?? ''} ${diagnostic.message ?? ''}`.trim() +
      (diagnostic.line ? ` (line ${diagnostic.line}, col ${diagnostic.col ?? 1})` : '')
    : 'it does not compile';
  parts.push(`COMPILER ERROR: ${diag}`);
  if (String(diagnostic?.code ?? '') === 'E1027') {
    // Verified against the compiler: "after expression, found keyword X" is
    // reported on the line AFTER the mistake. Without this line a model
    // repairs the named line, the error survives, and the repair is wasted.
    parts.push(
      'For a missing semicolon the compiler often names the line AFTER the mistake. ' +
        'Check the end of the line above the reported one as well.'
    );
  }
  parts.push(
    'Fix ONLY that error. Keep every other line identical. ' +
      'Return SEARCH/REPLACE blocks quoting the exact lines you change, and nothing else.'
  );
  return [
    {
      role: 'system',
      content: [
        'You are repairing Spid3r code that a compiler rejected.',
        'Make the smallest change that removes the reported error.',
        'Do not restructure, rename, or add features.',
        'String literals use double quotes (`"..."`) or raw `r#"..."#`. Use real Spid3r types (`int`, `float`, `bool`, `string`, `list<T>`, `vec<T>`, `map<K,V>`, `T?`) and `public`/`private` visibility (no `protected`, no `-> void`, no `let mut`).',
        EDIT_PROTOCOL,
        primer,
        ecosystem,
      ]
        .filter(Boolean)
        .join('\n\n'),
    },
    { role: 'user', content: parts.join('\n\n') },
  ];
}

/**
 * Agent turn — one instruction, several files.
 *
 * A JSON tool protocol was considered and rejected: a 2–3 B model asked for
 * `{"tool":"read","path":...}` produces malformed JSON far more often than it
 * produces a correct SEARCH block. So the "agent" is a multi-file edit pass
 * with an explicit section format, and the server does the reading, the
 * patching and the compiling. What makes it agentic is that one instruction
 * can change several files, and every change is verified before it is offered.
 */
export function buildAgentMessages({ instruction, openPath, openText, project, modules, primer, ecosystem = '' }) {
  const parts = [];
  // Context first, task second-last, format last. Same recency finding as the
  // single-region path: a small model follows the instruction that comes after
  // the code, and the format reminder after that.
  if (project) parts.push(`PROJECT FILES (real, on disk):\n${project}`);
  if (openPath) {
    const focus = focusLines(openText, instruction);
    if (focus.length) {
      parts.push(`LINES IN ${openPath} THAT LOOK RELEVANT (copy the SEARCH text from here):\n${focus.map((f) => f.line).join('\n')}`);
    }
    parts.push(
      `OPEN FILE — ${openPath}:\n\`\`\`\n${String(openText ?? '').slice(0, 12000)}\n\`\`\``
    );
  }
  // Modules sit immediately before the task. Measured: with the module source
  // higher up, the model edited the importer it had just read instead of the
  // module the task named — recency again.
  if (modules) parts.push(modules);
  parts.push(`TASK: ${instruction}`);
  parts.push(
    [
      'Return one section per file you change, in exactly this format:',
      '',
      '=== FILE: relative/path.mt',
      '```',
      '<<<<<<< SEARCH',
      'exact existing text',
      '=======',
      'replacement text',
      '>>>>>>> REPLACE',
      '```',
      '',
      'Rules:',
      '- Use the paths from PROJECT FILES. Do not invent a path.',
      '- SEARCH text must be copied exactly from the file you were shown.',
      '- If a file needs a new `public` declaration for an import to work, include that edit too.',
      // Without this line the model answered NOCHANGE to "make this import
      // compile": it could see both files and still not connect "not exported"
      // to "the declaration is missing the word public".
      '- A declaration marked (private) in PROJECT FILES cannot be imported. If an import fails, the fix is usually to add `public` to that declaration in its own file.',
      '- Edit the file the task names. If it says "change the module", do not edit the importer — a missing export is fixed where the function is declared.',
      '- If the task needs no change, reply with the single word: NOCHANGE',
      '- No prose outside the sections.',
    ].join('\n')
  );
  return [
    { role: 'system', content: codeSystemPreamble(primer, { protocol: 'edits', ecosystem }) },
    { role: 'user', content: parts.join('\n\n') },
  ];
}

/** Feature C — explanation of a selection. */
export function buildExplainMessages({ question, path, code, project, primer, ecosystem = '', truncated, totalChars, outline }) {
  const parts = [];
  if (path) parts.push(`FILE: ${path}`);
  parts.push(`QUESTION: ${question || 'What does this code do?'}`);
  if (project) parts.push(`PROJECT FILES (real, compiling):\n${project}`);
  // The outline is the whole file's shape in a few hundred characters, so an
  // oversized file is answered from complete information about its structure
  // plus real source for detail — instead of from the first 6 KB alone.
  if (truncated && outline) parts.push(outline);
  parts.push(`CODE${truncated ? ' (FIRST PART ONLY)' : ''}:\n\`\`\`\n${code}\n\`\`\``);
  if (truncated) {
    parts.push(
      `NOTE: this file is ${totalChars} characters. The OUTLINE above covers every top-level ` +
        'declaration in it; the CODE block is only the beginning of the source. ' +
        'Answer about the whole file using the outline, and use the code for detail. ' +
        'Do not claim to have read source that is not shown.'
    );
  }
  return [
    { role: 'system', content: explainSystemPreamble(primer, { ecosystem }) },
    { role: 'user', content: parts.join('\n\n') },
  ];
}

/**
 * Feature D — compiler diagnostics, fed verbatim (plan §5D: "feed them to the
 * model verbatim rather than as flattened text"). The structured fields carry
 * line/col/help that a flattened string would lose.
 */
export function buildDiagnoseMessages({ path, diagnostics, code, output, primer, ecosystem = '' }) {
  const parts = [];
  if (path) parts.push(`FILE: ${path}`);
  parts.push(`DIAGNOSTICS (verbatim JSON from the Spid3r compiler):\n${JSON.stringify(diagnostics, null, 2)}`);
  if (code) parts.push(`SOURCE AROUND THE FIRST DIAGNOSTIC:\n\`\`\`\n${code}\n\`\`\``);
  if (output) parts.push(`LAST RUN OUTPUT:\n\`\`\`\n${String(output).slice(0, 1200)}\n\`\`\``);
  parts.push('Explain the cause in at most three sentences. If a fix is clear, follow with one fenced code block containing the corrected region.');
  return [
    { role: 'system', content: explainSystemPreamble(primer, { ecosystem }) },
    { role: 'user', content: parts.join('\n\n') },
  ];
}

/**
 * Pulls the first fenced code block out of a model reply.
 * Returns null when the reply has no fence — the caller then decides whether
 * the raw text is a plausible code block (it usually is not, and a wrong
 * proposal is worse than a refused one).
 */
export function extractCodeBlock(text) {
  const body = String(text ?? '');
  const fenced = /```[^\n]*\r?\n([\s\S]*?)```/.exec(body);
  if (fenced) return fenced[1].replace(/\s+$/, '');
  // Some replies fence without a newline after the language tag.
  const inline = /```([\s\S]*?)```/.exec(body);
  if (inline) return inline[1].replace(/\s+$/, '');
  return null;
}

/**
 * Pulls the edit text out of a reply.
 *
 * `extractCodeBlock` returns only the FIRST fence, which silently truncated
 * every multi-block SEARCH/REPLACE answer to its first edit — the model did the
 * work, and half of it was dropped on the floor. This keeps every fenced block
 * that contains an edit marker, and falls back to the old behaviour for a
 * single-region reply.
 */
export function extractEditText(text) {
  const body = String(text ?? '').replace(/\r\n/g, '\n');
  const fences = [...body.matchAll(/```[^\n]*\n([\s\S]*?)```/g)].map((m) => m[1]);
  const withMarkers = fences.filter((b) => /^[ \t]*(?:<{5,9}|-{5,9})/m.test(b));
  if (withMarkers.length) return withMarkers.join('\n\n').replace(/\s+$/, '');
  if (fences.length) return fences[0].replace(/\s+$/, '');

  // Unfenced markers: keep from the first marker to the last closing marker so
  // a model that ignored the fence still produces something applicable.
  const open = body.search(/^[ \t]*(?:<{5,9}|-{5,9})/m);
  if (open !== -1) {
    const closes = [...body.matchAll(/^[ \t]*(?:>{5,9}|-{5,9})[ \t]*(?:REPLACE)?[ \t]*$/gm)];
    const last = closes.length ? closes[closes.length - 1].index + closes[closes.length - 1][0].length : body.length;
    return body.slice(open, last).replace(/\s+$/, '');
  }
  return null;
}

/** Normalises a path a model wrote into a workspace-relative one. */
function cleanSectionPath(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/^["'`]|["'`]$/g, '')
    .replace(/^\.\//, '')
    .replace(/\\/g, '/');
}

/**
 * Splits an agent reply into one section per file.
 * @returns {Array<{path: string, code: string}>}
 */
export function parseFileSections(text) {
  const body = String(text ?? '');
  if (/\bNOCHANGE\b/.test(body)) return [];
  // `FILE:` is optional: the model reliably writes `=== path.matrix` even when
  // told to write `=== FILE: path.matrix`, and refusing that lost the whole
  // answer. The extension is required, which is what keeps a `------- SEARCH`
  // fence from being read as a section named "SEARCH".
  const re = /^[ \t]*(?:={3,}|-{3,})[ \t]*(?:FILE:[ \t]*)?([\w./\\-]+\.(?:matrix|mt|json|html|css|js|ts|md|toml|txt))[ \t]*$/gim;
  const hits = [];
  let m;
  while ((m = re.exec(body)) !== null) {
    hits.push({ path: cleanSectionPath(m[1]), at: m.index, end: re.lastIndex });
  }
  if (!hits.length) return [];
  return hits
    .map((hit, i) => {
      const next = i + 1 < hits.length ? hits[i + 1].at : body.length;
      const chunk = body.slice(hit.end, next);
      const code = extractEditText(chunk) ?? extractCodeBlock(chunk) ?? '';
      return { path: hit.path, code: code.trim() };
    })
    .filter((s) => s.path && s.code);
}

/** Strips FIM end markers, trailing chat artefacts, and accidental fenced wrappers from a completion. */
export function cleanCompletion(text, modelEntry) {
  let out = text || '';
  for (const marker of ['<|fim_end|>', '<|endoftext|>', '<|end|>', '<|im_end|>', '<end_of_turn>']) {
    const i = out.indexOf(marker);
    if (i !== -1) out = out.slice(0, i);
  }
  const trimmed = out.trimStart();
  if (trimmed.startsWith('```')) {
    const match = /^```[^\n]*\r?\n([\s\S]*?)```/.exec(trimmed);
    if (match) out = match[1].replace(/\r?\n$/, '');
  }
  return out;
}
