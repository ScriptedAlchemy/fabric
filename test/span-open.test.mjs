import "./private-home.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ambientTmpdir } from "./ambient-tmpdir.mjs";
import { gunzipSync } from "node:zlib";
import { kvmUnavailable } from "@fabric/guest/linux-image";
import { checkNative } from "../packages/cli/src/local.ts";
import { startLoopbackFleet } from "../packages/cli/src/loopback-fleet.ts";
import { withdrawExport } from "../packages/cli/src/share.ts";
import { openFleetSpan, prepareSpanMembers, selectSpanProviders, spanRootFits } from "../packages/cli/src/span.ts";
import { openSpan } from "../packages/cli/src/span-open.ts";
import { unixSocketUnavailable } from "../packages/cli/test/support/unix-socket.ts";
import { needsFederationBuild } from "./built-checkout.mjs";
import { readCurrentNativeImage } from "./native-image-check.mjs";
import { busyboxRoot, cpioFile } from "./root-tar.mjs";
import { readHostAvailableMemoryMiB } from "../packages/provider/src/host-memory.ts";

const providerFloor = ["--memory-floor-mib", String(Math.max(0, Math.min(20_480, (readHostAvailableMemoryMiB() ?? 0) - 4096)))];

const built = unixSocketUnavailable || needsFederationBuild;
const kvm = process.platform === "linux" && process.arch === "arm64" && !await kvmUnavailable();
// An x86-64 KVM host runs the native cases when it has a guest image.
const native = kvm || process.platform === "linux" && process.arch === "x64" ? await checkNative() : undefined;

test("a two-member span seeds a large image home without a guest create for each file", { skip: built || !native?.available && "needs KVM" }, async t => {
  readCurrentNativeImage(native.imageDir);
  const temporary = await mkdtemp(join(tmpdir(), "fabric-span-home-"));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const creates = join(temporary, "creates");
  const observer = join(temporary, "count-creates.mjs");
  // Count successful exclusive creates at the exporting provider. Host-side unpacking runs in the Span client.
  await writeFile(observer, `import fs from "node:fs/promises";
import { appendFileSync, constants } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const open = fs.open;
fs.open = async (path, flags, ...args) => {
  const file = await open(path, flags, ...args);
  if (typeof path === "string" && path.includes("/staging/span/") &&
      (flags & (constants.O_CREAT | constants.O_EXCL)) === (constants.O_CREAT | constants.O_EXCL)) {
    appendFileSync(${JSON.stringify(creates)}, ".");
  }
  return file;
};
syncBuiltinESMExports();`);
  const previous = { NODE_OPTIONS: process.env.NODE_OPTIONS };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.NODE_OPTIONS = [previous.NODE_OPTIONS, `--import=${observer}`].filter(Boolean).join(" ");
  await using fleet = await startLoopbackFleet(t.signal, providerFloor);
  await fleet.join("fleet-2");
  const busybox = cpioFile(gunzipSync(await readFile(join(native.imageDir, "initramfs.cpio.gz"))), "bin/busybox");
  const probe = async files => {
    const archive = join(temporary, `root-${files}.tar`);
    const entries = ["head", "wc", "chmod", "mkdir"].map(name => ({ path: `bin/${name}`, type: "symlink", target: "busybox" }));
    entries.push({ path: "root/many", type: "dir" });
    for (let index = 0; index < files; index++) {
      entries.push({ path: `root/many/file-${index}`, mode: 0o640, data: `entry ${index}\n` });
    }
    entries.push({ path: "root/linked", type: "link", target: "root/many/file-0" });
    await writeFile(archive, busyboxRoot(busybox, entries));
    await writeFile(creates, "");
    const started = performance.now();
    await using span = await openSpan({ home: fleet.home, root: archive, origin: "fleet-1", cpus: 1, memoryMiB: 512,
      deadlineMs: 240_000, signal: t.signal });
    const openMs = Math.round(performance.now() - started);
    const count = (await readFile(creates)).length;
    t.diagnostic(`${files} files: span opened in ${openMs} ms, ${count} guest creates`);
    const checkHome = `set -- "$HOME"/many/file-*; test "$#" -eq ${files};
test "$(stat -c %a "$HOME/many/file-0")" = 640;
test "$(stat -c %i "$HOME/many/file-0")" = "$(stat -c %i "$HOME/linked")";
cat "$HOME/linked" "$HOME/many/file-${files - 1}"`;
    const command = await span.run("/bin/sh", ["-ec", `${checkHome}
FABRIC_SPAN=remote /bin/sh -ec '${checkHome}; echo from-peer > "$HOME/written"'
cat "$HOME/written"`], { env: { FABRIC_SPAN: "local" } });
    assert.equal(command.exitCode, 0, command.stderr);
    assert.equal(command.stdout, `entry 0\nentry ${files - 1}\nentry 0\nentry ${files - 1}\nfrom-peer\n`);
    assert.deepEqual(command.processes.map(({ provider }) => provider.name).sort(), ["fleet-1", "fleet-2"]);
    assert.equal((await readFile(creates)).length, count + 1, "the provider observed the peer's create");
    assert.equal((await span.close()).error, undefined);
    return count;
  };
  const small = await probe(4);
  const large = await probe(3_000);
  assert.ok(large <= small + 4, `guest creates grew with the home: ${small} for 4 files, ${large} for 3000 files`);
});

