import type { Fs, MountStats } from "unkernel";
import type { ReadableStream, WritableStream } from "node:stream/web";

interface Connection {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array | string>;
  closed: Promise<"closed" | "reset">;
  close(): void;
  reset(): void;
}

export function serve9p(transport: {
  listen(port: number, accept: (connection: Connection) => void): { close(): void };
}, log?: (message: string) => void): {
  add(fs: Fs, options: { readOnly: boolean }): { readonly stats: MountStats };
  close(): void;
};

export function nodeFs(root: string): Fs;
