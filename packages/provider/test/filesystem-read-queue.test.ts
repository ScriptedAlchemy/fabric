import assert from "node:assert/strict";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createFilesystemOperations } from "../src/filesystem-provider.ts";

const flags = { read: true, write: true, truncate: false, append: false };
type ReadResult = { bytesRead: number; buffer: Buffer };
type ReadMethod = (buffer: Buffer, offset?: number, length?: number, position?: number) => Promise<ReadResult>;

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function waitFor(predicate: () => boolean) {
  for (let index = 0; index < 1000; index++) {
    if (predicate()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail("condition was not reached");
}

async function turn() {
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
}

test("per-handle reads overlap, while mutations and close form barriers", async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-read-queue-"));
  await writeFile(join(root, "data"), "abcdefghijklmnop");
  const operations = await createFilesystemOperations(root);
  t.after(async () => {
    await operations.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  const opened = await operations.execute({ op: "open", args: ["/data", flags] }, undefined) as { handle: string };
  const handle = opened.handle;

  // Node does not export FileHandle. Obtain its prototype from a temporary handle and gate actual read calls.
  const probe = await open(join(root, "probe"), "w");
  const FileHandle = probe.constructor as unknown as { prototype: { read: ReadMethod } };
  await probe.close();
  const originalRead = FileHandle.prototype.read;
  let releaseFirst: ReturnType<typeof deferred<ReadResult>> | undefined;
  let releaseSecond: ReturnType<typeof deferred<ReadResult>> | undefined;
  let entered = 0;
  const releaseRead = (args: Parameters<ReadMethod>, bytes: number) => ({ bytesRead: bytes, buffer: args[0] });
  FileHandle.prototype.read = function patchedRead(this: unknown, ...args: Parameters<ReadMethod>) {
    // Start the real call to prove entry, but keep the returned promise under test control. Resolving the gate with
    // the requested byte count prevents a fast real completion from releasing the queue before the explicit step.
    void originalRead.apply(this, args).catch(() => {});
    entered++;
    if (entered === 1) {
      releaseFirst = deferred<ReadResult>();
      return releaseFirst.promise.then(() => releaseRead(args, args[2] ?? args[0].byteLength));
    }
    if (entered === 2) {
      releaseSecond = deferred<ReadResult>();
      return releaseSecond.promise.then(() => releaseRead(args, args[2] ?? args[0].byteLength));
    }
    return originalRead.apply(this, args);
  };
  t.after(() => { FileHandle.prototype.read = originalRead; });

  const first = operations.execute({ op: "read", args: [handle, 0, 8] }, undefined);
  await waitFor(() => entered === 1);
  const second = operations.execute({ op: "read", args: [handle, 8, 8] }, undefined);
  await waitFor(() => entered === 2);
  assert.equal(entered, 2, "two independent positional reads entered together");

  const mutation = operations.execute({ op: "write", args: [handle, 0, Buffer.from("ABCDEFGH")] }, undefined);
  let mutationSettled = false;
  void mutation.then(() => { mutationSettled = true; });
  await turn();
  assert.equal(mutationSettled, false, "a mutation waits for both active reads");

  releaseFirst!.resolve({ bytesRead: 8, buffer: Buffer.from("abcdefgh") });
  await turn();
  assert.equal(mutationSettled, false, "one finishing read does not release the barrier");
  releaseSecond!.resolve({ bytesRead: 8, buffer: Buffer.from("ijklmnop") });
  assert.equal(await mutation, 8);

  assert.deepEqual(Buffer.from(await operations.execute({ op: "read", args: [handle, 0, 8] }, undefined) as Uint8Array),
    Buffer.from("ABCDEFGH"));
  assert.deepEqual(Buffer.from(await operations.execute({ op: "read", args: [handle, 8, 8] }, undefined) as Uint8Array),
    Buffer.from("ijklmnop"));

  // Close waits for a read admitted before it. A read submitted after close is rejected once retirement completes.
  const closeReadGate = deferred<ReadResult>();
  entered = 0;
  FileHandle.prototype.read = function patchedCloseRead(this: unknown, ...args: Parameters<ReadMethod>) {
    void originalRead.apply(this, args).catch(() => {});
    entered++;
    if (entered === 1) {
      return closeReadGate.promise.then(() => releaseRead(args, args[2] ?? args[0].byteLength));
    }
    return originalRead.apply(this, args);
  };
  const closingRead = operations.execute({ op: "read", args: [handle, 0, 4] }, undefined);
  await waitFor(() => entered === 1);
  const close = operations.execute({ op: "closeFile", args: [handle] }, undefined);
  let closeSettled = false;
  void close.then(() => { closeSettled = true; });
  await turn();
  assert.equal(closeSettled, false, "close waits for the active reader");
  closeReadGate.resolve({ bytesRead: 4, buffer: Buffer.from("ABCD") });
  assert.deepEqual(Buffer.from(await closingRead as Uint8Array), Buffer.from("ABCD"));
  await close;
  assert.equal(closeSettled, true);
  await assert.rejects(operations.execute({ op: "read", args: [handle, 0, 4] }, undefined), { code: "EBADF" });
});

test("a failed read rejects only its caller, and a read waiting for a slot still runs", async t => {
  const root = await mkdtemp(join(tmpdir(), "fabric-read-queue-"));
  await writeFile(join(root, "data"), "abcdefghijklmnop");
  const operations = await createFilesystemOperations(root);
  t.after(async () => {
    await operations.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  const { handle } = await operations.execute({ op: "open", args: ["/data", flags] }, undefined) as { handle: string };

  const probe = await open(join(root, "data"), "r");
  const prototype = Object.getPrototypeOf(probe) as { read: ReadMethod };
  await probe.close();
  const original = prototype.read;
  const release = deferred();
  let calls = 0;
  // Eight reads fill the handle's slots and wait. The first of them fails like a disk error once released.
  prototype.read = async function (this: unknown, ...args: Parameters<ReadMethod>) {
    const call = ++calls;
    if (call <= 8) await release.promise;
    if (call === 1) throw Object.assign(new Error("simulated disk error"), { code: "EIO" });
    return original.apply(this, args);
  };
  t.after(() => { prototype.read = original; });
  // Without a listener Node ends the process on an unhandled rejection, which is how a provider would die.
  const unhandled: unknown[] = [];
  const record = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", record);
  t.after(() => { process.off("unhandledRejection", record); });

  const reads = Array.from({ length: 9 }, (_, index) => operations.execute({ op: "read", args: [handle, index, 1] }, undefined));
  await waitFor(() => calls === 8);
  release.resolve();
  const settled = await Promise.allSettled(reads);
  assert.equal(settled[0]!.status, "rejected");
  assert.equal(((settled[0] as PromiseRejectedResult).reason as { code?: string }).code, "EIO");
  assert.deepEqual(settled.slice(1).map(result => result.status), Array.from({ length: 8 }, () => "fulfilled"));
  assert.equal(calls, 9, "the ninth read ran after a slot came free");
  await turn();
  await turn();
  assert.deepEqual(unhandled, []);
});
