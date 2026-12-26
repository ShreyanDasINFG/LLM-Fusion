import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export interface AppConfig {
  host: string;
  port: number;
  cataloguePath: string;
  statePath: string;
  encryptedKeysPath: string;
  masterKey?: string;
  apiToken?: string;
  defaultTimeoutMs: number;
  defaultCooldownSeconds: number;
  maxCooldownSeconds: number;
  requestBudgetMs: number;
  cacheTtlMs: number;
  waitForCooldownMs: number;
  logLevel: 'info' | 'debug';
  root: string;
}

/** Minimal .env reader: KEY=VALUE lines, no expansion, no dependency. */
export function loadDotEnv(path: string, env: NodeJS.ProcessEnv): void {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (env[key] === undefined) env[key] = value;
  }
}

function num(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): AppConfig {
  const root = resolve(env.LLMFUSION_ROOT ?? cwd);
  loadDotEnv(resolve(root, '.env'), env);
  const masterKey = env.LLMFUSION_MASTER_KEY?.trim();
  const apiToken = env.LLMFUSION_API_TOKEN?.trim();
  return {
    root,
    host: env.LLMFUSION_HOST?.trim() || '0.0.0.0',
    port: num(env.LLMFUSION_PORT, 20128),
    cataloguePath: resolve(root, env.LLMFUSION_CATALOGUE ?? 'providers.json'),
    statePath: resolve(root, env.LLMFUSION_STATE_PATH ?? 'state/quota.json'),
    encryptedKeysPath: resolve(root, env.LLMFUSION_KEYS_FILE ?? 'keys.enc'),
    ...(masterKey ? { masterKey } : {}),
    ...(apiToken ? { apiToken } : {}),
    defaultTimeoutMs: num(env.LLMFUSION_TIMEOUT_MS, 45_000),
    defaultCooldownSeconds: num(env.LLMFUSION_COOLDOWN_SECONDS, 60),
    maxCooldownSeconds: num(env.LLMFUSION_MAX_COOLDOWN_SECONDS, 900),
    requestBudgetMs: num(env.LLMFUSION_REQUEST_BUDGET_MS, 30_000),
    cacheTtlMs: num(env.LLMFUSION_CACHE_TTL_SECONDS, 300) * 1000,
    waitForCooldownMs: num(env.LLMFUSION_WAIT_FOR_FREE_SECONDS, 60) * 1000,
    logLevel: env.LLMFUSION_LOG_LEVEL === 'debug' ? 'debug' : 'info',
  };
}
