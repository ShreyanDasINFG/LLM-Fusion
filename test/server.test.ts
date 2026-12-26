import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createServer } from '../src/api/server.js';
import { Router } from '../src/core/router.js';
import { QuotaTracker } from '../src/core/quota.js';
import { KeyStore } from '../src/core/keystore.js';
import { SettingsStore } from '../src/core/settings.js';
import { EventLog } from '../src/core/events.js';
import { ResponseCache } from '../src/core/cache.js';
import type { ProviderConfig } from '../src/core/types.js';
import { join } from 'node:path';

interface Running {
  server: Server;
  base: string;
  quota: QuotaTracker;
}

async function start(providers: ProviderConfig[], fetchImpl: typeof fetch): Promise<Running> {
  const quota = new QuotaTracker(providers);
  const keys = new KeyStore({});
  const settings = new SettingsStore();
  const events = new EventLog(50);
  const cache = new ResponseCache(60_000);
  const router = new Router({ providers, keys, quota, fetchImpl, onEvent: (event) => events.push(event) });
  const server = createServer({
    router,
    quota,
    providers,
    keys,
    settings,
    events,
    cache,
    version: 'test',
    publicDir: join(process.cwd(), 'public'),
    config: { port: 0, host: '127.0.0.1', statePath: '/tmp/x.json', timeoutMs: 45000, cooldownSeconds: 60, apiTokenRequired: false },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  return { server, base: `http://127.0.0.1:${address.port}`, quota };
}

function provider(id: string, overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return { id, base_url: `http://${id}.test/v1`, model: `${id}-model`, keyless: true, tier: 'permanent', priority: 10, ...overrides };
}

const okBody = (text: string): Response =>
  new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: text } }], usage: { total_tokens: 7 } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

test('answers through the endpoint and names the provider that served it', async () => {
  const providers = [provider('a', { priority: 1 }), provider('b', { priority: 2 })];
  const { server, base } = await start(providers, async (input) =>
    String(input).includes('a.test') ? new Response('nope', { status: 429 }) : okBody('hello from b'),
  );

  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-llm-fusion-provider'), 'b');
    assert.equal(res.headers.get('x-llm-fusion-attempts'), '2');
    assert.equal(res.headers.get('x-llm-fusion-skipped'), '0');
    const body = (await res.json()) as { choices: Array<{ message: { content: string } }> };
    assert.equal(body.choices[0]?.message.content, 'hello from b');
  } finally {
    server.close();
  }
});

test('returns 502 with the attempt list when every provider refuses', async () => {
  const providers = [provider('a', { priority: 1 }), provider('b', { priority: 2 })];
  const { server, base } = await start(providers, async () => new Response('quota', { status: 429 }));

  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 502);
    const body = (await res.json()) as { attempted: Array<{ provider: string; ok: boolean }> };
    assert.equal(body.attempted.length, 2);
    assert.equal(body.attempted.every((a) => a.ok === false), true);
  } finally {
    server.close();
  }
});

test('a repeated request is answered from cache without calling the provider', async () => {
  const providers = [provider('a')];
  let calls = 0;
  const { server, base } = await start(providers, async () => {
    calls += 1;
    return okBody('cached answer');
  });
  try {
    const payload = JSON.stringify({ messages: [{ role: 'user', content: 'same question' }] });
    const first = await fetch(`${base}/v1/chat/completions`, { method: 'POST', body: payload });
    assert.equal(first.headers.get('x-llm-fusion-cache'), 'miss');
    const second = await fetch(`${base}/v1/chat/completions`, { method: 'POST', body: payload });
    assert.equal(second.headers.get('x-llm-fusion-cache'), 'hit');
    assert.equal(calls, 1);
    const body = (await second.json()) as { choices: Array<{ message: { content: string } }> };
    assert.equal(body.choices[0]?.message.content, 'cached answer');
  } finally {
    server.close();
  }
});

test('rejects a body without messages', async () => {
  const { server, base } = await start([provider('a')], async () => okBody('x'));
  try {
    const res = await fetch(`${base}/v1/chat/completions`, { method: 'POST', body: JSON.stringify({}) });
    assert.equal(res.status, 400);
  } finally {
    server.close();
  }
});

test('health and status describe the providers and their tier', async () => {
  const providers = [provider('free-one'), provider('trial-one', { tier: 'trial', free: { credits_usd: 5, credit_valid_days: 30 } })];
  const { server, base } = await start(providers, async () => okBody('x'));
  try {
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    const healthBody = (await health.json()) as { status: string; providers_total: number };
    assert.equal(healthBody.status, 'ok');
    assert.equal(healthBody.providers_total, 2);

    const status = await fetch(`${base}/status`);
    assert.equal(status.status, 200);
    const statusBody = (await status.json()) as { permanent: Array<{ id: string }>; trial: Array<{ id: string; trial?: { days_valid: number } }> };
    assert.deepEqual(statusBody.permanent.map((p) => p.id), ['free-one']);
    assert.deepEqual(statusBody.trial.map((p) => p.id), ['trial-one']);
    assert.equal(statusBody.trial[0]?.trial?.days_valid, 30);

    const models = await fetch(`${base}/v1/models`);
    const modelsBody = (await models.json()) as { data: Array<{ id: string }> };
    assert.ok(modelsBody.data.some((m) => m.id === 'auto'));
    assert.ok(modelsBody.data.some((m) => m.id === 'free-one/free-one-model'));
  } finally {
    server.close();
  }
});

test('lists every model a provider declares, not just its default', async () => {
  const providers = [
    provider('multi', { model: 'first-model', models: ['first-model', 'second-model', 'third-model'] }),
    provider('single'),
  ];
  const { server, base } = await start(providers, async () => okBody('x'));
  try {
    const res = await fetch(`${base}/v1/models`);
    const body = (await res.json()) as { data: Array<{ id: string; owned_by: string }> };
    const ids = body.data.map((m) => m.id);
    assert.deepEqual(ids, ['auto', 'multi/first-model', 'multi/second-model', 'multi/third-model', 'single/single-model']);
    assert.equal(body.data.filter((m) => m.id.startsWith('multi/')).length, 3);
  } finally {
    server.close();
  }
});

test('unknown routes return 404 json', async () => {
  const { server, base } = await start([provider('a')], async () => okBody('x'));
  try {
    const res = await fetch(`${base}/nope`);
    assert.equal(res.status, 404);
  } finally {
    server.close();
  }
});
