import { readFileSync } from 'node:fs';
import type { Catalogue, ProviderConfig } from './types.js';

export function loadCatalogue(path: string): Catalogue {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Catalogue;
  if (!raw || !Array.isArray(raw.providers)) throw new Error(`invalid provider catalogue at ${path}`);
  const seen = new Set<string>();
  for (const provider of raw.providers) {
    if (!provider.id) throw new Error('provider without id in catalogue');
    if (seen.has(provider.id)) throw new Error(`duplicate provider id ${provider.id}`);
    seen.add(provider.id);
    if (!provider.base_url) throw new Error(`provider ${provider.id} has no base_url`);
    if (!provider.model) throw new Error(`provider ${provider.id} has no model`);
    if (provider.tier !== 'permanent' && provider.tier !== 'trial') {
      throw new Error(`provider ${provider.id} needs tier "permanent" or "trial"`);
    }
  }
  return raw;
}

export function byPriority(providers: ProviderConfig[]): ProviderConfig[] {
  return [...providers].sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100));
}

export function findProvider(providers: ProviderConfig[], id: string): ProviderConfig | undefined {
  return providers.find((p) => p.id === id);
}
