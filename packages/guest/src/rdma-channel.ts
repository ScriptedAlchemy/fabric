import { Buffer } from "node:buffer";
import { closeSync } from "node:fs";
import { legacyRdmaFrameBytes } from "@fabric/contract/filesystem-rdma";
import { spawnRdmaHelper } from "./rdma.ts";
import type { ChannelMemory } from "./rdma.ts";

const framePadding = 4096;
const tagBytes = 16;

/** The helper gives stdout exclusively to the local protocol. Diagnostics go to stderr. */
export function startRdmaChannel(path: string, args: readonly string[], secret: string, signal: AbortSignal,
  frameBytes = legacyRdmaFrameBytes, allocate?: ChannelMemory) {
  const slotSize = frameBytes + framePadding;
  let memory;
  try { memory = allocate?.(2 * slotSize); }
  catch {}
  let helper: ReturnType<typeof spawnRdmaHelper>;
  try {
    const helperArgs = memory ? [...args, String(frameBytes), "shared"]
      : frameBytes === legacyRdmaFrameBytes ? args : [...args, String(frameBytes)];
    helper = spawnRdmaHelper(path, helperArgs, signal, memory?.fd);
  } finally {
    if (memory) closeSync(memory.fd);
  }
  const mapping = memory && Buffer.from(memory.bytes);
  let awaitingReceive = false;
  const { stdin, stdout } = helper;
  let closed = false;
  const close = () => {
    closed = true;
    helper.stop();
  };
  const completion = helper.completion.then(() => { closed = true; });
  const output = stdout.iterator({ destroyOnReturn: false });
  let remaining = Buffer.alloc(0);
  stdin.write(`${secret}\n`);

  async function take(size: number) {
    if (remaining.length >= size) {
      const result = remaining.subarray(0, size);
      remaining = remaining.subarray(size);
      return result;
    }
    const chunks = [];
    let needed = size;
    while (remaining.length < needed) {
      chunks.push(remaining);
      needed -= remaining.length;
      const next = await output.next();
      if (next.done) throw new Error(helper.reason || "RoCEv2 helper closed the channel");
      remaining = next.value;
    }
    chunks.push(remaining.subarray(0, needed));
    remaining = remaining.subarray(needed);
    return Buffer.concat(chunks, size);
  }

  return {
    get closed() { return closed; }, close, completion,
    async listening() {
      // READY is the only variable-length text line. A port always has one to five digits.
      let ready = "";
      while (!ready.endsWith("\n") && ready.length < 12) ready += (await take(1)).toString("ascii");
      const port = Number(/^READY (\d{1,5})\n$/.exec(ready)?.[1]);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid RoCEv2 helper port");
      return port;
    },
    async ready() {
      if ((await take(5)).toString("ascii") !== "OPEN\n") throw new Error("RoCEv2 channel did not open");
    },
    async receive() {
      const size = (await take(4)).readUInt32BE();
      if (size > frameBytes) throw new Error("RoCEv2 helper frame exceeds the size limit");
      if (!mapping) return take(size);
      const frame = Buffer.from(mapping.subarray(tagBytes, tagBytes + size));
      awaitingReceive = false;
      return frame;
    },
    send(bytes: Buffer) {
      if (closed || awaitingReceive || bytes.length > frameBytes) return Promise.reject(new Error("Cannot send the RoCEv2 frame"));
      const size = Buffer.allocUnsafe(4);
      size.writeUInt32BE(bytes.length);
      return new Promise<void>((resolve, reject) => {
        if (mapping) {
          awaitingReceive = true;
          mapping.set(bytes, slotSize + tagBytes);
          stdin.write(size, error => error ? reject(error) : resolve());
          return;
        }
        stdin.cork();
        stdin.write(size);
        stdin.write(bytes, error => error ? reject(error) : resolve());
        stdin.uncork();
      });
    },
  };
}
