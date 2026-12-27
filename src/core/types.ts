export type Tier = 'permanent' | 'trial';

export interface FreeLimits {
  requests_per_day?: number | null;
  requests_per_minute?: number | null;
  tokens_per_month?: number | null;
  credits_usd?: number | null;
  credit_valid_days?: number | null;
  notes?: string;
}

export interface ProviderConfig {
  id: string;
  label?: string;
  kind?: 'cloud' | 'local';
  base_url: string;
  model: string;
  /** Every model id this entry can serve. The first is the default; /v1/models lists each one. */
  models?: string[];
  api_key_env?: string;
  keyless?: boolean;
  tier: Tier;
  free?: FreeLimits;
  priority?: number;
  cooldown_seconds?: number;
  timeout_ms?: number;
  /** How many requests this provider will take at once, when its docs say. */
  max_concurrent?: number;
  /** Whether the published limits apply to the provider as a whole or to each model separately. */
  limits_per?: 'provider' | 'model';
  /** True when this entry read a real image back. Set only after such a test, never from a claim. */
  vision?: boolean;
  /** The model ids that read images, when the entry serves both kinds. */
  vision_models?: string[];
  enabled?: boolean;
  docs_url?: string;
  notes?: string;
  /** Date (YYYY-MM-DD) this entry was last probed by `npm run verify`. */
  verified_at?: string;
  /** What that probe saw, so a stale entry can be spotted without re-probing. */
  last_check?: { at: string; status: number; answered?: boolean; empty?: boolean };
}

export interface Catalogue {
  version: number;
  updated_at?: string;
  providers: ProviderConfig[];
}

export interface ChatMessage {
  role: string;
  content: unknown;
}

export interface ChatRequestBody {
  model?: string;
  messages: ChatMessage[];
  stream?: boolean;
  [key: string]: unknown;
}

export interface ProviderUsageState {
  day: string;
  requests: number;
  prompt_tokens: number;
  completion_tokens: number;
  consecutive_failures: number;
  cooldown_until: number;
  minute?: string;
  minute_requests?: number;
  month?: string;
  month_tokens?: number;
  first_used_at?: string;
  last_used_at?: string;
  last_error?: string;
}

export interface Attempt {
  provider: string;
  ok: boolean;
  reason?: string;
  ms: number;
  /** Upstream HTTP status when the provider answered at all. */
  status?: number;
}
