import { byPriority, findProvider } from './registry.js';
import type { Attempt, ChatRequestBody, ProviderConfig } from './types.js';
import type { KeyStore } from './keystore.js';
import type { Logger } from './log.js';
import type { QuotaTracker } from './quota.js';
import { silentLogger } from './log.js';
import type { RequestEvent } from './events.js';

/**
 * Some free gateways refuse a request that arrives with no User-Agent at all
 * (VLM Run returns 429 before it even spends the caller's bucket), so every
 * upstream call names itself.
 */
export const USER_AGENT = 'llm-fusion (+https://github.com/ShreyanDasINFG/LLM-Fusion)';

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
  /** Ceiling for a backoff cooldown, however many failures pile up. */
  maxCooldownSeconds?: number;
  /** How long one client request may spend trying providers before it gives up. */
  requestBudgetMs?: number;
  onEvent?: (event: RequestEvent) => void;
  /** When every usable provider is only cooling down, wait this long for the shortest cooldown. */
  waitForCooldownMs?: number;
}

/** The wait a provider asked for, from its Retry-After header or its error text. */
export function retryAfterSeconds(response: Response, detail: string): number | null {
  const header = response.headers.get('retry-after');
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds > 0) return Math.ceil(seconds);
    const date = Date.parse(header);
    if (Number.isFinite(date)) {
      const delta = Math.ceil((date - Date.now()) / 1000);
      if (delta > 0) return delta;
    }
  }
  const match = /(?:retry|try again)\s+(?:after|in)\s+(\d+)\s*s/i.exec(detail);
  if (match?.[1]) return Number(match[1]);
  return null;
}

/**
 * A 200 with nothing in it is not an answer. Free pools occasionally return an
 * empty completion (a reasoning model that spent its whole budget thinking, or
 * a flaky upstream), and passing that on to the caller looks like the router
 * silently failed. A response that carries tool calls is not empty.
 */
export function isEmptyCompletion(text: string): boolean {
  let parsed: { choices?: { message?: { content?: unknown; tool_calls?: unknown; function_call?: unknown } }[] };
  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch {
    return false;
  }
  const message = parsed.choices?.[0]?.message;
  if (!message) return false;
  if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) return false;
  if (message.function_call) return false;
  const content = message.content;
  if (typeof content === 'string') return content.trim().length === 0;
  if (Array.isArray(content)) return content.length === 0;
  return content === null || content === undefined;
}

/**
 * A streaming reply can fail after its headers say 200: the provider sends an
 * error frame, or closes without sending anything. Until the first real chunk
 * arrives nothing has been shown to the caller, so that is still a failover;
 * after it, the only honest thing is to end the stream with an error event.
 */
