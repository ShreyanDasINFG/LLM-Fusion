import { byPriority, findProvider } from './registry.js';
import type { Attempt, ChatRequestBody, ProviderConfig } from './types.js';
import type { KeyStore } from './keystore.js';
import type { Logger } from './log.js';
import type { QuotaTracker } from './quota.js';
import { silentLogger } from './log.js';
import type { RequestEvent } from './events.js';

export interface Skip {
  provider: string;
  reason: string;
}

export interface RouteOutcomeOk {
  ok: true;
  provider: ProviderConfig;
  model: string;
  stream: boolean;
  attempts: Attempt[];
  skipped: Skip[];
  ms: number;
  text?: string;
  contentType?: string;
  body?: ReadableStream<Uint8Array> | null;
}

export interface RouteOutcomeFail {
  ok: false;
  attempts: Attempt[];
  skipped: Skip[];
}

export type RouteOutcome = RouteOutcomeOk | RouteOutcomeFail;

export interface RouterOptions {
  providers: ProviderConfig[];
  keys: KeyStore;
  quota: QuotaTracker;
  logger?: Logger;
  fetchImpl?: typeof fetch;
  defaultTimeoutMs?: number;
  defaultCooldownSeconds?: number;
  onEvent?: (event: RequestEvent) => void;
  /** When every usable provider is only cooling down, wait this long for the shortest cooldown. */
  waitForCooldownMs?: number;
}

