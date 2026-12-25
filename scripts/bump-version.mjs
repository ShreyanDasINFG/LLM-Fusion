#!/usr/bin/env node
// Sets the version in the three places that must agree: package.json,
// package-lock.json (root and packages[""]), and VERSION in src/index.ts.
// Usage: node scripts/bump-version.mjs 0.4.1
import { readFileSync, writeFileSync } from 'node:fs';

const version = process.argv[2];
if (!version || !/^\d+\.\d+\.\d+$/.test(version)) {
  console.error('usage: node scripts/bump-version.mjs <major.minor.patch>');
  process.exit(1);
}

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
pkg.version = version;
writeFileSync('package.json', JSON.stringify(pkg, null, 2) + '\n');

const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
lock.version = version;
if (lock.packages && lock.packages['']) lock.packages[''].version = version;
writeFileSync('package-lock.json', JSON.stringify(lock, null, 2) + '\n');

const index = readFileSync('src/index.ts', 'utf8');
const next = index.replace(/export const VERSION = '[^']+';/, `export const VERSION = '${version}';`);
if (next === index && !index.includes(`'${version}'`)) {
  console.error('could not find the VERSION line in src/index.ts');
  process.exit(1);
}
writeFileSync('src/index.ts', next);

console.log(`version ${version} written to package.json, package-lock.json and src/index.ts`);
