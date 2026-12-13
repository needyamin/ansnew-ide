/**
 * Persistent Repo Symbol & Dependency Graph + 2-Hop Surgical Slicer (ai_plan.html Phase 2).
 *
 * Indexes workspace source files using `language.js` + `outline.js`, tracks
 * exports, imports, and reverse `importedBy[]` callers, caches incrementally in
 * `<workspaceRoot>/.spid3r-ai/symbol_graph.json`, and builds token-budgeted
 * context slices (<= 3,600 tok for Bonsai 9B, <= 6,500 tok for Qwen2.5 7B).
 */
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { importsOf, resolveModulePath } from './language.js';
import { collectDeclarationSpans, foldSource } from './outline.js';
import { getConfig } from './config.js';

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.spid3r-ai',
  '.spid3r-data',
  '.sdk-backup',
  'dist',
  'build',
  'vendor',
  'models',
  'shots',
  '.workbuddy-ai',
  '.vscode',
  '.tmp',
]);

const SOURCE_EXT_RE = /\.(matrix|mt|ts|tsx|js|mjs)$/i;
const GRAPH_DIR = '.spid3r-ai';
const GRAPH_FILE = 'symbol_graph.json';
const MAX_INDEX_FILES = 500;
const MAX_FILE_BYTES = 512 * 1024;

export function estimateTokens(text) {
  const s = String(text ?? '');
  return s ? Math.ceil(s.length / 4) : 0;
}

function normalizeRel(rel) {
  return String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
}

function sha256Text(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}

