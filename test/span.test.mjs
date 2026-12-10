import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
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
import { needsFederationBuild } from "./built-checkout.mjs";

const built = unixSocketUnavailable || needsFederationBuild;
const kvm = process.platform === "linux" && process.arch === "arm64" && !await kvmUnavailable();
const native = kvm ? await checkNative() : undefined;

// The origin looks up and reads two names, a process on the other member writes them, and the origin reads them back at once.
const script = `
IFS= read -r line
printf '%s\\n' "$line"
[ ! -e /work/fresh ] || exit 3
IFS= read -r old < /work/grown
/bin/cp /work/note /work/fresh
/bin/cp /work/note /work/grown
IFS= read -r fresh < /work/fresh
IFS= read -r grown < /work/grown
printf 'read-back %s|%s|%s\\n' "$old" "$fresh" "$grown" >&2
i=1
while [ "$i" -le 40 ]; do
  /bin/sha256sum /work/input > "/work/$OUT/$i"
  i=$((i + 1))
done
printf '%s\\n' records-verified >&2
exit 19`;

for (const backend of ["wasm", "native-vm"]) {
  const skip = built || backend === "native-vm" && !kvm && "needs KVM";
  test(`fabric span uses real ${backend} guests, a shared export and a streamed root command`, { skip }, async t => {
    if (backend === "native-vm") assert.ok(native?.available && native.hypervisor === "kvm", native?.reason);
    await using fleet = await startLoopbackFleet(t.signal);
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
      assert.equal(stdout.toString(), "stdin reached the origin\n");
      assert.match(stderr.toString(), /^records-verified$/m);
      assert.match(stderr.toString(), /^read-back old\|written on fleet-2\|written on fleet-2$/m);
      const receipt = JSON.parse(/^fabric: receipt (.+)$/m.exec(stderr.toString())?.[1] ?? assert.fail(stderr.toString()));
      assert.deepEqual(receipt.exit, { status: 19 });
      assert.equal(receipt.members.length, 2);
      for (const member of receipt.members) {
        assert.equal(member.onlineCpus, 1);
        assert.equal(member.backend.kind, backend);
        assert.ok(member.processes >= 1, "each member ran at least one recorded process");
      }
      // The exporter's own member reaches the export in process, so only the other member records a mount transfer.
      assert.equal(receipt.members.filter(member =>
        member.transfers.some(transfer => transfer.kind === "mount" && transfer.at === "/work")).length, 1);
      const records = (await readFile(record, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line));
      assert.equal(records.length, receipt.members.reduce((total, member) => total + member.processes, 0));
      const workers = records.filter(entry => entry.provider.name === "fleet-2" && entry.argv0 === "/bin/sha256sum");
      assert.equal(workers.length, 40);
      assert.equal(records.filter(entry => entry.provider.name === "fleet-2" && entry.argv0 === "/bin/cp").length, 2);
      assert.equal(records.length, 43);
      assert.ok(records.every(entry => typeof entry.userMs === "number" && entry.maxRssKiB >= 0 && entry.end >= entry.start));
      const outputs = await readdir(join(root, "span"));
      assert.equal(outputs.length, 40);
      for (const name of outputs) assert.equal(await readFile(join(root, "span", name), "utf8"), `${digest}  /work/input\n`);
      t.diagnostic(`root exit ${code}; ${workers.length} remote process records; ${outputs.length} verified outputs`);

      await t.test("a span member writes only to storage every member shares", async () => {
        const span = (providers, script) => fleet.run(["span", ...providers.flatMap(name => ["--provider", name]), "--origin", "fleet-1",
          "--backend", backend, "--cpus", "1", "--memory-mib", "256", "--", "/bin/sh", "-c", script]).catch(error => error);
        // Every other place a process could write would be private to its member, so a write there fails loudly.
        // /dev/shm is the exception: private on each member, for one fork family.
        const refused = ["/", "/etc", "/run", "/dev"];
        const probe = `for d in ${refused.join(" ")} /dev/shm; do if e=$( { : > $d/span-probe; } 2>&1 ); then echo "$d writable"; rm $d/span-probe; else echo "$d \${e##*: }"; fi; done; echo x > /dev/null && echo devices-usable`;
        const expected = refused.map(dir => `${dir} Read-only file system`).concat("/dev/shm writable", "devices-usable");
        const one = await span(["fleet-1"], probe);
        assert.deepEqual(one.stdout.trimEnd().split("\n"), expected, one.stderr);
        const two = await span(["fleet-1", "fleet-2"], `${probe}; FABRIC_SPAN=remote /bin/sh -c '${probe}'`);
        assert.deepEqual(two.stdout.trimEnd().split("\n"), [...expected, ...expected], two.stderr);
        // /tmp, /var/tmp and the home directory are one directory each, written on either member and read on the other.
        // The home directory is the user's from /etc/passwd, which a native guest without a root image does not export as HOME.
        const shared = await span(["fleet-1", "fleet-2"], "h=$(awk -F: '$3 == 0 { print $6; exit }' /etc/passwd); " +
          "echo from-origin > /tmp/a; echo var > /var/tmp/c; echo home > $h/.span-a; " +
          "FABRIC_SPAN=remote /bin/sh -c \"cat /tmp/a /var/tmp/c $h/.span-a; echo from-remote > /tmp/b; echo remote-home > $h/.span-b\"; " +
          "cat /tmp/b $h/.span-b");
        assert.equal(shared.stdout, "from-origin\nvar\nhome\nfrom-remote\nremote-home\n", shared.stderr);
        assert.equal(/^\[fleet-2\] fabric-span: member=fleet-2 spawned=(\d+)/m.exec(shared.stderr)?.[1], "1", shared.stderr);
        // An exec told about /dev/shm stays on the member whose /dev/shm it names, whatever FABRIC_SPAN says.
        const shm = await span(["fleet-1", "fleet-2"], "echo shm-data > /dev/shm/span-x; FABRIC_SPAN=remote /bin/cat /dev/shm/span-x");
        assert.equal(shm.stdout, "shm-data\n", shm.stderr);
        assert.match(shm.stderr, /^\[fleet-1\] fabric-span: member=fleet-1 .*reasons=.*dev-shm:1/m, shm.stderr);
        // /tmp lives in its own export for the run, so the user's export holds only what the commands wrote there.
        assert.deepEqual((await readdir(root)).sort(), ["fresh", "grown", "input", "note", "span"]);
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
            const normal = await fleet.run(["run", "--preset", "fleet", ...command]);
            const span = await fleet.run(["span", "--origin", "fleet-1", "--backend", backend, ...command]);
            assert.equal(span.stdout, normal.stdout);
          }
        });
      }
    } finally {
      response.destroy();
    }
  });
}
