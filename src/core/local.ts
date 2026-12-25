import type { ProviderConfig } from './types.js';
import type { SettingsStore } from './settings.js';

export interface LocalRuntimeStatus {
  id: string;
  label: string;
  running: boolean;
  models: string[];
  model: string;
  enabled: boolean;
  probe: string;
  error?: string;
}

interface LocalProbe {
  url: string;
  parse: (body: unknown) => string[];
}

function openAiModels(base: string): LocalProbe {
  const root = base.replace(/\/chat\/completions$/, '');
  return {
    url: `${root}/models`,
    parse: (body) => {
      const data = (body as { data?: Array<{ id?: string }> })?.data ?? [];
      return data.map((m) => m.id).filter((id): id is string => typeof id === 'string');
    },
  };
}

/** How to ask each local runtime what it is serving. */
function probeFor(provider: ProviderConfig): LocalProbe {
  if (provider.id === 'ollama') {
    const root = provider.base_url.replace(/\/v1\/chat\/completions$/, '');
    return {
      url: `${root}/api/tags`,
      parse: (body) => {
        const models = (body as { models?: Array<{ name?: string }> })?.models ?? [];
        return models.map((m) => m.name).filter((name): name is string => typeof name === 'string');
      },
    };
  }
  return openAiModels(provider.base_url);
}

/**
 * Asks each local runtime what it is serving and turns on the ones that answer.
 * An operator's explicit "disabled" in the dashboard wins over detection.
 */
export async function detectLocalRuntimes(
  providers: ProviderConfig[],
  settings: SettingsStore,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<LocalRuntimeStatus[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeout = options.timeoutMs ?? 1500;
  const local = providers.filter((p) => p.kind === 'local');
  const results: LocalRuntimeStatus[] = [];

  await Promise.all(
    local.map(async (provider) => {
      const probe = probeFor(provider);
      const status: LocalRuntimeStatus = {
        id: provider.id,
        label: provider.label ?? provider.id,
        running: false,
        models: [],
        model: provider.model,
        enabled: provider.enabled !== false,
        probe: probe.url,
      };
      try {
        const response = await fetchImpl(probe.url, { signal: AbortSignal.timeout(timeout) });
        if (!response.ok) throw new Error(`http ${response.status}`);
        const models = probe.parse(await response.json());
        status.running = true;
        status.models = models;
        if (models.length > 0 && !models.includes(provider.model)) {
          const first = models[0];
          if (first) {
            provider.model = first;
            status.model = first;
          }
        }
      } catch (error) {
        status.error = (error as Error).name || (error as Error).message;
      }

      const override = settings.get().overrides[provider.id];
      if (status.running) {
        if (!override || override.enabled !== false) provider.enabled = true;
      } else if (!override) {
        provider.enabled = false;
      }
      status.enabled = provider.enabled !== false;
      results.push(status);
    }),
  );

  return results.sort((a, b) => (a.id < b.id ? -1 : 1));
}