function extractTokens(text: string): number | undefined {
  try {
    const parsed = JSON.parse(text) as { usage?: { total_tokens?: number } };
    const total = parsed.usage?.total_tokens;
    return typeof total === 'number' ? total : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Picks a provider, sends the request, and moves to the next provider when
 * one refuses, rate-limits, times out or answers with a server error.
 */
export class Router {
  private readonly providers: ProviderConfig[];
  private readonly keys: KeyStore;
  private readonly quota: QuotaTracker;
  private readonly logger: Logger;
  private readonly fetchImpl: typeof fetch;
  private defaultTimeoutMs: number;
  private defaultCooldownSeconds: number;
  private readonly onEvent?: (event: RequestEvent) => void;
  private waitForCooldownMs: number;

  constructor(options: RouterOptions) {
    this.providers = options.providers;
    this.keys = options.keys;
    this.quota = options.quota;
    this.logger = options.logger ?? silentLogger;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 45_000;
    this.defaultCooldownSeconds = options.defaultCooldownSeconds ?? 60;
    if (options.onEvent) this.onEvent = options.onEvent;
    this.waitForCooldownMs = options.waitForCooldownMs ?? 0;
  }

  setWaitForCooldown(ms: number): void {
    this.waitForCooldownMs = Math.max(0, ms);
  }

  /** Shortest remaining cooldown among candidates that are otherwise usable. */
  private shortestCooldownMs(body: ChatRequestBody): number {
    let shortest = Number.POSITIVE_INFINITY;
    for (const provider of this.candidates(body.model)) {
      const key = this.keys.get(provider);
      const decision = this.quota.decision(provider, key !== undefined);
      if (decision.ok) return 0;
      if (decision.reason === 'cooldown' && decision.detail) {
        const seconds = Number(decision.detail.replace(/[^0-9]/g, ''));
        if (Number.isFinite(seconds)) shortest = Math.min(shortest, seconds * 1000);
      }
    }
    return Number.isFinite(shortest) ? shortest : Number.POSITIVE_INFINITY;
  }

  /** Applies operator settings changed at runtime, without a restart. */
  setDefaults(defaults: { timeout_ms?: number; cooldown_seconds?: number }): void {
    if (typeof defaults.timeout_ms === 'number' && defaults.timeout_ms >= 1000) this.defaultTimeoutMs = defaults.timeout_ms;
    if (typeof defaults.cooldown_seconds === 'number' && defaults.cooldown_seconds >= 0) {
      this.defaultCooldownSeconds = defaults.cooldown_seconds;
    }
  }

  private emit(event: RequestEvent): void {
    if (this.onEvent) this.onEvent(event);
  }

  /** Providers to try, in order. A "provider/model" model id pins one provider. */
  candidates(model?: string): ProviderConfig[] {
    const ordered = byPriority(this.providers);
    if (typeof model === 'string' && model.includes('/')) {
      const prefix = model.slice(0, model.indexOf('/'));
      const pinned = findProvider(ordered, prefix);
      if (pinned) return [pinned];
    }
    return ordered;
  }

  modelFor(provider: ProviderConfig, requested?: string): string {
    if (typeof requested === 'string' && requested.startsWith(`${provider.id}/`)) {
      return requested.slice(provider.id.length + 1);
    }
    return provider.model;
  }

  async chat(body: ChatRequestBody): Promise<RouteOutcome> {
    const first = await this.attempt(body);
    if (first.ok || this.waitForCooldownMs <= 0) return first;
    // Nothing was ready, but a free tier may be about to come back: wait once, then retry.
    const wait = this.shortestCooldownMs(body);
    if (!Number.isFinite(wait) || wait <= 0 || wait > this.waitForCooldownMs) return first;
    this.logger.info('waiting_for_cooldown', { wait_ms: wait });
    await new Promise((resolve) => setTimeout(resolve, wait + 250));
    const second = await this.attempt(body);
    return second.ok ? second : { ...second, skipped: [...first.skipped, ...second.skipped], attempts: [...first.attempts, ...second.attempts] };
  }

  private async attempt(body: ChatRequestBody): Promise<RouteOutcome> {
    const attempts: Attempt[] = [];
    const skipped: Skip[] = [];
    const stream = body.stream === true;

    for (const provider of this.candidates(body.model)) {
      const key = this.keys.get(provider);
      const decision = this.quota.decision(provider, key !== undefined);
      if (!decision.ok) {
        skipped.push({ provider: provider.id, reason: decision.reason ?? 'unavailable' });
        continue;
      }

      const model = this.modelFor(provider, body.model);
      const started = Date.now();
      const timeout = provider.timeout_ms ?? this.defaultTimeoutMs;
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (key) headers.authorization = `Bearer ${key}`;

      let response: Response;
      try {
        response = await this.fetchImpl(provider.base_url, {
          method: 'POST',
          headers,
          body: JSON.stringify({ ...body, model }),
          signal: AbortSignal.timeout(timeout),
        });
      } catch (error) {
        const reason = `network: ${(error as Error).name || (error as Error).message}`;
        const cooldown = provider.cooldown_seconds ?? this.defaultCooldownSeconds;
        this.quota.recordFailure(provider, reason, cooldown);
        attempts.push({ provider: provider.id, ok: false, reason, ms: Date.now() - started });
        this.logger.info('provider_failed', { provider: provider.id, reason, ms: Date.now() - started });
        this.emit({ ts: new Date().toISOString(), provider: provider.id, ok: false, status: 0, ms: Date.now() - started, reason });
        continue;
      }

      if (!response.ok) {
        let detail = '';
        try {
          detail = (await response.text()).slice(0, 200);
        } catch {
          detail = '';
        }
        const reason = `http ${response.status}${detail ? `: ${detail.replace(/\s+/g, ' ')}` : ''}`;
        const retryable = response.status === 402 || response.status === 429 || response.status >= 500;
        const cooldown = retryable ? (provider.cooldown_seconds ?? this.defaultCooldownSeconds) : 10;
        this.quota.recordFailure(provider, reason, cooldown);
        attempts.push({ provider: provider.id, ok: false, reason, ms: Date.now() - started });
        this.logger.info('provider_failed', { provider: provider.id, reason, ms: Date.now() - started });
        this.emit({ ts: new Date().toISOString(), provider: provider.id, ok: false, status: response.status, ms: Date.now() - started, reason });
        continue;
      }

      const ms = Date.now() - started;
      attempts.push({ provider: provider.id, ok: true, ms });
      this.logger.info('provider_ok', { provider: provider.id, model, stream, ms });
      this.emit({ ts: new Date().toISOString(), provider: provider.id, ok: true, status: response.status, ms, model });

      if (stream) {
        this.quota.recordSuccess(provider);
        return {
          ok: true,
          provider,
          model,
          stream: true,
          attempts,
          skipped,
          ms,
          body: response.body,
          contentType: response.headers.get('content-type') ?? 'text/event-stream',
        };
      }

      const text = await response.text();
      this.quota.recordSuccess(provider, { total: extractTokens(text) });
      return {
        ok: true,
        provider,
        model,
        stream: false,
        attempts,
        skipped,
        ms,
        text,
        contentType: response.headers.get('content-type') ?? 'application/json',
      };
    }

    this.logger.info('all_providers_failed', { attempts, skipped });
    return { ok: false, attempts, skipped };
  }
}
