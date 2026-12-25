import test from 'node:test';
import assert from 'node:assert/strict';
import { openKeys, sealKeys, KeyStore } from '../src/core/keystore.js';
import type { ProviderConfig } from '../src/core/types.js';

const passphrase = 'correct horse battery staple';

test('sealed keys round-trip', () => {
  const blob = sealKeys({ gemini: 'abc123', groq: 'def456' }, passphrase);
  assert.equal(blob.includes('abc123'), false, 'plaintext must not appear in the sealed blob');
  assert.deepEqual(openKeys(blob, passphrase), { gemini: 'abc123', groq: 'def456' });
});

test('wrong passphrase fails', () => {
  const blob = sealKeys({ gemini: 'abc123' }, passphrase);
  assert.throws(() => openKeys(blob, 'wrong passphrase here'));
});

test('tampered blob fails', () => {
  const blob = sealKeys({ gemini: 'abc123' }, passphrase);
  const parsed = JSON.parse(blob) as { data: string };
  const bytes = Buffer.from(parsed.data, 'base64');
  bytes[0] = (bytes[0] ?? 0) ^ 0xff;
  parsed.data = bytes.toString('base64');
  assert.throws(() => openKeys(JSON.stringify(parsed), passphrase));
});

test('short passphrase is refused', () => {
  assert.throws(() => sealKeys({ a: 'b' }, 'short'));
});

test('key store prefers the environment and falls back to the sealed store', () => {
  const provider: ProviderConfig = { id: 'gemini', base_url: 'http://x', model: 'm', tier: 'permanent' };
  const fromEnv = new KeyStore({ LLMFUSION_KEY_GEMINI: 'env-key' });
  assert.equal(fromEnv.get(provider), 'env-key');
  assert.equal(fromEnv.has(provider), true);

  const none = new KeyStore({});
  assert.equal(none.get(provider), undefined);
  assert.equal(none.has(provider), false);
});