test("a native span checks image aliases for private scratch before sharing the home or placing an exec", { skip: built || !native?.available && "needs KVM" }, async t => {
  readCurrentNativeImage(native.imageDir);
  await using fleet = await startLoopbackFleet(t.signal, providerFloor);
  const busybox = cpioFile(gunzipSync(await readFile(join(native.imageDir, "initramfs.cpio.gz"))), "bin/busybox");
  const applets = ["head", "wc", "chmod", "mkdir"].map(name => ({ path: `bin/${name}`, type: "symlink", target: "busybox" }));
  const conflicts = [
    { path: "span-local", type: "dir" },
    { path: "span-local", type: "symlink", target: "/tmp" },
  ];
  for (const conflict of conflicts) {
    const archive = join(fleet.directory, `root-${conflict.type}.tar`);
    await writeFile(archive, busyboxRoot(busybox, [...applets, conflict]));
    const diagnostics = [];
    await assert.rejects(openSpan({ home: fleet.home, root: archive, cpus: 1, memoryMiB: 256,
      signal: t.signal, onDiagnostic: (_provider, message) => diagnostics.push(message) }));
    assert.match(diagnostics.join(""), /\/span-local is reserved.*already exists in the root/);
  }
  const home = join(fleet.directory, "root-home.tar");
  await writeFile(home, busyboxRoot(busybox, applets, { type: "symlink", target: "/span-local" }));
  const diagnostics = [];
  const options = { home: fleet.home, cpus: 1, memoryMiB: 256, signal: t.signal,
    onDiagnostic: (_provider, message) => diagnostics.push(message) };
  await assert.rejects(openSpan({ ...options, root: home }));
  assert.match(diagnostics.join(""), /shared \/root resolves to \/span-local and overlaps reserved \/span-local/);

  await fleet.join("fleet-2");
  const root = join(fleet.directory, "root-tool.tar");
  await writeFile(root, busyboxRoot(busybox, [...applets,
    { path: "usr/local/bin/ipc-tool", type: "symlink", target: "/span-local/tool" }]));
  await using span = await openSpan({ ...options, root, origin: "fleet-1" });
  const result = await span.run("/bin/sh", ["-ec", `printf '#!/bin/sh\\necho kept-local\\n' > /span-local/tool
chmod +x /span-local/tool
FABRIC_SPAN=remote /usr/local/bin/ipc-tool`], { env: { FABRIC_SPAN: "local" } });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout, "kept-local\n");
  assert.deepEqual(result.processes.map(p => p.provider.name), ["fleet-1"]);
  assert.equal((await span.close()).error, undefined);
  assert.match(diagnostics.join(""), /member=fleet-1 .*local-scratch:[1-9]/);
});

