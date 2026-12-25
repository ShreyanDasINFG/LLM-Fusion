import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../src/api/server.js';
import { Router } from '../src/core/router.js';
import { QuotaTracker } from '../src/core/quota.js';
import { KeyStore } from '../src/core/keystore.js';
import { SettingsStore } from '../src/core/settings.js';
import { EventLog } from '../src/core/events.js';
import type { ProviderConfig } from '../src/core/types.js';

interface Running {
  server: Server;
  base: string;
  providers: ProviderConfig[];
  settings: SettingsStore;
  keys: KeyStore;
}

async function start(options: { providers?: ProviderConfig[]; passphrase?: string } = {}): Promise<Running> {
  const providers = options.providers ?? [
    { id: 'alpha', base_url: 'http://alpha.test/v1', model: 'a', keyless: true, tier: 'permanent', priority: 10 },
    { id: 'beta', base_url: 'http://beta.test/v1', model: 'b', keyless: true, tier: 'trial', priority: 20, free: { credit_valid_days: 30, credits_usd: 5 } },
  ];
  const dir = mkdtempSync(join(tmpdir(), 'llmf-'));
  const quota = new QuotaTracker(providers, join(dir, 'quota.json'));
  const keys = new KeyStore({}, join(dir, 'keys.enc'), options.passphrase);
  const settings = new SettingsStore(join(dir, 'settings.json'));
  const events = new EventLog(20);
  const router = new Router({
    providers,
    keys,
    quota,
    onEvent: (event) => events.push(event),
    fetchImpl: async () =>
      new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 9 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  const server = createServer({
    router,
    quota,
    providers,
    keys,
    settings,
    events,
    version: 'test',
    publicDir: join(process.cwd(), 'public'),
    config: { port: 0, host: '127.0.0.1', statePath: join(dir, 'quota.json'), timeoutMs: 45000, cooldownSeconds: 60, apiTokenRequired: false },
    applySettings: (next) => router.setDefaults(next),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  return { server, base: `http://127.0.0.1:${address.port}`, providers, settings, keys };
}

test('overview reports readiness, totals and the trial split', async () => {
  const { server, base } = await start();
  try {
    const response = await fetch(`${base}/api/overview`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as Record<string, unknown>;
    assert.equal(body.providers_total, 2);
    assert.equal(body.providers_ready, 2);
    assert.deepEqual(body.trial_providers, ['beta']);
    assert.equal(body.requests_today, 0);
  } finally {
    server.close();
  }
});

test('providers list carries tier, key state and routing order', async () => {
  const { server, base } = await start();
  try {
    const body = (await (await fetch(`${base}/api/providers`)).json()) as { providers: Array<Record<string, unknown>> };
    const alpha = body.providers.find((p) => p.id === 'alpha');
    const beta = body.providers.find((p) => p.id === 'beta');
    assert.equal(alpha?.tier, 'permanent');
    assert.equal(beta?.tier, 'trial');
    assert.equal(alpha?.keyless, true);
    assert.equal(alpha?.has_key, false);
    assert.equal(alpha?.priority, 10);
  } finally {
    server.close();
  }
});

test('disabling a provider from the dashboard takes it out of routing', async () => {
  const { server, base, providers } = await start();
  try {
    const patched = await fetch(`${base}/api/providers/alpha`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(patched.status, 200);
    const body = (await patched.json()) as { provider: { enabled: boolean; ready: boolean } };
    assert.equal(body.provider.enabled, false);
    assert.equal(providers[0]?.enabled, false);

    const chat = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(chat.headers.get('x-llm-fusion-provider'), 'beta');
  } finally {
    server.close();
  }
});

test('key writes are refused while the sealed store is locked', async () => {
  const { server, base } = await start();
  try {
    const response = await fetch(`${base}/api/keys/alpha`, { method: 'PUT', body: JSON.stringify({ key: 'abcdefgh12345' }) });
    assert.equal(response.status, 409);
    const body = (await response.json()) as { error: { message: string } };
    assert.match(body.error.message, /LLMFUSION_MASTER_KEY/);
  } finally {
    server.close();
  }
});

test('a key saved from the dashboard is sealed, never echoed, and can be removed', async () => {
  const { server, base } = await start({ passphrase: 'a-long-enough-passphrase' });
  try {
    const saved = await fetch(`${base}/api/keys/alpha`, { method: 'PUT', body: JSON.stringify({ key: 'sk-test-1234567890' }) });
    assert.equal(saved.status, 200);
    const savedBody = (await saved.json()) as Record<string, unknown>;
    assert.equal(savedBody.has_key, true);
    assert.equal(JSON.stringify(savedBody).includes('sk-test'), false);

    const listed = (await (await fetch(`${base}/api/keys`)).json()) as { writable: boolean; keys: Array<{ id: string; has_key: boolean }> };
    assert.equal(listed.writable, true);
    assert.equal(listed.keys.find((k) => k.id === 'alpha')?.has_key, true);

    const removed = await fetch(`${base}/api/keys/alpha`, { method: 'DELETE' });
    assert.equal(removed.status, 200);
    const removedBody = (await removed.json()) as { removed: boolean; has_key: boolean };
    assert.equal(removedBody.removed, true);
    assert.equal(removedBody.has_key, false);
  } finally {
    server.close();
  }
});

test('analytics and events fill in after a request', async () => {
  const { server, base } = await start();
  try {
    await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });

    const analytics = (await (await fetch(`${base}/api/analytics?days=7`)).json()) as { series: Array<{ date: string; requests: number; tokens: number }> };
    assert.equal(analytics.series.length, 7);
    const today = analytics.series[analytics.series.length - 1];
    assert.equal(today?.requests, 1);
    assert.equal(today?.tokens, 9);

    const events = (await (await fetch(`${base}/api/events`)).json()) as { events: Array<{ provider: string; ok: boolean }> };
    assert.equal(events.events[0]?.provider, 'alpha');
    assert.equal(events.events[0]?.ok, true);
  } finally {
    server.close();
  }
});

test('settings can be changed at runtime and are persisted', async () => {
  const { server, base, settings } = await start();
  try {
    const response = await fetch(`${base}/api/settings`, {
      method: 'PATCH',
      body: JSON.stringify({ timeout_ms: 20000, cooldown_seconds: 15 }),
    });
    assert.equal(response.status, 200);
    assert.equal(settings.get().timeout_ms, 20000);
    assert.equal(settings.get().cooldown_seconds, 15);

    const read = (await (await fetch(`${base}/api/settings`)).json()) as { settings: { timeout_ms: number } };
    assert.equal(read.settings.timeout_ms, 20000);
  } finally {
    server.close();
  }
});

test('the dashboard html is served from the same process', async () => {
  const { server, base } = await start();
  try {
    const response = await fetch(`${base}/`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /text\/html/);
    const html = await response.text();
    assert.match(html, /LLM-Fusion/);
    assert.match(html, /app\.js/);
  } finally {
    server.close();
  }
});
