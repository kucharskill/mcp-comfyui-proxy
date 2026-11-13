import pMemoize, { pMemoizeClear } from 'p-memoize';

type Reader = (action: () => Promise<unknown>) => Promise<unknown>;

// One owner per backend session. No TTL, timers or process-wide session registry.
export class PromiseCache {
  private groups = new Map<string, Map<string, Reader>>();

  cachePromise<T>({ group, key }: { group: string; key: string }, action: () => Promise<T>): Promise<T> {
    let entries = this.groups.get(group);
    if (!entries) { entries = new Map(); this.groups.set(group, entries); }
    let read = entries.get(key);
    if (!read) {
      read = pMemoize(async (work: () => Promise<unknown>) => work(), { cacheKey: () => key });
      entries.set(key, read);
    }
    const current = read, currentEntries = entries;
    return (read(action) as Promise<T>).catch(error => {
      if (currentEntries.get(key) === current) {
        currentEntries.delete(key);
        if (!currentEntries.size && this.groups.get(group) === currentEntries) this.groups.delete(group);
      }
      throw error;
    });
  }

  clear(group?: string, key?: string) {
    for (const [name, entries] of this.groups) {
      if (group !== undefined && name !== group) continue;
      for (const [entryKey, read] of entries) {
        if (key !== undefined && entryKey !== key) continue;
        // The library also prevents an older in-flight call from refilling the cache.
        pMemoizeClear(read); entries.delete(entryKey);
      }
      if (!entries.size) this.groups.delete(name);
    }
  }
}