test("a failed or cut-short seed archive publishes no tree and leaves no scratch directory", { skip: built || !native?.available && "needs KVM" }, async t => {
  readCurrentNativeImage(native.imageDir);
  const temporary = await mkdtemp(join(tmpdir(), "fabric-span-seed-"));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  await using fleet = await startLoopbackFleet(t.signal, providerFloor);
  await fleet.join("fleet-2");
  const ambient = await ambientTmpdir(t, "fabric-span-seed-tmpdir-");
  const scratch = join(fleet.home, "staging", "span");
  const missing = fallback => error => {
    if (error.code !== "ENOENT") throw error;
    return fallback;
  };
  const entriesAt = dir => readdir(dir).catch(missing([]));
  const busybox = cpioFile(gunzipSync(await readFile(join(native.imageDir, "initramfs.cpio.gz"))), "bin/busybox");
  const open = async (name, entries, abortWhilePacking) => {
    const archive = join(temporary, `${name}.tar`);
    await writeFile(archive, busyboxRoot(busybox, entries));
    const stop = new AbortController();
    const seen = { packing: false, published: false, modes: new Set() };
    let opening = true;
    const watched = (async () => {
      while (opening) {
        for (const entry of await entriesAt(scratch)) {
          const privateDir = join(scratch, entry);
          const shared = join(privateDir, "shared");
          const names = await entriesAt(shared);
          for (const directory of [privateDir, shared]) {
            const mode = await stat(directory).then(info => info.mode & 0o7777, missing(undefined));
            if (mode !== undefined) seen.modes.add(mode);
          }
          if (names.includes("trees")) seen.published = true;
          if (names.includes(".seed-pending") &&
              await stat(join(shared, ".seed-pending")).then(info => info.size > 0, missing(false))) {
            seen.packing = true;
            if (abortWhilePacking) stop.abort(new Error("caller stopped"));
          }
        }
        await new Promise(resolve => setTimeout(resolve, 5));
      }
    })();
    const diagnostics = [];
    let error;
    try {
      error = await openSpan({ home: fleet.home, root: archive, origin: "fleet-1", cpus: 1, memoryMiB: 512, deadlineMs: 240_000,
        signal: AbortSignal.any([t.signal, stop.signal]), onDiagnostic: (_, text) => diagnostics.push(text) })
        .then(async span => { await span.close(); }, error => error);
      while ((await entriesAt(scratch)).length) {
        t.signal.throwIfAborted();
        await new Promise(resolve => setTimeout(resolve, 5));
      }
    } finally {
      opening = false;
      await watched;
    }
    assert.ok(error, `${name}: the span opened`);
    assert.equal(seen.published, false, `${name}: a tree was published`);
    // Only the user who opened the span can reach the directory the seed is unpacked and exported in.
    assert.deepEqual([...seen.modes], [0o700]);
    return { message: `${error.message}\n${diagnostics.join("")}`, packing: seen.packing };
  };
  // A file name JSON cannot carry fails the member that writes the archive.
  const failed = await open("failed", [{ path: "root/ba\xffd", data: "x" }], false);
  assert.match(failed.message, /invalid UTF-8 seed path/);
  // An abort while that member is still writing the archive cuts it short.
  const cut = await open("cut-short", [{ path: "root/large", data: randomBytes(96 << 20) }], true);
  assert.equal(cut.packing, true, "the abort landed before the archive was being written");
  assert.match(cut.message, /caller stopped/);
  assert.deepEqual(await entriesAt(scratch), []);
  assert.deepEqual(await readdir(ambient), []);
});

// Counts live processes named sleep in the member that runs the probe. A killed one its parent has not yet reaped is not counted.
const count = "n=0; for p in /proc/[0-9]*; do [ \"$(cat \"$p/comm\" 2>/dev/null)\" = sleep ] || continue; " +
  "case \"$(cut -d \" \" -f3 \"$p/stat\" 2>/dev/null)\" in \"\"|Z) ;; *) n=$((n + 1)) ;; esac; done; echo \"$n\"";

test("a span that names no providers takes the ready ones in name order, whatever order discovery listed them", async () => {
  const view = (id, name, state = "ready", backends = [{ kind: "wasm" }]) =>
    ({ state, capabilities: { id, name, architecture: "arm64", backends } });
  // Discovery lists a provider when its probe answers, so this order changes from run to run.
  const listed = [view("B", "fleet-2"), view("Z", "fleet-1"), view("A", "fleet-1"), view("C", "fleet-0", "unreachable"),
    view("D", "quiet", "ready", [])];
  const pool = { registry: { refresh: async () => {}, list: () => listed } };
  const ids = async (...selection) => (await selectSpanProviders({ pool }, ...selection)).map(({ capabilities }) => capabilities.id);
  assert.deepEqual(await ids(), ["A", "Z", "B"]);
  const quiet = await selectSpanProviders({ pool }, ["quiet"]);
  await assert.rejects(prepareSpanMembers(quiet, undefined, new Uint8Array(1)), /quiet does not offer/);
  assert.deepEqual(await ids(["B", "A"]), ["B", "A"], "named providers keep the caller's order");
});

