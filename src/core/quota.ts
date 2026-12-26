import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ProviderConfig, ProviderUsageState } from './types.js';

export type BlockReason =
  | 'disabled'
  | 'no-key'
  | 'trial-expired'
  | 'daily-cap'
  | 'minute-cap'
  | 'monthly-token-cap'
  | 'cooldown';

export interface Decision {
  ok: boolean;
  reason?: BlockReason;
  detail?: string;
}

export interface ProviderStatus {
  id: string;
  tier: 'permanent' | 'trial';
  enabled: boolean;
  ready: boolean;
  blocked_by?: BlockReason;
  detail?: string;
  requests_today: number;
  requests_per_day: number | null;
  requests_last_minute: number;
  requests_per_minute: number | null;
  tokens_this_month: number;
  tokens_per_month: number | null;
  cooldown_seconds_left: number;
  consecutive_failures: number;
  last_error?: string;
  trial?: { credits_usd: number | null; days_valid: number | null; days_left: number | null; expires_at: string | null };
}

const DAY_MS = 86_400_000;

export function dayKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function minuteKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 16);
}

export function monthKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 7);
}

function freshState(now: number): ProviderUsageState {
  return {
    day: dayKey(now),
    requests: 0,
    prompt_tokens: 0,
    completion_tokens: 0,
    consecutive_failures: 0,
    cooldown_until: 0,
    minute: minuteKey(now),
    minute_requests: 0,
    month: monthKey(now),
    month_tokens: 0,
  };
}

/**
 * Local accounting of what each provider has been asked for.
 * It is not provider-reported quota: it tracks our own requests and tokens
 * against the free limits written in providers.json, and it keeps the
 * permanent/trial distinction honest (a trial expires, a free tier does not).
 */
export interface HistoryPoint {
  date: string;
  requests: number;
  tokens: number;
  by_provider: Record<string, { requests: number; tokens: number }>;
}

const HISTORY_DAYS = 35;

export class QuotaTracker {
  private state: Record<string, ProviderUsageState> = {};
  private history: Record<string, Record<string, { requests: number; tokens: number }>> = {};

  constructor(
    private readonly providers: ProviderConfig[],
    private readonly statePath?: string,
    private readonly now: () => number = Date.now,
  ) {
    this.load();
  }

  /**
   * Where this provider's counters live. Most providers limit the whole
   * account, so one bucket per entry is right. A few - OVHcloud is the example -
   * limit per IP *and per model*, so each model id gets its own bucket and the
   * entry as a whole can serve more than the per-model number suggests.
   */
  private bucketFor(provider: ProviderConfig, model?: string): string {
    if (provider.limits_per === 'model' && model) return `${provider.id}::${model}`;
    return provider.id;
  }

  /** Every counter bucket that belongs to this provider. */
  private bucketsOf(id: string): ProviderUsageState[] {
    const out: ProviderUsageState[] = [];
    for (const [key, value] of Object.entries(this.state)) {
      if (key === id || key.startsWith(`${id}::`)) out.push(value);
    }
    return out;
  }

  private entry(id: string): ProviderUsageState {
    const now = this.now();
    const existing = this.state[id];
    if (!existing) {
      const created = freshState(now);
      this.state[id] = created;
      return created;
    }
    if (existing.day !== dayKey(now)) {
      existing.day = dayKey(now);
      existing.requests = 0;
      existing.prompt_tokens = 0;
      existing.completion_tokens = 0;
    }
    if (existing.minute !== minuteKey(now)) {
      existing.minute = minuteKey(now);
      existing.minute_requests = 0;
    }
    if (existing.month !== monthKey(now)) {
      existing.month = monthKey(now);
      existing.month_tokens = 0;
    }
    return existing;
  }

