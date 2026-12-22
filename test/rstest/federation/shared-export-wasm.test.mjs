import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "@rstest/core";
import { bootNodeMachine, loadNodeRemote } from "@fabric/client/node";
import { createFilesystemServer } from "@fabric/provider/filesystem-provider";
import { buildLockProof, buildMapwrite, spanBuildUnavailable } from "../../../scripts/build-span.mjs";
import { matrixTable, runAppendSemantics, runLockSemantics, runMappingClaims, runMatrix } from "../../../scripts/shared-export-matrix.mjs";
import { MemoryFs } from "../../../third_party/unkernel/js/core/memfs.ts";
import { skipReason } from "../capability-test.ts";
import { kernelMissing, remoteBuild } from "./build.ts";

// Two Wasm guests mount one directory through the provider's filesystem server, as two span members do.
async function twoGuests(onTestFinished, cache) {
  const root = await mkdtemp(join(tmpdir(), "fabric-shared-export-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const token = randomBytes(32).toString("hex");
  const storage = await createFilesystemServer({ root, token });
  storage.listen(0, "127.0.0.1");
  await once(storage, "listening");
  onTestFinished(() => storage.close());
  const manifest = remoteBuild().disk;
  const { openFilesystem } = await loadNodeRemote(manifest, "filesystem");
  const guest = async () => {
    const vm = await bootNodeMachine(manifest, { cpus: 1, memoryMiB: 256 });
    onTestFinished(() => vm.stop());
    await vm.mount("/work", openFilesystem(`http://127.0.0.1:${storage.address().port}`, { token }), cache ? { cache } : {});
    return async command => {
      const result = await vm.exec("sh", ["-c", command]);
      assert.equal(result.exitCode, 0, `${command}\n${result.stderr}`);
      return result.stdout;
    };
  };
  return { root, writer: await guest(), reader: await guest() };
}

const matrixUnavailable = kernelMissing || spanBuildUnavailable();
const linuxEopnotsupp = 95;
test.skipIf(Boolean(matrixUnavailable))("Wasm guests with uncached mounts see each other's finished changes, mapped writes and programs at their next command", skipReason(matrixUnavailable), async ({ onTestFinished }) => {
  const { root, writer, reader } = await twoGuests(onTestFinished, "none");
  const tools = await mkdtemp(join(tmpdir(), "fabric-shared-export-tools-"));
  onTestFinished(() => rm(tools, { recursive: true, force: true }));
  const mapwrite = buildMapwrite(tools);
  for (const [first, second] of [[writer, reader], [reader, writer]]) {
    const cells = await runMatrix({ root, writer: first, reader: second, mapwrite });
    assert.deepEqual(cells.filter(cell => !cell.ok), [], matrixTable(cells));
  }
});

test.skipIf(Boolean(matrixUnavailable))("one Wasm guest at a time maps a shared file writable, and the next sees its writes", skipReason(matrixUnavailable), async ({ onTestFinished }) => {
  const { root, writer, reader } = await twoGuests(onTestFinished, "none");
  const tools = await mkdtemp(join(tmpdir(), "fabric-shared-mapping-tools-"));
  onTestFinished(() => rm(tools, { recursive: true, force: true }));
  const mapwrite = buildMapwrite(tools);
  for (const [holder, contender] of [[writer, reader], [reader, writer]]) {
    assert.deepEqual(await runMappingClaims({ root, holder, contender, mapwrite }), []);
  }
});

test.skipIf(Boolean(matrixUnavailable))("MemoryFs arbitrates mappings of its own nodes, and a backend without the claim refuses them", skipReason(matrixUnavailable), async ({ onTestFinished }) => {
  const tools = await mkdtemp(join(tmpdir(), "fabric-unclaimed-mapping-tools-"));
  onTestFinished(() => rm(tools, { recursive: true, force: true }));
  const mapwrite = await readFile(buildMapwrite(tools));
  const vm = await bootNodeMachine(remoteBuild().disk, { cpus: 1, memoryMiB: 256 });
  onTestFinished(() => vm.stop());
  const memory = new MemoryFs({ mapwrite, index: "OOOOOOOO", computed: () => "dynamic!" });
  const unsupported = {
    getattr: path => memory.getattr(path),
    readdir: path => memory.readdir(path),
    open: (path, flags) => ({ ...memory.open(path, flags), claimMapping: undefined }),
  };
  await vm.mount("/memory", memory, { cache: "none" });
  await vm.mount("/alias", memory, { cache: "none" });
  await vm.mount("/plain", unsupported, { cache: "none" });
  const run = async command => {
    const result = await vm.exec("sh", ["-c", command]);
    assert.equal(result.exitCode, 0, `${command}\n${result.stderr}`);
    return result.stdout;
  };
  await run("cp /memory/mapwrite /tmp/mapwrite && chmod 755 /tmp/mapwrite");
  const held = await run("/tmp/mapwrite hold /memory/index /tmp/stop > /tmp/hold.out 2>&1 </dev/null & pid=$!; " +
    "until grep -q MAPPED /tmp/hold.out; do kill -0 \"$pid\" || break; sleep 0.025; done; cat /tmp/hold.out");
  const pid = Number(/^MAPPED (\d+) OOOOOOOO$/m.exec(held)?.[1]);
  assert.ok(Number.isSafeInteger(pid) && pid > 0, `one guest maps a file MemoryFs owns: ${held}`);
  assert.equal(await run("/tmp/mapwrite try /memory/index"), "MAPPED OOOOOOOO\n", "a second process of the mount shares its page cache");
  assert.equal(await run("/tmp/mapwrite try /alias/index"), "REFUSED EAGAIN\n", "a second mount of the same file system is a second page cache");
  assert.equal(await run(`/tmp/mapwrite try /plain/index`), `REFUSED errno ${linuxEopnotsupp}\n`, "a backend that does not arbitrate");
  const computed = await vm.exec("sh", ["-c", "/tmp/mapwrite try /memory/computed"]);
  assert.equal(computed.exitCode, 1, computed.stdout);
  assert.match(computed.stderr, /permission denied/, "a computed file opens read-only, so it is never claimed");
  await run(`: > /tmp/stop; while [ -d /proc/${pid} ] && ! grep -q '^State:[[:space:]]*Z' /proc/${pid}/status 2>/dev/null; do sleep 0.025; done`);
  assert.equal(await run("/tmp/mapwrite try /alias/index"), "MAPPED OOOOOOOO\n", "the last close hands the file to the other mount");
});

for (const worker of [false, true]) {
  test.skipIf(Boolean(matrixUnavailable))("Wasm snapshots require a quiet writable mount and can reopen ordinary files (" + (worker ? "worker" : "inline") + ")", skipReason(matrixUnavailable), async ({ onTestFinished }) => {
    const tools = await mkdtemp(join(tmpdir(), "fabric-mapping-snapshot-"));
    onTestFinished(() => rm(tools, { recursive: true, force: true }));
    const fs = new MemoryFs({ mapwrite: await readFile(buildMapwrite(tools)), index: "ORIGINAL" });
    const { boot, encodeSnapshot, decodeSnapshot } = await loadNodeRemote(remoteBuild().disk, "machine");
    const opts = { cpus: 1, memoryMiB: 256, worker, mounts: { "/work": { fs, cache: "none" } } };
    const vm = await boot(opts);
    onTestFinished(() => vm.stop());
    const run = async (guest, command) => {
      const result = await guest.exec("sh", ["-ec", command]);
      assert.equal(result.exitCode, 0, command + "\n" + result.stderr);
      return result.stdout;
    };
    // A snapshot is refused while the last command's packets are still on their way. The caller tries again.
    const snapshot = async () => {
      for (let tries = 0; ; tries++) {
        try { return await vm.snapshot({ stop: true }); }
        catch (error) {
          if (!/vsock packets in flight/.test(error.message) || tries === 50) throw error;
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      }
    };
    const held = await run(vm, "cp /work/mapwrite /tmp/mapwrite && chmod 755 /tmp/mapwrite; " +
      "/tmp/mapwrite hold /work/index /tmp/release >/tmp/hold 2>&1 </dev/null & pid=$!; " +
      "until grep -q '^MAPPED ' /tmp/hold; do kill -0 $pid || break; sleep 0.025; done; cat /tmp/hold");
    const pid = /^MAPPED (\d+) ORIGINAL$/m.exec(held)?.[1];
    assert.ok(pid, held);
    await assert.rejects(snapshot(), /claim for shared writable mappings/);
    assert.equal(await run(vm, "cat /work/index"), "ORIGINAL");
    await run(vm, "grep '/work/index' /proc/" + pid + "/maps | grep rw-s; : >/tmp/release; " +
      "while [ -d /proc/" + pid + " ] && ! grep -q '^State:[[:space:]]*Z' /proc/" + pid + "/status 2>/dev/null; do sleep 0.025; done; " +
      "(exec 3<>/work/index; touch /tmp/open; while [ ! -e /tmp/resume ]; do sleep 0.025; done; cat <&3 >/tmp/reading) </dev/null >/tmp/background 2>&1 & " +
      "until [ -e /tmp/open ]; do sleep 0.025; done");
    const saved = decodeSnapshot(encodeSnapshot(await snapshot()));
    const [mount] = saved.devices.vsock.mounts.mounts;
    assert.ok(mount.export.fids.some(fid => fid.path === "/index" && fid.open?.write));
    const safeExport = mount.export;
    mount.export = { ...safeExport };
    delete mount.export.mappingClaims;
    await assert.rejects(boot({ ...opts, restore: saved }), /writable host file system at \/work was saved before shared writable mapping claims/);
    mount.export = safeExport;
    const restored = await boot({ ...opts, restore: saved });
    onTestFinished(() => restored.stop());
    assert.equal(await run(restored, ": >/tmp/resume; until [ -s /tmp/reading ]; do sleep 0.025; done; cat /tmp/reading"), "ORIGINAL");
  });
}

test.skipIf(Boolean(kernelMissing))("an overlong mount path is a usage error, not a bundle from before mapping claims", skipReason(kernelMissing), async ({ onTestFinished }) => {
  const vm = await bootNodeMachine(remoteBuild().disk, { cpus: 1, memoryMiB: 256 });
  onTestFinished(() => vm.stop());
  const kw9pRejectedPathBytes = 4092;
  const path = `/${"\u00e4".repeat(kw9pRejectedPathBytes / 2)}`;
  assert.equal(new TextEncoder().encode(path).length, kw9pRejectedPathBytes + 1);
  await assert.rejects(vm.mount(path, { index: "x" }, { cache: "none" }), error => {
    assert.equal(error.code, "EREMOTE", error.message);
    assert.match(error.message, /usage: kwbox 9p/);
    assert.doesNotMatch(error.message, /mmap cache mode/);
    return true;
  });
});

test.skipIf(Boolean(kernelMissing))("Wasm guests append complete records at the owner", skipReason(kernelMissing), async ({ onTestFinished }) => {
  const { root, writer, reader } = await twoGuests(onTestFinished, "none");
  for (const [first, second] of [[writer, reader], [reader, writer]]) {
    await runAppendSemantics({ root, writer: first, reader: second });
  }
});

test.skipIf(Boolean(matrixUnavailable))("Wasm guests coordinate advisory locks at the owner", skipReason(matrixUnavailable), async ({ onTestFinished }) => {
  const { root, writer, reader } = await twoGuests(onTestFinished, "none");
  const tools = await mkdtemp(join(tmpdir(), "fabric-shared-export-locks-"));
  onTestFinished(() => rm(tools, { recursive: true, force: true }));
  const lockproof = buildLockProof(tools);
  for (const [holder, contender] of [[writer, reader], [reader, writer]]) {
    const lock = await runLockSemantics({ root, writer, reader, lockproof, holder, contender });
    assert.equal(lock.ok, true, JSON.stringify(lock));
  }
});

test.skipIf(Boolean(kernelMissing))("a timed cache reads a file another guest grew in full once it sees the new size", skipReason(kernelMissing), async ({ onTestFinished }) => {
  const { root, writer, reader } = await twoGuests(onTestFinished);
  await writeFile(join(root, "grown"), "upd");
  assert.equal(await reader("cat /work/grown"), "upd");
  await writer("printf updated > /work/grown");
  // The reader keeps the old size until its cache expires. Wait for the new size, then read the file.
  const bytes = await reader("until [ \"$(stat -c %s /work/grown)\" = 7 ]; do sleep 0.05; done; od -An -c /work/grown");
  assert.deepEqual(bytes.trim().split(/\s+/), [..."updated"]);
});
