import assert from "node:assert/strict";
import { platform, arch, version } from "node:process";
import { test } from "node:test";
import { createKernel, fetchDistro } from "unkernel/node";

const guestScript = [
  "set -eu",
  "printf '%s\\n' 'guest-write-ok' > /tmp/runner-lab",
  "cat /tmp/runner-lab",
  "uname -sm",
  "printf '%s\\n' 'guest-stderr-ok' >&2",
  "exit 23",
].join("\n");

for (const worker of [false, true]) {
  for (const image of ["base", "alpine"]) {
    test(`${image} guest in ${worker ? "a worker thread" : "the Node process"}`, {
      timeout: 60_000,
    }, async (t) => {
      const distro = image === "alpine" ? await fetchDistro("alpine") : undefined;
      const vm = await createKernel({ distro, worker });

      try {
        if (worker) {
          assert.ok(["messages", "shared"].includes(vm.transport), vm.transport);
        } else {
          assert.equal(vm.transport, "inline");
        }

        const result = await vm.exec("sh", ["-c", guestScript]);
        assert.equal(result.exitCode, 23);
        assert.equal(result.stdout, "guest-write-ok\nLinux aarch64\n");
        assert.equal(result.stderr, "guest-stderr-ok\n");

        if (distro) {
          const release = await vm.exec("cat", ["/etc/alpine-release"]);
          assert.equal(release.exitCode, 0);
          assert.match(release.stdout.trim(), /^\d+\.\d+\.\d+$/);
          t.diagnostic(`Alpine ${release.stdout.trim()}`);
        }

        t.diagnostic(`Host ${platform}/${arch}, Node ${version}; guest Linux/aarch64; transport ${vm.transport}`);
      } finally {
        await vm.stop();
      }
    });
  }
}
