import "./private-home.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmod, copyFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { buffer } from "node:stream/consumers";
import test from "node:test";
import { kvmUnavailable } from "@fabric/guest/linux-image";
import { mainModule as bin } from "../packages/cli/src/build-dir.ts";
import { checkNative } from "../packages/cli/src/local.ts";
import { startLoopbackFleet } from "../packages/cli/src/loopback-fleet.ts";
import { publishExport } from "../packages/cli/src/share.ts";
import { unixSocketUnavailable } from "../packages/cli/test/support/unix-socket.ts";
import { buildMapwrite, buildSpanProof, spanBuildUnavailable } from "../scripts/build-span.mjs";
import { needsFederationBuild } from "./built-checkout.mjs";
import { jobReceipt } from "./job-receipt.mjs";

const built = unixSocketUnavailable || needsFederationBuild;
const kvm = process.platform === "linux" && process.arch === "arm64" && !await kvmUnavailable();
const apple = process.platform === "darwin" && process.arch === "arm64";
const providerFloor = process.env.FABRIC_HOST_MEMORY_FLOOR_MIB;
// An x86-64 KVM host runs the native cases when it has a guest image.
const native = kvm || apple || process.platform === "linux" && process.arch === "x64" ? await checkNative() : undefined;
const runNative = kvm || native?.available;

// The origin looks up and reads two names, a process on the other member writes them, and the origin reads them back at once.
const script = `
IFS= read -r line
printf '%s\\n' "$line"
exec </dev/null
[ ! -e /work/fresh ] || exit 3
IFS= read -r old < /work/grown
/bin/cp /work/note /work/fresh
/bin/cp /work/note /work/grown
IFS= read -r fresh < /work/fresh
IFS= read -r grown < /work/grown
printf 'read-back %s|%s|%s\\n' "$old" "$fresh" "$grown" >&2
FABRIC_SPAN=remote /bin/cat /work/input </dev/null | FABRIC_SPAN=local /bin/sha256sum
i=1
while [ "$i" -le 40 ]; do
  /bin/sha256sum /work/input > "/work/$OUT/$i"
  i=$((i + 1))
done
printf '%s\\n' records-verified >&2
exit 19`;

