type Level = 'debug' | 'info';

const SECRETISH = /key|token|secret|authorization|password|passphrase/i;
const SAFE_FIELDS = new Set(['key_source', 'api_token_required', 'keys_count', 'tokens_per_month', 'tokens_this_month', 'tokens_total']);

function scrub(value: unknown, depth = 0): unknown {
  if (depth > 3) return '[depth]';
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => scrub(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = !SAFE_FIELDS.has(k) && SECRETISH.test(k) ? '[redacted]' : scrub(v, depth + 1);
  }
  return out;
}

export interface Logger {
  info(event: string, fields?: Record<string, unknown>): void;
  debug(event: string, fields?: Record<string, unknown>): void;
}

export function createLogger(level: Level = 'info'): Logger {
  const write = (lvl: string, event: string, fields?: Record<string, unknown>): void => {
    const line = JSON.stringify({ ts: new Date().toISOString(), level: lvl, event, ...(fields ? (scrub(fields) as object) : {}) });
    process.stdout.write(line + '\n');
  };
  return {
    info: (event, fields) => write('info', event, fields),
    debug: (event, fields) => {
      if (level === 'debug') write('debug', event, fields);
    },
  };
}

export const silentLogger: Logger = { info: () => undefined, debug: () => undefined };
