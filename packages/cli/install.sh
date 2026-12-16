#!/bin/sh
set -eu
umask 077

fail() { echo "fabric install: $*" >&2; exit 1; }
usage='sh packages/cli/install.sh [--native-from CHECKOUT] [--release DIR | --preview COMMIT]'
native_source=
release=
if [ "${1:-}" = --native-from ]; then
  [ "$#" -ge 2 ] || fail "$usage"
  native_source=$(CDPATH='' cd -- "$2" && pwd) || fail "Cannot open the native source checkout."
  [ -f "$native_source/scripts/build-native-vm-image.sh" ] || fail "The checkout has no native VM image recipe."
  shift 2
fi
case "$#" in
  0)
    script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
    if [ -d "$script_dir/../../release" ]; then set -- --release "$script_dir/../../release"
    else
      rev=$(git -C "$script_dir" rev-parse --verify HEAD 2>/dev/null) || fail "Supply --release DIR or --preview COMMIT."
      set -- --preview "$rev"
    fi ;;
  2) ;;
  *) fail "$usage" ;;
esac
case "$1" in
  --release)
    release=$(CDPATH='' cd -- "$2" && pwd) || fail "Cannot open the release directory."
    set --
    release_version=
    for package in application bench cli client contract guest peer provider; do
      found=
      for file in "$release/fabric-$package-"*.tgz; do
        [ -f "$file" ] && [ ! -L "$file" ] || fail "Missing tarball for @fabric/$package."
        [ -z "$found" ] || fail "Multiple releases of @fabric/$package in $release."
        found=$file
      done
      suffix=${found##*/fabric-"$package"-}
      case "$suffix" in .tgz|*[!a-zA-Z0-9.+-]*) fail "Invalid release tarball name for @fabric/$package." ;; esac
      release_version=${release_version:-"$suffix"}
      [ "$suffix" = "$release_version" ] || fail "Use eight tarballs from the same release. Check $found."
      set -- "$@" "$found"
    done ;;
  --preview)
    case "$2" in *[!0-9a-f]*|'') fail "Use the full preview commit SHA." ;; esac
    [ "${#2}" = 40 ] || fail "Use the full preview commit SHA."
    if [ -n "$native_source" ]; then
      [ "$(git -C "$native_source" rev-parse HEAD)" = "$2" ] || fail "The native checkout must match the preview commit."
    fi
    set -- "https://pkg.pr.new/ScriptedAlchemy/unkernel-runner-lab/@fabric/cli@$2" ;;
  *) fail "$usage" ;;
esac