  decision(provider: ProviderConfig, hasKey: boolean, model?: string): Decision {
    if (provider.enabled === false) return { ok: false, reason: 'disabled' };
    if (!provider.keyless && !hasKey) return { ok: false, reason: 'no-key' };

    const now = this.now();
    const state = this.entry(this.bucketFor(provider, model));
    if (state.cooldown_until > now) {
      return { ok: false, reason: 'cooldown', detail: `${Math.ceil((state.cooldown_until - now) / 1000)}s left` };
    }

    const trialExpiry = this.trialExpiry(provider, state);
    if (trialExpiry !== null && trialExpiry <= now) {
      return { ok: false, reason: 'trial-expired', detail: new Date(trialExpiry).toISOString() };
    }

    const perDay = provider.free?.requests_per_day ?? null;
    if (perDay !== null && state.requests >= perDay) {
      return { ok: false, reason: 'daily-cap', detail: `${state.requests}/${perDay}` };
    }

    const perMinute = provider.free?.requests_per_minute ?? null;
    const usedMinute = state.minute_requests ?? 0;
    if (perMinute !== null && usedMinute >= perMinute) {
      return { ok: false, reason: 'minute-cap', detail: `${usedMinute}/${perMinute}` };
    }

    const perMonth = provider.free?.tokens_per_month ?? null;
    const usedMonth = state.month_tokens ?? 0;
    if (perMonth !== null && usedMonth >= perMonth) {
      return { ok: false, reason: 'monthly-token-cap', detail: `${usedMonth}/${perMonth}` };
    }

    return { ok: true };
  }

  private trialExpiry(provider: ProviderConfig, state: ProviderUsageState): number | null {
    if (provider.tier !== 'trial') return null;
    const days = provider.free?.credit_valid_days ?? null;
    if (days === null || days === undefined) return null;
    if (!state.first_used_at) return null;
    return Date.parse(state.first_used_at) + days * DAY_MS;
  }

  recordSuccess(provider: ProviderConfig, tokens?: { total?: number }, model?: string): void {
    const now = this.now();
    const state = this.entry(this.bucketFor(provider, model));
    state.requests += 1;
    state.minute_requests = (state.minute_requests ?? 0) + 1;
    state.consecutive_failures = 0;
    state.last_used_at = new Date(now).toISOString();
    if (!state.first_used_at) state.first_used_at = state.last_used_at;
    let added = 0;
    if (typeof tokens?.total === 'number' && Number.isFinite(tokens.total)) {
      added = tokens.total;
      state.month_tokens = (state.month_tokens ?? 0) + added;
    }
    const day = dayKey(now);
    const bucket = (this.history[day] ??= {});
    const entry = (bucket[provider.id] ??= { requests: 0, tokens: 0 });
    entry.requests += 1;
    entry.tokens += added;
    this.save();
  }

  recordFailure(provider: ProviderConfig, reason: string, cooldownSeconds: number, model?: string): void {
    const now = this.now();
    const state = this.entry(this.bucketFor(provider, model));
    state.consecutive_failures += 1;
    state.cooldown_until = now + cooldownSeconds * 1000;
    state.last_error = reason.slice(0, 200);
    this.save();
  }

  /**
   * Requests this provider can still take in the current minute.
   * Number.POSITIVE_INFINITY when the catalogue sets no per-minute limit.
   */
  minuteHeadroom(provider: ProviderConfig, model?: string): number {
    const perMinute = provider.free?.requests_per_minute ?? null;
    if (perMinute === null) return Number.POSITIVE_INFINITY;
    const used = this.state[this.bucketFor(provider, model)]?.minute_requests ?? 0;
    return Math.max(0, perMinute - used);
  }

  /** When this provider last answered, as epoch ms; 0 when it has never been used. */
  lastUsedAt(id: string): number {
    let newest = 0;
    for (const bucket of this.bucketsOf(id)) {
      if (!bucket.last_used_at) continue;
      const parsed = Date.parse(bucket.last_used_at);
      if (Number.isFinite(parsed)) newest = Math.max(newest, parsed);
    }
    return newest;
  }

  /** The worst run of consecutive failures across this provider's buckets. */
  consecutiveFailures(id: string): number {
    let worst = 0;
    for (const bucket of this.bucketsOf(id)) worst = Math.max(worst, bucket.consecutive_failures);
    return worst;
  }

  /** True when every bucket this provider has is cooling down right now. */
  private allCooling(provider: ProviderConfig, now: number): boolean {
    const buckets = this.bucketsOf(provider.id);
    if (buckets.length === 0) return false;
    return buckets.every((bucket) => bucket.cooldown_until > now);
  }

