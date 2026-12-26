#!/usr/bin/env node
/**
 * Deterministic failover bench: five simulated keyless pools with the same
 * limits the real ones have, driven through the Router directly so the result
 * does not depend on what the real pools happen to be doing today.
 *
 *   node scripts/failover-bench.mjs --dist ./dist --count 50 --concurrency 5
 *
 * Run it against an older build (git worktree) to compare two routers on
 * identical conditions.
 */
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
}

const dist = resolve(arg('dist', 'dist'));
const count = Number(arg('count', 50));
const concurrency = Math.max(1, Number(arg('concurrency', 5)));

const load = (path) => import(pathToFileURL(resolve(dist, path)).href);
const { Router } = await load('src/core/router.js');
const { QuotaTracker } = await load('src/core/quota.js');
const { KeyStore } = await load('src/core/keystore.js');

// Each pool models one real free tier: a big bucket that runs dry, a small
// per-minute allowance, a pool that answers slowly, and one that rate-limits
// hard with a Retry-After.
const pools = [
  { id: 'big-bucket', priority: 4, limit: 30, rpm: null, delayMs: 30, mode: 'drain' },
  { id: 'three-a-minute', priority: 5, limit: Infinity, rpm: 3, delayMs: 60, mode: 'ok' },
  { id: 'slow-queue', priority: 7, limit: Infinity, rpm: null, delayMs: 700, mode: 'ok' },
  { id: 'retry-after', priority: 8, limit: 8, rpm: null, delayMs: 40, mode: 'drain402' },
  { id: 'one-per-45s', priority: 9, limit: 1, rpm: null, delayMs: 50, mode: 'drain' },
];

const providers = pools.map((pool) => ({
  id: pool.id,
  base_url: `http://${pool.id}.test/v1`,
  model: `${pool.id}-model`,
  keyless: true,
  tier: 'permanent',
  priority: pool.priority,
  ...(pool.rpm ? { free: { requests_per_minute: pool.rpm } } : {}),
}));

const served = new Map();
const fetchImpl = async (input) => {
  const url = String(input);
  const pool = pools.find((candidate) => url.includes(`${candidate.id}.test`));
  if (!pool) throw new Error('unknown pool');
  const used = (served.get(pool.id) ?? 0) + 1;
  served.set(pool.id, used);
  await new Promise((resolveDelay) => setTimeout(resolveDelay, pool.delayMs));
  if (used > pool.limit) {
    if (pool.mode === 'drain402') {
      return new Response(JSON.stringify({ status: 402, error: { message: 'Free limit reached. Retry after 39s.' } }), {
        status: 402,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ error: { message: 'quota exhausted' } }), {
      status: 429,
      headers: { 'content-type': 'application/json', 'retry-after': '45' },
    });
  }
  return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }], usage: { total_tokens: 12 } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
};

const quota = new QuotaTracker(providers);
const router = new Router({ providers, keys: new KeyStore({}), quota, fetchImpl, waitForCooldownMs: 0 });

const results = [];
let next = 0;
async function worker() {
  while (true) {
    const i = next;
    next += 1;
    if (i >= count) return;
    const started = Date.now();
    const outcome = await router.chat({ messages: [{ role: 'user', content: `request ${i}` }], max_tokens: 16 });
    results.push({
      ms: Date.now() - started,
      ok: outcome.ok,
      provider: outcome.ok ? outcome.provider.id : null,
      attempts: outcome.attempts.length,
      failedAttempts: outcome.attempts.filter((attempt) => !attempt.ok).length,
      budget: outcome.attempts.some((attempt) => attempt.reason === 'request budget spent'),
    });
  }
}

const startedAt = Date.now();
await Promise.all(Array.from({ length: Math.min(concurrency, count) }, worker));
const elapsed = Date.now() - startedAt;

const byProvider = {};
for (const result of results) if (result.ok) byProvider[result.provider] = (byProvider[result.provider] ?? 0) + 1;
const latencies = results.map((result) => result.ms).sort((a, b) => a - b);
const pct = (p) => latencies[Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length))];
const ok = results.filter((result) => result.ok).length;
const summary = {
  dist,
  count,
  concurrency,
  elapsed_s: Number((elapsed / 1000).toFixed(1)),
  success_rate: `${((ok / count) * 100).toFixed(1)}%`,
  ok,
  failed: count - ok,
  fallback_requests: results.filter((result) => result.attempts > 1).length,
  mean_attempts: Number((results.reduce((sum, result) => sum + result.attempts, 0) / count).toFixed(2)),
  wasted_attempts: results.reduce((sum, result) => sum + result.failedAttempts, 0),
  budget_cutoffs: results.filter((result) => result.budget).length,
  by_provider: byProvider,
  latency_ms: { p50: pct(50), p95: pct(95), max: latencies.at(-1) ?? 0 },
};
console.log(JSON.stringify(summary, null, 2));
