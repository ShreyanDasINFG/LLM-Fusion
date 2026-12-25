#!/usr/bin/env node
// Runs before `npm start`: says what to do instead of a MODULE_NOT_FOUND stack trace.
import { existsSync } from 'node:fs';
if (!existsSync('dist/src/index.js')) {
  console.error('');
  console.error('LLM-Fusion is not built yet.');
  console.error('');
  console.error('  npm run build     # compile once, then npm start');
  console.error('  npm run serve     # or build and start in one step');
  console.error('');
  process.exit(1);
}
