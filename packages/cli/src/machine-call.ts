export type ItemSink = (value: unknown) => Promise<void>;

/**
 * One started call. Only the machine knows whether the function answers once or is an async generator, so the caller gets
 * a promise that can also be iterated.
 */
export function callHandle(start: (item: ItemSink, stop: AbortSignal) => Promise<unknown>) {
  const stop = new AbortController();
  let offered: { value: unknown; taken(): void } | undefined;
  let arrived = Promise.withResolvers<void>();
  const result = start(value => new Promise(taken => {
    // Items on their way when the caller stopped reading are dropped.
    if (stop.signal.aborted) return taken();
    offered = { value, taken };
    arrived.resolve();
  }), stop.signal);

  async function* items() {
    try {
      for (;;) {
        // The call cannot end while an item is offered, so none is missed.
        await Promise.race([arrived.promise, result]);
        if (!offered) return;
        const { value, taken } = offered;
        offered = undefined;
        arrived = Promise.withResolvers();
        try { yield value; }
        finally { taken(); }
      }
    } finally {
      stop.abort(new Error("The caller stopped reading."));
      await result.catch(() => {});
    }
  }

  return Object.assign(result, {
    [Symbol.asyncIterator]() {
      // The loop reports a failure.
      result.catch(() => {});
      return items();
    },
  });
}
