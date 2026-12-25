export interface RequestEvent {
  ts: string;
  provider: string;
  ok: boolean;
  status: number;
  ms: number;
  model?: string;
  reason?: string;
}

/** In-memory ring of recent provider attempts, newest last. */
export class EventLog {
  private items: RequestEvent[] = [];

  constructor(private readonly capacity = 200) {}

  push(event: RequestEvent): void {
    this.items.push(event);
    if (this.items.length > this.capacity) this.items.splice(0, this.items.length - this.capacity);
  }

  list(limit = 100): RequestEvent[] {
    return this.items.slice(-limit).reverse();
  }

  stats(): { total: number; failed: number; last_hour: number } {
    const cutoff = Date.now() - 3_600_000;
    let failed = 0;
    let lastHour = 0;
    for (const item of this.items) {
      if (!item.ok) failed += 1;
      if (Date.parse(item.ts) >= cutoff) lastHour += 1;
    }
    return { total: this.items.length, failed, last_hour: lastHour };
  }
}
