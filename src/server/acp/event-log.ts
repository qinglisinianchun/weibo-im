import type { AgentSessionEvent } from "@/types/agent";

interface StoredEvent {
  event: AgentSessionEvent;
  bytes: number;
}

export interface EventLogAppendResult {
  dropped: number;
  retained: boolean;
}

/** A fixed-capacity deque: eviction advances a head index instead of moving the whole array. */
export class BoundedEventLog {
  private readonly slots: Array<StoredEvent | undefined> = [];
  private head = 0;
  private size = 0;
  private storedBytes = 0;

  constructor(
    readonly maxEvents: number,
    readonly maxBytes: number
  ) {
    if (!Number.isSafeInteger(maxEvents) || maxEvents < 1) {
      throw new RangeError("Event count budget must be a positive integer");
    }
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
      throw new RangeError("Event byte budget must be a positive integer");
    }
  }

  get length(): number {
    return this.size;
  }

  get byteLength(): number {
    return this.storedBytes;
  }

  at(index: number): AgentSessionEvent | undefined {
    if (!Number.isInteger(index) || index < 0 || index >= this.size) {
      return undefined;
    }
    return this.slots[(this.head + index) % this.maxEvents]?.event;
  }

  toArray(): AgentSessionEvent[] {
    const events: AgentSessionEvent[] = [];
    for (let index = 0; index < this.size; index += 1) {
      const event = this.at(index);
      if (event) events.push(event);
    }
    return events;
  }

  append(event: AgentSessionEvent): EventLogAppendResult {
    const bytes = Buffer.byteLength(JSON.stringify(event), "utf8");
    let dropped = 0;

    // An individual event can exceed the entire replay budget. Live listeners still receive it,
    // but it is deliberately absent from future replay and all older entries are evicted so the
    // retained logical stream remains a contiguous suffix.
    if (bytes > this.maxBytes) {
      dropped = this.size + 1;
      this.clear();
      return { dropped, retained: false };
    }

    while (this.size >= this.maxEvents || this.storedBytes + bytes > this.maxBytes) {
      this.evictOldest();
      dropped += 1;
    }

    const slot = (this.head + this.size) % this.maxEvents;
    this.slots[slot] = { event, bytes };
    this.size += 1;
    this.storedBytes += bytes;
    return { dropped, retained: true };
  }

  private evictOldest(): void {
    const oldest = this.slots[this.head];
    if (!oldest) return;
    this.storedBytes -= oldest.bytes;
    this.slots[this.head] = undefined;
    this.head = (this.head + 1) % this.maxEvents;
    this.size -= 1;
    if (this.size === 0) this.head = 0;
  }

  private clear(): void {
    this.slots.length = 0;
    this.head = 0;
    this.size = 0;
    this.storedBytes = 0;
  }
}
