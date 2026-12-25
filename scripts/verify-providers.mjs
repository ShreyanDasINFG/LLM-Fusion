#!/usr/bin/env node
// Probes every remote provider endpoint and records what it answered.
// A 401/403/400/404/422 still proves the endpoint exists; 0 means the host
// could not be reached at all. Local runtimes are skipped.
//
// Usage: node scripts/verify-providers.mjs [--timeout 6000] [--write]
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const args = process.argv.slice(2);
const argValue = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const file = resolve(argValue('--file', 'providers.json'));
const timeout = Number(argValue('--timeout', '6000'));
const write = args.includes('--write');
const concurrency = Number(argValue('--concurrency', '8'));

const catalogue = JSON.parse(readFileSync(file, 'utf8'));
const checkedAt = new Date().toISOString();
const remote = catalogue.providers.filter((p) => p.kind !== 'local');

const results = [];

async function probe(provider) {
  const body = JSON.stringify({ model: provider.model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 });
  try {
    const response = await fetch(provider.base_url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      signal: AbortSignal.timeout(timeout),
    });
    return { provider, status: response.status, ok: response.status > 0 };
  } catch (error) {
    return { provider, status: 0, ok: false, error: error.name || error.message };
  }
}

for (let i = 0; i < remote.length; i += concurrency) {
  const batch = remote.slice(i, i + concurrency);
  const settled = await Promise.all(batch.map(probe));
  results.push(...settled);
}

const reachable = results.filter((r) => r.status > 0);
const dead = results.filter((r) => r.status === 0);

for (const result of results.sort((a, b) => a.provider.id.localeCompare(b.provider.id))) {
  const mark = result.status === 0 ? 'DEAD ' : String(result.status).padEnd(5);
  console.log(`${mark} ${result.provider.id.padEnd(20)} ${result.provider.base_url}`);
}

console.log(`\n${results.length} probed, ${reachable.length} reachable, ${dead.length} unreachable`);

if (write) {
  const byId = new Map(results.map((r) => [r.provider.id, r]));
  for (const provider of catalogue.providers) {
    if (provider.kind === 'local') continue;
    const result = byId.get(provider.id);
    if (!result) continue;
    provider.verification = {
      checked_at: checkedAt,
      status: result.status,
      reachable: result.status > 0,
      ...(result.error ? { error: result.error } : {}),
    };
  }
  catalogue.updated_at = checkedAt.slice(0, 10);
  writeFileSync(file, JSON.stringify(catalogue, null, 2) + '\n');
  console.log(`wrote verification into ${file}`);
}