for (const backend of ["wasm", "native-vm"]) {
  const skip = built || backend === "native-vm" && !runNative && (apple ? "needs Apple Virtualization" : "needs KVM");
  test(`fabric span uses real ${backend} guests, a shared export and a streamed root command`, { skip }, async t => {
    if (backend === "native-vm") assert.ok(native?.available && native.hypervisor === (apple ? "vz" : "kvm"), native?.reason);
    // Wasm guests run the ARM64 ABI on every host.
    const guestArch = backend === "native-vm" && process.arch === "x64" ? "amd64" : "arm64";
    await using fleet = await startLoopbackFleet(t.signal, providerFloor ? ["--memory-floor-mib", providerFloor] : []);
    await fleet.join("fleet-2");
    const root = join(fleet.directory, "shared");
    const input = Buffer.alloc(256 * 1024, 108);
    await mkdir(join(root, "span"), { recursive: true });
    await writeFile(join(root, "input"), input);
    await writeFile(join(root, "note"), "written on fleet-2\n");
    await writeFile(join(root, "grown"), "old\n");
    const digest = createHash("sha256").update(input).digest("hex");
    const { response } = await publishExport(fleet.home, { name: "span-proof", directory: root, mode: "rw", allow: "enrolled", ttlMs: 60_000 });
    try {
      const record = join(fleet.directory, "span.jsonl");
      const child = spawn(process.execPath, [bin, "span", "--origin", "fleet-1", "--backend", backend, "--cpus", "1",
        "--memory-mib", "256", "--mount", "span-proof:/work", "--env", "OUT=span",
        "--env", "FABRIC_SPAN=remote", "--stdin", "--record", record, "--",
        "sh", "-ec", script], { env: { ...process.env, FABRIC_HOME: fleet.home }, signal: t.signal });
      const closed = once(child, "close");
      child.stdin.end("stdin reached the origin\n");
      const [stdout, stderr, [code]] = await Promise.all([buffer(child.stdout), buffer(child.stderr), closed]);
      assert.equal(code, 19, stderr.toString());
      assert.equal(stdout.toString(), "stdin reached the origin\n" + digest + "  -\n");
      assert.match(stderr.toString(), /^records-verified$/m);
      assert.match(stderr.toString(), /^read-back old\|written on fleet-2\|written on fleet-2$/m);
      assert.match(stderr.toString(), new RegExp(`\\nfabric: exit 19 · fleet-1, fleet-2 ${backend} · processes on \\d of 2 providers · \\d+\\.\\d s · fabric explain [0-9a-f]{8}\\n$`));
      const receipt = jobReceipt(fleet.home, stderr.toString());
      assert.deepEqual(receipt.exit, { status: 19 });
      assert.equal(receipt.members.length, 2);
      const [job] = JSON.parse((await fleet.run(["ps", "--json"])).stdout);
      assert.equal(job.mode, "span");
      assert.equal(job.state, "failed");
      assert.equal(job.exitCode, 19);
      assert.deepEqual(job.receipt, receipt);
      assert.equal(job.distribution.usedProviders, 2);
      assert.deepEqual(job.requested, { cpus: 1, memoryMiB: 256 });
      assert.match((await fleet.run(["logs", job.id])).stdout, /stdin reached the origin/);
      for (const member of receipt.members) {
        assert.equal(member.onlineCpus, 1);
        assert.equal(member.backend.kind, backend);
        assert.ok(member.processes >= 1, "each member ran at least one recorded process");
      }
      // The exporter's own member reaches the export in process, so only the other member records a mount transfer.
      assert.equal(receipt.members.filter(member =>
        member.transfers.some(transfer => transfer.kind === "mount" && transfer.at === "/work")).length, 1);
      const origin = receipt.members.find(member => member.provider.name === "fleet-1");
      const target = receipt.members.find(member => member.provider.name === "fleet-2");
      assert.ok(origin.transfers.some(transfer => transfer.kind === "span-link" &&
        transfer.peer === target.provider.id && transfer.received.stdout >= input.length), stderr.toString());
      assert.ok(target.transfers.some(transfer => transfer.kind === "span-link" &&
        transfer.peer === origin.provider.id && transfer.sent.stdout >= input.length && transfer.received.credit > 0), stderr.toString());
      const records = (await readFile(record, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line));
      assert.equal(records.length, receipt.members.reduce((total, member) => total + member.processes, 0));
      const workers = records.filter(entry => entry.provider.name === "fleet-2" && entry.argv0 === "/bin/sha256sum");
      assert.equal(workers.length, 40);
      assert.equal(records.filter(entry => entry.provider.name === "fleet-2" && entry.argv0 === "/bin/cp").length, 2);
      assert.equal(records.length, 44);
      assert.ok(records.every(entry => typeof entry.userMs === "number" && entry.maxRssKiB >= 0 && entry.end >= entry.start));
      const outputs = await readdir(join(root, "span"));
      assert.equal(outputs.length, 40);
      for (const name of outputs) assert.equal(await readFile(join(root, "span", name), "utf8"), `${digest}  /work/input\n`);
      t.diagnostic(`root exit ${code}; ${workers.length} remote process records; ${outputs.length} verified outputs`);

      await t.test("a span member writes only to storage every member shares", async () => {
        const records = join(fleet.directory, "storage.jsonl");
        const span = (providers, script, extra = []) => fleet.run(["span", ...providers.flatMap(name => ["--provider", name]),
          "--origin", "fleet-1", "--backend", backend, "--cpus", "1", "--memory-mib", "256", "--mount", "span-proof:/work",
          "--record", records, "--env", "FABRIC_SPAN=local", ...extra, "--", "/bin/sh", "-c", script]).catch(error => error);
        const remoteShells = async () => (await readFile(records, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line))
          .filter(record => record.provider.name === "fleet-2" && record.argv0 === "/bin/sh").length;
        // Every command here starts with FABRIC_SPAN=local, so that a guest of one vCPU, which the origin's own reading can show as
        // full, never moves a command by load. FABRIC_SPAN=remote in a command places it. The probes live on the user's export, so
        // their paths name no /dev/shm.
        const refused = ["/", "/etc", "/run", "/dev"];
        await writeFile(join(root, "probe.sh"), `for d in ${refused.join(" ")}; do if e=$( { : > $d/span-probe; } 2>&1 ); ` +
          `then echo "$d writable"; else echo "$d \${e##*: }"; fi; done; echo x > /dev/null && echo devices-usable\n`);
        const expected = [...refused.map(dir => `${dir} Read-only file system`), "devices-usable"];
        const one = await span(["fleet-1"], "/bin/sh /work/probe.sh");
        assert.deepEqual(one.stdout.trimEnd().split("\n"), expected, one.stderr);
        const two = await span(["fleet-1", "fleet-2"], "/bin/sh /work/probe.sh; FABRIC_SPAN=remote /bin/sh /work/probe.sh");
        assert.deepEqual(two.stdout.trimEnd().split("\n"), [...expected, ...expected], two.stderr);
        assert.equal(await remoteShells(), 1);
        if (backend === "native-vm") {
          await writeFile(join(root, "mounts.sh"), `awk '$2 == "/" { print $3, ($4 ~ /^ro,/), ($4 ~ /upperdir=\\/run\\/fabric\\/work\\/upper/) } ` +
            `$3 == "tmpfs" || $3 == "ramfs" { print "memory", $2 }' /proc/mounts\n`);
          const mounts = await span(["fleet-1", "fleet-2"], "/bin/sh /work/mounts.sh; FABRIC_SPAN=remote /bin/sh /work/mounts.sh");
          const lines = mounts.stdout.trimEnd().split("\n");
          assert.deepEqual(lines.filter(line => !line.startsWith("memory ")), ["overlay 1 1", "overlay 1 1"], mounts.stderr);
          assert.ok(lines.includes("memory /dev/shm"), mounts.stdout);
          for (const path of ["/", "/tmp", "/var/tmp", "/run", "/root"]) assert.ok(!lines.includes(`memory ${path}`), mounts.stdout);
          assert.equal(await remoteShells(), 1);
          await rm(join(root, "mounts.sh"));
        } else {
          const disk = await span(["fleet-1"], "test ! -e /span-local && ! mkdir /span-local 2>/dev/null && echo absent");
          assert.equal(disk.stdout, "absent\n", disk.stderr);
        }
        // /dev/shm is private to each member.
        await writeFile(join(root, "marker.sh"), 'echo "$1" > /dev/shm/marker-$1; echo $(ls /dev/shm | grep marker)\n');
        const markers = await span(["fleet-1", "fleet-2"], "/bin/sh /work/marker.sh origin; FABRIC_SPAN=remote /bin/sh /work/marker.sh remote");
        assert.equal(markers.stdout, "marker-origin\nmarker-remote\n", markers.stderr);
        assert.equal(await remoteShells(), 1);
        // /tmp, /var/tmp and the home directory are one directory each, written on either member and read on the other.
        // The home directory is the user's from /etc/passwd, which a native guest without a root image does not export as HOME.
        const shared = await span(["fleet-1", "fleet-2"], "h=$(awk -F: '$3 == 0 { print $6; exit }' /etc/passwd); " +
          "echo from-origin > /tmp/a; echo var > /var/tmp/c; echo home > $h/.span-a; " +
          "FABRIC_SPAN=remote /bin/sh -c \"cat /tmp/a /var/tmp/c $h/.span-a; echo from-remote > /tmp/b; echo remote-var > /var/tmp/d; " +
          "echo remote-home > $h/.span-b\"; cat /tmp/b /var/tmp/d $h/.span-b");
        assert.equal(shared.stdout, "from-origin\nvar\nhome\nfrom-remote\nremote-var\nremote-home\n", shared.stderr);
        assert.equal(await remoteShells(), 1);
        // A FIFO cannot be made on span storage, shared or the user's, and the help says so.
        const fifo = await span(["fleet-1"], "for d in /tmp /work; do if mkfifo $d/span-fifo 2> /dev/null; then echo \"$d made\"; " +
          "else echo \"$d refused\"; fi; test -e $d/span-fifo && echo \"$d exists\"; done; true");
        assert.equal(fifo.stdout, "/tmp refused\n/work refused\n", fifo.stderr);
        assert.match((await fleet.run(["span", "--help"])).stdout, /A FIFO or a Unix socket cannot be created\s+on span storage/);
        // An exec told about /dev/shm, by an argument or by its working directory, stays on its member whatever FABRIC_SPAN says.
        const shm = await span(["fleet-1", "fleet-2"], "echo shm-data > /dev/shm/span-x; FABRIC_SPAN=remote /bin/cat /dev/shm/span-x; " +
          "cd /dev/shm; FABRIC_SPAN=remote /bin/sh -c 'echo marker > result'; test -f result && echo on-origin");
        assert.equal(shm.stdout, "shm-data\non-origin\n", shm.stderr);
        assert.match(shm.stderr, /^\[fleet-1\] fabric-span: member=fleet-1 .*reasons=.*dev-shm:2/m, shm.stderr);
        // A mount the span's own directories would hide is refused: /tmp before any guest starts, the home in the member.
        const hidden = await span(["fleet-1"], "true", ["--mount", "span-proof:/tmp/project"]);
        assert.match(hidden.stderr, /cannot also mount span-proof at \/tmp\/project/, hidden.stderr);
        for (const at of ["/span-local", "/span-local/project"]) {
          const reserved = await span(["fleet-1"], "echo ran", ["--mount", `span-proof:${at}`]);
          assert.match(reserved.stderr, /\/span-local is reserved/, reserved.stderr);
          assert.equal(reserved.stdout, "");
        }
        const home = await span(["fleet-1"], "true", ["--mount", "span-proof:/root/project"]);
        assert.notEqual(home.code ?? 0, 0, home.stderr);
        assert.match(home.stderr, /the export mounted at \/root\/project would be hidden by the span's shared \/root/, home.stderr);
        // /tmp lives in its own export for the run, so the user's export holds only what the commands and this test wrote there.
        assert.deepEqual((await readdir(root)).sort(), ["fresh", "grown", "input", "marker.sh", "note", "probe.sh", "span"]);
      });

      if (backend === "native-vm") await t.test("Unix sockets live on the native member's private work disk",
        { skip: spanBuildUnavailable() ?? false }, async () => {
        const proof = "/work/span-proof";
        await copyFile(buildSpanProof(join(fleet.directory, "proof-tools"), guestArch), join(root, "span-proof"));
        await chmod(join(root, "span-proof"), 0o755);
        await writeFile(join(root, "local-disk.sh"), `set -e
test "$(stat -c %a /span-local)" = 1777
awk '$2 == "/span-local" && $3 == "overlay" && index($4, "upperdir=/run/fabric/work/upper") { found = 1 }
  END { exit !found }' /proc/mounts
echo "$1" > /span-local/"$1"
test ! -e /span-local/"$2"
${proof} listen-unix /span-local/"$1.sock"
test ! -e /span-local/"$1.sock"
if error=$(${proof} listen-unix /tmp/"$1.sock" 2>&1); then exit 1; fi
case "$error" in *"operation not supported") ;; *) echo "$error" >&2; exit 1 ;; esac
echo "$1"
`);
        const records = join(fleet.directory, "local-disk.jsonl");
        const command = `test "$(pwd)" = /span-local
cd /
unset OLDPWD
/bin/sh /work/local-disk.sh origin peer
FABRIC_SPAN=remote /bin/sh /work/local-disk.sh peer origin
FABRIC_SPAN=remote /bin/cat /span-local/origin
TMPDIR=/span-local FABRIC_SPAN=remote /bin/sh -ec 'test -f "$TMPDIR/origin"; echo env-local'
FABRIC_SPAN=remote /bin/sh -ec 'test -f /span-local/origin; echo body-local'
printf '#!/bin/sh\necho exec-local\n' > /span-local/tool
chmod +x /span-local/tool
FABRIC_SPAN=remote /span-local/tool
cd /span-local
FABRIC_SPAN=remote /bin/sh -ec 'test -f origin; echo cwd-local'
/bin/busybox su -s /bin/sh nobody -c '
  test "$(id -u)" = 65534 &&
  ! rm /span-local/origin 2>/dev/null &&
  ${proof} listen-unix /span-local/unprivileged &&
  echo non-root'`;
        const { stdout, stderr } = await fleet.run(["span", "--provider", "fleet-1", "--provider", "fleet-2",
          "--origin", "fleet-1", "--backend", backend, "--cpus", "1", "--memory-mib", "256", "--mount", "span-proof:/work",
          "--record", records, "--cwd", "//span-local", "--env", "FABRIC_SPAN=local", "--", "/bin/sh", "-ec", command]);
        assert.equal(stdout, "origin\npeer\norigin\nenv-local\nbody-local\nexec-local\ncwd-local\nnon-root\n", stderr);
        const placed = (await readFile(records, "utf8")).trim().split("\n").map(line => JSON.parse(line));
        assert.deepEqual(placed.filter(entry => entry.provider.name === "fleet-2").map(entry => entry.argv0), ["/bin/sh"]);
        assert.match(stderr, /reasons=.*local-scratch:5/);
        await rm(join(root, "local-disk.sh"));
        await rm(join(root, "span-proof"));
      });

      await t.test("one span member at a time maps a shared file writable", { skip: spanBuildUnavailable() ?? false }, async () => {
        await mkdir(join(root, ".tools"));
        await copyFile(buildMapwrite(join(fleet.directory, "tools"), guestArch), join(root, ".tools/mapwrite"));
        await chmod(join(root, ".tools/mapwrite"), 0o755);
        const records = join(fleet.directory, "mapping.jsonl");
        const script = `m=/work/.tools/mapwrite; h=$(awk -F: '$3 == 0 { print $6; exit }' /etc/passwd)
for f in /tmp/index /work/index "$h/index"; do
  for holder in local remote; do
    if [ $holder = local ]; then other=remote; else other=local; fi
    printf OOOOOOOO > $f; : > $f.out
    FABRIC_SPAN=$holder $m hold $f $f.stop >> $f.out 2>&1 </dev/null & pid=$!
    until grep -q MAPPED $f.out; do kill -0 $pid || break; sleep 0.05; done
    echo "$f $holder holds: other member $(FABRIC_SPAN=$other $m try $f), same member $(FABRIC_SPAN=$holder $m try $f)"
    : > $f.stop; wait $pid; rm $f.stop
    FABRIC_SPAN=$other $m write $f NNNN
    echo "$f $holder released: other member wrote $?, holder's member maps $(FABRIC_SPAN=$holder $m try $f), reads $(FABRIC_SPAN=$holder /bin/cat $f)"
  done
done`;
        const { stdout, stderr } = await fleet.run(["span", "--provider", "fleet-1", "--provider", "fleet-2", "--origin", "fleet-1",
          "--backend", backend, "--cpus", "1", "--memory-mib", "256", "--mount", "span-proof:/work", "--record", records,
          "--", "/bin/sh", "-c", script]);
        const file = /^\/\S+\/index /;
        const lines = stdout.trimEnd().split("\n");
        assert.equal(lines.length, 12, stdout + stderr);
        for (const [index, line] of lines.entries()) {
          assert.match(line, file, stdout);
          const holder = index % 4 < 2 ? "local" : "remote";
          assert.equal(line.replace(file, ""), index % 2 === 0
            ? `${holder} holds: other member REFUSED EAGAIN, same member MAPPED OOOOOOOO`
            : `${holder} released: other member wrote 0, holder's member maps MAPPED NNNNOOOO, reads NNNNOOOO`, stdout + stderr);
        }
        assert.deepEqual([...new Set(lines.map(line => line.split(" ")[0]))].slice(0, 2), ["/tmp/index", "/work/index"]);
        const placed = (await readFile(records, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line))
          .filter(entry => entry.provider.name === "fleet-2" && ["/work/.tools/mapwrite", "/bin/cat"].includes(entry.argv0));
        assert.equal(placed.length, 3 * (2 + 4), JSON.stringify(placed.map(entry => entry.argv0)));
        assert.equal(await readFile(join(root, "index"), "utf8"), "NNNNOOOO", "the owner holds the last mapped write");
      });

      await t.test("Ctrl-C cancels a span blocked on CLI stdout", async t => {
        const child = spawn(process.execPath, [bin, "span", "--origin", "fleet-1", "--backend", backend, "--cpus", "1",
          "--memory-mib", "256", "--env", "FABRIC_SPAN=local", "--", "sh", "-c", `
trap 'echo span-interrupted >&2; exit 130' INT
/bin/head -c 1048576 /dev/zero
echo span-stdout-full >&2
(/bin/head -c 1000000000 /dev/zero) &
wait`], { env: { ...process.env, FABRIC_HOME: fleet.home }, signal: t.signal });
        const closed = once(child, "exit");
        const full = Promise.withResolvers();
        const interrupted = Promise.withResolvers();
        const lines = createInterface({ input: child.stderr });
        let errors = "";
        lines.on("line", line => {
          errors += line + "\n";
          if (line === "span-stdout-full") full.resolve();
          if (line === "span-interrupted") interrupted.resolve();
        });
        child.stdin.end();
        try {
          await Promise.race([full.promise, closed.then(() => assert.fail(errors))]);
          assert.ok(child.kill("SIGINT"));
          await Promise.race([interrupted.promise, closed.then(() => assert.fail(errors))]);
          assert.ok(child.kill("SIGINT"));
          const [status, signal] = await closed;
          assert.equal(signal, null);
          assert.equal(status, 130, errors);
          assert.doesNotMatch(errors, /Unhandled 'error'|EPIPE/);
        } finally {
          child.stdout.destroy();
          lines.close();
        }
      });

      await t.test("a closed CLI stdout gives the root's pipeline status", async t => {
        const child = spawn(process.execPath, [bin, "span", "--origin", "fleet-1", "--backend", backend, "--cpus", "1",
          "--memory-mib", "256", "--env", "FABRIC_SPAN=local", "--", "sh", "-c",
          "i=0; while :; do echo line-$i; i=$((i+1)); done"], { env: { ...process.env, FABRIC_HOME: fleet.home }, signal: t.signal });
        const closed = once(child, "exit");
        const errors = buffer(child.stderr);
        child.stdin.end();
        const lines = createInterface({ input: child.stdout });
        const output = [];
        for await (const line of lines) {
          output.push(line);
          if (output.length === 2) { child.stdout.destroy(); break; }
        }
        const [[status, signal], stderr] = await Promise.all([closed, errors]);
        assert.deepEqual(output, ["line-0", "line-1"]);
        assert.equal(signal, null);
        assert.equal(status, 141, stderr.toString());
        assert.doesNotMatch(stderr.toString(), /Unhandled 'error'|write EPIPE/);
      });

      if (backend === "native-vm" || !native?.available) {
        await t.test("the root gets the fleet guest's environment and working directory", async () => {
          const size = ["--cpus", "1", "--memory-mib", "256"];
          for (const flags of [[], ["--cwd", "/tmp", "--env", "PATH=/bin", "--env", "FLEET_ENV=one=two"]]) {
            const command = [...size, ...flags, "--", "/bin/sh", "-c", "/bin/env | /bin/sort; pwd"];
            const normal = await fleet.run(["run", "--no-project", "--preset", "fleet", ...command]);
            const span = await fleet.run(["span", "--origin", "fleet-1", "--backend", backend, ...command]);
            assert.equal(span.stdout, normal.stdout);
          }
        });
      }
      await t.test("a separate enrolled caller receives only the root's two digests", async () => {
        await fleet.join("fleet-3");
        const streams = [Buffer.alloc(2 * 1024 * 1024, 0), Buffer.alloc(2 * 1024 * 1024, 255)];
        await Promise.all(streams.map((bytes, i) => writeFile(join(root, "binary-" + i), bytes)));
        const hashes = streams.map(bytes => createHash("sha256").update(bytes).digest("hex"));
        const { stdout, stderr } = await fleet.run(["span", "--provider", "fleet-1", "--provider", "fleet-2",
          "--origin", "fleet-1", "--backend", backend, "--cpus", "1", "--memory-mib", "256", "--mount", "span-proof:/work",
          "--env", "FABRIC_SPAN=local", "--", "/bin/sh", "-ec", [
            'FABRIC_SPAN=remote /bin/cat /work/binary-0 </dev/null | /bin/sha256sum',
            'FABRIC_SPAN=remote /bin/sh -c "cat /work/binary-1 >&2" </dev/null 2>&1 >/dev/null | /bin/sha256sum >&2',
          ].join("\n")], "fleet-3");
        assert.equal(stdout, hashes[0] + "  -\n");
        assert.ok(stderr.includes(hashes[1] + "  -\n"), stderr);
        const report = jobReceipt(join(fleet.directory, "fleet-3"), stderr);
        const [origin, target] = report.members;
        assert.equal(origin.provider.name, "fleet-1");
        assert.equal(target.provider.name, "fleet-2");
        assert.equal(target.processes, 2);
        const fromOrigin = origin.transfers.find(transfer => transfer.kind === "span-link");
        const fromTarget = target.transfers.find(transfer => transfer.kind === "span-link");
        assert.equal(fromOrigin.peer, target.provider.id);
        assert.equal(fromTarget.peer, origin.provider.id);
        assert.deepEqual(fromOrigin.received, { stdout: streams[0].length, stderr: streams[1].length, credit: 0 });
        assert.deepEqual(fromTarget.sent, fromOrigin.received);
        assert.equal(fromOrigin.sent.credit, streams[0].length + streams[1].length);
        assert.deepEqual(fromOrigin.sent, fromTarget.received);
      });

    } finally {
      response.destroy();
    }
  });
}
