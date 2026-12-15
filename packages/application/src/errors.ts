import type { ParseResult } from "@fabric/contract";

export class ApplicationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ApplicationError";
    this.code = code;
  }
}

/** Returns a parsed value, or throws its first failure as an ApplicationError with `code`. */
export function applicationValue<T>(result: ParseResult<T>, code: string): T {
  if (!result.ok) throw new ApplicationError(code, `${result.error.path}: ${result.error.message}`);
  return result.value;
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