export function streamStartsWithError(text: string): boolean {
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const parsed = JSON.parse(payload) as { error?: unknown; choices?: unknown };
      if (parsed.error && !parsed.choices) return true;
    } catch {
      // A partial JSON frame is not an error; it is a chunk boundary.
    }
  }
  return false;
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
  private maxCooldownSeconds: number;
  private requestBudgetMs: number;
  /** Requests currently waiting on each provider, used to spread load. */
  private readonly inflight = new Map<string, number>();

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
    this.maxCooldownSeconds = options.maxCooldownSeconds ?? 900;
    this.requestBudgetMs = options.requestBudgetMs ?? 30_000;
  }

  setWaitForCooldown(ms: number): void {
    this.waitForCooldownMs = Math.max(0, ms);
  }

  /**
   * How long until the soonest of the usable providers is ready again.
   * A cooldown ends when it ends; a per-minute limit clears at the next minute.
   */
  private shortestCooldownMs(body: ChatRequestBody): number {
    let shortest = Number.POSITIVE_INFINITY;
    const untilNextMinute = 60_000 - (Date.now() % 60_000);
    for (const provider of this.candidates(body.model)) {
      const key = this.keys.get(provider);
      const decision = this.quota.decision(provider, key !== undefined, this.modelFor(provider, body.model));
      if (decision.ok) return 0;
      if (decision.reason === 'cooldown' && decision.detail) {
        const seconds = Number(decision.detail.replace(/[^0-9]/g, ''));
        if (Number.isFinite(seconds)) shortest = Math.min(shortest, seconds * 1000);
      } else if (decision.reason === 'minute-cap') {
        shortest = Math.min(shortest, untilNextMinute);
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

  /**
   * Which provider a request should try first.
   *
   * Priority is the catalogue's statement of preference, so it leads; the only
   * thing allowed to overturn it is a pool that is already busy, which steps
   * aside so one slow answer does not queue every request behind it. A pool at
   * its per-minute limit never reaches here - the quota check skips it first.
   *
   * Two other orders were measured on the 50-request burst and dropped: even
   * rotation scored 36% because it handed bursts to pools limited to three a
   * minute, and ranking by free headroom let a pool with no per-minute limit
   * outrank the catalogue's own preference, which sent every request to a
   * relay that was never meant to be first.
   */
  rotation(model?: string): ProviderConfig[] {
    const candidates = this.candidates(model);
    if (candidates.length <= 1) return candidates;
    return [...candidates].sort((a, b) => {
      const inflight = (this.inflight.get(a.id) ?? 0) - (this.inflight.get(b.id) ?? 0);
      if (inflight !== 0) return inflight;
      const priority = (a.priority ?? 100) - (b.priority ?? 100);
      if (priority !== 0) return priority;
      return this.quota.lastUsedAt(a.id) - this.quota.lastUsedAt(b.id);
    });
  }

  /**
   * How long a provider should rest after this failure: the provider's own
   * cooldown, doubled for each consecutive failure, and never shorter than a
   * Retry-After the provider asked for.
   */
  private cooldownFor(provider: ProviderConfig, retryAfterSeconds: number | null): number {
    const base = provider.cooldown_seconds ?? this.defaultCooldownSeconds;
    const failures = this.quota.consecutiveFailures(provider.id) + 1;
    const backoff = base * Math.min(2 ** Math.max(0, failures - 1), 8);
    return Math.min(Math.max(retryAfterSeconds ?? 0, backoff), this.maxCooldownSeconds);
  }

  /**
   * Reads the first chunk of a stream before handing it to the caller. If the
   * provider errored, timed out or sent nothing, nothing has been shown yet and
   * the request can still fail over. Once a chunk is in hand, the returned
   * stream replays it and then pumps the rest, turning a later failure into an
   * error event instead of a silently truncated answer.
   */
  private async openStream(
    response: Response,
    provider: ProviderConfig,
  ): Promise<{ ok: true; body: ReadableStream<Uint8Array> } | { ok: false; reason: string }> {
    const reader = response.body?.getReader();
    if (!reader) return { ok: false, reason: 'empty stream' };
    const startBudget = Math.min(provider.timeout_ms ?? this.defaultTimeoutMs, 20_000);

    const started = await (async (): Promise<{ ok: true; chunk: Uint8Array } | { ok: false; reason: string }> => {
      try {
        const timer = new Promise<never>((_, reject) => {
          const handle = setTimeout(() => reject(new Error('no first chunk')), startBudget);
          (handle as unknown as { unref?: () => void }).unref?.();
        });
        const read = await Promise.race([reader.read(), timer]);
        if (read.done || !read.value || read.value.length === 0) {
          await reader.cancel().catch(() => undefined);
          return { ok: false, reason: 'empty stream' };
        }
        return { ok: true, chunk: read.value };
      } catch (error) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, reason: `stream: ${(error as Error).message}` };
      }
    })();
    if (!started.ok) return started;

    const head = new TextDecoder().decode(started.chunk);
    if (streamStartsWithError(head)) {
      await reader.cancel().catch(() => undefined);
      return { ok: false, reason: `stream error: ${head.slice(0, 120).replace(/\s+/g, ' ')}` };
    }

    const chunk = started.chunk;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk);
      },
      async pull(controller) {
        try {
          const next = await reader.read();
          if (next.done) {
            controller.close();
            return;
          }
          if (next.value) controller.enqueue(next.value);
        } catch {
          controller.enqueue(
            new TextEncoder().encode(
              `data: ${JSON.stringify({ error: { message: 'upstream stream failed', type: 'upstream_stream_error' } })}\n\n`,
            ),
          );
          controller.close();
        }
      },
      async cancel(reason) {
        await reader.cancel(reason).catch(() => undefined);
      },
    });
    return { ok: true, body };
  }

  modelFor(provider: ProviderConfig, requested?: string, needsImages = false): string {
    if (typeof requested === 'string' && requested.startsWith(`${provider.id}/`)) {
      return requested.slice(provider.id.length + 1);
    }
    // A pinned id wins. Otherwise an image request uses the entry's vision model,
    // so an entry whose default is text can still serve the image.
    if (needsImages && provider.vision === true && provider.vision_models?.length) {
      return provider.vision_models[0]!;
    }
    return provider.model;
  }

  async chat(body: ChatRequestBody): Promise<RouteOutcome> {
    const first = await this.attempt(body);
    if (first.ok || this.waitForCooldownMs <= 0) return first;
    // Nothing was ready, but a free tier may be about to come back: wait once, then retry.
    // The wait never outlives the request budget, so a caller is not left hanging.
    const allowed = Math.min(this.waitForCooldownMs, this.requestBudgetMs);
    const wait = this.shortestCooldownMs(body);
    if (!Number.isFinite(wait) || wait <= 0 || wait > allowed) return first;
    this.logger.info('waiting_for_cooldown', { wait_ms: wait });
    await new Promise((resolve) => setTimeout(resolve, wait + 250));
    const second = await this.attempt(body);
    return second.ok ? second : { ...second, skipped: [...first.skipped, ...second.skipped], attempts: [...first.attempts, ...second.attempts] };
  }

  /** True when any message carries an image part, in either OpenAI shape. */
  private wantsImages(body: ChatRequestBody): boolean {
    return body.messages.some((message) => {
      if (!Array.isArray(message.content)) return false;
      return (message.content as Array<{ type?: string }>).some(
        (part) => part !== null && typeof part === 'object' && (part.type === 'image_url' || part.type === 'input_image'),
      );
    });
  }

  /** Whether this provider may be handed an image: only entries that proved they read one. */
  private canReadImages(provider: ProviderConfig, model: string): boolean {
    if (provider.vision !== true) return false;
    const listed = provider.vision_models;
    if (!listed || listed.length === 0) return true;
    return listed.includes(model);
  }

  private async attempt(body: ChatRequestBody): Promise<RouteOutcome> {
    const attempts: Attempt[] = [];
    const skipped: Skip[] = [];
    const stream = body.stream === true;
    const needsImages = this.wantsImages(body);
    const deadline = Date.now() + this.requestBudgetMs;

    for (const provider of this.rotation(body.model)) {
      if (attempts.length > 0 && Date.now() >= deadline) {
        attempts.push({ provider: provider.id, ok: false, reason: 'request budget spent', ms: 0 });
        this.logger.info('request_budget_spent', { provider: provider.id, budget_ms: this.requestBudgetMs });
        break;
      }

      if (provider.max_concurrent !== undefined && (this.inflight.get(provider.id) ?? 0) >= provider.max_concurrent) {
        skipped.push({ provider: provider.id, reason: 'busy' });
        continue;
      }

      const key = this.keys.get(provider);
      const model = this.modelFor(provider, body.model, needsImages);
      // An image must never land on a model that cannot see it: skip rather than
      // send it somewhere it will be dropped or refused.
      if (needsImages && !this.canReadImages(provider, model)) {
        skipped.push({ provider: provider.id, reason: 'no-vision' });
        continue;
      }
      const decision = this.quota.decision(provider, key !== undefined, model);
      if (!decision.ok) {
        skipped.push({ provider: provider.id, reason: decision.reason ?? 'unavailable' });
        continue;
      }

      const started = Date.now();
      const timeout = provider.timeout_ms ?? this.defaultTimeoutMs;
      const headers: Record<string, string> = { 'content-type': 'application/json', 'user-agent': USER_AGENT };
      if (key) headers.authorization = `Bearer ${key}`;

      let response: Response;
      this.inflight.set(provider.id, (this.inflight.get(provider.id) ?? 0) + 1);
      try {
        response = await this.fetchImpl(provider.base_url, {
          method: 'POST',
          headers,
          body: JSON.stringify({ ...body, model }),
          signal: AbortSignal.timeout(timeout),
        });
      } catch (error) {
        const reason = `network: ${(error as Error).name || (error as Error).message}`;
        this.quota.recordFailure(provider, reason, this.cooldownFor(provider, null), model);
        attempts.push({ provider: provider.id, ok: false, reason, ms: Date.now() - started });
        this.logger.info('provider_failed', { provider: provider.id, reason, ms: Date.now() - started });
        this.emit({ ts: new Date().toISOString(), provider: provider.id, ok: false, status: 0, ms: Date.now() - started, reason });
        continue;
      } finally {
        this.inflight.set(provider.id, Math.max(0, (this.inflight.get(provider.id) ?? 1) - 1));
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
        const cooldown = retryable ? this.cooldownFor(provider, retryAfterSeconds(response, detail)) : 10;
        this.quota.recordFailure(provider, reason, cooldown, model);
        attempts.push({ provider: provider.id, ok: false, reason, ms: Date.now() - started, status: response.status });
        this.logger.info('provider_failed', { provider: provider.id, reason, ms: Date.now() - started });
        this.emit({ ts: new Date().toISOString(), provider: provider.id, ok: false, status: response.status, ms: Date.now() - started, reason });
        continue;
      }

      const ms = Date.now() - started;

      if (stream) {
        const opened = await this.openStream(response, provider);
        if (!opened.ok) {
          this.quota.recordFailure(provider, opened.reason, this.cooldownFor(provider, 15), model);
          attempts.push({ provider: provider.id, ok: false, reason: opened.reason, ms: Date.now() - started, status: response.status });
          this.logger.info('provider_failed', { provider: provider.id, reason: opened.reason, ms: Date.now() - started });
          this.emit({ ts: new Date().toISOString(), provider: provider.id, ok: false, status: response.status, ms: Date.now() - started, reason: opened.reason });
          continue;
        }
        attempts.push({ provider: provider.id, ok: true, ms, status: response.status });
        this.logger.info('provider_ok', { provider: provider.id, model, stream, ms });
        this.emit({ ts: new Date().toISOString(), provider: provider.id, ok: true, status: response.status, ms, model });
        this.quota.recordSuccess(provider, undefined, model);
        return {
          ok: true,
          provider,
          model,
          stream: true,
          attempts,
          skipped,
          ms,
          body: opened.body,
          contentType: response.headers.get('content-type') ?? 'text/event-stream',
        };
      }

      const text = await response.text();
      if (isEmptyCompletion(text)) {
        const reason = 'empty completion';
        this.quota.recordFailure(provider, reason, this.cooldownFor(provider, 15), model);
        attempts.push({ provider: provider.id, ok: false, reason, ms, status: response.status });
        this.logger.info('provider_failed', { provider: provider.id, reason, ms });
        this.emit({ ts: new Date().toISOString(), provider: provider.id, ok: false, status: response.status, ms, reason });
        continue;
      }
      attempts.push({ provider: provider.id, ok: true, ms, status: response.status });
      this.logger.info('provider_ok', { provider: provider.id, model, stream, ms });
      this.emit({ ts: new Date().toISOString(), provider: provider.id, ok: true, status: response.status, ms, model });
      this.quota.recordSuccess(provider, { total: extractTokens(text) }, model);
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
