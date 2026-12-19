import "./private-home.mjs";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { platform, arch, version } from "node:process";
import { after, test } from "node:test";
import { gunzipSync } from "node:zlib";
import { bundledKernelUrl, createKernel, fetchDistro, loadKernelModule } from "unkernel/node";
import { cpioFile } from "./root-tar.mjs";

const guestScript = [
  "set -eu",
  "printf '%s\\n' 'guest-write-ok' > /tmp/runner-lab",
  "cat /tmp/runner-lab",
  "uname -sm",
  "printf '%s\\n' 'guest-stderr-ok' >&2",
  "exit 23",
].join("\n");

let directory;
let localDistro;
after(() => directory && rm(directory, { recursive: true, force: true }));

async function prepareLocalDistro() {
  const kernel = await loadKernelModule(bundledKernelUrl);
  const [initrd] = WebAssembly.Module.customSections(kernel, "unkernel.initrd");
  const bytes = Buffer.from(initrd);
  const archive = bytes.readUInt16BE(0) === 0x1f8b ? gunzipSync(bytes) : bytes;
  const busybox = cpioFile(archive, "bin/busybox");
  const image = gunzipSync(await readFile(new URL("./fixtures/distro-root.ext4.gz", import.meta.url)));
  const busyboxPlaceholder = Buffer.alloc(2 << 20, "F");
  const offset = image.indexOf(busyboxPlaceholder.subarray(0, 32));
  assert.ok(offset >= 0 && image.subarray(offset, offset + busyboxPlaceholder.length).equals(busyboxPlaceholder), "missing BusyBox extent in distro fixture");
  assert.ok(busybox.length > 0 && busybox.length <= busyboxPlaceholder.length, "BusyBox does not fit in the distro fixture");
  image.fill(0, offset, offset + busyboxPlaceholder.length);
  busybox.copy(image, offset);
  directory = await mkdtemp(join(tmpdir(), "fabric-distro-"));
  const distro = join(directory, "root.ext4");
  await writeFile(distro, image, { mode: 0o600 });
  return distro;
}

for (const worker of [false, true]) {
  for (const image of ["base", "local distro", "alpine"]) {
    test(`${image} guest in ${worker ? "a worker thread" : "the Node process"}`, {
      skip: image === "alpine" && process.env.FABRIC_TEST_OFFLINE === "1" && "the published Alpine image needs a network download",
      timeout: 60_000,
    }, async (t) => {
      const distro = image === "local distro" ? await (localDistro ??= prepareLocalDistro())
        : image === "alpine" ? await fetchDistro("alpine", { signal: t.signal }) : undefined;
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

        if (image === "local distro") {
          assert.equal(vm.distro?.fs, "ext4");
          const identity = await vm.exec("cat", ["/usr/lib/kw-image"]);
          assert.equal(identity.exitCode, 0);
          assert.equal(identity.stdout, "fabric-test-root\n");
        }

        if (image === "alpine") {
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
