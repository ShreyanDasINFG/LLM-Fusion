import test from 'node:test';
import assert from 'node:assert/strict';
import { Router } from '../src/core/router.js';
import { QuotaTracker } from '../src/core/quota.js';
import { KeyStore } from '../src/core/keystore.js';
import type { ProviderConfig } from '../src/core/types.js';

function provider(id: string, overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return { id, base_url: `http://${id}.test/v1`, model: `${id}-model`, keyless: true, tier: 'permanent', priority: 10, ...overrides };
}

function okResponse(content: string): Response {
  return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }], usage: { total_tokens: 42 } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function refusal(status = 429): Response {
  return new Response(JSON.stringify({ error: { message: 'quota exhausted' } }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('falls back to the next provider when the first refuses', async () => {
  const providers = [provider('a', { priority: 1 }), provider('b', { priority: 2 })];
  const calls: string[] = [];
  const router = new Router({
    providers,
    keys: new KeyStore({}),
    quota: new QuotaTracker(providers),
    fetchImpl: async (input) => {
      const url = String(input);
      calls.push(url);
      return url.includes('a.test') ? refusal(429) : okResponse('from b');
    },
  });

  const outcome = await router.chat({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.provider.id, 'b');
  assert.equal(calls.length, 2);
  assert.equal(outcome.attempts[0]?.ok, false);
  assert.match(outcome.text ?? '', /from b/);
});

test('a failed provider is skipped while cooling down', async () => {
  const providers = [provider('a', { priority: 1 }), provider('b', { priority: 2 })];
  const quota = new QuotaTracker(providers);
  const calls: string[] = [];
  const router = new Router({
    providers,
    keys: new KeyStore({}),
    quota,
    fetchImpl: async (input) => {
      calls.push(String(input));
      return String(input).includes('a.test') ? refusal(429) : okResponse('ok');
    },
  });

  await router.chat({ messages: [{ role: 'user', content: 'one' }] });
  assert.equal(calls.length, 2);

  const second = await router.chat({ messages: [{ role: 'user', content: 'two' }] });
  assert.equal(second.ok, true);
  assert.equal(calls.length, 3, 'the cooling provider must not be called again');
  if (second.ok) assert.equal(second.skipped[0]?.reason, 'cooldown');
});

test('a provider/model id pins that provider only', async () => {
  const providers = [provider('a', { priority: 1 }), provider('b', { priority: 2 })];
  const calls: string[] = [];
  const router = new Router({
    providers,
    keys: new KeyStore({}),
    quota: new QuotaTracker(providers),
    fetchImpl: async (input) => {
      calls.push(String(input));
      return okResponse('pinned');
    },
  });

  const outcome = await router.chat({ model: 'b/custom-model', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.provider.id, 'b');
  assert.equal(outcome.model, 'custom-model');
  assert.equal(calls.length, 1);
});

test('reports every attempt when no provider answers', async () => {
  const providers = [provider('a', { priority: 1 }), provider('b', { priority: 2 })];
  const router = new Router({
    providers,
    keys: new KeyStore({}),
    quota: new QuotaTracker(providers),
    fetchImpl: async () => refusal(503),
  });

  const outcome = await router.chat({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.attempts.length, 2);
  assert.equal(outcome.attempts.every((a) => a.ok === false), true);
});

test('waits out a short cooldown when nothing else can answer', async () => {
  const providers = [provider('only')];
  const quota = new QuotaTracker(providers);
  let calls = 0;
  const router = new Router({
    providers,
    keys: new KeyStore({}),
    quota,
    waitForCooldownMs: 2_000,
    fetchImpl: async () => {
      calls += 1;
      return calls === 1 ? refusal(429) : okResponse('after the wait');
    },
  });

  const first = await router.chat({ messages: [{ role: 'user', content: 'one' }] });
  assert.equal(first.ok, false);

  quota.recordFailure(providers[0] as never, 'http 429', 1);
  const second = await router.chat({ messages: [{ role: 'user', content: 'two' }] });
  assert.equal(second.ok, true);
  assert.equal(calls, 2, 'the first attempt of the second request was skipped, then retried after the wait');
});

test('network errors fall through to the next provider', async () => {
  const providers = [provider('a', { priority: 1 }), provider('b', { priority: 2 })];
  const router = new Router({
    providers,
    keys: new KeyStore({}),
    quota: new QuotaTracker(providers),
    fetchImpl: async (input) => {
      if (String(input).includes('a.test')) throw new Error('connect ECONNREFUSED');
      return okResponse('second');
    },
  });

  const outcome = await router.chat({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(outcome.ok, true);
  if (outcome.ok) assert.equal(outcome.provider.id, 'b');
});
