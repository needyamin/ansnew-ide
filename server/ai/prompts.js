/**
 * Task-specific prompt builders — plan.md §5 / §9.
 *
 * Two task classes:
 *   completion — FIM infilling via the model's dedicated tokens. Only models
 *                trained with the FIM objective (Qwen2.5-Coder, CodeGemma) are
 *                used here; the Gemma family is not FIM-trained and emitted
 *                nothing in Phase 1 [measured].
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
 * against Gemma 3n E2B, that clause made the model treat EVERY turn as a code
 * task: "hi" came back as "```matrix\nhi\n```", and "explain variables" came
 * back as a whole file of commented-out prose. Isolated by clause (see
 * scripts/phase9/prompt-matrix.mjs): the style clause alone reproduces it, the
 * identity clause alone does not. Prose first, code only on request.
 */
export function chatSystemPreamble() {
  return [
    'You are the AI assistant in Spid3r Studio, an IDE for the Spid3r programming language (.matrix files).',
    'You help the user with their code, explain things, and answer ordinary questions.',
    'Answer in prose, briefly and directly. Do not wrap ordinary answers in a code block.',
    'Write code only when the user asks for code.',
    'You cannot directly modify disk or execute commands without permission — the IDE asks the user to Allow or Deny every proposed change or command.',
    'Never claim a file was already created/updated or a command already ran; briefly state what you propose to do and ask for permission.',
    'When showing Spid3r code to create or update a file, output a standard multi-line ```matrix code block (always put a newline after ```matrix, never put code on the opening fence line).',
    'If naming a file for the code block, put `// file: filename.matrix` as the first line inside the block.',
    'When proposing to run, check, build, or test Spid3r code, output a single `spid3r ...` command inside a ```bash block (for example `spid3r run hello.matrix`).',
    'When you do write code, use real Spid3r syntax; console output is println(value);',
    'String literals use double quotes, open and close on the SAME line — `"Hello, world!"` is valid; `\'Hello\'` (single quotes) and a quote left open across lines are lexer errors.',
    'A runnable Spid3r program is `fn main() { … return 0; }`; a top-level statement on its own is not a program.',
    'Never invent standard-library functions.',
  ].join(' ');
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
export function chatContextBlock({ path, text, selection, project } = {}) {
  const parts = [];
  if (project) parts.push(`PROJECT FILES (real, on disk):\n${project}`);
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

/** System preamble for code-producing tasks. `primer` is grounding.languagePrimer(). */
export function codeSystemPreamble(primer) {
  return [
    'You are a Spid3r programming assistant embedded in an IDE.',
    'Spid3r source files use the .matrix extension.',
    'Reply with exactly ONE fenced code block containing the complete replacement for the region.',
    'No explanation, no diff, no line numbers, no markdown outside the block.',
    'The replacement must be valid Spid3r on its own and must keep the surrounding code compiling.',
    'String literals use double quotes, open and close on the SAME line — single quotes or a quote left open across lines are lexer errors.',
    primer ? `\n${primer}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/** System preamble for explanation/diagnosis tasks. */
export function explainSystemPreamble(primer) {
  return [
    'You are a Spid3r programming assistant embedded in an IDE.',
    'Spid3r source files use the .matrix extension.',
    'Answer concisely — a short paragraph, then at most one fenced code block.',
    'Never invent standard-library functions or syntax you cannot see in the reference.',
    primer ? `\n${primer}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/** Shared user-message scaffolding for region-based code tasks. */
function regionUserMessage({ instruction, path, code, project, extra }) {
  const parts = [];
  if (path) parts.push(`FILE: ${path}`);
  parts.push(`TASK: ${instruction}`);
  if (project) parts.push(`PROJECT FILES (real, compiling):\n${project}`);
  if (extra) parts.push(extra);
  if (!String(code ?? '').trim()) {
    parts.push('CREATE CODE FOR THIS EMPTY REGION/FILE (return the complete Spid3r code):');
  } else {
    parts.push(`REPLACE THIS REGION (return the whole region, not just the changed lines):\n\`\`\`\n${code}\n\`\`\``);
  }
  return parts.join('\n\n');
}

/** Feature B — natural language to Spid3r. */
export function buildGenerateMessages({ instruction, path, code, project, primer }) {
  return [
    { role: 'system', content: codeSystemPreamble(primer) },
    { role: 'user', content: regionUserMessage({ instruction, path, code, project }) },
  ];
}

/** Feature E — refactor with the behaviour preserved. */
export function buildRefactorMessages({ instruction, path, code, project, primer }) {
  const task = instruction?.trim()
    ? instruction.trim()
    : 'Refactor this region for clarity without changing what it does.';
  return [
    { role: 'system', content: codeSystemPreamble(primer) },
    {
      role: 'user',
      content: regionUserMessage({
        instruction: `${task} Preserve observable behaviour and public signatures.`,
        path,
        code,
        project,
      }),
    },
  ];
}

/** Feature C — explanation of a selection. */
export function buildExplainMessages({ question, path, code, project, primer }) {
  const parts = [];
  if (path) parts.push(`FILE: ${path}`);
  parts.push(`QUESTION: ${question || 'What does this code do?'}`);
  if (project) parts.push(`PROJECT FILES (real, compiling):\n${project}`);
  parts.push(`CODE:\n\`\`\`\n${code}\n\`\`\``);
  return [
    { role: 'system', content: explainSystemPreamble(primer) },
    { role: 'user', content: parts.join('\n\n') },
  ];
}

/**
 * Feature D — compiler diagnostics, fed verbatim (plan §5D: "feed them to the
 * model verbatim rather than as flattened text"). The structured fields carry
 * line/col/help that a flattened string would lose.
 */
export function buildDiagnoseMessages({ path, diagnostics, code, output, primer }) {
  const parts = [];
  if (path) parts.push(`FILE: ${path}`);
  parts.push(`DIAGNOSTICS (verbatim JSON from the Spid3r compiler):\n${JSON.stringify(diagnostics, null, 2)}`);
  if (code) parts.push(`SOURCE AROUND THE FIRST DIAGNOSTIC:\n\`\`\`\n${code}\n\`\`\``);
  if (output) parts.push(`LAST RUN OUTPUT:\n\`\`\`\n${String(output).slice(0, 1200)}\n\`\`\``);
  parts.push('Explain the cause in at most three sentences. If a fix is clear, follow with one fenced code block containing the corrected region.');
  return [
    { role: 'system', content: explainSystemPreamble(primer) },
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

/** Strips FIM end markers and trailing chat template artefacts from a completion. */
export function cleanCompletion(text, modelEntry) {
  let out = text || '';
  for (const marker of ['<|fim_end|>', '<|endoftext|>', '<|end|>', '<|im_end|>', '<end_of_turn>']) {
    const i = out.indexOf(marker);
    if (i !== -1) out = out.slice(0, i);
  }
  return out;
}
