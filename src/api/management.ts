import type { IncomingMessage, ServerResponse } from 'node:http';
import type { KeyStore } from '../core/keystore.js';
import type { QuotaTracker } from '../core/quota.js';
import type { SettingsStore } from '../core/settings.js';
import type { EventLog } from '../core/events.js';
import type { ResponseCache } from '../core/cache.js';
import type { ProviderConfig } from '../core/types.js';

export interface ManagementDeps {
  providers: ProviderConfig[];
  keys: KeyStore;
  quota: QuotaTracker;
  settings: SettingsStore;
  events: EventLog;
  cache?: ResponseCache;
  version: string;
  config: {
    port: number;
    host: string;
    statePath: string;
    timeoutMs: number;
    cooldownSeconds: number;
    apiTokenRequired: boolean;
  };
  applySettings?: (settings: { timeout_ms?: number; cooldown_seconds?: number }) => void;
  refreshLocal?: () => Promise<unknown[]>;
}

function json(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
  });
  res.end(body);
}

async function readJson(req: IncomingMessage, limit = 256 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buf.length;
    if (size > limit) throw new Error('body too large');
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null) throw new Error('body must be a JSON object');
  return parsed as Record<string, unknown>;
}

function providerView(deps: ManagementDeps, provider: ProviderConfig) {
  const status = deps.quota.statusFor(provider, deps.keys.has(provider));
  return {
    id: provider.id,
    label: provider.label ?? provider.id,
    model: provider.model,
    base_url: provider.base_url,
    kind: provider.kind ?? 'cloud',
    tier: provider.tier,
    enabled: provider.enabled !== false,
    priority: provider.priority ?? 100,
    keyless: provider.keyless === true,
    vision: provider.vision === true,
    vision_models: provider.vision_models ?? [],
    has_key: deps.keys.has(provider),
    ready: status.ready,
    blocked_by: status.blocked_by ?? null,
    detail: status.detail ?? null,
    requests_today: status.requests_today,
    requests_per_day: status.requests_per_day,
    requests_per_minute: status.requests_per_minute,
    requests_last_minute: status.requests_last_minute,
    tokens_this_month: status.tokens_this_month,
    tokens_per_month: status.tokens_per_month,
    cooldown_seconds_left: status.cooldown_seconds_left,
    consecutive_failures: status.consecutive_failures,
    last_error: status.last_error ?? null,
    trial: status.trial ?? null,
    notes: provider.notes ?? null,
    docs_url: provider.docs_url ?? null,
  };
}

