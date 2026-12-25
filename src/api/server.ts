import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import type { ChatRequestBody, ProviderConfig } from '../core/types.js';
import type { KeyStore } from '../core/keystore.js';
import type { Logger } from '../core/log.js';
import type { QuotaTracker } from '../core/quota.js';
import type { Router } from '../core/router.js';
import { silentLogger } from '../core/log.js';

export interface ServerDeps {
  router: Router;
  quota: QuotaTracker;
  providers: ProviderConfig[];
  keys: KeyStore;
  version: string;
  apiToken?: string;
  logger?: Logger;
  maxBodyBytes?: number;
}

const CORS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, content-type',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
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

export function createServer(deps: ServerDeps): Server {
  const logger = deps.logger ?? silentLogger;
  const limit = deps.maxBodyBytes ?? 8 * 1024 * 1024;

  const authorized = (req: IncomingMessage): boolean => {
    if (!deps.apiToken) return true;
    const header = req.headers.authorization ?? '';
    return header === `Bearer ${deps.apiToken}`;
  };

  return createHttpServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');

    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS);
      res.end();
      return;
    }

    if (req.method === 'GET' && url.pathname === '/health') {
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

    if (req.method === 'GET' && url.pathname === '/status') {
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

    if (req.method === 'GET' && url.pathname === '/v1/models') {
      if (!authorized(req)) {
        sendJson(res, 401, { error: { message: 'unauthorized' } });
        return;
      }
      sendJson(res, 200, {
        object: 'list',
        data: [
          { id: 'auto', object: 'model', owned_by: 'llm-fusion' },
          ...deps.providers.map((p) => ({ id: `${p.id}/${p.model}`, object: 'model', owned_by: p.id })),
        ],
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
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

      const outcome = await deps.router.chat(body);

      if (!outcome.ok) {
        logger.info('request_failed', { attempts: outcome.attempts });
        sendJson(res, 502, {
          error: { message: 'no provider answered', type: 'upstream_unavailable' },
          attempted: outcome.attempts,
        });
        return;
      }

      const headers: Record<string, string> = {
        ...CORS,
        'x-llm-fusion-provider': outcome.provider.id,
        'x-llm-fusion-model': outcome.model,
        'x-llm-fusion-attempts': String(outcome.attempts.length),
      };

      if (outcome.stream && outcome.body) {
        res.writeHead(200, { ...headers, 'content-type': outcome.contentType ?? 'text/event-stream', 'cache-control': 'no-cache' });
        Readable.fromWeb(outcome.body as Parameters<typeof Readable.fromWeb>[0]).pipe(res);
        return;
      }

      res.writeHead(200, { ...headers, 'content-type': outcome.contentType ?? 'application/json' });
      res.end(outcome.text ?? '');
      return;
    }

    sendJson(res, 404, { error: { message: 'not found' } });
  });
}
