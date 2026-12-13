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
