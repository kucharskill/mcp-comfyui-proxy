import pRetry, { type Options } from 'p-retry';

export function retryPromise<T>(options: Options & { retries: number }, action: () => Promise<T>): Promise<T> {
  return pRetry(action, options);
}