export async function handleManagement(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  deps: ManagementDeps,
): Promise<boolean> {
  const method = req.method ?? 'GET';

  if (method === 'GET' && pathname === '/api/overview') {
    const snapshot = deps.quota.snapshot((p) => deps.keys.has(p));
    const all = [...snapshot.permanent, ...snapshot.trial];
    const totals = deps.quota.totalsToday();
    json(res, 200, {
      version: deps.version,
      uptime_seconds: Math.round(process.uptime()),
      key_source: deps.keys.source(),
      key_writable: deps.keys.canWrite(),
      providers_total: all.length,
      providers_ready: all.filter((p) => p.ready).length,
      providers_degraded: all.filter((p) => !p.ready && p.enabled).length,
      requests_today: totals.requests,
      tokens_today: totals.tokens,
      events: deps.events.stats(),
      cache: deps.cache ? deps.cache.stats() : null,
      trial_providers: snapshot.trial.map((p) => p.id),
      keyed_ready: all.filter((p) => p.ready && p.tier === 'permanent').length,
      keyless_only: !deps.providers.some((p) => !p.keyless && deps.keys.has(p)),
      api_token_required: deps.config.apiTokenRequired,
    });
    return true;
  }

  if (method === 'GET' && pathname === '/api/providers') {
    json(res, 200, { providers: deps.providers.map((p) => providerView(deps, p)) });
    return true;
  }

  const providerMatch = /^\/api\/providers\/([\w.-]+)$/.exec(pathname);
  if (providerMatch && (method === 'PATCH' || method === 'POST')) {
    const id = providerMatch[1] ?? '';
    const provider = deps.providers.find((p) => p.id === id);
    if (!provider) {
      json(res, 404, { error: { message: `unknown provider ${id}` } });
      return true;
    }
    let body: Record<string, unknown>;
    try {
      body = await readJson(req);
    } catch (error) {
      json(res, 400, { error: { message: (error as Error).message } });
      return true;
    }
    const override: { enabled?: boolean; priority?: number; base_url?: string; model?: string } = {};
    if (typeof body.enabled === 'boolean') override.enabled = body.enabled;
    if (typeof body.priority === 'number' && Number.isFinite(body.priority)) override.priority = Math.trunc(body.priority);
    if (typeof body.base_url === 'string') {
      const value = body.base_url.trim();
      if (!/^https?:\/\/\S+$/.test(value)) {
        json(res, 400, { error: { message: 'base_url must start with http:// or https://' } });
        return true;
      }
      override.base_url = value;
    }
    if (typeof body.model === 'string' && body.model.trim()) override.model = body.model.trim();
    deps.settings.patch({ overrides: { [id]: override } });
    deps.settings.apply(deps.providers);
    json(res, 200, { provider: providerView(deps, provider) });
    return true;
  }

  if (method === 'POST' && pathname === '/api/cache/clear') {
    deps.cache?.clear();
    json(res, 200, { cleared: true, cache: deps.cache ? deps.cache.stats() : null });
    return true;
  }

  if (method === 'POST' && pathname === '/api/local/refresh') {
    if (!deps.refreshLocal) {
      json(res, 501, { error: { message: 'local detection is not enabled on this server' } });
      return true;
    }
    json(res, 200, { runtimes: await deps.refreshLocal() });
    return true;
  }

  if (method === 'GET' && pathname === '/api/keys') {
    json(res, 200, {
      writable: deps.keys.canWrite(),
      source: deps.keys.source(),
      keys: deps.providers.map((p) => ({ id: p.id, has_key: deps.keys.has(p), keyless: p.keyless === true })),
    });
    return true;
  }

  const keyMatch = /^\/api\/keys\/([\w.-]+)$/.exec(pathname);
  if (keyMatch && method === 'PUT') {
    const id = keyMatch[1] ?? '';
    const provider = deps.providers.find((p) => p.id === id);
    if (!provider) {
      json(res, 404, { error: { message: `unknown provider ${id}` } });
      return true;
    }
    if (!deps.keys.canWrite()) {
      json(res, 409, { error: { message: 'key storage is locked: set LLMFUSION_MASTER_KEY and restart' } });
      return true;
    }
    let body: Record<string, unknown>;
    try {
      body = await readJson(req);
    } catch (error) {
      json(res, 400, { error: { message: (error as Error).message } });
      return true;
    }
    const value = typeof body.key === 'string' ? body.key.trim() : '';
    if (value.length < 8) {
      json(res, 400, { error: { message: 'key looks too short' } });
      return true;
    }
    deps.keys.setKey(id, value);
    json(res, 200, { id, has_key: true });
    return true;
  }

  if (keyMatch && method === 'DELETE') {
    const id = keyMatch[1] ?? '';
    const provider = deps.providers.find((p) => p.id === id);
    if (!provider) {
      json(res, 404, { error: { message: `unknown provider ${id}` } });
      return true;
    }
    if (!deps.keys.canWrite()) {
      json(res, 409, { error: { message: 'key storage is locked: set LLMFUSION_MASTER_KEY and restart' } });
      return true;
    }
    const removed = deps.keys.removeKey(id);
    json(res, 200, { id, removed, has_key: deps.keys.has(provider) });
    return true;
  }

  if (method === 'GET' && pathname === '/api/analytics') {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const days = Math.min(60, Math.max(1, Number(url.searchParams.get('days') ?? 14) || 14));
    json(res, 200, { days, series: deps.quota.historySeries(days) });
    return true;
  }

  if (method === 'GET' && pathname === '/api/events') {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') ?? 60) || 60));
    json(res, 200, { events: deps.events.list(limit), stats: deps.events.stats() });
    return true;
  }

  if (pathname === '/api/settings') {
    if (method === 'GET') {
      const settings = deps.settings.get();
      json(res, 200, {
        settings,
        config: deps.config,
        env: {
          timeout_ms: deps.config.timeoutMs,
          cooldown_seconds: deps.config.cooldownSeconds,
          key_source: deps.keys.source(),
          key_writable: deps.keys.canWrite(),
        },
      });
      return true;
    }
    if (method === 'PATCH' || method === 'POST') {
      let body: Record<string, unknown>;
      try {
        body = await readJson(req);
      } catch (error) {
        json(res, 400, { error: { message: (error as Error).message } });
        return true;
      }
      const patch: { timeout_ms?: number; cooldown_seconds?: number } = {};
      if (typeof body.timeout_ms === 'number' && body.timeout_ms >= 1000) patch.timeout_ms = Math.trunc(body.timeout_ms);
      if (typeof body.cooldown_seconds === 'number' && body.cooldown_seconds >= 0) patch.cooldown_seconds = Math.trunc(body.cooldown_seconds);
      const saved = deps.settings.patch(patch);
      if (deps.applySettings) deps.applySettings(saved);
      json(res, 200, { settings: saved });
      return true;
    }
  }

  return false;
}