test("initial placement refreshes a timed-out discovery only when no usable offer arrived", async () => {
  const ready = { state: "ready", capabilities: { id: "A", name: "alpha", backends: [{ kind: "wasm" }] } };
  const quiet = { state: "ready", capabilities: { id: "M", name: "submitter", backends: [] } };
  const missing = { state: "unreachable", id: "B", name: "beta", why: "probe expired" };
  let probes = 0;
  let views = [quiet, missing];
  const registry = {
    refresh: async () => { if (++probes === 2) views = [quiet, ready]; },
    list: () => views,
    discoveryTimedOut: true,
  };
  const select = () => selectSpanProviders({ pool: { registry } });
  assert.deepEqual(await select(), [ready]);
  assert.equal(probes, 2);
  views = [ready, missing];
  assert.deepEqual(await select(), [ready]);
  assert.equal(probes, 3);
  registry.discoveryTimedOut = false;
  views = [quiet, missing];
  await assert.rejects(select(), /beta.*probe expired/);
  assert.equal(probes, 4);
  registry.discoveryTimedOut = true;
  await assert.rejects(select(), /No Fabric providers are ready/);
  assert.equal(probes, 6);
});

test("an unpinned span member on a provider of another architecture runs in Wasm, a pinned native-vm span refuses it, and a root needs one platform", async () => {
  const offers = [{ kind: "native-vm" }, { kind: "wasm" }];
  const selected = [{ capabilities: { id: "ARM", name: "arm", backends: offers, architecture: "arm64" } },
    { capabilities: { id: "X64", name: "x64", backends: offers, architecture: "amd64" } },
    { capabilities: { id: "PORTABLE", name: "portable", backends: [{ kind: "wasm" }], architecture: "arm64" } }];
  const agent = async architecture => Buffer.from(architecture);
  const unpinned = await prepareSpanMembers(selected, undefined, undefined, agent);
  assert.deepEqual([[...unpinned.wasmOnly], String(unpinned.agent)], [["X64", "PORTABLE"], "arm64"]);
  await assert.rejects(prepareSpanMembers(selected, "native-vm", undefined, agent), /This Span runs linux\/arm64 guests\. Provider x64 runs linux\/amd64/);
  const x64 = await prepareSpanMembers([selected[1]], "native-vm", "amd64", agent);
  assert.deepEqual([[...x64.wasmOnly], String(x64.agent)], [[], "amd64"]);
  // Every member boots the same root, so a root's platform must be every member's.
  assert.doesNotThrow(() => spanRootFits(selected, undefined));
  assert.throws(() => spanRootFits(selected, "arm64"), /Provider x64 runs linux\/amd64 guests and the span's root is linux\/arm64/);
});

test("a span's export and scratch directory go once its member jobs settle, with or without a close", { skip: built }, async t => {
  await using fleet = await startLoopbackFleet(t.signal);
  const memory = await ambientTmpdir(t, "fabric-span-tmpdir-");
  const providers = [{ id: `SHA256:${"a".repeat(64)}`, name: "alpha" }, { id: `SHA256:${"b".repeat(64)}`, name: "beta" }];
  const open = async (closeEarly) => {
    const outer = new AbortController();
    const scheduled = [];
    const backends = [];
    const settle = Promise.withResolvers();
    // Each member job sees its cancel but settles only when the test lets it, as a guest still detaching its mounts does.
    const scripted = { schedule: async (request, { signal, mounts, backend }) => {
      backends.push(backend);
      scheduled.push(mounts.at(-1).export);
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      await settle.promise;
      return { outcome: { status: "killed", signal: 9 } };
    } };
    const span = await openFleetSpan(scripted, { agent: new Uint8Array(1), wasmOnly: new Set() }, providers, providers[0].id,
      { size: { cpus: 1, memoryMiB: 256 } }, { home: fleet.home, mounts: [], deadlineAt: performance.now() + 60_000, backend: undefined }, { signal: outer.signal });
    const ready = span.ready();
    const staging = join(fleet.home, "staging", "span");
    const [scratch] = await readdir(staging);
    assert.equal((await readdir(staging)).length, 1, "one open span has one scratch directory");
    const exported = join(staging, scratch, "shared");
    assert.deepEqual(await readdir(exported), [".seed-pending"]);
    assert.equal((await stat(join(exported, ".seed-pending"))).mode & 0o777, 0o600);
    outer.abort(new Error("caller stopped"));
    await assert.rejects(ready, /caller stopped/);
    const closed = closeEarly ? span.close() : undefined;
    closed?.catch(() => {});
    await new Promise(setImmediate);
    assert.deepEqual(await readdir(staging), [scratch], "nothing is released while a member job runs");
    assert.deepEqual(await readdir(memory), [], "the open span has nothing in the ambient TMPDIR");
    settle.resolve();
    if (closed) await assert.rejects(closed, /caller stopped/);
    await span.ended();
    assert.deepEqual(await readdir(staging), [], "the scratch directory is gone once the jobs settle");
    assert.deepEqual(backends, [undefined, undefined], "unpinned members retain provider backend selection");
    assert.equal(await withdrawExport(fleet.home, scheduled[0]), false, "the provider no longer exports the span's directory");
    assert.deepEqual(await readdir(memory), [], "the span wrote nothing to the ambient TMPDIR");
  };
  // An open aborted before hello leaves the caller no handle to close.
  await open(false);
  // A close after the abort waits for the member jobs before it releases anything.
  await open(true);
});

// Tools such as pnpm, Bazel and Git refuse a directory that their user does not own.
const ownership = `
own() { test "$(stat -c %u:%g "$1")" = "$2" || { echo "$1 is $(stat -c %u:%g "$1"), not $2" >&2; exit 1; }; }
for base in "$1" /tmp /var/tmp; do
  dir=$base/owned
  own "$base" 0:0
  mkdir "$dir" && echo data > "$dir/file" && ln -s file "$dir/link"
  own "$dir" 0:0; own "$dir/file" 0:0; own "$dir/link" 0:0
  chown 12:34 "$dir/file" && chown -h 56:78 "$dir/link"
  own "$dir/file" 12:34; own "$dir/link" 56:78
  tar -C "$dir" -cf "$dir/out.tar" file link && mkdir "$dir/unpacked" && tar -C "$dir/unpacked" -xf "$dir/out.tar"
  own "$dir/unpacked/file" 12:34
  cp -a "$dir/file" "$dir/copy" && own "$dir/copy" 12:34
  mv "$dir/copy" "$dir/moved" && own "$dir/moved" 12:34
done
FABRIC_SPAN=remote /bin/sh -c 'stat -c %u:%g "$1/owned/file"; mkdir "$1/remote"' sh "$1" </dev/null
own "$1/remote" 0:0`;

for (const backend of ["wasm", "native-vm"]) {
  const vm = backend === "native-vm" ? await checkNative() : undefined;
  test(`${backend} span guests own what they create on shared storage, and chown holds on both members`, {
    skip: built || backend === "native-vm" && !vm?.available && "needs a native guest",
  }, async t => {
    await using fleet = await startLoopbackFleet(t.signal);
    await fleet.join("fleet-2");
    const staging = join(fleet.home, "staging", "span");
    {
      await using span = await openSpan({ home: fleet.home, origin: "fleet-1", backend, cpus: 1, memoryMiB: 256, signal: t.signal });
      const result = await span.run("/bin/sh", ["-ec", ownership, "sh", span.workspace.path]);
      assert.equal(result.exitCode, 0, result.stderr);
      assert.equal(result.stdout, "12:34\n", "the other member sees the owner");
      assert.equal(result.processes.filter(({ provider }) => provider.name === "fleet-2").length > 0, true);
      const [scratch] = await readdir(staging);
      const file = await stat(join(staging, scratch, "shared", "workspace", "owned", "file"));
      assert.equal(file.uid, process.getuid(), "the host's files stay its user's");
    }
    assert.deepEqual(await readdir(staging), [], "ownership leaves nothing that blocks cleanup");
  });
}

for (const backend of ["wasm", "native-vm"]) {
  const skip = built || backend === "native-vm" && !kvm && !native?.available && "needs KVM";
  test(`one ${backend} span runs commands in turn, kills an aborted command and keeps a background process`, { skip }, async t => {
    if (backend === "native-vm") assert.ok(native?.available && native.hypervisor === "kvm", native?.reason);
    await using fleet = await startLoopbackFleet(t.signal);
    await fleet.join("fleet-2");
    await using span = await openSpan({ home: fleet.home, origin: "fleet-1", backend, cpus: 2, memoryMiB: 256, signal: t.signal });
    assert.deepEqual(span.members.map(({ provider, cpus }) => [provider.name, cpus]), [["fleet-1", 2], ["fleet-2", 2]]);
    const probe = async where => {
      const { stdout, exitCode } = await span.run("/bin/sh", ["-c", where === "fleet-2" ? `FABRIC_SPAN=remote /bin/sh -c '${count}'` : count]);
      assert.equal(exitCode, 0);
      return Number(stdout);
    };

    const placed = await span.run("/bin/sh", ["-ec", "for i in 1 2 3 4 5 6; do /bin/echo \"$i\" & done; wait"], { env: { FABRIC_SPAN: "remote" } });
    assert.equal(placed.exitCode, 0);
    assert.deepEqual(placed.stdout.trim().split("\n").sort(), ["1", "2", "3", "4", "5", "6"]);
    assert.deepEqual(placed.processes.filter(record => record.provider.name === "fleet-2").map(record => record.argv0), Array(6).fill("/bin/echo"));

    await t.test("an aborted command leaves nothing on either member, a process that left its session included", async () => {
      const abort = new AbortController();
      let seen = "";
      // Two processes leave their session on the origin, one of them holding the command's stdout, and one on the
      // other member holding a placed process's stdout.
      const started = span.run("/bin/sh", ["-c", `
rm -f /tmp/setsid-up /tmp/setsid-held
FABRIC_SPAN=remote /bin/sh -c 'echo up; exec /bin/sleep 1000' &
FABRIC_SPAN=remote /bin/sh -c 'setsid /bin/sh -c "echo up; exec /bin/sleep 1000" & wait' &
FABRIC_SPAN=local /bin/sh -c 'echo up; exec /bin/sleep 1000' &
FABRIC_SPAN=local setsid /bin/sh -c 'touch /tmp/setsid-up; exec /bin/sleep 1000' < /dev/null > /dev/null 2>&1 &
FABRIC_SPAN=local setsid /bin/sh -c 'touch /tmp/setsid-held; exec /bin/sleep 1000' &
while [ ! -e /tmp/setsid-up ] || [ ! -e /tmp/setsid-held ]; do :; done
echo started; wait`], { signal: abort.signal, onStdout(bytes) {
        seen += bytes.toString();
        // Every process is running once the three placed shells and the root have printed.
        if (seen.split("up").length === 4 && seen.includes("started")) abort.abort(new Error("stop"));
      } });
      // The run settles only once every process the command placed has exited.
      await assert.rejects(started, /stop/);
      assert.equal(await probe("fleet-2"), 0, "no placed process survives on fleet-2");
      // A member ends a command's whole tree by cgroup, so a process that left its group with setsid is gone too.
      assert.equal(await probe("fleet-1"), 0, "no process of the command survives on the origin");
    });

    await t.test("a background process keeps running into the next command, which gets only its own output", async () => {
      const first = await span.run("/bin/sh", ["-c", `
( while [ ! -e /tmp/stop-loop ]; do i=$((\${i:-0} + 1)); echo "$i" > /tmp/loop-count; FABRIC_SPAN=remote /bin/true; done; echo done > /tmp/loop-done ) < /dev/null > /dev/null 2>&1 &
echo one`]);
      assert.deepEqual([first.exitCode, first.stdout], [0, "one\n"]);
      // The second command keeps its own execs local and waits for the loop to place at least one more /bin/true.
      const second = await span.run("/bin/sh", ["-c", `
a=; while [ -z "$a" ]; do a=$(cat /tmp/loop-count 2>/dev/null); done
while n=$(cat /tmp/loop-count 2>/dev/null); [ -z "$n" ] || [ "$n" -lt $((a + 2)) ]; do :; done
echo two`], { env: { FABRIC_SPAN: "local" } });
      assert.deepEqual([second.exitCode, second.stdout, second.stderr], [0, "two\n", ""]);
      // Late placements keep their original owner and reach only the span report.
      const placements = second.processes.map(record => `${record.argv0}@${record.provider.name}`);
      assert.deepEqual(placements, ["/bin/sh@fleet-1"]);
      const third = await span.run("/bin/sh", ["-c", "touch /tmp/stop-loop; while [ ! -s /tmp/loop-done ]; do :; done; cat /tmp/loop-done"]);
      assert.equal(third.stdout, "done\n");
    });

    const report = await span.close();
    assert.equal(report.error, undefined);
    assert.ok(report.members.every(member => member.backend?.kind === backend));
    assert.ok(report.records.length >= placed.processes.length);
  });
}
