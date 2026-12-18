/**
 * Zero-dependency concurrency, bounded LRU cache, singleflight deduplication,
 * and command rate-limiting utilities for LuckyACM.
 */

/** Deduplicates concurrent in-flight async operations sharing the same key. */
export class SingleflightMap {
  private readonly inflight = new Map<string, Promise<unknown>>()

  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inflight.get(key) as Promise<T> | undefined
    if (existing) return existing

    const task = Promise.resolve()
      .then(fn)
      .finally(() => {
        if (this.inflight.get(key) === task) {
          this.inflight.delete(key)
        }
      })

    this.inflight.set(key, task)
    return task
  }

  has(key: string): boolean {
    return this.inflight.has(key)
  }

  get size(): number {
    return this.inflight.size
  }
}

interface LruCacheEntry<V> {
  value: V
  storedAtMs: number
}

/** Bounded-size LRU map with caller-supplied per-entry TTL inspection. */
export class LruCache<K, V> {
  private readonly map = new Map<K, LruCacheEntry<V>>()

  constructor(private readonly maxEntries: number) {}

  get(key: K): LruCacheEntry<V> | undefined {
    const entry = this.map.get(key)
    if (!entry) return undefined
    // Refresh LRU recency
    this.map.delete(key)
    this.map.set(key, entry)
    return entry
  }

  set(key: K, value: V, storedAtMs = Date.now()): void {
    if (this.map.has(key)) {
      this.map.delete(key)
    }
    this.map.set(key, { value, storedAtMs })
    while (this.map.size > this.maxEntries) {
      const oldestKey = this.map.keys().next().value
      if (oldestKey === undefined) break
      this.map.delete(oldestKey)
    }
  }

  delete(key: K): boolean {
    return this.map.delete(key)
  }

  clear(): void {
    this.map.clear()
  }

  get size(): number {
    return this.map.size
  }
}

const MAX_COOLDOWN_KEYS = 2000

/**
 * Lightweight per-key cooldown & per-group concurrency limiter for chat commands.
 * Automatically prunes stale entries so memory stays strictly bounded.
 */
export class CommandRateLimiter {
  private readonly lastTriggeredMs = new Map<string, number>()
  private readonly activeSlots = new Map<string, number>()

  /**
   * Checks whether `key` is within `cooldownMs`.
   * If allowed, records `nowMs` and returns `0`; otherwise returns remaining ms (> 0).
   */
  tryConsumeCooldown(key: string, cooldownMs: number, nowMs = Date.now()): number {
    if (cooldownMs <= 0) return 0
    const prev = this.lastTriggeredMs.get(key)
    if (prev !== undefined) {
      const elapsed = nowMs - prev
      if (elapsed >= 0 && elapsed < cooldownMs) {
        return cooldownMs - elapsed
      }
    }
    this.lastTriggeredMs.delete(key)
    this.lastTriggeredMs.set(key, nowMs)
    if (this.lastTriggeredMs.size > MAX_COOLDOWN_KEYS) {
      this.pruneCooldowns(nowMs)
    }
    return 0
  }

  /**
   * Tries to acquire one of `maxConcurrent` slots for `scopeKey`.
   * Returns a release function on success, or `null` when saturated.
   */
  tryAcquireSlot(scopeKey: string, maxConcurrent: number): (() => void) | null {
    const current = this.activeSlots.get(scopeKey) ?? 0
    if (current >= maxConcurrent) return null
    this.activeSlots.set(scopeKey, current + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const next = (this.activeSlots.get(scopeKey) ?? 1) - 1
      if (next <= 0) {
        this.activeSlots.delete(scopeKey)
      } else {
        this.activeSlots.set(scopeKey, next)
      }
    }
  }

  getActiveSlots(scopeKey: string): number {
    return this.activeSlots.get(scopeKey) ?? 0
  }

  clear(): void {
    this.lastTriggeredMs.clear()
    this.activeSlots.clear()
  }

  private pruneCooldowns(nowMs: number): void {
    // Drop entries older than 5 minutes first; then trim oldest LRU keys down to half capacity
    const staleThreshold = nowMs - 5 * 60_000
    for (const [k, ts] of this.lastTriggeredMs.entries()) {
      if (ts < staleThreshold) {
        this.lastTriggeredMs.delete(k)
      }
    }
    while (this.lastTriggeredMs.size > MAX_COOLDOWN_KEYS / 2) {
      const oldest = this.lastTriggeredMs.keys().next().value
      if (oldest === undefined) break
      this.lastTriggeredMs.delete(oldest)
    }
  }
}

/** Runs `worker` over `items` with a bounded maximum concurrency. */
export async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return
  const limit = Math.max(1, Math.min(items.length, Math.floor(concurrency)))
  let nextIdx = 0
  const runners = Array.from({ length: limit }, async () => {
    while (true) {
      const idx = nextIdx++
      if (idx >= items.length) return
      await worker(items[idx], idx)
    }
  })
  await Promise.all(runners)
}
