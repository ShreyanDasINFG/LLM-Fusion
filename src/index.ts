import { join } from 'node:path';
import { loadConfig } from './config/index.js';
import { loadCatalogue } from './core/registry.js';
import { KeyStore } from './core/keystore.js';
import { QuotaTracker } from './core/quota.js';
import { Router } from './core/router.js';
import { SettingsStore } from './core/settings.js';
import { EventLog } from './core/events.js';
import { detectLocalRuntimes } from './core/local.js';
import { ResponseCache } from './core/cache.js';
import { createServer } from './api/server.js';
import { createLogger } from './core/log.js';

export const VERSION = '0.3.0';

const config = loadConfig();
const logger = createLogger(config.logLevel);
const catalogue = loadCatalogue(config.cataloguePath);

const settings = new SettingsStore(join(config.root, 'state/settings.json'));
settings.apply(catalogue.providers);

const keys = new KeyStore(process.env, config.encryptedKeysPath, config.masterKey);
const quota = new QuotaTracker(catalogue.providers, config.statePath);
const events = new EventLog(200);
const cache = new ResponseCache(config.cacheTtlMs, 200);

const router = new Router({
  providers: catalogue.providers,
  keys,
  quota,
  logger,
  defaultTimeoutMs: settings.get().timeout_ms ?? config.defaultTimeoutMs,
  defaultCooldownSeconds: settings.get().cooldown_seconds ?? config.defaultCooldownSeconds,
  onEvent: (event) => events.push(event),
  waitForCooldownMs: config.waitForCooldownMs,
});

const server = createServer({
  router,
  quota,
  providers: catalogue.providers,
  keys,
  settings,
  events,
  cache,
  version: VERSION,
  publicDir: join(config.root, 'public'),
  config: {
    port: config.port,
    host: config.host,
    statePath: config.statePath,
    timeoutMs: config.defaultTimeoutMs,
    cooldownSeconds: config.defaultCooldownSeconds,
    apiTokenRequired: Boolean(config.apiToken),
  },
  applySettings: (next) => router.setDefaults(next),
  refreshLocal: () => detectLocalRuntimes(catalogue.providers, settings, { timeoutMs: 1500 }),
  logger,
  ...(config.apiToken ? { apiToken: config.apiToken } : {}),
});

server.listen(config.port, config.host, () => {
  logger.info('listening', {
    host: config.host,
    port: config.port,
    providers: catalogue.providers.length,
    key_source: keys.source(),
    key_writable: keys.canWrite(),
    api_token_required: Boolean(config.apiToken),
    dashboard: `http://${config.host === '0.0.0.0' ? 'localhost' : config.host}:${config.port}/`,
  });
});

// Local runtimes are detected after the port is open so a slow probe never delays startup.
detectLocalRuntimes(catalogue.providers, settings, { timeoutMs: 1500 })
  .then((runtimes) => {
    for (const runtime of runtimes) {
      logger.info('local_runtime', { id: runtime.id, running: runtime.running, model: runtime.model, enabled: runtime.enabled });
    }
  })
  .catch((error: unknown) => logger.info('local_detect_failed', { message: (error as Error).message }));

const shutdown = (signal: string): void => {
  logger.info('shutting_down', { signal });
  quota.save();
  server.close(() => process.exit(0));
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
