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

test('a pool that is out of room this minute steps aside for one that has room', async () => {
  const providers = [
    provider('a', { priority: 1, free: { requests_per_minute: 1 } }),
    provider('b', { priority: 2, free: { requests_per_minute: 1 } }),
  ];
  const used: string[] = [];
  const router = new Router({
    providers,
    keys: new KeyStore({}),
    quota: new QuotaTracker(providers),
    fetchImpl: async (input) => {
      used.push(String(input).includes('a.test') ? 'a' : 'b');
      return okResponse('ok');
    },
  });

  await router.chat({ messages: [{ role: 'user', content: 'one' }] });
  await router.chat({ messages: [{ role: 'user', content: 'two' }] });
  assert.deepEqual(used, ['a', 'b'], 'each pool takes one, then the full one is passed over');

  const third = await router.chat({ messages: [{ role: 'user', content: 'three' }] });
  assert.equal(third.ok, false, 'with both pools full for the minute the request is refused, not forced through');
  assert.deepEqual(third.skipped.map((skip) => skip.reason), ['minute-cap', 'minute-cap']);
});

test('a request already in flight pushes the next one to another pool', async () => {
  const providers = [provider('a', { priority: 1 }), provider('b', { priority: 2 })];
  const used: string[] = [];
  let release: (() => void) | undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const router = new Router({
    providers,
    keys: new KeyStore({}),
    quota: new QuotaTracker(providers),
    fetchImpl: async (input) => {
      const id = String(input).includes('a.test') ? 'a' : 'b';
      used.push(id);
      if (id === 'a') await held;
      return okResponse('ok');
    },
  });

  const first = router.chat({ messages: [{ role: 'user', content: 'one' }] });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const second = await router.chat({ messages: [{ role: 'user', content: 'two' }] });
  release?.();
  const done = await first;
  assert.equal(done.ok, true);
  assert.equal(second.ok, true);
  assert.deepEqual(used, ['a', 'b'], 'the second request does not queue behind the busy pool');
});

test('honours a Retry-After longer than its own cooldown', async () => {
  const providers = [provider('a', { cooldown_seconds: 10 })];
  const quota = new QuotaTracker(providers);
  const router = new Router({
    providers,
    keys: new KeyStore({}),
    quota,
    fetchImpl: async () =>
      new Response(JSON.stringify({ error: { message: 'slow down' } }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '120' },
      }),
  });

  await router.chat({ messages: [{ role: 'user', content: 'hi' }] });
  const left = quota.statusFor(providers[0] as never, false).cooldown_seconds_left;
  assert.ok(left > 100 && left <= 120, `expected about 120s of rest, got ${left}s`);
});

test('reads the wait out of the error text when there is no header', async () => {
  const providers = [provider('a', { cooldown_seconds: 10 })];
  const quota = new QuotaTracker(providers);
  const router = new Router({
    providers,
    keys: new KeyStore({}),
    quota,
    fetchImpl: async () =>
      new Response(JSON.stringify({ error: { message: 'Free limit reached: 1 reply every 45 seconds. Retry after 39s.' } }), {
        status: 402,
        headers: { 'content-type': 'application/json' },
      }),
  });

  await router.chat({ messages: [{ role: 'user', content: 'hi' }] });
  const left = quota.statusFor(providers[0] as never, false).cooldown_seconds_left;
  assert.ok(left >= 39 && left <= 45, `expected the provider's 39s wait, got ${left}s`);
});

test('a provider that keeps failing rests longer each time', async () => {
  const providers = [provider('a', { cooldown_seconds: 10 })];
  let clock = Date.parse('2026-12-26T00:00:00Z');
  const quota = new QuotaTracker(providers, undefined, () => clock);
  const router = new Router({
    providers,
    keys: new KeyStore({}),
    quota,
    fetchImpl: async () => refusal(503),
  });

  await router.chat({ messages: [{ role: 'user', content: 'one' }] });
  const first = quota.statusFor(providers[0] as never, false).cooldown_seconds_left;
  clock += 60_000;
  await router.chat({ messages: [{ role: 'user', content: 'two' }] });
  const second = quota.statusFor(providers[0] as never, false).cooldown_seconds_left;
  clock += 60_000;
  await router.chat({ messages: [{ role: 'user', content: 'three' }] });
  const third = quota.statusFor(providers[0] as never, false).cooldown_seconds_left;

  assert.equal(first, 10);
  assert.equal(second, 20);
  assert.equal(third, 40);
});

