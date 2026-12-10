import assert from "node:assert/strict";
import test from "node:test";
import { kvmUnavailable } from "@fabric/guest/linux-image";
import { checkNative } from "../packages/cli/src/local.ts";
import { startLoopbackFleet } from "../packages/cli/src/loopback-fleet.ts";
import { openSpan } from "../packages/cli/src/span-open.ts";
import { unixSocketUnavailable } from "../packages/cli/test/support/unix-socket.ts";
import { needsFederationBuild } from "./built-checkout.mjs";

const built = unixSocketUnavailable || needsFederationBuild;
const kvm = process.platform === "linux" && process.arch === "arm64" && !await kvmUnavailable();
const native = kvm ? await checkNative() : undefined;

// Counts processes named sleep in the member that runs the probe, and ends any left there.
const count = "n=0; for comm in /proc/[0-9]*/comm; do [ \"$(cat \"$comm\" 2>/dev/null)\" = sleep ] && n=$((n + 1)); done; echo \"$n\"";

for (const backend of ["wasm", "native-vm"]) {
  const skip = built || backend === "native-vm" && !kvm && "needs KVM";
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
      await assert.rejects(started, /stop/);
      // The killed processes' exits reach the hub after the command ends, so the probe waits for them.
      let remote = await probe("fleet-2");
      for (let attempt = 0; remote && attempt < 100; attempt++) remote = await probe("fleet-2");
      assert.equal(remote, 0, "no placed process survives on fleet-2");
      let origin = await probe("fleet-1");
      for (let attempt = 0; origin && attempt < 100; attempt++) origin = await probe("fleet-1");
      assert.equal(origin, 0, "no process of the command survives on the origin");
    });

    await t.test("a background process keeps running into the next command, which gets only its own output", async () => {
      const first = await span.run("/bin/sh", ["-c", `
( while [ ! -e /tmp/stop-loop ]; do i=$((\${i:-0} + 1)); echo "$i" > /tmp/loop-count; FABRIC_SPAN=remote /bin/true; done; echo done > /tmp/loop-done ) < /dev/null > /dev/null 2>&1 &
echo one`]);
      assert.deepEqual([first.exitCode, first.stdout], [0, "one\n"]);
      const second = await span.run("/bin/sh", ["-c", "a=$(cat /tmp/loop-count); while [ \"$(cat /tmp/loop-count)\" = \"$a\" ]; do :; done; echo two"]);
      assert.deepEqual([second.exitCode, second.stdout, second.stderr], [0, "two\n", ""]);
      // The hub cannot tell which command a placed exec came from, so the loop's placements while the second command ran are in its records.
      t.diagnostic(`second command records: ${second.processes.map(record => `${record.argv0}@${record.provider.name}`).join(" ")}`);
      const third = await span.run("/bin/sh", ["-c", "touch /tmp/stop-loop; while [ ! -e /tmp/loop-done ]; do :; done; cat /tmp/loop-done"]);
      assert.equal(third.stdout, "done\n");
    });

    const report = await span.close();
    assert.equal(report.error, undefined);
    assert.ok(report.members.every(member => member.backend?.kind === backend));
    assert.ok(report.records.length >= placed.processes.length);
  });
}
