import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";

const revision = "07c8868736de8abeb1706f99b1ad2f2ce4d893e7";

export const prepareSparseCheckout = String.raw`
revision=$1
set -- .cargo crates scripts xtask
prepared() {
   test "$(git rev-parse --verify HEAD 2>/dev/null)" = "$revision" && ! git symbolic-ref --quiet HEAD >/dev/null &&
   test -s Cargo.toml && test "$(git config --bool core.sparseCheckoutCone)" = true &&
   test "$(git sparse-checkout list)" = "$(printf '%s\n' "$@")" &&
   git diff-index --cached --quiet HEAD -- &&
   perl -e '
     # Git lists present index entries as H and skipped entries as S. Deleted entries also emit R.
     my %cone = map { $_ => 1 } @ARGV;
     open(my $files, "-|", "git", "ls-files", "--sparse", "--cached", "--deleted", "-v", "-z") or exit 1;
     local $/ = "\0";
     while (<$files>) {
       chomp;
       my ($tag, $path) = split / /, $_, 2;
       my ($dir) = split m{/}, $path, 2;
       my $included = index($path, "/") < 0 || $cone{$dir};
       exit 1 if $tag ne ($included ? "H" : "S");
     }
     close($files) or exit 1;
   ' "$@"
}
repaired=false
if ! prepared "$@"; then
  git sparse-checkout set "$@"
  git checkout --detach "$revision"
  prepared "$@" || { echo "Incomplete or modified Rspack checkout" >&2; exit 1; }
  repaired=true
fi
git --no-optional-locks diff --no-ext-diff --quiet "$revision" -- ||
  { echo "Tracked Rspack files differ from $revision" >&2; exit 1; }
if "$repaired"; then sync; fi
git rev-parse HEAD`;

