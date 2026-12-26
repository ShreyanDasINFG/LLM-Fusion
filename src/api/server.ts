import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import type { ChatRequestBody, ProviderConfig } from '../core/types.js';
import type { KeyStore } from '../core/keystore.js';
import type { Logger } from '../core/log.js';
import type { QuotaTracker } from '../core/quota.js';
import type { Router } from '../core/router.js';
import type { SettingsStore } from '../core/settings.js';
import type { EventLog } from '../core/events.js';
import type { ResponseCache } from '../core/cache.js';
import { silentLogger } from '../core/log.js';
import { handleManagement } from './management.js';

export interface ServerDeps {
  router: Router;
  quota: QuotaTracker;
  providers: ProviderConfig[];
  keys: KeyStore;
  settings: SettingsStore;
  events: EventLog;
  cache?: ResponseCache;
  version: string;
  publicDir: string;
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
  apiToken?: string;
  logger?: Logger;
  maxBodyBytes?: number;
}

const CORS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, content-type',
  'access-control-allow-methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
};

const STATIC: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/styles.css': { file: 'styles.css', type: 'text/css; charset=utf-8' },
};

function sendJson(res: ServerResponse, status: number, payload: unknown, extra: Record<string, string> = {}): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, { ...CORS, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...extra });
  res.end(body);
}

