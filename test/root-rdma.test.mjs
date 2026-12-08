import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { mainModule as bin } from "../packages/cli/src/build-dir.ts";
import { setTimeout as delay } from "node:timers/promises";
import { guestRootHeader, guestRootOfferHeader, parseRootRdmaFrame, parseRootRdmaRequest, rootRdmaHeader } from "@fabric/contract";
import { selectRootRdmaLinks, rootRdmaHelper, startRootRdma } from "@fabric/guest/rdma";
import { openGuestRoots } from "@fabric/provider/guest-roots";
import { stageGuestRoot } from "../packages/client/src/guest-root-upload.ts";
import { events, providerFixture, wasmBackend } from "./provider-fixture.mjs";

const identity = "a".repeat(64);
const archive = { sha256: identity, archiveBytes: 16, imageBytes: 4096 };
const interfaces = [
  { address: "10.80.0.1", netmask: "255.255.255.252", mbps: 100_000 },
  { address: "10.80.0.5", netmask: "255.255.255.252", mbps: 100_000 },
];
const links = [{ sender: "10.80.0.2", receiver: "10.80.0.1" }];

test("RDMA root staging selects shared IPv4 subnets and checks every wire frame", () => {
  assert.deepEqual(selectRootRdmaLinks(interfaces, ["192.168.231.2", "10.80.0.6", "10.80.0.2"]), [
    { sender: "10.80.0.1", receiver: "10.80.0.2" },
    { sender: "10.80.0.5", receiver: "10.80.0.6" },
  ]);
  assert.deepEqual(selectRootRdmaLinks(interfaces, ["192.168.231.2"]), []);
  assert.deepEqual(selectRootRdmaLinks(interfaces, ["10.80.0.1"]), []);
  for (const bad of [[], [...links, ...links], [{ ...links[0], sender: "127.0.0.1" }]]) {
    assert.equal(parseRootRdmaRequest(JSON.stringify({ links: bad })).ok, false);
  }
  assert.equal(parseRootRdmaRequest(JSON.stringify({ links, builder: identity })).ok, true);
  assert.equal(parseRootRdmaFrame(JSON.stringify({ status: "connect", ports: [65536], secret: identity })).ok, false);
  assert.equal(parseRootRdmaFrame(JSON.stringify({ status: "connect", ports: [1234], secret: "weak" })).ok, false);
});

