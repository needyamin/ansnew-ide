#!/usr/bin/env node
/**
 * Ensures the pinned llama.cpp inference engine (`llama-server.exe` + DLLs)
 * is present in `vendor/llama` (or a custom `--dir`).
 *
 * Usage:
 *   node scripts/ensure-llama.mjs
 *   node scripts/ensure-llama.mjs --dir vendor/llama --all-files
 *   node scripts/ensure-llama.mjs --force --quiet
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureLlamaEngine, getBundledLlamaDir } from '../server/ai/llama-installer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const opts = {
    dir: getBundledLlamaDir(ROOT),
    serverOnly: true,
    force: false,
    quiet: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dir' && argv[i + 1]) {
      opts.dir = path.resolve(ROOT, argv[++i]);
    } else if (a === '--all-files') {
      opts.serverOnly = false;
    } else if (a === '--force') {
      opts.force = true;
    } else if (a === '--quiet') {
      opts.quiet = true;
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
let lastPct = -1;

try {
  const res = await ensureLlamaEngine({
    projectRoot: ROOT,
    targetDir: opts.dir,
    serverOnly: opts.serverOnly,
    force: opts.force,
    onLog: (line) => {
      if (!opts.quiet) console.log(line);
    },
    onProgress: ({ receivedBytes, totalBytes }) => {
      if (opts.quiet || !totalBytes) return;
      const pct = Math.floor((receivedBytes / totalBytes) * 100);
      if (pct >= lastPct + 20 || pct === 100) {
        lastPct = pct;
        console.log(`  downloading llama.cpp: ${pct}% (${(receivedBytes / 1048576).toFixed(1)} / ${(totalBytes / 1048576).toFixed(1)} MB)`);
      }
    },
  });
  if (!opts.quiet) {
    if (res.alreadyInstalled) {
      console.log(`[OK] llama.cpp engine present at ${res.binPath}`);
    } else {
      console.log(`[OK] llama.cpp engine installed at ${res.binPath} (${res.filesCopied} files)`);
    }
  }
} catch (err) {
  console.error(`[ERROR] failed to provision llama.cpp engine: ${err.message}`);
  process.exit(1);
}