async function readBody(req: IncomingMessage, limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buf.length;
    if (size > limit) throw new Error('request body too large');
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function isLoopback(req: IncomingMessage): boolean {
  const address = req.socket.remoteAddress ?? '';
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

export function createServer(deps: ServerDeps): Server {
  const logger = deps.logger ?? silentLogger;
  const limit = deps.maxBodyBytes ?? 8 * 1024 * 1024;

  // A token protects the API from the network; the machine itself is always allowed
  // so the dashboard keeps working when the server is bound to localhost.
  const authorized = (req: IncomingMessage): boolean => {
    if (!deps.apiToken) return true;
    if (isLoopback(req)) return true;
    return (req.headers.authorization ?? '') === `Bearer ${deps.apiToken}`;
  };

  const managementDeps = {
    providers: deps.providers,
    keys: deps.keys,
    quota: deps.quota,
    settings: deps.settings,
    events: deps.events,
    ...(deps.cache ? { cache: deps.cache } : {}),
    version: deps.version,
    config: deps.config,
    ...(deps.applySettings ? { applySettings: deps.applySettings } : {}),
    ...(deps.refreshLocal ? { refreshLocal: deps.refreshLocal } : {}),
  };

  return createHttpServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS);
      res.end();
      return;
    }

    // ---- dashboard and its API ----
    const asset = STATIC[pathname];
    if (req.method === 'GET' && asset) {
      const file = join(deps.publicDir, asset.file);
      if (!existsSync(file)) {
        sendJson(res, 404, { error: { message: 'dashboard not built into this install' } });
        return;
      }
      const body = readFileSync(file);
      res.writeHead(200, { 'content-type': asset.type, 'content-length': body.length, 'cache-control': 'no-cache' });
      res.end(body);
      return;
    }

    if (pathname.startsWith('/api/')) {
      if (!authorized(req)) {
        sendJson(res, 401, { error: { message: 'unauthorized' } });
        return;
      }
      try {
        const handled = await handleManagement(req, res, pathname, managementDeps);
        if (handled) return;
      } catch (error) {
        logger.info('management_error', { pathname, message: (error as Error).message });
        sendJson(res, 500, { error: { message: (error as Error).message } });
        return;
      }
      sendJson(res, 404, { error: { message: 'unknown management route' } });
      return;
    }

    // ---- health and status ----
    if (req.method === 'GET' && pathname === '/health') {
      const snapshot = deps.quota.snapshot((p) => deps.keys.has(p));
      const ready = [...snapshot.permanent, ...snapshot.trial].filter((p) => p.ready).length;
      sendJson(res, 200, {
        status: 'ok',
        version: deps.version,
        providers_total: deps.providers.length,
        providers_ready: ready,
        uptime_seconds: Math.round(process.uptime()),
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/status') {
      if (!authorized(req)) {
        sendJson(res, 401, { error: { message: 'unauthorized' } });
        return;
      }
      const snapshot = deps.quota.snapshot((p) => deps.keys.has(p));
      sendJson(res, 200, {
        version: deps.version,
        key_source: deps.keys.source(),
        uptime_seconds: Math.round(process.uptime()),
        permanent: snapshot.permanent,
        trial: snapshot.trial,
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/v1/models') {
      if (!authorized(req)) {
        sendJson(res, 401, { error: { message: 'unauthorized' } });
        return;
      }
      const listed: Array<{ id: string; object: string; owned_by: string }> = [];
      const seen = new Set<string>();
      for (const provider of deps.providers) {
        const ids = provider.models && provider.models.length ? provider.models : [provider.model];
        for (const modelId of ids) {
          const id = `${provider.id}/${modelId}`;
          if (seen.has(id)) continue;
          seen.add(id);
          listed.push({ id, object: 'model', owned_by: provider.id });
        }
      }
      sendJson(res, 200, {
        object: 'list',
        data: [{ id: 'auto', object: 'model', owned_by: 'llm-fusion' }, ...listed],
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/v1/chat/completions') {
      if (!authorized(req)) {
        sendJson(res, 401, { error: { message: 'unauthorized' } });
        return;
      }

      let raw: string;
      try {
        raw = await readBody(req, limit);
      } catch (error) {
        sendJson(res, 413, { error: { message: (error as Error).message } });
        return;
      }

      let body: ChatRequestBody;
      try {
        body = JSON.parse(raw) as ChatRequestBody;
      } catch {
        sendJson(res, 400, { error: { message: 'invalid JSON body' } });
        return;
      }
      if (!Array.isArray(body.messages) || body.messages.length === 0) {
        sendJson(res, 400, { error: { message: 'messages must be a non-empty array' } });
        return;
      }

      const cacheable = body.stream !== true && deps.cache !== undefined;
      const cached = cacheable ? deps.cache?.get(body) : undefined;
      if (cached) {
        res.writeHead(200, {
          ...CORS,
          'content-type': cached.contentType,
          'x-llm-fusion-provider': cached.provider,
          'x-llm-fusion-cache': 'hit',
        });
        res.end(cached.text);
        return;
      }

      const outcome = await deps.router.chat(body);

      if (!outcome.ok) {
        logger.info('request_failed', { attempts: outcome.attempts });
        sendJson(res, 502, {
          error: { message: 'no provider answered', type: 'upstream_unavailable' },
          attempted: outcome.attempts,
          skipped: outcome.skipped,
        });
        return;
      }

      const headers: Record<string, string> = {
        ...CORS,
        'x-llm-fusion-provider': outcome.provider.id,
        'x-llm-fusion-model': outcome.model,
        'x-llm-fusion-attempts': String(outcome.attempts.length),
        'x-llm-fusion-skipped': String(outcome.skipped.length),
        'x-llm-fusion-trail': outcome.attempts.map((a) => `${a.provider}:${a.ok ? 'ok' : (a.status ?? 'err')}`).join(',').slice(0, 400),
      };

      if (outcome.stream && outcome.body) {
        res.writeHead(200, { ...headers, 'content-type': outcome.contentType ?? 'text/event-stream', 'cache-control': 'no-cache' });
        Readable.fromWeb(outcome.body as Parameters<typeof Readable.fromWeb>[0]).pipe(res);
        return;
      }

      if (cacheable && outcome.text !== undefined) {
        deps.cache?.set(body, {
          text: outcome.text,
          contentType: outcome.contentType ?? 'application/json',
          provider: outcome.provider.id,
        });
      }
      res.writeHead(200, { ...headers, 'content-type': outcome.contentType ?? 'application/json', 'x-llm-fusion-cache': 'miss' });
      res.end(outcome.text ?? '');
      return;
    }

    sendJson(res, 404, { error: { message: 'not found' } });
  });
}

export const __staticExt = extname;
