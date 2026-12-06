/** Stop waiting promptly and dispose of a late result when cancellation wins. */
export function untilAbort<T>(start: () => T | Promise<T>, signal: AbortSignal | undefined,
  onCancelledResult?: (result: T) => unknown): Promise<T> {
  signal?.throwIfAborted();
  if (!signal) return Promise.resolve(start());
  let abort: (() => void) | undefined;
  return new Promise<T>((resolve, reject) => {
    let settled = false, cancelled = false;
    abort = () => {
      if (settled) return;
      settled = cancelled = true;
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve(start()).then(result => {
      if (cancelled) return onCancelledResult?.(result);
      settled = true;
      resolve(result);
    }, error => {
      settled = true;
      reject(error);
    }).catch(reject);
  }).finally(() => { if (abort) signal.removeEventListener("abort", abort); });
}