prefix=${FABRIC_INSTALL_PREFIX:-"$HOME/.local"}
case "$prefix" in /*) ;; *) fail "FABRIC_INSTALL_PREFIX needs an absolute path." ;; esac
install_dir="$prefix/lib/fabric-cli"
bin="$prefix/bin/fabric"
mkdir -p "$prefix/lib" "$prefix/bin"
[ ! -e "$bin" ] && [ ! -L "$bin" ] || fail "$bin already exists. Check the existing command or set FABRIC_INSTALL_PREFIX to another directory."
mkdir "$install_dir" || fail "Cannot create $install_dir. Check for an earlier installation or set FABRIC_INSTALL_PREFIX to another directory."
scratch=
cleanup() {
  [ -z "$scratch" ] || rm -rf -- "$scratch"
  # The executable link is the commit point, including when a signal arrives
  # before the shell returns from creating it.
  if [ -L "$bin" ] || [ ! "$bin" -ef "$install_dir/fabric" ]; then
    rm -rf -- "$install_dir"
  fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
scratch=$(mktemp -d "$install_dir/.setup.XXXXXXXX")
TMPDIR="$scratch"
export TMPDIR
runtime="$install_dir/runtime/bin/node"
check_node() { "$1" -e '
  const [major, minor] = process.versions.node.split(".").map(Number)
  process.exit((major > 24 || major === 24 && minor >= 20) && typeof WebAssembly.Suspending === "function" && typeof WebAssembly.promising === "function" ? 0 : 1)
'; }
stage_host_node() {
  node -e '
    const fs = require("node:fs")
    const path = require("node:path")
    const { execFileSync } = require("node:child_process")
    const target = process.argv[1]
    const executable = fs.realpathSync(process.execPath)
    const sourceLib = path.resolve(path.dirname(executable), "../lib") + path.sep
    const targetLib = path.resolve(path.dirname(target), "../lib")
    function copy(source, destination) {
      fs.mkdirSync(path.dirname(destination), { recursive: true })
      fs.copyFileSync(source, destination, fs.constants.COPYFILE_FICLONE)
    }
    copy(executable, target)
    // Shared Node builds can load libnode beside their executable at runtime.
    if (!["/usr/lib/", "/usr/local/lib/", "/lib/"].includes(sourceLib)) {
      for (const library of process.report.getReport().sharedObjects) {
        if (library.startsWith(sourceLib)) copy(library, path.join(targetLib, library.slice(sourceLib.length)))
      }
      const loaded = JSON.parse(execFileSync(target, ["-p", "JSON.stringify(process.report.getReport().sharedObjects)"], { encoding: "utf8" }))
      if (loaded.some(library => library.startsWith(sourceLib))) process.exit(1)
    }
  ' "$runtime"
}
if ! { command -v node >/dev/null && command -v npm >/dev/null && check_node node &&
       stage_host_node && check_node "$runtime"; } 2>"$scratch/runtime-check"; then
  version=v26.12.1
  case "$(uname -s)" in Darwin) os=darwin ;; Linux) os=linux ;; *) fail "A private Node runtime is available on Linux and macOS." ;; esac
  case "$(uname -m)" in aarch64|arm64) arch=arm64 ;; x86_64|amd64) arch=x64 ;; *) fail "Install Node 24.20 or later for this processor." ;; esac
  archive="node-$version-$os-$arch.tar.gz"
  base="https://nodejs.org/dist/$version"
  download() { curl --fail --location --silent --show-error --proto '=https' --proto-redir '=https' "$1" -o "$2"; }
  download "$base/SHASUMS256.txt" "$scratch/sums"
  download "$base/$archive" "$scratch/$archive"
  expected=$(awk -v name="$archive" '$2 == name {print $1}' "$scratch/sums")
  [ "${#expected}" = 64 ] || fail "The Node release has no SHA-256 for $archive."
  if command -v sha256sum >/dev/null; then actual=$(sha256sum < "$scratch/$archive")
  else actual=$(shasum -a 256 < "$scratch/$archive"); fi
  [ "${actual%% *}" = "$expected" ] || fail "Node archive SHA-256 mismatch."
  rm -rf -- "$install_dir/runtime"
  mkdir "$install_dir/runtime"
  tar -xzf "$scratch/$archive" --strip-components=1 -C "$install_dir/runtime"
  PATH="$install_dir/runtime/bin:$PATH"
  export PATH
fi
mkdir "$install_dir/app"
npm_config_cache="$scratch/npm-cache" npm install --prefix "$install_dir/app" --ignore-scripts --no-audit --no-fund --no-save --package-lock=false -- "$@"
"$runtime" -e '
  const root = process.argv[1]
  const packages = ["application", "bench", "cli", "client", "contract", "guest", "peer", "provider"]
  const versions = packages.map(name => require(root + "/@fabric/" + name + "/package.json").version)
  if (!versions[0] || new Set(versions).size !== 1) {
    console.error("fabric install: The installed Fabric packages must all have the same version.")
    process.exit(1)
  }
' "$install_dir/app/node_modules"
ln -s runtime/bin/node "$install_dir/node"
if [ -n "${release:-}" ] && [ "${FABRIC_TRANSIENT_RELEASE:-}" != 1 ]; then
  ln -s "$release" "$install_dir/release"
fi
if [ -n "$native_source" ]; then
  os=$(uname -s)
  case "$os:$(uname -m)" in
    Darwin:arm64) variant=arm64 ;;
    Linux:aarch64|Linux:arm64)
      variant=arm64
      if [ "$(getconf PAGESIZE)" = 65536 ]; then variant=arm64-64k; fi ;;
    Linux:x86_64) variant=x86_64 ;;
    *) fail "Native guests need ARM64 macOS or Linux on ARM64 or x86-64." ;;
  esac
  image="$native_source/build/native-vm/$variant"
  if [ -e "$image/manifest.json" ] || [ -L "$image/manifest.json" ]; then
    "$runtime" "$native_source/scripts/native-image-check.mjs" "$image" "$variant"
    ln -s "$image" "$install_dir/native-vm"
  else
    NATIVE_VM_IMAGE_DIR="$install_dir/native-vm" "$native_source/scripts/build-native-vm-image.sh" "$variant"
  fi
  if [ "$os" = Darwin ]; then
    "$runtime" "$native_source/scripts/build-native.mjs" --vz-only "$install_dir/app/node_modules/@fabric/cli/remote"
  fi
  FABRIC_NATIVE_IMAGE_DIR="$install_dir/native-vm"
  export FABRIC_NATIVE_IMAGE_DIR
fi
cat > "$install_dir/fabric" <<'LAUNCH'
#!/bin/sh
base=$(CDPATH='' cd -- "$(dirname -- "$0")/../lib/fabric-cli" && pwd) || exit 1
if [ -d "$base/release" ]; then
  FABRIC_RELEASE_DIR=${FABRIC_RELEASE_DIR:-"$base/release"}
  export FABRIC_RELEASE_DIR
fi
if [ -d "$base/native-vm" ]; then
  FABRIC_NATIVE_IMAGE_DIR=${FABRIC_NATIVE_IMAGE_DIR:-"$base/native-vm"}
  export FABRIC_NATIVE_IMAGE_DIR
fi
exec "$base/runtime/bin/node" "$base/app/node_modules/@fabric/cli/dist/cli/main.mjs" "$@"
LAUNCH
chmod 755 "$install_dir/fabric"
if ! "$runtime" "$install_dir/app/node_modules/@fabric/cli/dist/cli/main.mjs" doctor > "$scratch/doctor"; then
  cat "$scratch/doctor" >&2
  fail "The installed runtime did not pass fabric doctor."
fi
cat "$scratch/doctor"
if [ -n "$native_source" ]; then
  grep -q '^native-vm (native) ready' "$scratch/doctor" || fail "The native guest runtime is unavailable on this machine."
fi
"$runtime" -e 'require("node:fs").linkSync(process.argv[1], process.argv[2])' "$install_dir/fabric" "$bin"
echo "Installed $bin."
if [ "${FABRIC_TRANSIENT_RELEASE:-}" != 1 ]; then
  echo "Add $prefix/bin to PATH, then run fabric init on the first machine."
fi