export async function measureRspack(vm, checkpoint, { preflight = process.env.PAGER_RSPACK_PREFLIGHT === "1" } = {}) {
  async function command(label, args, onLine, receipt) {
    console.log("WORKLOAD", JSON.stringify({ phase: label, timeMs: Date.now() }));
    const child = await vm.spawn(args[0], args.slice(1), { pty: false, timeout: 240_000 });
    async function print(stream) {
      for await (const chunk of stream) process.stderr.write(chunk);
    }
    async function consumeOutput() {
      if (!onLine) return print(child.stdout);
      for await (const line of createInterface({ input: Readable.fromWeb(child.stdout), crlfDelay: Infinity })) {
        if (line) onLine(line);
      }
    }
    const monitor = new AbortController();
    let sampling = false;
    const timer = label.startsWith("cargo-") && setInterval(async () => {
      if (sampling) return;
      sampling = true;
      try {
        const result = await vm.exec("sh", ["-c", `for f in /proc/[0-9]*/task/*/stat; do
          read -r line < "$f" 2>/dev/null || continue
          case "$line" in *" (rustc) "*|*" (cargo) "*|*" (rust-lld) "*)
            set -- $line
            printf '%s %s %s %s %s\n' "$1" "$2" "\${39}" "\${14}" "\${15}" ;;
          esac
        done`], { signal: monitor.signal, timeout: 30_000 });
        if (result.exitCode === 0) console.log("GUEST_CPU", JSON.stringify({ timeMs: Date.now(), tasks: result.stdout.trim() }));
      } catch (error) {
        if (!monitor.signal.aborted) console.error("Guest CPU sample:", error.message);
      } finally { sampling = false; }
    }, 60_000);
    try {
      await child.stdin.close();
      const [end] = await Promise.all([child.ended, consumeOutput(), print(child.stderr)]);
      assert.ok(end.type === "exit" && end.code === 0, label + " " + JSON.stringify(end));
      const verified = receipt?.();
      if (verified) console.log("VERIFIED_ARTIFACT", JSON.stringify({ phase: label, ...verified }));
      await checkpoint(label, verified);
    } finally {
      clearInterval(timer);
      monitor.abort();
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
    "GIT_CONFIG_COUNT=1", "GIT_CONFIG_KEY_0=safe.directory", "GIT_CONFIG_VALUE_0=/work/rspack",
    "HOME=/home", "LANG=C", "CARGO_HOME=/cargo", "CARGO_NET_OFFLINE=true",
    "CARGO_PROFILE_DEV_DEBUG=0", "CARGO_INCREMENTAL=0", "CC=/usr/bin/gcc", "CXX=/usr/bin/g++",
    ...(process.env.CARGO_BUILD_JOBS ? ["CARGO_BUILD_JOBS=" + process.env.CARGO_BUILD_JOBS] : []),
    "CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=/usr/bin/gcc", "GIT_CONFIG_NOSYSTEM=1", "/bin/sh", "-ec"];
  await command("clone", [...root, `cd /work
upload_pack='git -c safe.directory=/upstream.git upload-pack'
if test -e rspack; then
  test -d rspack/.git || { echo "Existing /work/rspack is not a Git checkout" >&2; exit 1; }
  if ! git -C rspack cat-file -e ${revision}^{commit} 2>/dev/null; then
    git -C rspack fetch --upload-pack="$upload_pack" --depth=1 file:///upstream.git ${revision}
  fi
else
  checkout=$(mktemp -d /work/checkout.XXXXXX)
  trap 'rm -rf "$checkout"' EXIT
  git clone --upload-pack="$upload_pack" --progress --depth=1 --no-checkout file:///upstream.git "$checkout"
  mv "$checkout" rspack
  trap - EXIT
fi
cd rspack
${prepareSparseCheckout}`, "sh", revision]);
  await command("toolchain", [...root, "rustc -Vv && cargo -V"]);
  const packages = preflight ? ["css-module-lexer"] : ["css-module-lexer", "rspack"];
  for (const pkg of packages) {
    let packageId, library, sha256;
    await command("cargo-" + pkg, [...root, `cd /work/rspack
cargo pkgid --locked --offline -p "$1"
exec cargo build --message-format=json-render-diagnostics --locked --offline -p "$1"`, "sh", pkg], line => {
      if (!packageId) {
        assert.match(line, /^path\+file:\/\/\/work\/rspack\/[^#\s]+#[^\s]+$/, "Expected a workspace package ID for " + pkg);
        packageId = line;
        return;
      }
      const event = JSON.parse(line);
      if (event.reason !== "compiler-artifact") return;
      console.log("CARGO_ARTIFACT", JSON.stringify({ timeMs: Date.now(), target: event.target.name, fresh: event.fresh }));
      if (event.package_id !== packageId || event.target.name !== pkg.replaceAll("-", "_") ||
          !event.target.kind.some(kind => kind === "lib" || kind === "rlib")) return;
      const files = event.filenames.filter(path => path.endsWith(".rlib"));
      assert.ok(files.length === 1 && files[0].startsWith("/"), "Expected one absolute rlib path for " + pkg);
      assert.ok(!library || library.path === files[0], "Cargo reported conflicting libraries for " + pkg);
      library = { path: files[0], fresh: event.fresh };
    });
    assert.ok(library, "Cargo did not report the selected package library for " + pkg);
    await command("verify-" + pkg, ["chroot", "/buildroot", "/bin/sh", "-ec",
      'test -f "$1" && test -s "$1" || exit 1; sync; sha256sum "$1"', "sh", library.path], line => {
      process.stderr.write(line + "\n");
      assert.ok(!sha256 && /^[a-f0-9]{64}  /.test(line) && line.slice(66) === library.path, "Invalid artifact checksum for " + pkg);
      sha256 = line.slice(0, 64);
    }, () => {
      assert.ok(sha256, "Missing artifact checksum for " + pkg);
      return { package: pkg, packageId, revision, ...library, sha256 };
    });
  }
}
