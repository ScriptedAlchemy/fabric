import type { ServerResponse } from "node:http";
import { PassThrough } from "node:stream";
import { frames, terminalResize } from "./environment-terminal.ts";
import { writeOutput } from "./output.ts";

const maxDetachedBytes = 256 * 1024;
const maxDetachedFrames = 256;
const maxTerminalPayload = 65536;

async function* terminalInput(source: AsyncIterable<Buffer>) {
  let pending: Buffer = Buffer.alloc(0);
  for await (const bytes of source) {
    pending = pending.length ? Buffer.concat([pending, bytes]) : bytes;
    while (pending.length >= 5) {
      const type = pending[0];
      const size = type === 2 ? 0 : pending.readUInt32BE(1);
      if (type !== 2 && (type !== 1 || size === 0 || size > maxTerminalPayload)) {
        throw new Error("Invalid terminal input frame.");
      }
      if (pending.length < size + 5) break;
      yield pending.subarray(0, size + 5);
      pending = pending.subarray(size + 5);
    }
  }
  if (pending.length) throw new Error("Incomplete terminal input frame.");
}

type Attachment = { send(frame: Buffer): Promise<void>; response: ServerResponse };

export class EnvironmentShell {
  readonly stdin = new PassThrough();
  #client: Attachment | undefined;
  #tail: Buffer[] = [];
  #tailBytes = 0;

  get attached() { return this.#client !== undefined; }

  attach(response: ServerResponse, source: AsyncIterable<Buffer>, signal: AbortSignal,
    resize: readonly [number, number] | undefined, detached: () => void) {
    const closed = new AbortController();
    const attachmentSignal = AbortSignal.any([signal, closed.signal]);
    const disconnect = () => {
      if (this.#client !== client) return;
      this.#client = undefined;
      closed.abort();
      detached();
    };
    const destroy = () => { disconnect(); response.destroy(); };
    let pending = Promise.resolve();
    const client: Attachment = {
      response,
      send: frame => pending = pending.then(async () => {
        if (!attachmentSignal.aborted) await writeOutput(response, frame, attachmentSignal);
      }).catch(destroy),
    };
    this.#client = client;
    response.once("close", disconnect);
    pending = (async () => {
      while (this.#tail.length && !attachmentSignal.aborted) {
        const frame = this.#tail.shift()!;
        this.#tailBytes -= frame.length;
        await writeOutput(response, frame, attachmentSignal);
      }
    })().catch(destroy);
    void (async () => {
      if (resize) await writeOutput(this.stdin, terminalResize(...resize), attachmentSignal);
      for await (const frame of terminalInput(source)) await writeOutput(this.stdin, frame, attachmentSignal);
    })().catch(() => { if (!attachmentSignal.aborted && !this.stdin.destroyed) destroy(); });
  }

  async output(kind: number, bytes: Uint8Array) {
    for (const frame of frames(kind, bytes)) {
      if (this.#client) await this.#client.send(frame);
      else {
        this.#tail.push(frame);
        this.#tailBytes += frame.length;
        while (this.#tailBytes > maxDetachedBytes || this.#tail.length > maxDetachedFrames) {
          this.#tailBytes -= this.#tail.shift()!.length;
        }
      }
    }
  }

  async finish(receipt: Buffer) {
    const client = this.#client;
    if (!client) return;
    for (const frame of frames(3, receipt)) await client.send(frame);
    client.response.end();
  }

  fail() { this.#client?.response.destroy(); }
}