async function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Math.random().toString(16).slice(2)}`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
  await fs.rename(tmp, filePath);
}

function resolveImportAnyExt(spec, fromPath, knownSet) {
  const direct = resolveModulePath(spec, fromPath, knownSet);
  if (direct) return direct;
  if (!spec || !knownSet) return null;
  const base = String(fromPath ?? '').includes('/')
    ? String(fromPath).slice(0, String(fromPath).lastIndexOf('/'))
    : '';
  const raw = spec.replace(/^\.\//, '');
  const joined = base && spec.startsWith('.') ? path.posix.normalize(`${base}/${raw}`) : raw;
  for (const ext of ['', '.ts', '.tsx', '.js', '.mjs', '/index.ts', '/index.js']) {
    if (knownSet.has(`${joined}${ext}`)) return `${joined}${ext}`;
  }
  return null;
}

export class SymbolGraph {
  constructor(workspaceRoot) {
    this.workspaceRoot = path.resolve(workspaceRoot);
    this.cachePath = path.join(this.workspaceRoot, GRAPH_DIR, GRAPH_FILE);
    this.files = new Map(); // relPath -> FileNode
    this.builtAt = null;
  }

  async #walkSourceFiles(dir = this.workspaceRoot, out = []) {
    if (out.length >= MAX_INDEX_FILES) return out;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const ent of entries) {
      if (out.length >= MAX_INDEX_FILES) break;
      if (SKIP_DIRS.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        await this.#walkSourceFiles(full, out);
      } else if (ent.isFile() && SOURCE_EXT_RE.test(ent.name)) {
        const rel = normalizeRel(path.relative(this.workspaceRoot, full));
        if (rel) out.push(rel);
      }
    }
    return out;
  }

  #parseFileNode(relPath, content, stat) {
    const spans = collectDeclarationSpans(content);
    const declarations = spans.map((s) => ({
      kind: s.kind,
      name: s.name,
      sig: s.sig,
      startLine: s.startLine,
      endLine: s.endLine,
      lineCount: s.lineCount,
      isPublic: s.isPublic,
    }));
    const exports = declarations.filter((d) => d.isPublic);
    const rawImports = importsOf(content).map((i) => ({
      spec: i.spec,
      alias: i.alias ?? null,
      resolved: null,
    }));
    return {
      path: relPath,
      mtimeMs: Math.round(stat.mtimeMs),
      sizeBytes: stat.size,
      hash: sha256Text(content),
      lines: content.split('\n').length,
      exports,
      declarations,
      imports: rawImports,
      importedBy: [],
    };
  }

  #recomputeEdges() {
    const known = new Set(this.files.keys());
    for (const node of this.files.values()) {
      node.importedBy = [];
    }
    for (const node of this.files.values()) {
      for (const imp of node.imports) {
        const resolved = resolveImportAnyExt(imp.spec, node.path, known);
        imp.resolved = resolved;
        if (resolved && resolved !== node.path) {
          const target = this.files.get(resolved);
          if (target && !target.importedBy.includes(node.path)) {
            target.importedBy.push(node.path);
          }
        }
      }
    }
    for (const node of this.files.values()) {
      node.importedBy.sort();
    }
  }

  async #loadCache() {
    try {
      const raw = await fs.readFile(this.cachePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed?.version === 1 && parsed?.files && typeof parsed.files === 'object') {
        const map = new Map();
        for (const [k, v] of Object.entries(parsed.files)) {
          if (v && typeof v === 'object') map.set(normalizeRel(k), v);
        }
        return map;
      }
    } catch {
      /* cold start */
    }
    return new Map();
  }

  async #saveCache() {
    const filesObj = {};
    for (const key of [...this.files.keys()].sort()) {
      filesObj[key] = this.files.get(key);
    }
    await writeJsonAtomic(this.cachePath, {
      version: 1,
      workspaceRoot: this.workspaceRoot,
      updatedAt: new Date().toISOString(),
      fileCount: this.files.size,
      files: filesObj,
    }).catch(() => {});
  }

  async build({ force = false } = {}) {
    const cached = force ? new Map() : await this.#loadCache();
    const discovered = await this.#walkSourceFiles();
    const nextFiles = new Map();

    for (const rel of discovered) {
      const abs = path.join(this.workspaceRoot, rel);
      let stat;
      try {
        stat = await fs.stat(abs);
      } catch {
        continue;
      }
      if (stat.size > MAX_FILE_BYTES) continue;

      const prev = cached.get(rel);
      if (
        prev &&
        prev.mtimeMs === Math.round(stat.mtimeMs) &&
        prev.sizeBytes === stat.size
      ) {
        nextFiles.set(rel, { ...prev, importedBy: [] });
        continue;
      }

      try {
        const content = await fs.readFile(abs, 'utf8');
        nextFiles.set(rel, this.#parseFileNode(rel, content, stat));
      } catch {
        /* unreadable file skipped */
      }
    }

    this.files = nextFiles;
    this.#recomputeEdges();
    this.builtAt = Date.now();
    await this.#saveCache();
    return this.summary();
  }

  async invalidateFile(relPath) {
    const rel = normalizeRel(relPath);
    if (!rel || !SOURCE_EXT_RE.test(rel)) return false;
    if (rel.split('/').some((seg) => SKIP_DIRS.has(seg))) return false;
    if (this.files.size === 0 && !this.builtAt) {
      await this.build();
      return true;
    }

    const abs = path.join(this.workspaceRoot, rel);
    try {
      const stat = await fs.stat(abs);
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) {
        this.files.delete(rel);
      } else {
        const content = await fs.readFile(abs, 'utf8');
        this.files.set(rel, this.#parseFileNode(rel, content, stat));
      }
    } catch {
      this.files.delete(rel);
    }

    this.#recomputeEdges();
    this.builtAt = Date.now();
    await this.#saveCache();
    return true;
  }

  findSymbol(name) {
    const target = String(name || '').trim();
    if (!target) return [];
    const out = [];
    for (const node of this.files.values()) {
      for (const decl of node.declarations) {
        if (decl.name === target) {
          out.push({ path: node.path, ...decl });
        }
      }
    }
    return out;
  }

  async findReferences(symbol, { maxMatches = 30 } = {}) {
    const target = String(symbol || '').trim();
    if (!target) return [];
    const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`\\b${escaped}\\b`);
    const matches = [];
    for (const rel of [...this.files.keys()].sort()) {
      if (matches.length >= maxMatches) break;
      try {
        const content = await fs.readFile(path.join(this.workspaceRoot, rel), 'utf8');
        const lines = content.split('\n');
        for (let i = 0; i < lines.length; i += 1) {
          if (re.test(lines[i])) {
            matches.push({ path: rel, line: i + 1, text: lines[i].trim() });
            if (matches.length >= maxMatches) break;
          }
        }
      } catch {
        /* ignore vanished file */
      }
    }
    return matches;
  }

  getDependencies(relPath) {
    const node = this.files.get(normalizeRel(relPath));
    if (!node) return [];
    return node.imports.map((i) => i.resolved).filter(Boolean);
  }

  getReverseCallers(relPath) {
    const node = this.files.get(normalizeRel(relPath));
    return node ? [...node.importedBy] : [];
  }

  summary() {
    return {
      workspaceRoot: this.workspaceRoot,
      fileCount: this.files.size,
      builtAt: this.builtAt,
    };
  }

  /**
   * Builds a strict token-budgeted 2-hop context slice for a target file:
   *  - Hop 0: Skeleton-folded target file focused on `targetSymbols` / `targetLine`
   *  - Hop 1: Exported signatures of directly imported dependency modules
   *  - Hop 2: Call-site snippets from reverse callers (`importedBy[]`)
   */
  async sliceForTask({
    targetFile,
    targetSymbols = [],
    targetLine = null,
    role = 'coder',
    maxPromptTokens = null,
    reservedTokens = 1900,
  } = {}) {
    if (!this.builtAt) await this.build();
    const cfg = getConfig();
    const isArchitect = String(role).toLowerCase() === 'architect' || String(role).toLowerCase() === 'bonsai';
    const promptBudgetTokens =
      Number(maxPromptTokens) > 0
        ? Number(maxPromptTokens)
        : isArchitect
          ? Number(cfg.bonsaiPromptBudgetTokens || 3600)
          : Number(cfg.qwenPromptBudgetTokens || 6500);

    const sliceBudgetTokens = Math.max(400, promptBudgetTokens - Number(reservedTokens || 0));
    const sliceBudgetChars = sliceBudgetTokens * 4;

    const relTarget = normalizeRel(targetFile);
    let rawSource = '';
    if (relTarget) {
      try {
        rawSource = await fs.readFile(path.join(this.workspaceRoot, relTarget), 'utf8');
      } catch {
        rawSource = '';
      }
    }

    const focusSymbols = (Array.isArray(targetSymbols) ? targetSymbols : [targetSymbols]).filter(Boolean);
    const focusLines = targetLine != null ? [Number(targetLine)] : [];

    // Hop 1: Imported dependencies' exported signatures
    const depPaths = this.getDependencies(relTarget);
    const dependencies = [];
    for (const dp of depPaths) {
      const depNode = this.files.get(dp);
      if (!depNode) continue;
      const sigs = (depNode.exports.length ? depNode.exports : depNode.declarations)
        .slice(0, 20)
        .map((d) => (isArchitect ? `  L${d.startLine}: ${d.sig}` : `//   ${d.sig}`));
      if (sigs.length) {
        dependencies.push({ path: dp, block: `// IMPORTED MODULE ${dp}\n${sigs.join('\n')}` });
      }
    }

    // Hop 2: Reverse callers' call-site snippets
    const callerPaths = this.getReverseCallers(relTarget);
    const symbolsToMatch = focusSymbols.length
      ? focusSymbols
      : (this.files.get(relTarget)?.exports ?? []).map((e) => e.name).filter(Boolean).slice(0, 6);
    const callerBlocks = [];
    for (const cp of callerPaths.slice(0, 12)) {
      try {
        const callerText = await fs.readFile(path.join(this.workspaceRoot, cp), 'utf8');
        const cLines = callerText.split('\n');
        const snippets = [];
        for (let i = 0; i < cLines.length; i += 1) {
          const line = cLines[i];
          const hit = symbolsToMatch.length
            ? symbolsToMatch.some((s) => line.includes(s))
            : line.includes(path.posix.basename(relTarget, path.posix.extname(relTarget)));
          if (!hit) continue;
          const from = Math.max(0, i - 1);
          const to = Math.min(cLines.length - 1, i + 1);
          const hunk = [];
          for (let k = from; k <= to; k += 1) {
            hunk.push(isArchitect ? `  L${k + 1}: ${cLines[k]}` : cLines[k]);
          }
          snippets.push(hunk.join('\n'));
          if (snippets.length >= 3) break;
        }
        if (snippets.length) {
          callerBlocks.push({ path: cp, block: `// CALLER ${cp}\n${snippets.join('\n  ---\n')}` });
        }
      } catch {
        /* ignore missing caller */
      }
    }

    // Allocate chars cleanly, then enforce strict budget trim Hop 2 -> Hop 1 -> Hop 0.
    const hop1Budget = Math.floor(sliceBudgetChars * 0.25);
    const hop2Budget = Math.floor(sliceBudgetChars * 0.15);

    const depTextParts = [];
    let depUsed = 0;
    for (const d of dependencies) {
      if (depUsed + d.block.length + 2 <= hop1Budget || depTextParts.length === 0) {
        depTextParts.push(d.block.slice(0, hop1Budget));
        depUsed += d.block.length + 2;
      }
    }
    let depSection = depTextParts.join('\n');

    const callerTextParts = [];
    let callerUsed = 0;
    for (const c of callerBlocks) {
      if (callerUsed + c.block.length + 2 <= hop2Budget) {
        callerTextParts.push(c.block);
        callerUsed += c.block.length + 2;
      }
    }
    let callerSection = callerTextParts.join('\n');

    const overheadChars = 120;
    const remainingForTarget = Math.max(
      400,
      sliceBudgetChars - depSection.length - callerSection.length - overheadChars
    );
    const folded = rawSource
      ? foldSource(rawSource, {
          focusSymbols,
          focusLines,
          contextRadius: 40,
          maxChars: remainingForTarget,
          lineNumbers: isArchitect,
        })
      : { text: '', totalLines: 0, expandedLines: 0, foldedDecls: 0, keptDecls: 0, estimatedTokens: 0 };

    const assemble = (tText, dText, cText) => {
      const parts = [];
      if (relTarget) parts.push(`// TARGET FILE: ${relTarget}\n${tText}`);
      if (dText) parts.push(`// DEPENDENCIES (HOP 1)\n${dText}`);
      if (cText) parts.push(`// REVERSE CALLERS (HOP 2)\n${cText}`);
      return parts.join('\n\n');
    };

    let targetText = folded.text;
    let promptText = assemble(targetText, depSection, callerSection);

    // Final hard guarantee: never exceed `sliceBudgetChars`.
    if (promptText.length > sliceBudgetChars) {
      callerSection = '';
      promptText = assemble(targetText, depSection, '');
    }
    if (promptText.length > sliceBudgetChars) {
      const maxDep = Math.max(0, Math.floor(sliceBudgetChars * 0.2));
      depSection = depSection.slice(0, maxDep);
      promptText = assemble(targetText, depSection, '');
    }
    if (promptText.length > sliceBudgetChars) {
      promptText = promptText.slice(0, sliceBudgetChars);
      const lastNl = promptText.lastIndexOf('\n');
      if (lastNl > Math.floor(sliceBudgetChars * 0.7)) {
        promptText = promptText.slice(0, lastNl);
      }
    }

    const sliceTokens = estimateTokens(promptText);
    const totalEstimatedTokens = Number(reservedTokens || 0) + sliceTokens;

    return {
      targetFile: relTarget,
      targetSlice: targetText,
      foldedStats: folded,
      dependencies: depPaths,
      dependencyPaths: depPaths,
      callers: callerPaths,
      callerPaths,
      promptText,
      sliceTokens,
      reservedTokens: Number(reservedTokens || 0),
      totalEstimatedTokens,
      maxPromptTokens: promptBudgetTokens,
      withinBudget: totalEstimatedTokens <= promptBudgetTokens,
    };
  }
}

const graphCache = new Map();

export async function getSymbolGraph(workspaceRoot) {
  const key = path.resolve(workspaceRoot);
  let graph = graphCache.get(key);
  if (!graph) {
    graph = new SymbolGraph(key);
    await graph.build();
    graphCache.set(key, graph);
  }
  return graph;
}

export async function invalidateWorkspaceSymbolGraph(workspaceRoot, relPath) {
  const key = path.resolve(workspaceRoot);
  let graph = graphCache.get(key);
  if (!graph) {
    graph = new SymbolGraph(key);
    graphCache.set(key, graph);
    await graph.build();
    return true;
  }
  return graph.invalidateFile(relPath);
}