test("pinned RoCE staging falls back before verification and publishes only complete compatible images", { timeout: 15_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "fabric-rdma-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const helper = join(directory, "helper.mjs");
  const mode = join(directory, "mode");
  const storage = join(directory, "store");
  await writeFile(helper, `#!${process.execPath}
import { readFileSync, writeFileSync } from "node:fs";
const [,, command, path, bytes] = process.argv;
const token = readFileSync(0, "utf8").trim();
if (command !== "receive" || !/^[a-f0-9]{64}$/.test(token)) process.exit(1);
process.stdout.write("READY 31337\\n");
const mode = readFileSync(${JSON.stringify(mode)}, "utf8");
if (mode === "early") process.exitCode = 75;
else if (mode === "wait") {
  writeFileSync(path, "incomplete");
  setInterval(() => {}, 1000);
} else if (mode === "mismatch") {
  writeFileSync(path, "wrong");
  process.stderr.write("chunk digest mismatch");
  process.exitCode = 1;
} else {
  writeFileSync(path, Buffer.alloc(Number(bytes), 7));
  process.stdout.write("OK 0\\n");
}
`, { mode: 0o700 });
  const options = { floor: 0, rdma: { helper: { path: helper, interfaces }, nativeDigest: identity, memoryDirectory: directory } };
  const roots = await openGuestRoots(storage, {}, options);
  let disk;
  const backend = { kind: "native-vm", cost: "native", hypervisor: "kvm", nativeLinuxImage: identity };
  const provider = await providerFixture(t, {
    directory, roots, limits: { maxMemoryMiB: 2048, memoryBudgetMiB: 4096 },
    guestBackends: [wasmBackend, backend],
    startGuest: ({ root }) => { disk = root.image; return { backend }; },
  });
  const old = await provider.request("/v1/membership/view", { headers: { [guestRootOfferHeader]: "1" } });
  assert.equal((await old.json()).offer.roots.rdma, undefined);
  const view = await provider.request("/v1/membership/view", { headers: { [guestRootOfferHeader]: "1", [rootRdmaHeader]: "1" } });
  const { offer } = await view.json();
  const { builder } = offer.roots.rdma;
  const unauthorized = await provider.request(`/v1/guest-roots/${provider.key.id}/${randomUUID()}`, { method: "POST", headers: {
    authorization: "Bearer refused", [guestRootHeader]: JSON.stringify(archive), [rootRdmaHeader]: JSON.stringify({ links, builder }),
  } });
  assert.equal(unauthorized.status, 401);
  await unauthorized.text();
  assert.deepEqual(offer.roots.rdma.addresses, interfaces.map(link => link.address));

  const start = (request, { signal = t.signal, sent = () => ({ transferMs: 0.5 }), fallback } = {}) => {
    const id = randomUUID();
    let streamed = 0;
    const transfer = stageGuestRoot(provider.address, provider.token, id, archive, () => {
      assert.ok(fallback, "A failed authenticated transfer must not replay over TLS");
      streamed++;
      return Readable.from([Buffer.alloc(archive.archiveBytes)]);
    }, signal, { request, async send(ports, secret) {
      assert.deepEqual(ports, [31337]);
      assert.match(secret, /^[a-f0-9]{64}$/);
      return sent(secret);
    } });
    return { id, transfer, streamed: () => streamed };
  };

  await writeFile(mode, "early");
  const fallback = start({ links, builder }, { fallback: true });
  assert.equal((await fallback.transfer).status, "failed");
  assert.equal(fallback.streamed(), 1);

  await writeFile(mode, "mismatch");
  const incompatible = start({ links, builder: "b".repeat(64) }, { fallback: true, sent: () => assert.fail("builder mismatch") });
  assert.equal((await incompatible.transfer).status, "failed");
  assert.equal(incompatible.streamed(), 1);
  assert.match((await start({ links, builder }).transfer).reason, /digest mismatch/);
  assert.deepEqual(await readdir(storage), []);

  await writeFile(mode, "wait");
  const stop = new AbortController();
  const interrupted = start({ links, builder }, { signal: stop.signal, sent: () => { stop.abort(); return { reason: "aborted" }; } });
  await assert.rejects(interrupted.transfer);
  while (roots.pinnedMiB() !== 0 || roots.offer().stagingBytes === 0) await delay(5, undefined, { signal: t.signal });
  assert.deepEqual(await readdir(storage), []);

  await writeFile(mode, "ok");
  const uncheckedArchive = await start({ links }).transfer;
  assert.equal(uncheckedArchive.status, "failed");
  assert.match(uncheckedArchive.reason, /not an uncompressed tar/);
  assert.deepEqual(await readdir(storage), []);

  const built = start({ links, builder });
  const outcome = await built.transfer;
  assert.deepEqual(outcome, { status: "ready", transfer: { bytes: archive.imageBytes, transferMs: 0.5, buildMs: 0, protocol: "rdma", kind: "image" } });
  const guest = await events(await provider.submit({ root: archive }, { id: built.id }));
  assert.equal(guest.at(-1).status, "done", JSON.stringify(guest));
  assert.deepEqual(guest.at(-1).receipt.root, { sha256: archive.sha256, cache: "miss", buildMs: 0 });
  // Persistence can finish while the guest uses its lease. Read the durable image after shutdown.
  assert.ok(disk);
  await roots.settled();
  assert.deepEqual(await readdir(storage), [archive.sha256]);
  const reopened = await openGuestRoots(storage, {}, options);
  assert.deepEqual(reopened.offer().cached, [archive.sha256]);
  await using image = reopened.acquire(archive.sha256, randomUUID(), provider.key.id);
  assert.equal(image.receipt.cache, "hit");
  assert.deepEqual(await readFile(image.image), Buffer.alloc(archive.imageBytes, 7));
  await reopened.settled();
});

