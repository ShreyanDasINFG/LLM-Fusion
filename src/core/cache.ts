import { createHash } from 'node:crypto';
import type { ChatRequestBody } from './types.js';

interface Entry {
  text: string;
  contentType: string;
  provider: string;
  expires: number;
}

/**
 * Short-lived cache for identical non-streaming requests.
 * It exists to make a small free quota go further: the same question asked twice
 * costs one upstream call.
 */
export class ResponseCache {
  private entries = new Map<string, Entry>();
  private hits = 0;
  private misses = 0;

  constructor(
    private readonly ttlMs = 300_000,
    private readonly maxEntries = 200,
    private readonly now: () => number = Date.now,
  ) {}

  static key(body: ChatRequestBody): string {
    const material = JSON.stringify({
      model: body.model ?? 'auto',
      messages: body.messages,
      temperature: body.temperature ?? null,
      max_tokens: body.max_tokens ?? null,
      top_p: body.top_p ?? null,
    });
    return createHash('sha256').update(material).digest('hex');
  }

  get(body: ChatRequestBody): Entry | undefined {
    const key = ResponseCache.key(body);
    const entry = this.entries.get(key);
    if (!entry) {
      this.misses += 1;
      return undefined;
    }
    if (entry.expires <= this.now()) {
      this.entries.delete(key);
      this.misses += 1;
      return undefined;
    }
    this.hits += 1;
    return entry;
  }

  set(body: ChatRequestBody, value: { text: string; contentType: string; provider: string }): void {
    const key = ResponseCache.key(body);
    this.entries.set(key, { ...value, expires: this.now() + this.ttlMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }

  stats(): { hits: number; misses: number; entries: number } {
    return { hits: this.hits, misses: this.misses, entries: this.entries.size };
  }

  clear(): void {
    this.entries.clear();
  }
}
