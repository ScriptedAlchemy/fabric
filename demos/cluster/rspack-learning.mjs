import assert from "node:assert/strict";

const revision = "07c8868736de8abeb1706f99b1ad2f2ce4d893e7";

export async function measureRspack(vm, checkpoint) {
  async function command(label, args) {
    console.log("WORKLOAD", JSON.stringify({ phase: label, timeMs: Date.now() }));
    const child = await vm.spawn(args[0], args.slice(1), { pty: false, timeout: 240_000 });
    async function print(stream) {
      for await (const chunk of stream) process.stderr.write(chunk);
    }
    try {
      await child.stdin.close();
      const [end] = await Promise.all([child.ended, print(child.stdout), print(child.stderr)]);
      assert.ok(end.type === "exit" && end.code === 0, label + " " + JSON.stringify(end));
      checkpoint(label);
    } finally {
      await child.close();
    }
  }
  await command("mount", ["sh", "-ec", `cat /proc/mounts
mkdir -p /buildroot
if grep -q '^/dev/wda ' /proc/mounts; then
  dir=$(awk '$1=="/dev/wda"{print $2;exit}' /proc/mounts)
  mount -o bind "$dir" /buildroot
else
  mount -t ext4 /dev/wda /buildroot
fi
for fs in proc dev sys; do mount -o bind /$fs /buildroot/$fs; done
cat /sys/devices/system/cpu/online
grep MemTotal /proc/meminfo`]);
  const root = ["chroot", "/buildroot", "/usr/bin/env", "PATH=/toolchain/bin:/usr/bin:/bin",
    "HOME=/home", "LANG=C", "CARGO_HOME=/cargo", "CARGO_NET_OFFLINE=true",
    "CARGO_PROFILE_DEV_DEBUG=0", "CARGO_INCREMENTAL=0", "CC=/usr/bin/gcc", "CXX=/usr/bin/g++",
    "CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=/usr/bin/gcc", "GIT_CONFIG_NOSYSTEM=1", "/bin/sh", "-ec"];
  await command("clone", [...root, `cd /work
git config --global --replace-all safe.directory /upstream.git
if ! git -C rspack rev-parse --verify HEAD >/dev/null 2>&1; then
  if test -d rspack && test -d rspack/.git && ! git -C rspack show-ref --quiet; then rm -rf rspack; fi
  test ! -e rspack
  checkout=$(mktemp -d /work/checkout.XXXXXX)
  trap 'rm -rf "$checkout"' EXIT
  git clone --progress --depth=1 --no-checkout file:///upstream.git "$checkout"
  mv "$checkout" rspack
  trap - EXIT
fi
cd rspack
git sparse-checkout set crates xtask .cargo scripts
git checkout --detach ${revision}
test "$(git rev-parse HEAD)" = ${revision}
git rev-parse HEAD
sync`]);
  await command("toolchain", [...root, "rustc -Vv && cargo -V"]);
  const packages = process.env.PAGER_RSPACK_PREFLIGHT === "1" ? ["css-module-lexer"] : ["css-module-lexer", "rspack"];
  for (const pkg of packages) {
    await command("cargo-" + pkg, [...root, `cd /work/rspack
cargo build --locked --offline -j2 -p ${pkg}
sync
sha256sum target/debug/lib${pkg.replaceAll("-", "_")}.rlib`]);
  }
}
