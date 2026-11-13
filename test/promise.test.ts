import test from 'node:test';
import assert from 'node:assert/strict';
import { PromiseCache } from '../src/cache-promise.js';
import { retryPromise } from '../src/retry-promise.js';
import { retryableBackendRead } from '../src/backend.js';

test('cachePromise caches generic values, shares concurrent work and clears a key, group or all groups', async () => {
  const cache = new PromiseCache();
  let calls = 0;
  const get = (group: string, key: string) => cache.cachePromise({ group, key }, async () => ++calls);
  const values = await Promise.all(Array.from({ length: 10 }, () => get('nodes', 'url-a')));
  assert.deepEqual(values, Array(10).fill(1));
  assert.equal(await get('nodes', 'url-a'), 1);
  assert.equal(await get('nodes', 'url-b'), 2); assert.equal(await get('other-session', 'url-a'), 3);
  cache.clear('nodes', 'url-a');
  assert.equal(await get('nodes', 'url-a'), 4); assert.equal(await get('nodes', 'url-b'), 2);
  cache.clear('nodes');
  assert.equal(await get('nodes', 'url-b'), 5); assert.equal(await get('other-session', 'url-a'), 3);
  cache.clear(); assert.equal(await get('other-session', 'url-a'), 6);
  const options = { group: 'empty', key: 'null' };
  assert.equal(await cache.cachePromise(options, async () => null), null);
  assert.equal(await cache.cachePromise(options, async () => 'different'), null);
});

test('clear during an in-flight call prevents stale refill and late failure cannot evict a newer entry', async () => {
  const cache = new PromiseCache(), options = { group: 'nodes', key: 'url' };
  let release!: (value: string) => void;
  const old = cache.cachePromise(options, () => new Promise<string>(resolve => { release = resolve; }));
  await Promise.resolve(); await Promise.resolve();
  cache.clear('nodes');
  assert.equal(await cache.cachePromise(options, async () => 'new'), 'new');
  release('old'); assert.equal(await old, 'old');
  assert.equal(await cache.cachePromise(options, async () => 'wrong'), 'new');
  cache.clear('nodes', 'url');
  let fail!: (error: Error) => void;
  const pending = cache.cachePromise(options, () => new Promise<string>((_resolve, reject) => { fail = reject; }));
  const rejected = assert.rejects(pending, /late/);
  await Promise.resolve(); await Promise.resolve(); cache.clear();
  assert.equal(await cache.cachePromise(options, async () => 'latest'), 'latest');
  fail(new Error('late')); await rejected;
  assert.equal(await cache.cachePromise(options, async () => 'wrong'), 'latest');
});

test('retryPromise composes with cache and validation; errors never become cached successes', async () => {
  const cache = new PromiseCache(); let calls = 0;
  const read = () => cache.cachePromise({ group: 'nodes', key: 'url' }, async () => {
    const value = await retryPromise({ retries: 2, minTimeout: 0, shouldRetry: ({ error }) => retryableBackendRead(error) }, async () => {
      calls++;
      if (calls < 3) throw new Error('BACKEND_HTTP_503');
      return calls === 3 ? { invalid: true } : { valid: true };
    });
    if (!('valid' in value)) throw new Error('INVALID_SCHEMA');
    return value;
  });
  await assert.rejects(read(), /INVALID_SCHEMA/); assert.equal(calls, 3);
  assert.deepEqual(await read(), { valid: true }); assert.equal(calls, 4);
  assert.deepEqual(await read(), { valid: true }); assert.equal(calls, 4);
  for (const message of ['BACKEND_HTTP_401', 'BACKEND_HTTP_403', 'BACKEND_HTTP_404', 'BACKEND_INVALID_NODE_INFO']) {
    let attempts = 0;
    await assert.rejects(retryPromise({ retries: 2, minTimeout: 0, shouldRetry: ({ error }) => retryableBackendRead(error) }, async () => {
      attempts++; throw new Error(message);
    }), new RegExp(message));
    assert.equal(attempts, 1);
  }
  assert.equal(retryableBackendRead(new Error('BACKEND_UNREACHABLE', { cause: new DOMException('cancelled', 'AbortError') })), false);
  assert.equal(retryableBackendRead(new Error('BACKEND_UNREACHABLE', { cause: new TypeError('network') })), true);
});
