#!/usr/bin/env node
/**
 * Load test for the router: sends N chat completions through the running
 * server and reports how many succeeded, how many needed a fallback, and
 * where the failures came from.
 *
 *   node scripts/loadtest.mjs --count 50 --concurrency 5
 *
 * Every request uses a different prompt so the response cache cannot answer it.
 * Writes one JSON line per request to --out for later comparison.
 */
import { writeFileSync, appendFileSync, rmSync } from 'node:fs';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const value = process.argv[i + 1];
  return value === undefined ? fallback : value;
}

const url = arg('url', 'http://127.0.0.1:20128').replace(/\/$/, '');
const count = Number(arg('count', 50));
const concurrency = Math.max(1, Number(arg('concurrency', 1)));
const maxTokens = Number(arg('max-tokens', 24));
const model = arg('model', 'auto');
const out = arg('out', '/tmp/loadtest.jsonl');
const label = arg('label', 'run');
const clientTimeoutMs = Number(arg('timeout-ms', 70_000));

rmSync(out, { force: true });

const results = new Array(count);
let next = 0;

async function one(i) {
  const started = Date.now();
  const body = {
    model,
    messages: [{ role: 'user', content: `Reply with the single word OK. Request ${label}-${i}.` }],
    max_tokens: maxTokens,
  };
  const record = { i, ms: 0, status: 0, provider: null, model: null, attempts: null, skipped: null, cache: null, contentLen: 0, empty: false, error: null, attempted: null, skippedDetail: null };
  try {
    const response = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(clientTimeoutMs),
    });
    record.status = response.status;
    record.provider = response.headers.get('x-llm-fusion-provider');
    record.model = response.headers.get('x-llm-fusion-model');
    record.attempts = Number(response.headers.get('x-llm-fusion-attempts') ?? '0');
    record.skipped = Number(response.headers.get('x-llm-fusion-skipped') ?? '0');
    record.cache = response.headers.get('x-llm-fusion-cache');
    const text = await response.text();
    if (response.ok) {
      let content = '';
      try {
        const parsed = JSON.parse(text);
        content = parsed?.choices?.[0]?.message?.content ?? '';
      } catch {
        content = '';
      }
      record.contentLen = typeof content === 'string' ? content.trim().length : 0;
      record.empty = record.contentLen === 0;
    } else {
      try {
        const parsed = JSON.parse(text);
        record.error = parsed?.error?.message ?? text.slice(0, 120);
        record.attempted = parsed?.attempted ?? null;
        record.skippedDetail = parsed?.skipped ?? null;
      } catch {
        record.error = text.slice(0, 120);
      }
    }
  } catch (error) {
    record.error = `client: ${error.name}`;
  }
  record.ms = Date.now() - started;
  results[i] = record;
  appendFileSync(out, `${JSON.stringify(record)}\n`);
}

async function worker() {
  while (true) {
    const i = next;
    next += 1;
    if (i >= count) return;
    await one(i);
  }
}

const startedAt = Date.now();
await Promise.all(Array.from({ length: Math.min(concurrency, count) }, worker));
const elapsed = Date.now() - startedAt;

const ok = results.filter((r) => r.status === 200 && !r.empty);
const empty = results.filter((r) => r.status === 200 && r.empty);
const failed = results.filter((r) => r.status !== 200);
const fallback = results.filter((r) => (r.attempts ?? 0) > 1);
const byProvider = {};
for (const r of results) {
  if (r.status === 200) byProvider[r.provider ?? 'unknown'] = (byProvider[r.provider ?? 'unknown'] ?? 0) + 1;
}
const reasons = {};
for (const r of results) {
  const list = Array.isArray(r.attempted) ? r.attempted : [];
  for (const attempt of list) {
    if (attempt.ok) continue;
    const key = `${attempt.provider}: ${String(attempt.reason ?? '').replace(/http \d{3}:.*/, (m) => m.slice(0, 8)).slice(0, 60)}`;
    reasons[key] = (reasons[key] ?? 0) + 1;
  }
  if (!r.status) reasons['client: no response'] = (reasons['client: no response'] ?? 0) + 1;
}
const skippedReasons = {};
for (const r of results) {
  const list = Array.isArray(r.skippedDetail) ? r.skippedDetail : [];
  for (const skip of list) {
    const key = `${skip.provider}: ${skip.reason}`;
    skippedReasons[key] = (skippedReasons[key] ?? 0) + 1;
  }
}
const ms = results.map((r) => r.ms).sort((a, b) => a - b);
const pct = (p) => (ms.length ? ms[Math.min(ms.length - 1, Math.floor((p / 100) * ms.length))] : 0);

const summary = {
  label,
  count,
  concurrency,
  elapsed_s: Number((elapsed / 1000).toFixed(1)),
  ok: ok.length,
  empty: empty.length,
  failed: failed.length,
  success_rate: `${((ok.length / count) * 100).toFixed(1)}%`,
  fallback_requests: fallback.length,
  by_provider: byProvider,
  failure_reasons: reasons,
  skipped: skippedReasons,
  latency_ms: { p50: pct(50), p95: pct(95), max: ms.at(-1) ?? 0 },
};
writeFileSync(`${out}.summary.json`, JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
