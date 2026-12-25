import { loadConfig } from './config/index.js';
import { loadCatalogue } from './core/registry.js';
import { KeyStore } from './core/keystore.js';
import { QuotaTracker } from './core/quota.js';
import { Router } from './core/router.js';
import { createServer } from './api/server.js';
import { createLogger } from './core/log.js';

export const VERSION = '0.1.0';

const config = loadConfig();
const logger = createLogger(config.logLevel);
const catalogue = loadCatalogue(config.cataloguePath);
const keys = new KeyStore(process.env, config.encryptedKeysPath, config.masterKey);
const quota = new QuotaTracker(catalogue.providers, config.statePath);
const router = new Router({
  providers: catalogue.providers,
  keys,
  quota,
  logger,
  defaultTimeoutMs: config.defaultTimeoutMs,
  defaultCooldownSeconds: config.defaultCooldownSeconds,
});

const server = createServer({
  router,
  quota,
  providers: catalogue.providers,
  keys,
  version: VERSION,
  logger,
  ...(config.apiToken ? { apiToken: config.apiToken } : {}),
});

server.listen(config.port, config.host, () => {
  logger.info('listening', {
    host: config.host,
    port: config.port,
    providers: catalogue.providers.length,
    key_source: keys.source(),
    api_token_required: Boolean(config.apiToken),
  });
});

const shutdown = (signal: string): void => {
  logger.info('shutting_down', { signal });
  quota.save();
  server.close(() => process.exit(0));
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
