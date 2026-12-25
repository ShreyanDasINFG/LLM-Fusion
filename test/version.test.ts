import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8')) as {
  version?: string;
  packages?: Record<string, { version?: string }>;
};
const index = readFileSync('src/index.ts', 'utf8');
const declared = /export const VERSION = '([^']+)'/.exec(index)?.[1];

test('the three version fields agree', () => {
  assert.equal(lock.version, pkg.version, 'package-lock version must match package.json');
  assert.equal(lock.packages?.['']?.version, pkg.version, 'package-lock root package version must match');
  assert.equal(declared, pkg.version, 'VERSION in src/index.ts must match package.json');
});
