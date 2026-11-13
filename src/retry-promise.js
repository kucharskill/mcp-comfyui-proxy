import pRetry, {} from 'p-retry';

/**
 * @template T
 * @param {import('p-retry').Options & {retries: number}} options
 * @param {() => Promise<T>} action
 * @returns {Promise<T>}
 */
export function retryPromise(options, action) {
  return pRetry(action, options);
}
