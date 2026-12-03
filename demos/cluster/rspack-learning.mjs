import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";

const revision = "07c8868736de8abeb1706f99b1ad2f2ce4d893e7";

export const prepareSparseCheckout = String.raw`
revision=$1
set -- .cargo crates scripts xtask
head=$(git rev-parse --verify HEAD 2>/dev/null || true)
if test "$head" = "$revision" && ! git symbolic-ref --quiet HEAD >/dev/null &&
   test -s Cargo.toml && test "$(git config --bool core.sparseCheckoutCone)" = true &&
   test "$(git sparse-checkout list)" = "$(printf '%s\n' "$@")" &&
   git diff-index --cached --quiet HEAD -- &&
   perl -e '
     # Git lists present index entries as H and skipped entries as S. Deleted entries also emit R.
     my %cone = map { $_ => 1 } @ARGV;
     open(my $files, "-|", "git", "ls-files", "--sparse", "--cached", "--deleted", "-t", "-z") or exit 1;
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
then
  echo "$head"
  exit 0
fi
git sparse-checkout set "$@"
git checkout --detach "$revision"
test "$(git rev-parse HEAD)" = "$revision"
git rev-parse HEAD
sync`;

export async function measureRspack(vm, checkpoint, { preflight = process.env.PAGER_RSPACK_PREFLIGHT === "1" } = {}) {
  async function command(label, args, onLine) {
    console.log("WORKLOAD", JSON.stringify({ phase: label, timeMs: Date.now() }));
    const child = await vm.spawn(args[0], args.slice(1), { pty: false, timeout: 240_000 });
    async function print(stream) {
      for await (const chunk of stream) process.stderr.write(chunk);
    }
    async function consumeOutput() {
      if (!onLine) return print(child.stdout);
      for await (const line of createInterface({ input: Readable.fromWeb(child.stdout), crlfDelay: Infinity })) {
        if (line) onLine(JSON.parse(line));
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
      await checkpoint(label);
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
    let library;
    await command("cargo-" + pkg, [...root, `cd /work/rspack
cargo build --message-format=json-render-diagnostics --locked --offline -p ${pkg}`], event => {
      if (event.reason !== "compiler-artifact") return;
      console.log("CARGO_ARTIFACT", JSON.stringify({ timeMs: Date.now(), target: event.target.name, fresh: event.fresh }));
      if (event.target.name === pkg.replaceAll("-", "_")) library = event.filenames.find(path => path.endsWith(".rlib"));
    });
    assert.ok(library?.startsWith("/"), "Cargo did not report the library path for " + pkg);
    await command("verify-" + pkg, ["chroot", "/buildroot", "/bin/sh", "-ec", 'sync; sha256sum "$1"', "sh", library]);
  }
}
