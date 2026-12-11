export class ApplicationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ApplicationError";
    this.code = code;
  }
}

/** A managed create was not dispatched, accepted, or left owned after a confirmed rollback. */
export class ApplicationCreateNotSent extends Error {
  constructor(cause: unknown) { super("Application create was not dispatched", { cause }); }
}

export function createBeforeDispatch<T>(managed: boolean, prepare: () => T): T {
  try { return prepare(); }
  catch (error) {
    if (managed) throw new ApplicationCreateNotSent(error);
    throw error;
  }
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new DOMException("The operation was aborted", "AbortError");
}

/** Cancellation changes the caller's wait; it never retries an uncertain operation. */
export function untilApplicationAbort<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return work;
  if (signal.aborted) {
    void work.catch(() => undefined);
    return Promise.reject(signal.reason ?? new DOMException("The operation was aborted", "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const aborted = () => reject(signal.reason ?? new DOMException("The operation was aborted", "AbortError"));
    signal.addEventListener("abort", aborted, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", aborted));
  });
}
