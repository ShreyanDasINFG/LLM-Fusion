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

export const VERSION = '0.4.28';

// A clear message beats a stack trace when the runtime is too old for fetch/AbortSignal.timeout.
const [major = 0, minor = 0] = process.versions.node.split('.').map((part) => Number(part));
if (major < 20 || (major === 20 && minor < 10)) {
  console.error(`LLM-Fusion needs Node 20.10 or newer; this is ${process.versions.node}.`);
  console.error('Install a newer Node (https://nodejs.org) or run it in Termux: pkg install nodejs');
  process.exit(1);
}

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
  maxCooldownSeconds: config.maxCooldownSeconds,
  requestBudgetMs: config.requestBudgetMs,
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

server.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`Port ${config.port} is already in use.`);
    console.error(`Start on another port:  LLMFUSION_PORT=20129 npm start`);
    process.exit(1);
  }
  if (error.code === 'EACCES') {
    console.error(`Not allowed to bind ${config.host}:${config.port}. Try LLMFUSION_HOST=127.0.0.1 and a port above 1024.`);
    process.exit(1);
  }
  console.error('Server error:', error.message);
  process.exit(1);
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

  // Plain-language banner for a first run; the JSON line above is for logs and operators.
  const shown = config.host === '0.0.0.0' ? 'localhost' : config.host;
  const keyed = catalogue.providers.filter((provider) => !provider.keyless && keys.has(provider)).length;
  const lines = [
    '',
    `  LLM-Fusion ${VERSION} is running`,
    '',
    `  Dashboard   http://${shown}:${config.port}/`,
    `  Endpoint    http://${shown}:${config.port}/v1/chat/completions`,
    `  Providers   ${catalogue.providers.length} in the catalogue, ${keyed} with a key`,
    '',
  ];
  if (keyed === 0) {
    lines.push('  No provider key yet, so requests go through the one free route that needs');
    lines.push('  no account, at about one reply every 45 seconds. Add a free key in the');
    lines.push('  dashboard (Keys) to go faster. Press Ctrl+C to stop.');
  } else {
    lines.push('  Press Ctrl+C to stop.');
  }
  lines.push('');
  process.stdout.write(lines.join('\n') + '\n');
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
