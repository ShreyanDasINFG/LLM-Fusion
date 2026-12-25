import test from 'node:test';
import assert from 'node:assert/strict';
import { ResponseCache } from '../src/core/cache.js';

const body = { messages: [{ role: 'user', content: 'what is an api?' }] };

test('an identical request is served from cache until it expires', () => {
  let now = 1_000;
  const cache = new ResponseCache(1_000, 10, () => now);
  assert.equal(cache.get(body), undefined);
  cache.set(body, { text: 'answer', contentType: 'application/json', provider: 'alpha' });

  const hit = cache.get(body);
  assert.equal(hit?.text, 'answer');
  assert.equal(hit?.provider, 'alpha');

  now += 1_001;
  assert.equal(cache.get(body), undefined, 'expired entries are not served');
  assert.equal(cache.stats().hits, 1);
  assert.equal(cache.stats().misses, 2);
});

test('different messages or parameters do not share an entry', () => {
  const cache = new ResponseCache(60_000);
  cache.set(body, { text: 'a', contentType: 'application/json', provider: 'alpha' });
  assert.equal(cache.get({ messages: [{ role: 'user', content: 'something else' }] }), undefined);
  assert.equal(cache.get({ ...body, temperature: 0.9 }), undefined);
  assert.equal(cache.get(body)?.text, 'a');
});

test('the cache is bounded and can be cleared', () => {
  const cache = new ResponseCache(60_000, 2);
  for (const text of ['one', 'two', 'three']) {
    cache.set({ messages: [{ role: 'user', content: text }] }, { text, contentType: 'application/json', provider: 'alpha' });
  }
  assert.equal(cache.stats().entries, 2);
  cache.clear();
  assert.equal(cache.stats().entries, 0);
});
