import "./private-home.mjs";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { existsSync, fstatSync } from "node:fs";
import { link, mkdir, mkdtemp, open, readFile, rename, rm, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { decodeJsonText } from "@fabric/contract";
import { decodePeerFilesystemPage, decodePeerOpened, decodePeerPathAttributes, decodePeerWalk, encodePeerPath, peerOperation } from "@fabric/contract/peer";
import { fileAttributesVersion } from "@fabric/peer";
import { peerTimingBytes } from "@fabric/peer/native";
import { createExportFileTables } from "@fabric/provider/file-locks";
import { createFilesystemOperations, filesystemFailure } from "@fabric/provider/filesystem-provider";
import { resolveNative } from "../packages/guest/src/native.ts";
import { detectRdma } from "@fabric/guest/rdma";
import { federationDirectory } from "./built-checkout.mjs";
import { checkDirectoryCancellation } from "./fixtures/peer-directory-cancellation.mjs";

const run = promisify(execFile);
const require = createRequire(import.meta.url);
const nodeHeaders = resolve(dirname(process.execPath), "../include/node");
const nativeBuildAvailable = process.platform === "linux" && process.arch === "arm64" &&
  existsSync(join(nodeHeaders, "node_api.h")) &&
  spawnSync("pkg-config", ["--exists", "libibverbs", "librdmacm"]).status === 0;

test("the native build publishes a verified peer engine", {
  skip: !nativeBuildAvailable && "needs RDMA",
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), "fabric-peer-link-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const build = fileURLToPath(new URL("../scripts/build-native.mjs", import.meta.url));
  const base = pathToFileURL(join(directory, "node") + "/");
  await mkdir(base);
  await writeFile(new URL("mf-manifest.json", base), "{}");
  await run(process.execPath, [build, directory]);
  const artifact = await resolveNative("fabric-peer-link", { base });
  assert.ok(artifact.path, artifact.reason);
  const frameTest = join(directory, "frames");
  const { stdout: verbs } = await run("pkg-config", ["--cflags", "--libs", "libibverbs", "librdmacm"]);
  const crypto = spawnSync("pkg-config", ["--cflags", "--libs", "libcrypto"], { encoding: "utf8" });
  await run("cc", ["-std=c11", "-O3", "-Wall", "-Wextra", "-Werror", "-pthread", "-Wl,--wrap=pthread_cond_clockwait",
    fileURLToPath(new URL("./fixtures/peer-link-frames.c", import.meta.url)),
    fileURLToPath(new URL("../native/peer-link/path.c", import.meta.url)),
    fileURLToPath(new URL("../native/peer-link/locks.c", import.meta.url)),
    fileURLToPath(new URL("../native/peer-link/owners.c", import.meta.url)), ...verbs.trim().split(/\s+/),
    ...(crypto.status === 0 ? crypto.stdout.trim().split(/\s+/) : ["-l:libcrypto.so.3"]), "-o", frameTest]);
  const schedulerTest = join(directory, "scheduler");
  await run("cc", ["-std=c11", "-O3", "-Wall", "-Wextra", "-Werror", "-pthread", "-Wl,--wrap=preadv2", "-Wl,--wrap=tfind",
    fileURLToPath(new URL("./fixtures/peer-link-scheduler.c", import.meta.url)),
    fileURLToPath(new URL("../native/peer-link/path.c", import.meta.url)),
    fileURLToPath(new URL("../native/peer-link/locks.c", import.meta.url)),
    fileURLToPath(new URL("../native/peer-link/owners.c", import.meta.url)), ...verbs.trim().split(/\s+/),
    ...(crypto.status === 0 ? crypto.stdout.trim().split(/\s+/) : ["-l:libcrypto.so.3"]), "-o", schedulerTest]);
  const completionTest = join(directory, "completion.node");
  await run("cc", ["-std=c11", "-O3", "-Wall", "-Wextra", "-Werror", "-pthread", "-shared", "-fPIC", "-I", nodeHeaders,
    ...["clock_gettime", "link_progress", "link_stop", "link_post", "link_take", "link_completion_fd", "link_completion_ready"]
      .map(name => `-Wl,--wrap=${name}`),
    ...["./fixtures/peer-link-completion.c", "../native/peer-link/engine.c", "../native/peer-link/path.c", "../native/peer-link/locks.c",
      "../native/peer-link/owners.c"]
      .map(path => fileURLToPath(new URL(path, import.meta.url))),
    ...verbs.trim().split(/\s+/), ...(crypto.status === 0 ? crypto.stdout.trim().split(/\s+/) : ["-l:libcrypto.so.3"]),
    "-o", completionTest]);
  const engine = require(artifact.path);
  assert.ok(engine.now() > 0n);
  // Both lanes: 2 x 16 slots of a 1 MiB bulk frame and of a 64 KiB small frame, each rounded up to whole pages.
  assert.equal(engine.laneBytes, 32 * (1024 * 1024 + 4096) + 32 * (64 * 1024 + 4096));
  assert.throws(() => engine.start("0.0.0.0", "invalid", 0, Buffer.alloc(32), engine.laneBytes), { errno: 22 });
  assert.throws(() => engine.start("127.0.0.1", "127.0.0.1", 0, Buffer.alloc(32)), { errno: 22 }, "a lane needs its admitted bytes");
  assert.throws(() => engine.start("127.0.0.1", "127.0.0.1", 0, Buffer.alloc(32), -1), { errno: 22 });
  assert.throws(() => engine.start("127.0.0.1", "127.0.0.1", 0, Buffer.alloc(32), engine.laneBytes, true), { errno: 22 });
  assert.throws(() => engine.start("127.0.0.1", "127.0.0.1", 1, Buffer.alloc(32), engine.laneBytes, "open"), { errno: 22 });

  await t.test("the native engine reads the shared vectors and authenticates each lane class", async () => {
    await run(frameTest, [fileURLToPath(new URL("./fixtures/peer-frame-headers.txt", import.meta.url))]);
  });

  await t.test("the engine answers ready requests while both disk workers or one lane's reply slots are held", async () => {
    const cached = join(directory, "scheduler-cached");
    const output = join(directory, "scheduler-output");
    await writeFile(cached, Buffer.alloc(16 * 1024, 3));
    await writeFile(output, Buffer.alloc(16 * 1024, 4));
    await run(schedulerTest, [cached, output]);
  });

  const { helper } = await detectRdma(pathToFileURL(join(federationDirectory, "node") + "/"));
  await t.test("native and TypeScript opens share the process descriptor budget", {
    skip: !helper && "needs RDMA",
  }, async t => {
    const [{ address }] = helper.interfaces;
    const fixture = fileURLToPath(new URL("./fixtures/file-descriptor-budget.mjs", import.meta.url));
    await writeFile(join(directory, "hello"), "hello");
    const { stdout } = await run("sh", ["-ec", 'ulimit -n 80; exec "$@"', "descriptor-budget",
      process.execPath, fixture, directory, artifact.path, address]);
    t.diagnostic(stdout.trim());
  });
  await t.test("the local RoCEv2 engine orders reads and writes and closes its scoped handles", {
    skip: !helper && "needs RDMA",
  }, async () => {
    const [{ address }] = helper.interfaces;
    const fixture = join(directory, "source");
    const contents = Buffer.alloc(16 * 1024);
    for (const [i, byte] of [5, 7, 11, 13].entries()) contents.fill(byte, i * 4096, (i + 1) * 4096);
    await writeFile(fixture, contents);
    const key = Buffer.alloc(32, 0x65);
    const server = engine.start(address, address, 0, key, engine.laneBytes, "open");
    void server.ready.catch(() => {});
    let client;
    try {
      const file = await open(fixture, "r");
      try { server.register(1, 11, file.fd, false, engine.now() + 60_000_000_000n, false); }
      finally { await file.close(); }
      client = engine.start(address, address, server.port, key, engine.laneBytes);
      await Promise.all([server.ready, client.ready]);
      assert.equal(server.stats().reservedBytes, engine.laneBytes, "admission reserves exactly the bytes the lanes register");
      assert.equal(client.stats().reservedBytes, engine.laneBytes);
      const commands = [];
      const response = Buffer.alloc(64 * 1024);
      const command = client.command(peerOperation.filesystem, 11, 0, Buffer.from("getattr"), response);
      void command.catch(() => {});
      while (!server.stats().busySlots && !server.stats().failure) await setImmediate();
      assert.equal(server.stats().failure, 0);
      server.onCommand((id, slot, operation, stream, ticket, body) => {
        assert.ok(operation === peerOperation.filesystem || operation === peerOperation.application);
        commands.push({ stream, ticket, text: body.toString() });
        server.replyCommand(id, slot, operation === peerOperation.application ? body : Buffer.from("filesystem reply"), 0);
      });
      const received = await command;
      assert.equal(response.subarray(0, received).toString(), "filesystem reply");
      assert.deepEqual(commands, [{ stream: 11, ticket: 0, text: "getattr" }]);
      const reverse = await open(fixture, "r");
      try { client.register(1, 0x80000001, reverse.fd, false, engine.now() + 60_000_000_000n, false); }
      finally { await reverse.close(); }
      const expiring = await open(fixture, "r");
      try { server.register(2, 22, expiring.fd, false, engine.now() + 60_000_000_000n, false); }
      finally { await expiring.close(); }
      const outputPath = join(directory, "written");
      const writable = await open(outputPath, "w+");
      try { server.register(3, 33, writable.fd, true, engine.now() + 60_000_000_000n, false); }
      finally { await writable.close(); }
      assert.equal(server.stats().descriptors, 3);
      assert.equal(server.renew(2, engine.now()), true);
      const invoke = (op, scope, offset, output) =>
        client.invoke(op, scope, 1, BigInt(offset), output.length, 0, output, Buffer.alloc(peerTimingBytes));
      const outputs = Array.from({ length: 4 }, () => Buffer.alloc(4096));
      const reverseBytes = Buffer.alloc(4096);
      assert.deepEqual(await Promise.all([...outputs.map((bytes, index) => invoke(1, 11, index * 4096, bytes)),
        server.invoke(peerOperation.read, 0x80000001, 1, 0n, 4096, 0, reverseBytes, Buffer.alloc(peerTimingBytes))]),
      [4096, 4096, 4096, 4096, 4096]);
      assert.deepEqual(Buffer.concat(outputs), contents);
      assert.deepEqual(reverseBytes, outputs[0]);
      await assert.rejects(invoke(1, 12, 0, outputs[0]), { errno: 9 });
      const write = (scope, handle, offset, buffer) =>
        client.invoke(peerOperation.write, scope, handle, BigInt(offset), buffer.length, 0, buffer, Buffer.alloc(peerTimingBytes));
      await assert.rejects(write(11, 1, 0, outputs[0]), { errno: 13 });
      const bulk = Buffer.alloc(1024 * 1024, 0xaa);
      await write(33, 3, 0, bulk);
      assert.deepEqual(await readFile(outputPath), bulk);
      const ownedRead = (handle, scope, length = bulk.length) => client.invoke(peerOperation.read, scope, handle, 0n, length, 0, undefined, Buffer.alloc(peerTimingBytes));
      const ownedBefore = client.stats().ownedReads ?? 0;
      const original = await ownedRead(3, 33);
      const view = original.subarray(0, 4096);
      const short = await ownedRead(1, 11, 4096);
      assert.deepEqual(short, contents.subarray(0, 4096));
      assert.equal(short.byteLength, 4096);
      assert.equal(short.buffer.byteLength, 4096, "a real 4 KiB owned read has a size-bounded backing store");
      assert.ok((client.stats().ownedReads ?? ownedBefore) >= ownedBefore + 2, "real payload sizes use the owned addon path");
      await write(33, 3, 4096, outputs[0]);
      const latest = await ownedRead(3, 33);
      assert.deepEqual(latest.subarray(4096, 8192), outputs[0]);
      assert.deepEqual(original, bulk);
      assert.deepEqual(view, bulk.subarray(0, 4096));
      assert.equal(commands.length, 1, "native reads and writes do not invoke the filesystem callback");
      const applicationBody = Buffer.from('{"operation":"describe"}');
      const applicationCount = await client.command(peerOperation.application, 44, 0, applicationBody, response);
      assert.deepEqual(response.subarray(0, applicationCount), applicationBody);
      assert.deepEqual(commands.at(-1), { stream: 44, ticket: 0, text: applicationBody.toString() });
      assert.equal(await client.invoke(peerOperation.truncate, 33, 3, 8192n, 0, 0, Buffer.alloc(0), Buffer.alloc(peerTimingBytes)), 0);
      const { fd } = server.metadata(33, 3, true);
      const closing = client.invoke(peerOperation.close, 33, 3, 0n, 0, 0, Buffer.alloc(0), Buffer.alloc(peerTimingBytes));
      try {
        assert.throws(() => server.metadata(11, 3, true), { errno: 9 });
        assert.equal(fstatSync(fd).size, 8192);
      } finally {
        server.metadata(33, 3, false);
      }
      assert.equal(await closing, 0);
      assert.deepEqual(await readFile(outputPath), Buffer.concat([bulk.subarray(0, 4096), outputs[0]]));
      const distant = await open(fixture, "r");
      let newHandle;
      try { newHandle = server.register(0x01000001, 11, distant.fd, false, engine.now() + 60_000_000_000n, false); }
      finally { await distant.close(); }
      assert.equal(newHandle, 0x01000001);
      assert.deepEqual(await ownedRead(newHandle, 11), contents);
      assert.deepEqual(await ownedRead(1, 11), contents);
      assert.equal(await client.invoke(peerOperation.close, 11, newHandle, 0n, 0, 0, Buffer.alloc(0), Buffer.alloc(peerTimingBytes)), 0);
      assert.equal(await invoke(3, 11, 0, Buffer.alloc(0)), 0);
      await assert.rejects(invoke(1, 11, 0, outputs[0]), { errno: 9 });
      assert.equal(server.stats().descriptors, 0);

      const gated = await open(fixture, "r");
      let gatedHandle;
      try { gatedHandle = server.register(1, 44, gated.fd, false, engine.now() + 60_000_000_000n, true); }
      finally { await gated.close(); }
      const fallbacks = server.stats().fallbacks;
      const denied = assert.rejects(ownedRead(gatedHandle, 44), { errno: 110 });
      while (server.stats().fallbacks === fallbacks) await setImmediate();
      await Promise.all([server.retire(44, gatedHandle), denied]);
      assert.equal(server.stats().descriptors, 0);
      const admission = server.stats();
      assert.equal(admission.lateAdmissions, 0);
      assert.ok(admission.lastAdmissionNs < admission.lastAdmissionDeadlineNs);
      assert.ok(admission.expiredOperations > 0);
      assert.ok(admission.firstRefusalNs >= admission.firstRefusalDeadlineNs);

      client.stop();
      const [requester, exporter] = await Promise.all([client.closed, server.closed]);
      for (const end of [requester, exporter]) {
        assert.equal(end.reservedBytes, 0);
        assert.equal(end.busySlots, 0);
      }
    } finally {
      client?.stop();
      server.stop();
      await Promise.all([client?.closed, server.closed]);
    }
  });

  await t.test("an engine registers no more lane memory than its admission reserved", {
    skip: !helper && "needs RDMA",
  }, async () => {
    const [{ address }] = helper.interfaces;
    const key = Buffer.alloc(32, 0x4d);
    const server = engine.start(address, address, 0, key, engine.laneBytes - 1);
    const refused = assert.rejects(server.ready, { errno: 12 });
    const client = engine.start(address, address, server.port, key, engine.laneBytes);
    try {
      await refused;
      client.stop();
      await assert.rejects(client.ready);
    } finally {
      client.stop();
      server.stop();
      await Promise.all([client.closed, server.closed]);
    }
    assert.equal((await server.closed).reservedBytes, 0);
  });

  await t.test("a small-class reply reaches an awake JavaScript thread without waiting for the engine thread", async () => {
    const addon = require(completionTest);
    const link = addon.start("127.0.0.1", "127.0.0.1", 1, Buffer.alloc(32), addon.laneBytes);
    try {
      await link.ready;
      assert.equal(link.stats().watching, 1);
      const response = Buffer.alloc(64 * 1024);
      const request = () => link.command(peerOperation.application, 45, 0, Buffer.from("call"), response);
      async function reply(pending) {
        const wakes = link.stats().directWakes;
        addon.complete(link, 1);
        assert.equal(response.subarray(0, await pending).toString(), "reply");
        assert.equal(link.stats().directWakes, wakes + 1);
      }
      async function expectSleep() {
        // The test clock is frozen, so the idle phase sees the same deadline even after a long deschedule.
        await setImmediate();
        await setImmediate();
        assert.equal(link.stats().hot, 0);
      }

      let pending = request();
      assert.equal(link.stats().hot, 1);
      addon.advance(100_000);
      await reply(pending);
      assert.equal(link.stats().replyTimeNs, 100_000);
      await expectSleep();

      pending = request();
      addon.advance(199_999);
      await setImmediate();
      assert.equal(link.stats().hot, 1, "a short reply average gets a 200 µs floor");
      addon.advance(1);
      await expectSleep();
      addon.advance(20_000_000);
      await reply(pending);
      assert.equal(link.stats().replyTimeNs, 5_075_000);
      pending = request();
      assert.equal(link.stats().hot, 0, "a long reply average does not keep the requester awake");
      await reply(pending);
      assert.equal(link.stats().replyTimeNs, 3_806_250);
      pending = request();
      addon.advance(4_757_811);
      await setImmediate();
      assert.equal(link.stats().hot, 1, "the requester window is 1.25 times its short reply average");
      addon.advance(1);
      await expectSleep();
      await reply(pending);

      let incoming;
      link.onCommand((_id, _slot, _operation, _stream, _ticket, body) => incoming.resolve(body.toString()));
      async function arrive(gap) {
        incoming = Promise.withResolvers();
        addon.advance(gap);
        addon.complete(link, 2);
        assert.equal(await incoming.promise, "command");
      }
      await arrive(0);
      await arrive(1_000_000);
      assert.equal(link.stats().commandGapNs, 1_000_000);
      addon.advance(1_249_999);
      await setImmediate();
      assert.equal(link.stats().hot, 1, "a responder stays awake for 1.25 times its short gap");
      addon.advance(1);
      await expectSleep();
      await arrive(20_000_000);
      assert.equal(link.stats().commandGapNs, 5_750_000);
      assert.equal(link.stats().hot, 0, "a sparse responder stays asleep");
      // A closed session must also stop an active watcher and idle poll.
      await arrive(1_000_000);
      assert.equal(link.stats().hot, 1);
    } finally {
      link.stop();
      const { watching, hot } = await link.closed;
      assert.deepEqual([watching, hot], [0, 0]);
    }
  });

  await t.test("a cached read completes over RoCEv2 while gated reads hold both disk workers", {
    skip: !helper && "needs RDMA",
  }, async () => {
    const [{ address }] = helper.interfaces;
    const fixture = join(directory, "workers");
    const contents = Buffer.alloc(16 * 1024, 9);
    await writeFile(fixture, contents);
    const key = Buffer.alloc(32, 0x79);
    const server = engine.start(address, address, 0, key, engine.laneBytes);
    void server.ready.catch(() => {});
    let client;
    try {
      const deadline = engine.now() + 60_000_000_000n;
      const register = async (scope, gate) => {
        const file = await open(fixture, "r");
        try { return server.register(1, scope, file.fd, false, deadline, gate); }
        finally { await file.close(); }
      };
      const gates = [[61, await register(61, true)], [62, await register(62, true)]];
      const plain = await register(63, false);
      client = engine.start(address, address, server.port, key, engine.laneBytes);
      await Promise.all([server.ready, client.ready]);
      const read = (scope, handle) =>
        client.invoke(peerOperation.read, scope, handle, 0n, 4096, 0, Buffer.alloc(4096), Buffer.alloc(peerTimingBytes));
      const held = gates.map(([scope, handle]) => assert.rejects(read(scope, handle), { errno: 110 }));
      while (server.stats().fallbacks < 2 && !server.stats().failure) await setImmediate();
      assert.equal(server.stats().failure, 0);
      const output = Buffer.alloc(4096);
      assert.equal(await client.invoke(peerOperation.read, 63, plain, 0n, 4096, 0, output, Buffer.alloc(peerTimingBytes)), 4096);
      assert.deepEqual(output, contents.subarray(0, 4096));
      assert.equal(server.stats().fallbacks, 2, "the cached read took no disk worker");
      await Promise.all([...gates.map(([scope, handle]) => server.retire(scope, handle)), ...held]);
    } finally {
      client?.stop();
      server.stop();
      await Promise.allSettled([client?.closed, server.closed]);
    }
  });

  await t.test("a requester stops polling for a slow reply and still settles it through the completion notification", {
    skip: !helper && "needs RDMA",
  }, async () => {
    const [{ address }] = helper.interfaces;
    const key = Buffer.alloc(32, 0x7a);
    const server = engine.start(address, address, 0, key, engine.laneBytes);
    void server.ready.catch(() => {});
    const client = engine.start(address, address, server.port, key, engine.laneBytes);
    try {
      await Promise.all([server.ready, client.ready]);
      const held = [];
      server.onCommand((id, slot, _operation, _stream, _ticket, body) => held.push({ id, slot, body }));
      const response = Buffer.alloc(64 * 1024);
      const body = Buffer.from("held call");
      let settled = false;
      const pending = client.command(peerOperation.application, 47, 0, body, response).finally(() => { settled = true; });
      while (!held.length) await setImmediate();
      // The reply is withheld, so the window the requester polls for has to run out before it does.
      while (client.stats().hot) await delay(1);
      assert.equal(settled, false);
      const [{ id, slot }] = held;
      server.replyCommand(id, slot, body, 0);
      assert.deepEqual(response.subarray(0, await pending), body);
      assert.ok(client.stats().replyTimeNs > 0);
    } finally {
      client.stop();
      server.stop();
      await Promise.allSettled([client.closed, server.closed]);
    }
    assert.equal((await client.closed).hot, 0);
  });

  await t.test("the native path commands match the Node filesystem beneath the export root", {
    skip: !helper && "needs RDMA",
  }, async () => {
    const [{ address }] = helper.interfaces;
    const root = join(directory, "export");
    await mkdir(join(root, "many"), { recursive: true });
    await writeFile(join(root, "regular"), "file contents");
    await writeFile(join(root, "many", 'quote"slash\\newline\n'), "");
    const invalidName = Buffer.concat([Buffer.from(join(root, "many") + "/"), Buffer.from([255])]);
    await writeFile(invalidName, "");
    const mtime = new Date("2026-12-08T00:00:00.123Z");
    await utimes(join(root, "regular"), mtime, mtime);
    await symlink(directory, join(root, "outside"));
    await symlink("regular", join(root, "inside"));
    await Promise.all(Array.from({ length: 650 }, (_, i) => writeFile(join(root, "many", `${i}-${"n".repeat(220)}`), "")));
    const portable = await createFilesystemOperations(root, createExportFileTables(engine));
    const key = Buffer.alloc(32, 32);
    const server = engine.start(address, address, 0, key, engine.laneBytes);
    void server.ready.catch(() => {});
    let client;
    try {
      client = engine.start(address, address, server.port, key, engine.laneBytes);
      await Promise.all([server.ready, client.ready]);
      const lease = engine.now() + 60_000_000_000n;
      const descriptor = await open(root, "r");
      try {
        server.bindMount(11, descriptor.fd, root, false, lease, 0n, 0n);
        server.bindMount(12, descriptor.fd, root, true, lease, 0n, 0n);
        server.bindMount(13, descriptor.fd, root, true, lease, 0n, 0n);
      }
      finally { await descriptor.close(); }
      const args = ["/regular", { read: true, write: false, truncate: false, append: false }];
      let pages = 0;
      async function command(op, args, scope = 11) {
        let body = Buffer.from(encodePeerPath(op, args));
        let ticket = 0;
        const chunks = [];
        do {
          const output = Buffer.alloc(64 * 1024);
          const count = await client.command(peerOperation.path, scope, ticket, body, output);
          const page = decodePeerFilesystemPage(output.subarray(0, count));
          ticket = page.ticket;
          chunks.push(page.body);
          body = Buffer.alloc(0);
          pages++;
        } while (ticket);
        const document = decodeJsonText(Buffer.concat(chunks).toString());
        assert.ok(document.ok, document.error?.message);
        const result = document.value;
        const versioned = attrs => ({ ...attrs, version: fileAttributesVersion(attrs) });
        if (!result.error && (op === "getattr" || op === "fileGetattr")) result.result = versioned(decodePeerPathAttributes(result.result));
        if (!result.error && op === "walk") result.result = decodePeerWalk(result.result, args[1].length).map(versioned);
        if (!result.error && op === "open") {
          const opened = decodePeerOpened(result.result);
          result.result = { ...opened, attr: versioned(opened.attr) };
        }
        return result;
      }
      const wire = value => JSON.parse(JSON.stringify(value, (_, item) => typeof item === "bigint" ? String(item) : item));
      const access = { scope: "proof", mode: "ro" };
      const execute = (op, args) => portable.execute({ op, args }, access);
      async function errno(op, args) {
        const failure = await execute(op, args).catch(error => JSON.parse(filesystemFailure(error).body).error);
        assert.ok(failure.code);
        assert.equal((await command(op, args)).error.code, failure.code);
      }
      for (const path of ["/", "/regular", "/outside", "/inside"]) {
        assert.deepEqual((await command("getattr", [path])).result, wire(await execute("getattr", [path])));
      }
      for (const path of ["/missing", "/outside/regular", "/regular/child", "/regular//child", "/../regular"]) {
        await errno("getattr", [path]);
      }
      // A walk resolves each name as a getattr would, and stops after a name that is not a directory or does not resolve.
      await mkdir(join(root, "a", "b", "c"), { recursive: true });
      await writeFile(join(root, "a", "b", "c", "leaf"), "leaf");
      for (const [base, names] of [["/", ["regular"]], ["/", ["a", "b", "c", "leaf"]], ["/a/b", ["c", "leaf"]], ["/", ["a", "missing", "c"]],
        ["/", ["regular", "child"]], ["/", ["outside", "regular"]], ["/", ["inside"]], ["/", ["a", "b", "c", "leaf", "x"]]]) {
        assert.deepEqual((await command("walk", [base, names])).result, wire(await execute("walk", [base, names])), `${base} ${names}`);
      }
      for (const [base, names] of [["/", ["missing"]], ["/outside", ["regular"]], ["/regular", ["child"]], ["/missing", ["a"]]]) {
        await errno("walk", [base, names]);
      }
      for (const path of ["/", "/missing", "/inside", "/outside", "/many"]) await errno("open", [path, args[1]]);
      await errno("open", ["/regular", { ...args[1], write: true }]);
      await errno("open", ["/regular", { ...args[1], append: true }]);
      await errno("readdir", ["/inside"]);
      const before = pages;
      const byName = (a, b) => a.name.localeCompare(b.name);
      assert.deepEqual((await command("readdir", ["/many"])).result.sort(byName), wire(await execute("readdir", ["/many"])).sort(byName));
      assert.ok(pages - before > 1);
      await checkDirectoryCancellation(client.command.bind(client), 11, 12, () => server.stats().directoryPages);
      const heldListing = Buffer.from(encodePeerPath("readdir", ["/many"]));
      const heldOutput = Buffer.alloc(64 * 1024);
      const holdPage = async scope => {
        const length = await client.command(peerOperation.path, scope, 0, heldListing, heldOutput);
        const { ticket } = decodePeerFilesystemPage(heldOutput.subarray(0, length));
        assert.ok(ticket);
        return ticket;
      };
      const ticket = await holdPage(12);
      await client.command(peerOperation.filesystemPageRelease, 11, ticket, Buffer.alloc(0), Buffer.alloc(0));
      assert.equal(server.stats().directoryPages, 1, "a different mount cannot release the ticket");
      await holdPage(11);
      await unlink(invalidName);
      const { result: handle } = await command("open", args);
      const ordinary = await execute("open", args);
      assert.equal(handle.writable, ordinary.writable);
      assert.deepEqual(handle.attr, wire(ordinary.attr), "an open answers the attributes of the descriptor it opened");
      assert.deepEqual(handle.attr, (await command("getattr", ["/regular"])).result, "as a getattr of its path would");
      const actual = (await command("fileGetattr", [handle.handle])).result;
      const expected = wire(await execute("fileGetattr", [ordinary.handle]));
      for (const key of ["mode", "size", "type", "dev", "ino", "nlink", "uid", "gid"]) assert.equal(actual[key], expected[key]);
      assert.equal(actual.uid, undefined, "descriptor attributes use the same guest owner as path attributes");
      assert.equal(actual.gid, undefined);
      assert.equal(actual.version, fileAttributesVersion(actual));
      const lock = { type: 1, start: 0, length: 0, procId: 42, block: false };
      assert.equal((await command("lockFile", [handle.handle, lock], 11)).error.code, "EROFS");
      await writeFile(join(root, "append-shared"), "first");
      const { result: first } = await command("open", ["/append-shared", { ...args[1], write: true, append: true }], 12);
      const { result: second } = await command("open", ["/append-shared", { ...args[1], write: true, append: true }], 13);
      const invalidLock = Buffer.from(encodePeerPath("lockFile", [first.handle, lock])).subarray(0, -1);
      const invalidReply = Buffer.alloc(64 * 1024);
      const invalidSize = await client.command(peerOperation.path, 12, 0, invalidLock, invalidReply);
      const { body: refusal } = decodePeerFilesystemPage(invalidReply.subarray(0, invalidSize));
      assert.equal(JSON.parse(refusal.toString()).error.code, "EINVAL");
      const tls = { ...access, scope: "tls", mode: "rw" };
      const throughTls = await portable.execute({ op: "open", args: ["/append-shared", { ...args[1], write: true }] }, tls);
      const lockThroughTls = () => portable.execute({ op: "lockFile", args: [throughTls.handle, lock] }, tls);
      assert.deepEqual(await lockThroughTls(), { status: 0 });
      assert.deepEqual((await command("lockFile", [first.handle, lock], 12)).result, { status: 1 });
      await portable.execute({ op: "closeFile", args: [throughTls.handle] }, tls);
      assert.deepEqual((await command("lockFile", [first.handle, lock], 12)).result, { status: 0 });
      assert.deepEqual((await command("lockFile", [second.handle, lock], 13)).result, { status: 1 });
      assert.equal((await command("getLock", [second.handle, lock], 13)).result.type, 1);
      await writeFile(join(root, "mapped"), "pages");
      await link(join(root, "mapped"), join(root, "mapped-link"));
      const openMapped = async (scope, path = "/mapped") => (await command("open", [path, { ...args[1], write: true }], scope)).result;
      const claim = async (scope, opened, cache) => (await command("claimMapping", [opened.handle, { cache }], scope)).result;
      const [mapper, sibling, alias, other] = [await openMapped(12), await openMapped(12), await openMapped(12, "/mapped-link"), await openMapped(13)];
      const readOnlyHandle = (await command("open", ["/mapped", args[1]], 12)).result.handle;
      assert.equal((await command("claimMapping", [readOnlyHandle, { cache: 7 }], 12)).error.code, "EBADF");
      assert.deepEqual(await claim(12, mapper, 7), { status: 0 });
      assert.deepEqual(await claim(12, mapper, 7), { status: 0 }, "asking again changes nothing");
      assert.deepEqual(await claim(12, sibling, 7), { status: 0 }, "a second open file of the same page cache");
      assert.deepEqual(await claim(12, alias, 8), { status: 1 }, "a hard link is a second page cache of the same mount");
      assert.deepEqual(await claim(13, other, 7), { status: 1 }, "another mount, whatever number its guest gave");
      const mappedTls = await portable.execute({ op: "open", args: ["/mapped-link", { ...args[1], write: true }] }, tls);
      const claimTls = () => portable.execute({ op: "claimMapping", args: [mappedTls.handle, { cache: 7 }] }, tls);
      assert.deepEqual(await claimTls(), { status: 1 }, "the TLS route asks the same table");
      assert.deepEqual((await command("lockFile", [other.handle, lock], 13)).result, { status: 0 }, "a claim is not a byte range lock");
      assert.equal((await command("claimMapping", [handle.handle, { cache: 7 }], 11)).error.code, "EROFS");
      const noCache = Buffer.from(encodePeerPath("claimMapping", [mapper.handle, { cache: 7 }]));
      noCache.writeUInt32LE(0, 8);
      const noCacheReply = Buffer.alloc(64 * 1024);
      const noCacheSize = await client.command(peerOperation.path, 12, 0, noCache, noCacheReply);
      assert.equal(JSON.parse(decodePeerFilesystemPage(noCacheReply.subarray(0, noCacheSize)).body.toString()).error.code, "EINVAL");
      await command("closeFile", [readOnlyHandle], 12);
      await command("closeFile", [mapper.handle], 12);
      assert.deepEqual(await claim(13, other, 7), { status: 1 }, "the sibling still maps the file");
      await command("closeFile", [sibling.handle], 12);
      assert.deepEqual(await claimTls(), { status: 0 }, "the last close hands the file over");
      assert.deepEqual(await claim(12, alias, 8), { status: 1 });
      await portable.execute({ op: "closeFile", args: [mappedTls.handle] }, tls);
      assert.deepEqual(await claim(13, other, 7), { status: 0 });
      assert.deepEqual(await claim(12, alias, 8), { status: 1 }, "until that mount goes away, below");
      const write = (scope, handle, body) =>
        client.invoke(peerOperation.write, scope, Number(handle), 0n, body.length, 0, body, Buffer.alloc(peerTimingBytes));
      const records = Array.from({ length: 12 }, (_, i) => `\nrecord ${i}`);
      for (let i = 0; i < records.length; i += 2) {
        await Promise.all([write(12, first.handle, Buffer.from(records[i])), write(13, second.handle, Buffer.from(records[i + 1]))]);
      }
      assert.deepEqual((await readFile(join(root, "append-shared"), "utf8")).split("\n").slice(1).sort(), records.map(record => record.trimStart()).sort());
      await command("closeFile", [first.handle], 12);
      assert.deepEqual((await command("lockFile", [second.handle, lock], 13)).result, { status: 0 });
      await command("closeFile", [second.handle], 13);
      await server.retireMount(13);
      assert.deepEqual(await claim(12, alias, 8), { status: 0 }, "a retired mount releases its claims");
      await command("closeFile", [alias.handle], 12);
      assert.equal((await command("fileGetattr", [handle.handle], 12)).error.code, "EBADF");
      assert.equal((await command("closeFile", [handle.handle], 12)).error.code, "EBADF");
      await writeFile(join(root, "truncated"), "bytes to drop");
      const { result: truncated } = await command("open", ["/truncated", { ...args[1], write: true, truncate: true }], 12);
      assert.equal(truncated.attr.size, 0, "the attributes after truncation");
      assert.deepEqual(truncated.attr.ino, (await command("fileGetattr", [truncated.handle], 12)).result.ino);
      assert.deepEqual(await command("closeFile", [truncated.handle], 12), { result: null });
      const { result: writable } = await command("open", ["/regular", { ...args[1], write: true }], 12);
      const revised = Buffer.from("file revision");
      assert.equal(writable.writable, true);
      const beforeRewrite = (await command("getattr", ["/regular"])).result;
      assert.equal(await client.invoke(peerOperation.write, 12, Number(writable.handle), 0n, revised.length, 0, revised, Buffer.alloc(peerTimingBytes)), 0);
      await utimes(join(root, "regular"), mtime, mtime);
      const afterRewrite = (await command("getattr", ["/regular"])).result;
      assert.equal(afterRewrite.size, beforeRewrite.size);
      assert.equal(afterRewrite.mtimeMs, beforeRewrite.mtimeMs);
      assert.notEqual(afterRewrite.version, beforeRewrite.version);
      assert.deepEqual(afterRewrite, wire(await execute("getattr", ["/regular"])));
      assert.deepEqual(await command("closeFile", [writable.handle], 12), { result: null });
      assert.deepEqual(await command("closeFile", [handle.handle]), { result: null });
      assert.deepEqual(await command("closeFile", [handle.handle]), { result: null });
      assert.equal((await command("fileGetattr", [handle.handle])).error.code, "EBADF");
      await execute("closeFile", [ordinary.handle]);
      await rename(root, join(directory, "old-root"));
      await mkdir(root);
      await errno("getattr", ["/"]);
      assert.equal(server.stats().mounts, 2);
      server.renewMount(11, engine.now());
      assert.equal((await command("getattr", ["/"])).error.code, "EACCES");
      assert.ok(server.stats().expiredOperations > 0);
      await Promise.all([server.retireMount(11), server.retireMount(12)]);
      assert.equal(server.stats().lateAdmissions, 0);
      assert.equal(server.stats().descriptors, 0);
      assert.equal(server.stats().mounts, 0);
      assert.equal(server.stats().directoryPages, 0);
    } finally {
      client?.stop();
      server.stop();
      await unlink(invalidName).catch(() => {});
      await Promise.all([client?.closed, server.closed, portable.close()]);
    }
  });
});