  statusFor(provider: ProviderConfig, hasKey: boolean): ProviderStatus {
    const state = this.entry(provider.id);
    const decision = this.decision(provider, hasKey);
    const now = this.now();
    const buckets = this.bucketsOf(provider.id);
    const requestsToday = buckets.reduce((sum, bucket) => sum + bucket.requests, 0);
    const minuteRequests = buckets.reduce((sum, bucket) => sum + (bucket.minute_requests ?? 0), 0);
    const monthTokens = buckets.reduce((sum, bucket) => sum + (bucket.month_tokens ?? 0), 0);
    const cooldownLeft = buckets.reduce((longest, bucket) => Math.max(longest, bucket.cooldown_until), 0);
    const expiry = this.trialExpiry(provider, state);
    const status: ProviderStatus = {
      id: provider.id,
      tier: provider.tier,
      enabled: provider.enabled !== false,
      ready: decision.ok,
      requests_today: provider.limits_per === 'model' ? requestsToday : state.requests,
      requests_per_day: provider.free?.requests_per_day ?? null,
      requests_last_minute: provider.limits_per === 'model' ? minuteRequests : (state.minute_requests ?? 0),
      requests_per_minute: provider.free?.requests_per_minute ?? null,
      tokens_this_month: provider.limits_per === 'model' ? monthTokens : (state.month_tokens ?? 0),
      tokens_per_month: provider.free?.tokens_per_month ?? null,
      cooldown_seconds_left: Math.max(0, Math.ceil(((provider.limits_per === 'model' ? cooldownLeft : state.cooldown_until) - now) / 1000)),
      consecutive_failures: provider.limits_per === 'model' ? this.consecutiveFailures(provider.id) : state.consecutive_failures,
    };
    if (decision.reason) status.blocked_by = decision.reason;
    if (decision.detail) status.detail = decision.detail;
    if (state.last_error) status.last_error = state.last_error;
    if (provider.tier === 'trial') {
      status.trial = {
        credits_usd: provider.free?.credits_usd ?? null,
        days_valid: provider.free?.credit_valid_days ?? null,
        days_left: expiry === null ? null : Math.max(0, Math.ceil((expiry - now) / DAY_MS)),
        expires_at: expiry === null ? null : new Date(expiry).toISOString(),
      };
    }
    return status;
  }

  /** Daily request and token totals, oldest first, one point per day including empty days. */
  historySeries(days = 14): HistoryPoint[] {
    const now = this.now();
    const points: HistoryPoint[] = [];
    for (let i = days - 1; i >= 0; i -= 1) {
      const date = dayKey(now - i * DAY_MS);
      const bucket = this.history[date] ?? {};
      let requests = 0;
      let tokens = 0;
      for (const value of Object.values(bucket)) {
        requests += value.requests;
        tokens += value.tokens;
      }
      points.push({ date, requests, tokens, by_provider: bucket });
    }
    return points;
  }

  totalsToday(): { requests: number; tokens: number } {
    const bucket = this.history[dayKey(this.now())] ?? {};
    let requests = 0;
    let tokens = 0;
    for (const value of Object.values(bucket)) {
      requests += value.requests;
      tokens += value.tokens;
    }
    return { requests, tokens };
  }

  snapshot(hasKey: (provider: ProviderConfig) => boolean): { permanent: ProviderStatus[]; trial: ProviderStatus[] } {
    const all = this.providers.map((p) => this.statusFor(p, hasKey(p)));
    return {
      permanent: all.filter((s) => s.tier === 'permanent'),
      trial: all.filter((s) => s.tier === 'trial'),
    };
  }

  private load(): void {
    if (!this.statePath || !existsSync(this.statePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.statePath, 'utf8')) as {
        providers?: Record<string, ProviderUsageState>;
        history?: Record<string, Record<string, { requests: number; tokens: number }>>;
      };
      this.state = parsed.providers ?? {};
      this.history = parsed.history ?? {};
    } catch {
      this.state = {};
    }
  }

  save(): void {
    if (!this.statePath) return;
    try {
      mkdirSync(dirname(this.statePath), { recursive: true });
      const cutoff = dayKey(this.now() - HISTORY_DAYS * DAY_MS);
      for (const date of Object.keys(this.history)) {
        if (date < cutoff) delete this.history[date];
      }
      writeFileSync(
        this.statePath,
        JSON.stringify({ updated_at: new Date(this.now()).toISOString(), providers: this.state, history: this.history }, null, 1),
      );
    } catch {
      // A failed write must not take the server down; counters are best effort.
    }
  }
}