test('stops failing over once the request budget is spent', async () => {
  const providers = [provider('slow', { priority: 1 }), provider('never', { priority: 2 })];
  const calls: string[] = [];
  const router = new Router({
    providers,
    keys: new KeyStore({}),
    quota: new QuotaTracker(providers),
    requestBudgetMs: 50,
    fetchImpl: async (input) => {
      calls.push(String(input));
      if (String(input).includes('slow.test')) {
        await new Promise((resolve) => setTimeout(resolve, 120));
        return refusal(503);
      }
      return okResponse('too late');
    },
  });

  const outcome = await router.chat({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(outcome.ok, false);
  assert.equal(calls.length, 1, 'the second provider is not started after the budget is gone');
  assert.equal(outcome.attempts.at(-1)?.reason, 'request budget spent');
});

test('an empty 200 is treated as a failure and the next provider answers', async () => {
  const providers = [provider('empty', { priority: 1 }), provider('real', { priority: 2 })];
  const router = new Router({
    providers,
    keys: new KeyStore({}),
    quota: new QuotaTracker(providers),
    fetchImpl: async (input) =>
      String(input).includes('empty.test')
        ? new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '   ' } }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        : okResponse('a real answer'),
  });

  const outcome = await router.chat({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.provider.id, 'real');
  assert.equal(outcome.attempts[0]?.reason, 'empty completion');
});

test('a tool call with no text is not an empty completion', async () => {
  const providers = [provider('tools', { priority: 1 })];
  const router = new Router({
    providers,
    keys: new KeyStore({}),
    quota: new QuotaTracker(providers),
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get', arguments: '{}' } }] } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
  });

  const outcome = await router.chat({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(outcome.ok, true);
  if (outcome.ok) assert.equal(outcome.provider.id, 'tools');
});

test('a provider that allows one request at a time is not given two', async () => {
  const providers = [provider('single', { priority: 1, max_concurrent: 1 })];
  let release: (() => void) | undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const router = new Router({
    providers,
    keys: new KeyStore({}),
    quota: new QuotaTracker(providers),
    fetchImpl: async () => {
      calls += 1;
      await held;
      return okResponse('ok');
    },
  });

  const first = router.chat({ messages: [{ role: 'user', content: 'one' }] });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const second = await router.chat({ messages: [{ role: 'user', content: 'two' }] });
  release?.();
  const done = await first;

  assert.equal(done.ok, true);
  assert.equal(calls, 1, 'the second request must not be sent while the first is still open');
  assert.equal(second.ok, false);
  assert.deepEqual(second.skipped, [{ provider: 'single', reason: 'busy' }]);
});

function sse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
}

async function bodyText(stream: ReadableStream<Uint8Array> | null | undefined): Promise<string> {
  if (!stream) return '';
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let out = '';
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    out += decoder.decode(next.value, { stream: true });
  }
  return out;
}

test('a stream that errors before its first token fails over to the next provider', async () => {
  const providers = [provider('badstream', { priority: 1 }), provider('goodstream', { priority: 2 })];
  const router = new Router({
    providers,
    keys: new KeyStore({}),
    quota: new QuotaTracker(providers),
    fetchImpl: async (input) =>
      String(input).includes('badstream.test')
        ? sse(['data: {"error":{"message":"upstream exploded"}}\n\n'])
        : sse(['data: {"choices":[{"delta":{"content":"hello"}}]}\n\n', 'data: [DONE]\n\n']),
  });

  const outcome = await router.chat({ stream: true, messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.provider.id, 'goodstream');
  assert.match(outcome.attempts[0]?.reason ?? '', /stream error/);
  assert.match(await bodyText(outcome.body), /hello/);
});

test('a stream that closes without sending anything fails over too', async () => {
  const providers = [provider('silent', { priority: 1 }), provider('talker', { priority: 2 })];
  const router = new Router({
    providers,
    keys: new KeyStore({}),
    quota: new QuotaTracker(providers),
    fetchImpl: async (input) =>
      String(input).includes('silent.test')
        ? sse([])
        : sse(['data: {"choices":[{"delta":{"content":"second"}}]}\n\n', 'data: [DONE]\n\n']),
  });

  const outcome = await router.chat({ stream: true, messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.provider.id, 'talker');
  assert.equal(outcome.attempts[0]?.reason, 'empty stream');
  assert.match(await bodyText(outcome.body), /second/);
});

test('an image request skips every provider that cannot read images', async () => {
  const providers = [
    provider('textonly', { priority: 1 }),
    provider('sees', { priority: 2, vision: true, vision_models: ['sees-model'] }),
  ];
  const calls: string[] = [];
  const router = new Router({
    providers,
    keys: new KeyStore({}),
    quota: new QuotaTracker(providers),
    fetchImpl: async (input) => {
      calls.push(String(input));
      return okResponse('7392');
    },
  });

  const outcome = await router.chat({
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'what digits are in this image?' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
        ],
      },
    ],
  });

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.provider.id, 'sees');
  assert.equal(calls.length, 1, 'the text-only provider was never called');
  assert.ok(outcome.skipped.some((skip) => skip.provider === 'textonly' && skip.reason === 'no-vision'));
});

