#!/usr/bin/env node
// Turn a plaintext key map into an encrypted keys.enc, then delete the plaintext.
// Usage:  npm run seal            (reads keys.plain.json, passphrase from LLMFUSION_MASTER_KEY)
//         npm run seal -- --file other.json --out keys.enc
import { readFileSync, writeFileSync, chmodSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { sealKeys } from '../dist/src/core/keystore.js';

const args = process.argv.slice(2);
const getArg = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const input = resolve(getArg('--file', 'keys.plain.json'));
const output = resolve(getArg('--out', 'keys.enc'));
const passphrase = process.env.LLMFUSION_MASTER_KEY;

if (!passphrase || passphrase.length < 12) {
  console.error('LLMFUSION_MASTER_KEY must be set and at least 12 characters.');
  process.exit(1);
}
if (!existsSync(input)) {
  console.error(`no plaintext key file at ${input}`);
  process.exit(1);
}

const keys = JSON.parse(readFileSync(input, 'utf8'));
if (typeof keys !== 'object' || Array.isArray(keys) || Object.keys(keys).length === 0) {
  console.error('plaintext key file must be a JSON object of providerId -> key');
  process.exit(1);
}

writeFileSync(output, sealKeys(keys, passphrase), { mode: 0o600 });
chmodSync(output, 0o600);
console.log(`sealed ${Object.keys(keys).length} key(s) into ${output}`);
console.log('Delete the plaintext file now: it is the only copy that is readable.');