const helper = await rootRdmaHelper(new URL("../dist/node/", import.meta.url));
test("the RoCEv2 helper builds with its own OpenSSL declarations, and doctor reports the transfer", { skip: !helper && "needs RDMA", timeout: 60_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "fabric-rdma-build-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const run = (file, args) => new Promise((resolve, reject) => execFile(file, args, { encoding: "utf8" },
    (error, stdout, stderr) => error ? reject(new Error(`${file} ${args.join(" ")}: ${stderr || error.message}`)) : resolve(stdout)));
  // A host with OpenSSL's runtime library and no development package takes this branch on its own.
  const flags = (await run("pkg-config", ["--cflags", "--libs", "libibverbs", "librdmacm"])).trim().split(/\s+/);
  const built = join(directory, "fabric-rdma");
  await run("cc", ["-std=c11", "-O3", "-Wall", "-Wextra", "-Werror", "-pthread", "-DFABRIC_RDMA_OWN_OPENSSL_DECLARATIONS",
    fileURLToPath(new URL("../native/rdma/fabric-rdma.c", import.meta.url)), ...flags, "-l:libcrypto.so.3", "-o", built]);
  assert.equal(await run(built, ["links"]), await run(helper.path, ["links"]));

  const doctor = await run(process.execPath, [bin, "doctor"]);
  assert.match(doctor, new RegExp(`^RoCEv2 root transfer ready on ${helper.interfaces.map(link => link.address.replaceAll(".", "\\.")).join(", ")}$`, "m"));
});

test("RoCEv2 helper rejects a wrong token and authenticates the received bytes", { skip: !helper && "needs RDMA", timeout: 20_000 }, async t => {
  const directory = await mkdtemp(join("/dev/shm", "fabric-rdma-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const send = join(directory, "send"), recv = join(directory, "receive");
  const bytes = Buffer.alloc(2 ** 20 + 17, 9);
  await writeFile(send, bytes);
  const digest = createHash("sha256").update(bytes).digest("hex");
  const address = helper.interfaces[0].address;
  const attempt = async (path, senderDigest, refuseToken) => {
    const receive = startRootRdma(helper.path, ["receive", path, String(bytes.length), digest, "1024", address, address, "0"], identity, t.signal);
    try {
      const first = await receive.lines.next();
      assert.match(first.value, /^READY [0-9]+$/);
      const port = first.value.split(" ")[1];
      const args = ["send", send, String(bytes.length), senderDigest, "1024", address, address, port];
      if (refuseToken) {
        const rejected = startRootRdma(helper.path, args, "b".repeat(64), t.signal);
        assert.equal((await rejected.completion).code, 75);
      }
      const accepted = startRootRdma(helper.path, args, identity, t.signal);
      return { sender: await accepted.completion, receiver: await receive.completion };
    } finally {
      receive.stop();
      await receive.completion;
    }
  };
  const valid = await attempt(recv, digest, true);
  assert.equal(valid.sender.code, 0, valid.sender.reason);
  assert.equal(valid.receiver.code, 0, valid.receiver.reason);
  assert.deepEqual(await readFile(recv), bytes);
  const mismatch = await attempt(join(directory, "mismatch"), "c".repeat(64), false);
  assert.equal(mismatch.sender.code, 1, mismatch.sender.reason);
  assert.equal(mismatch.receiver.code, 1, mismatch.receiver.reason);
  assert.match(mismatch.receiver.reason, /chunk digest mismatch/);
});
