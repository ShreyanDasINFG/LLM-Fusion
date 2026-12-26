#!/usr/bin/env node
// Probes every remote provider endpoint and records what it answered.
// A 401/403/400/404/422 still proves the endpoint exists; 0 means the host
// could not be reached at all. Local runtimes are skipped.
//
// Usage: node scripts/verify-providers.mjs [--timeout 6000] [--write]
//        node scripts/verify-providers.mjs --keyless [--write]
//
// --keyless probes only the routes that need no account, with a real
// completion rather than a one-token ping, and counts an empty reply as a
// failure - that is the check that keeps the no-key table honest.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const args = process.argv.slice(2);
const argValue = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const file = resolve(argValue('--file', 'providers.json'));
const timeout = Number(argValue('--timeout', '20000'));
const write = args.includes('--write');
const keylessOnly = args.includes('--keyless');
const concurrency = Number(argValue('--concurrency', '4'));

const catalogue = JSON.parse(readFileSync(file, 'utf8'));
const checkedAt = new Date().toISOString();
const remote = catalogue.providers.filter(
  (p) => p.kind !== 'local' && p.enabled !== false && (!keylessOnly || p.keyless === true),
);

const results = [];

async function probe(provider) {
  const body = JSON.stringify({
    model: provider.model,
    messages: [{ role: 'user', content: 'Reply with the single word OK.' }],
    max_tokens: keylessOnly ? 64 : 1,
  });
  const headers = { 'content-type': 'application/json', 'user-agent': 'llm-fusion-verify' };
  try {
    const response = await fetch(provider.base_url, { method: 'POST', headers, body, signal: AbortSignal.timeout(timeout) });
    let text = '';
    try {
      text = await response.text();
    } catch {
      text = '';
    }
    let content = '';
    try {
      const parsed = JSON.parse(text);
      content = String(parsed?.choices?.[0]?.message?.content ?? '');
    } catch {
      content = '';
    }
    const empty = response.ok && content.trim().length === 0;
    return { provider, status: response.status, ok: response.status > 0, empty, detail: text.slice(0, 120).replace(/\s+/g, ' ') };
  } catch (error) {
    return { provider, status: 0, ok: false, empty: false, detail: error.name || error.message };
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
  const mark = result.status === 0 ? 'DEAD ' : result.empty ? 'EMPTY' : String(result.status).padEnd(5);
  console.log(`${mark} ${result.provider.id.padEnd(20)} ${result.provider.base_url}`);
}

console.log(`\n${results.length} probed, ${reachable.length} reachable, ${dead.length} unreachable`);
if (keylessOnly) {
  const answered = results.filter((r) => r.status === 200 && !r.empty).length;
  console.log(`${answered} of ${results.length} keyless routes answered a real completion`);
}

if (write) {
  const byId = new Map(results.map((r) => [r.provider.id, r]));
  for (const provider of catalogue.providers) {
    const result = byId.get(provider.id);
    if (!result) continue;
    provider.verified_at = checkedAt.slice(0, 10);
    provider.last_check = {
      at: checkedAt,
      status: result.status,
      ...(result.empty ? { empty: true } : {}),
      ...(result.ok && !result.empty ? { answered: true } : {}),
    };
  }
  catalogue.updated_at = checkedAt;
  writeFileSync(file, `${JSON.stringify(catalogue, null, 2)}\n`);
  console.log(`wrote ${file}`);
}
