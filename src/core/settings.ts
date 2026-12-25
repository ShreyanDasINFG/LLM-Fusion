import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ProviderConfig } from './types.js';

export interface ProviderOverride {
  enabled?: boolean;
  priority?: number;
  base_url?: string;
  model?: string;
}

export interface RuntimeSettings {
  overrides: Record<string, ProviderOverride>;
  timeout_ms?: number;
  cooldown_seconds?: number;
}

const EMPTY: RuntimeSettings = { overrides: {} };

/**
 * Operator settings that are not secrets and do not belong in the versioned
 * catalogue: per-provider enable/priority overrides and request defaults.
 * Written to state/settings.json so a restart keeps them.
 */
export class SettingsStore {
  private settings: RuntimeSettings = { overrides: {} };

  constructor(private readonly path?: string) {
    this.load();
  }

  get(): RuntimeSettings {
    return this.settings;
  }

  patch(patch: Partial<RuntimeSettings> & { overrides?: Record<string, ProviderOverride> }): RuntimeSettings {
    const overrides = { ...this.settings.overrides };
    for (const [id, value] of Object.entries(patch.overrides ?? {})) {
      overrides[id] = { ...overrides[id], ...value };
    }
    const next: RuntimeSettings = {
      overrides,
      ...(patch.timeout_ms !== undefined ? { timeout_ms: patch.timeout_ms } : this.settings.timeout_ms !== undefined ? { timeout_ms: this.settings.timeout_ms } : {}),
      ...(patch.cooldown_seconds !== undefined
        ? { cooldown_seconds: patch.cooldown_seconds }
        : this.settings.cooldown_seconds !== undefined
          ? { cooldown_seconds: this.settings.cooldown_seconds }
          : {}),
    };
    this.settings = next;
    this.save();
    return next;
  }

  apply(providers: ProviderConfig[]): void {
    for (const provider of providers) {
      const override = this.settings.overrides[provider.id];
      if (!override) continue;
      if (override.enabled !== undefined) provider.enabled = override.enabled;
      if (override.priority !== undefined) provider.priority = override.priority;
      if (override.base_url !== undefined) provider.base_url = override.base_url;
      if (override.model !== undefined) provider.model = override.model;
    }
  }

  private load(): void {
    if (!this.path || !existsSync(this.path)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as RuntimeSettings;
      this.settings = { ...parsed, overrides: parsed.overrides ?? {} };
    } catch {
      this.settings = { ...EMPTY, overrides: {} };
    }
  }

  save(): void {
    if (!this.path) return;
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      writeFileSync(this.path, JSON.stringify(this.settings, null, 1));
    } catch {
      // Settings persistence is best effort; the server keeps the in-memory copy.
    }
  }
}
