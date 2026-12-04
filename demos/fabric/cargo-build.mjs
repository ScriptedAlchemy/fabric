// A real build on a pair (see local-pair.mjs): a cold `cargo build` of one
// Rspack crate and its dependencies, from a prepared Rspack build disk, into
// an empty target directory (tmpfs, or the disk with CARGO_TARGET=disk). After a fresh boot it runs either held to the
// primary's CPUs or free over both members; both must produce the same .rlib
// files, compared by digest.
//   one   pinned to the primary's CPUs: what one member alone can do
//   two   unpinned over both members
// The disk is the image scripts prepare for the Rspack runs (toolchain in
// /toolchain, sources in /work/rspack, vendored crates in /cargo). Use a copy:
// it is mounted read-write for its journal, though the build writes only tmpfs.
//   node demos/fabric/cargo-build.mjs <kernel> <static AArch64 pin> <build.img> [manifest]
// CARGO_PACKAGE picks the crate (default css-module-lexer); ARMS the order (default "one two two one").
import { readFile } from "node:fs/promises";
import { withPair } from "./local-pair.mjs";

const [kernelPath, pinPath, disk, manifest] = process.argv.slice(2);
const pkg = process.env.CARGO_PACKAGE ?? "css-module-lexer";
// CARGO_TARGET=disk builds onto the disk image instead of tmpfs, for a build too large for guest RAM.
const target = process.env.CARGO_TARGET === "disk" ? "disk" : "tmpfs";
const setup = `mkdir -p /buildroot && mount -t ext4 /dev/wda /buildroot
for fs in proc dev sys; do mount -o bind /$fs /buildroot/$fs; done
if [ "$1" = disk ]; then rm -rf /buildroot/work/tgt; mkdir -p /buildroot/work/tgt; else mkdir -p /buildroot/work/tgt && mount -t tmpfs tmpfs /buildroot/work/tgt; fi
mkdir -p /buildroot/pin && mount -t tmpfs tmpfs /buildroot/pin && cp /tmp/pin /buildroot/pin/pin`;
const build = `cd /work/rspack
cargo build --locked --offline -p ${pkg} >/tmp/cargo.log 2>&1 || { tail -20 /tmp/cargo.log >&2; exit 1; }
cd /work/tgt
# This root has no find or ls; newer Cargo layouts nest the libraries a few levels down.
libs=""
for f in debug/*.rlib debug/*/*.rlib debug/*/*/*.rlib debug/*/*/*/*.rlib debug/*/*/*/*/*.rlib; do [ -f "$f" ] && libs="$libs $f"; done
[ -n "$libs" ] || { echo "cargo built no .rlib:" >&2; tail -5 /tmp/cargo.log >&2; echo debug/* debug/*/* >&2; exit 1; }
sha256sum $libs | cut -d" " -f1 | sha256sum | cut -d" " -f1`;
const chroot = prefix => `chroot /buildroot /usr/bin/env PATH=/toolchain/bin:/usr/bin:/bin HOME=/home LANG=C CARGO_HOME=/cargo CARGO_TARGET_DIR=/work/tgt CARGO_NET_OFFLINE=true CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0 CC=/usr/bin/gcc CXX=/usr/bin/g++ CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=/usr/bin/gcc ${prefix}/bin/sh -ec '${build.replaceAll("'", "'\\''")}'`;

const results = [];
let header;
for (const arm of (process.env.ARMS ?? "one two two one").split(" ")) {
  results.push(await withPair({ self: import.meta.url, kernelPath, manifest, disk }, async ({ sh, measure, report, masks, log }) => {
    await sh("cat > /tmp/pin && chmod +x /tmp/pin", new Uint8Array(await readFile(pinPath)));
    await sh(`set -- ${target}\n${setup}`);
    header = report();
    const result = { arm, ...await measure(arm, chroot(arm === "one" ? `/pin/pin ${masks.primary} ` : ""), { work: "cargo" }) };
    log(JSON.stringify(result));
    return result;
  }));
}
if (new Set(results.map(r => r.digest)).size !== 1) throw new Error("the arms built different libraries");
console.log(JSON.stringify({ ...header, package: pkg, results }, null, 2));
