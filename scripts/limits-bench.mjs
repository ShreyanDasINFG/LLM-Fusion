#!/usr/bin/env node
/**
 * Before/after bench for the two fixes in 0.4.16 and 0.4.17, run against any
 * build so the old one and the new one can be compared on identical inputs.
 *
 *   node scripts/limits-bench.mjs --dist ./dist
 */
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
}

const dist = resolve(arg('dist', 'dist'));
const load = (path) => import(pathToFileURL(resolve(dist, path)).href);
const { Router } = await load('src/core/router.js');
const { QuotaTracker } = await load('src/core/quota.js');
const { KeyStore } = await load('src/core/keystore.js');

// A: one entry, two model ids, one request a minute per model.
const perModel = {
  id: 'permodel',
  base_url: 'http://permodel.test/v1',
  model: 'a',
  models: ['a', 'b'],
  keyless: true,
  tier: 'permanent',
  limits_per: 'model',
  free: { requests_per_minute: 1 },
};
const okBody = () =>
  new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }], usage: { total_tokens: 5 } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
const perModelRouter = new Router({
  providers: [perModel],
  keys: new KeyStore({}),
  quota: new QuotaTracker([perModel]),
  fetchImpl: async () => okBody(),
});
const sequence = ['a', 'a', 'b', 'b'];
let perModelOk = 0;
const perModelDetail = [];
for (const model of sequence) {
  const outcome = await perModelRouter.chat({ model: `permodel/${model}`, messages: [{ role: 'user', content: `x ${model}` }] });
  perModelDetail.push(`${model}:${outcome.ok ? 'ok' : outcome.skipped.map((s) => s.reason).join('/') || 'failed'}`);
  if (outcome.ok) perModelOk += 1;
}

// B: one pool answers 200 then sends an error frame; a second answers properly.
const encoder = new TextEncoder();
const sse = (chunks) =>
  new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
const broken = { id: 'broken', base_url: 'http://broken.test/v1', model: 'broken-model', keyless: true, tier: 'permanent', priority: 1 };
const good = { id: 'good', base_url: 'http://good.test/v1', model: 'good-model', keyless: true, tier: 'permanent', priority: 2 };
const streamRouter = new Router({
  providers: [broken, good],
  keys: new KeyStore({}),
  quota: new QuotaTracker([broken, good]),
  fetchImpl: async (input) =>
    String(input).includes('broken.test')
      ? sse(['data: {"error":{"message":"upstream exploded"}}\n\n'])
      : sse(['data: {"choices":[{"delta":{"content":"hello"}}]}\n\n', 'data: [DONE]\n\n']),
});
const streamed = await streamRouter.chat({ stream: true, messages: [{ role: 'user', content: 'hi' }] });
let streamText = '';
if (streamed.ok && streamed.body) {
  const reader = streamed.body.getReader();
  const decoder = new TextDecoder();
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    streamText += decoder.decode(next.value, { stream: true });
  }
}

console.log(
  JSON.stringify(
    {
      dist,
      per_model_limits: {
        scenario: 'one entry, limits_per model, 1 request a minute per model, requests a,a,b,b',
        answered: `${perModelOk}/4`,
        detail: perModelDetail,
      },
      stream_failover: {
        scenario: 'first pool answers 200 then an error frame; second pool answers properly',
        served_by: streamed.ok ? streamed.provider.id : null,
        caller_saw: streamText.includes('hello') ? 'a real answer' : 'an error frame',
        attempts: streamed.ok ? streamed.attempts.map((a) => `${a.provider}:${a.ok ? 'ok' : a.reason}`) : [],
      },
    },
    null,
    2,
  ),
);
