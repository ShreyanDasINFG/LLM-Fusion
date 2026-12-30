#!/usr/bin/env node
// Starts LLM-Fusion from wherever the package is installed, so `npx llm-fusion`
// and a global install both find providers.json and public/ inside the package
// rather than in whatever directory the command was run from.
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { existsSync } from 'node:fs';

const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(here);

process.env.LLMFUSION_ROOT ??= root;

const entry = join(root, 'dist', 'src', 'index.js');
if (!existsSync(entry)) {
  console.error('LLM-Fusion is not built: dist/src/index.js is missing.');
  console.error(`Run "npm run build" in ${root}, then start it again.`);
  process.exit(1);
}

await import(pathToFileURL(entry).href);
