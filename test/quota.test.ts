import test from 'node:test';
import assert from 'node:assert/strict';
import { QuotaTracker } from '../src/core/quota.js';
import type { ProviderConfig } from '../src/core/types.js';

const day = 86_400_000;

function provider(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return { id: 'p1', base_url: 'http://x', model: 'm', tier: 'permanent', ...overrides };
}

test('daily cap blocks the provider once it is reached', () => {
  let now = Date.parse('2026-12-25T10:00:00Z');
  const p = provider({ free: { requests_per_day: 2 } });
  const quota = new QuotaTracker([p], undefined, () => now);
  assert.equal(quota.decision(p, true).ok, true);
  quota.recordSuccess(p);
  quota.recordSuccess(p);
  const decision = quota.decision(p, true);
  assert.equal(decision.ok, false);
  assert.equal(decision.reason, 'daily-cap');
});

test('the counter resets on the next UTC day', () => {
  let now = Date.parse('2026-12-25T23:00:00Z');
  const p = provider({ free: { requests_per_day: 1 } });
  const quota = new QuotaTracker([p], undefined, () => now);
  quota.recordSuccess(p);
  assert.equal(quota.decision(p, true).reason, 'daily-cap');
  now += 2 * 60 * 60 * 1000;
  assert.equal(quota.decision(p, true).ok, true);
});

test('minute cap is enforced', () => {
  const now = Date.parse('2026-12-25T10:00:00Z');
  const p = provider({ free: { requests_per_minute: 1 } });
  const quota = new QuotaTracker([p], undefined, () => now);
  quota.recordSuccess(p);
  assert.equal(quota.decision(p, true).reason, 'minute-cap');
});

test('a trial expires; a permanent free tier does not', () => {
  const start = Date.parse('2026-12-01T00:00:00Z');
  let now = start;
  const trial = provider({ id: 'trial', tier: 'trial', free: { credits_usd: 5, credit_valid_days: 30 } });
  const permanent = provider({ id: 'free', tier: 'permanent' });
  const quota = new QuotaTracker([trial, permanent], undefined, () => now);
  quota.recordSuccess(trial);
  quota.recordSuccess(permanent);

  now = start + 29 * day;
  assert.equal(quota.decision(trial, true).ok, true);

  now = start + 31 * day;
  assert.equal(quota.decision(trial, true).reason, 'trial-expired');
  assert.equal(quota.decision(permanent, true).ok, true);

  const status = quota.statusFor(trial, true);
  assert.equal(status.tier, 'trial');
  assert.equal(status.trial?.days_left, 0);
  assert.ok(status.trial?.expires_at);
});

test('failures set a cooldown that then blocks the provider', () => {
  const now = Date.parse('2026-12-25T10:00:00Z');
  const p = provider();
  const quota = new QuotaTracker([p], undefined, () => now);
  quota.recordFailure(p, 'http 429', 60);
  assert.equal(quota.decision(p, true).reason, 'cooldown');
  assert.equal(quota.statusFor(p, true).consecutive_failures, 1);
});

test('a provider with no key is not usable unless it is keyless', () => {
  const p = provider({ api_key_env: 'LLMFUSION_KEY_P1' });
  const quota = new QuotaTracker([p]);
  assert.equal(quota.decision(p, false).reason, 'no-key');
  const keyless = provider({ id: 'k', keyless: true });
  assert.equal(quota.decision(keyless, false).ok, true);
});

test('status separates permanent tiers from trial credits', () => {
  const quota = new QuotaTracker([provider({ id: 'a' }), provider({ id: 'b', tier: 'trial', free: { credit_valid_days: 7 } })]);
  const snapshot = quota.snapshot(() => true);
  assert.deepEqual(snapshot.permanent.map((s) => s.id), ['a']);
  assert.deepEqual(snapshot.trial.map((s) => s.id), ['b']);
});

test('a per-model limit gives each model its own bucket', () => {
  const provider: ProviderConfig = {
    id: 'permodel',
    base_url: 'http://permodel.test/v1',
    model: 'a',
    models: ['a', 'b'],
    keyless: true,
    tier: 'permanent',
    limits_per: 'model',
    free: { requests_per_minute: 1 },
  };
  const quota = new QuotaTracker([provider]);

  assert.equal(quota.decision(provider, false, 'a').ok, true);
  quota.recordSuccess(provider, { total: 5 }, 'a');
  assert.equal(quota.decision(provider, false, 'a').reason, 'minute-cap');
  assert.equal(quota.decision(provider, false, 'b').ok, true, 'the second model has its own allowance');

  quota.recordSuccess(provider, { total: 7 }, 'b');
  assert.equal(quota.decision(provider, false, 'b').reason, 'minute-cap');

  const status = quota.statusFor(provider, false);
  assert.equal(status.requests_today, 2, 'the entry as a whole still reports both models');
  assert.equal(status.tokens_this_month, 12);
});

test('a provider-level limit is not split by model', () => {
  const provider: ProviderConfig = {
    id: 'perprovider',
    base_url: 'http://perprovider.test/v1',
    model: 'a',
    models: ['a', 'b'],
    keyless: true,
    tier: 'permanent',
    free: { requests_per_minute: 1 },
  };
  const quota = new QuotaTracker([provider]);

  quota.recordSuccess(provider, { total: 5 }, 'a');
  assert.equal(quota.decision(provider, false, 'b').reason, 'minute-cap', 'one pool, one allowance');
});
