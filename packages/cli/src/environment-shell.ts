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

type Attachment = {
  send(frame: Buffer): Promise<void>;
  forward(guest: number, local?: number): void;
  response: ServerResponse;
};

export class EnvironmentShell {
  readonly stdin = new PassThrough();
  #client: Attachment | undefined;
  #tail: Buffer[] = [];
  #tailBytes = 0;
  #autoForwards = new Map<number, number>();

  get attached() { return this.#client !== undefined; }

  autoForward(guest: number, local?: number) {
    if (local === undefined) this.#autoForwards.delete(guest);
    else this.#autoForwards.set(guest, local);
    this.#client?.forward(guest, local);
  }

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
    let forwardingQueued = false;
    const forwarding = new Map<number, number>();
    const announce = async (ports: Iterable<readonly [number, number]>) => {
      for (const [guest, local] of ports) {
        if (attachmentSignal.aborted) return;
        if (this.#autoForwards.get(guest) !== local) continue;
        const notice = Buffer.from(`fabric: forwarding http://127.0.0.1:${local} to guest port ${guest}\r\n`);
        for (const frame of frames(2, notice)) await writeOutput(response, frame, attachmentSignal);
      }
    };
    const client: Attachment = {
      response,
      send: frame => pending = pending.then(async () => {
        if (!attachmentSignal.aborted) await writeOutput(response, frame, attachmentSignal);
      }).catch(destroy),
      forward(guest, local) {
        if (local === undefined) {
          forwarding.delete(guest);
          return;
        }
        forwarding.set(guest, local);
        if (forwardingQueued) return;
        forwardingQueued = true;
        pending = pending.then(() => {
          const ports = [...forwarding];
          forwarding.clear();
          forwardingQueued = false;
          return announce(ports);
        }).catch(destroy);
      },
    };
    this.#client = client;
    response.once("close", disconnect);
    const autoForwards = [...this.#autoForwards];
    pending = (async () => {
      await announce(autoForwards);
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