test('an image request fails honestly when no provider can see, instead of sending it blind', async () => {
  const providers = [provider('textonly', { priority: 1 })];
  const calls: string[] = [];
  const router = new Router({
    providers,
    keys: new KeyStore({}),
    quota: new QuotaTracker(providers),
    fetchImpl: async (input) => {
      calls.push(String(input));
      return okResponse('I cannot see images');
    },
  });

  const outcome = await router.chat({
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }],
  });

  assert.equal(outcome.ok, false);
  assert.equal(calls.length, 0);
  assert.ok(outcome.skipped.some((skip) => skip.reason === 'no-vision'));
});

test('a pinned model that is not one of the vision ids is skipped for an image', async () => {
  const providers = [provider('mixed', { priority: 1, vision: true, vision_models: ['mixed-vision'] })];
  const calls: string[] = [];
  const router = new Router({
    providers,
    keys: new KeyStore({}),
    quota: new QuotaTracker(providers),
    fetchImpl: async (input) => {
      calls.push(String(input));
      return okResponse('7392');
    },
  });

  const blind = await router.chat({
    model: 'mixed/mixed-model',
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }],
  });
  assert.equal(blind.ok, false);
  assert.equal(calls.length, 0);

  const seeing = await router.chat({
    model: 'mixed/mixed-vision',
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }],
  });
  assert.equal(seeing.ok, true);
  assert.equal(calls.length, 1);
});

test('an image request on an entry whose default model is text uses that entry vision model', async () => {
  const providers = [provider('mixed', { priority: 1, model: 'text-default', vision: true, vision_models: ['sees-images', 'also-sees'] })];
  const bodies: Array<Record<string, unknown>> = [];
  const router = new Router({
    providers,
    keys: new KeyStore({}),
    quota: new QuotaTracker(providers),
    fetchImpl: async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')));
      return okResponse('7392');
    },
  });

  const outcome = await router.chat({
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }],
  });
  assert.equal(outcome.ok, true);
  assert.equal(bodies[0]?.model, 'sees-images');

  await router.chat({ messages: [{ role: 'user', content: 'plain text' }] });
  assert.equal(bodies[1]?.model, 'text-default', 'a text request still uses the default model');
});
