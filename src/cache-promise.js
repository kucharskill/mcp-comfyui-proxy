import pMemoize, { pMemoizeClear } from 'p-memoize';

/** @typedef {(action: () => Promise<unknown>) => Promise<unknown>} Reader */

// One owner per backend session. No TTL, timers or process-wide session registry.
export class PromiseCache {
  /** @private @type {Map<string, Map<string, Reader>>} */
  groups = new Map();

  /**
   * @template T
   * @param {{group: string, key: string}} address
   * @param {() => Promise<T>} action
   * @returns {Promise<T>}
   */
  cachePromise({ group, key }, action) {
    let entries = this.groups.get(group);
    if (!entries) { entries = new Map(); this.groups.set(group, entries); }
    let read = entries.get(key);
    if (!read) {
      read = pMemoize(async (work) => work(), { cacheKey: () => key });
      entries.set(key, read);
    }
    const current = read, currentEntries = entries;
    return (read(action)).catch(error => {
      if (currentEntries.get(key) === current) {
        currentEntries.delete(key);
        if (!currentEntries.size && this.groups.get(group) === currentEntries) this.groups.delete(group);
      }
      throw error;
    });
  }

  /** @param {string} [group] @param {string} [key] */
  clear(group, key) {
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
