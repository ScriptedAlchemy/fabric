#!/bin/sh
set -eu
umask 077

fail() { echo "fabric install: $*" >&2; exit 1; }
usage='sh packages/cli/install.sh [--release DIR | --preview COMMIT]'
repository=ScriptedAlchemy/fabric
packages='application bench cli client contract guest peer provider'
release_dir=
release_selected=0
preview_commit=
preview_selected=0
release_version=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --release)
      [ "$#" -ge 2 ] || fail "$usage"
      [ -n "$2" ] || fail "--release needs a non-empty directory."
      release_dir=$2
      release_selected=1
      shift 2 ;;
    --preview)
      [ "$#" -ge 2 ] || fail "$usage"
      [ -n "$2" ] || fail "--preview needs a non-empty commit."
      preview_commit=$2
      preview_selected=1
      shift 2 ;;
    *) fail "$usage" ;;
  esac
done

mode_count=0
[ "$release_selected" = 0 ] || mode_count=$((mode_count + 1))
[ "$preview_selected" = 0 ] || mode_count=$((mode_count + 1))
[ "$mode_count" -le 1 ] || fail "--release and --preview are mutually exclusive."

if [ "$mode_count" -eq 0 ]; then
  script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
  if [ -d "$script_dir/../../release" ]; then
    release_dir="$script_dir/../../release"
  else
    preview_commit=$(git -C "$script_dir" rev-parse --verify HEAD 2>/dev/null) || fail "Supply --release DIR or --preview COMMIT."
  fi
fi

case "$(uname -s):$(uname -m)" in
  Darwin:arm64) platform=darwin-arm64 ;;
  Darwin:x86_64) platform=darwin-x64 ;;
  Linux:aarch64|Linux:arm64) platform=linux-arm64 ;;
  Linux:x86_64|Linux:amd64) platform=linux-x64 ;;
  *) platform= ;;
esac
release=
set --
if [ -n "$release_dir" ]; then
  release=$(CDPATH='' cd -- "$release_dir" && pwd) || fail "Cannot open the release directory."
  release_version=
  for package in $packages; do
    found=
    for file in "$release/fabric-$package-"*.tgz; do
      [ -f "$file" ] && [ ! -L "$file" ] || fail "Missing tarball for @fabric/$package."
      [ -z "$found" ] || fail "Multiple releases of @fabric/$package in $release."
      found=$file
    done
    suffix=${found##*/fabric-"$package"-}
    case "$suffix" in *.tgz) ;; *) fail "Invalid release tarball name for @fabric/$package." ;; esac
    version=${suffix%.tgz}
    case "$version" in ''|*[!a-zA-Z0-9.+-]*) fail "Invalid release tarball name for @fabric/$package." ;; esac
    release_version=${release_version:-"$version"}
    [ "$version" = "$release_version" ] || fail "Use tarballs from the same release. Check $found."
    set -- "$@" "$found"
  done
  # Pin every available platform tarball. npm resolves optional dependencies even for other hosts.
  for key in darwin-arm64 darwin-x64 linux-arm64 linux-x64; do
    found="$release/fabric-native-$key-$release_version.tgz"
    if [ -f "$found" ] && [ ! -L "$found" ]; then
      set -- "$@" "$found"
    elif [ "${release_version#0.0.0-preview.}" != "$release_version" ]; then
      fail "Missing signed tarball for @fabric/native-$key."
    fi
  done
elif [ -n "$preview_commit" ]; then
  case "$preview_commit" in *[!0-9a-f]*|'') fail "Use the full preview commit SHA." ;; esac
  [ "${#preview_commit}" = 40 ] || fail "Use the full preview commit SHA."
  set -- "https://pkg.pr.new/$repository/@fabric/cli@$preview_commit"
fi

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
expected_version=
if [ -n "$release_version" ]; then
  expected_version=$release_version
elif [ -n "$preview_commit" ]; then
  expected_version="0.0.0-preview.$preview_commit"
fi
[ -n "$expected_version" ] || fail "Cannot determine the expected Fabric package version."
if [ -n "$release" ]; then
  # Overrides keep npm on these files for the packages' own @fabric dependencies,
  # which would otherwise download a preview's from pkg.pr.new.
  "$runtime" -e '
    const [app, version, platform, ...files] = process.argv.slice(1)
    const pinned = Object.fromEntries(files.map(file => {
      const name = require("node:path").basename(file, "-" + version + ".tgz").slice("fabric-".length)
      return ["@fabric/" + name, "file:" + file]
    }))
    const dependencies = Object.fromEntries(Object.entries(pinned).filter(([name]) =>
      !name.startsWith("@fabric/native-") || name === "@fabric/native-" + platform))
    require("node:fs").writeFileSync(app + "/package.json", JSON.stringify({ private: true, dependencies, overrides: pinned }))
  ' "$install_dir/app" "$release_version" "$platform" "$@"
  set --
fi
npm_config_cache="$scratch/npm-cache" npm install --prefix "$install_dir/app" --ignore-scripts --no-audit --no-fund --no-save --package-lock=false -- "$@"
"$runtime" -e '
  const root = process.argv[1]
  const expected = process.argv[2]
  const packages = ["application", "bench", "cli", "client", "contract", "guest", "peer", "provider"]
  if (!expected) {
    console.error("fabric install: Cannot determine the expected Fabric package version.")
    process.exit(1)
  }
  for (const name of packages) {
    const manifest = require(root + "/@fabric/" + name + "/package.json")
    if (manifest.name !== "@fabric/" + name) {
      console.error("fabric install: Expected @fabric/" + name + ", found " + manifest.name + ".")
      process.exit(1)
    }
    if (manifest.version !== expected) {
      console.error("fabric install: Expected @fabric/" + name + " version " + expected + ", found " + manifest.version + ".")
      process.exit(1)
    }
  }
  // A preview publishes every platform package. npm skips an optional dependency it cannot fetch, so check it arrived.
  const native = "native-" + process.argv[3]
  const fs = require("node:fs")
  const nested = root + "/@fabric/cli/node_modules/@fabric/" + native
  const found = [root + "/@fabric/" + native, nested].find(directory => fs.existsSync(directory + "/package.json"))
  if (found) {
    const manifest = require(found + "/package.json")
    if (manifest.name !== "@fabric/" + native || manifest.version !== expected) {
      console.error("fabric install: Expected @fabric/" + native + " version " + expected + ", found " + manifest.name + " " + manifest.version + ".")
      process.exit(1)
    }
  } else if (expected.startsWith("0.0.0-preview.") && process.argv[3]) {
    console.error("fabric install: The preview did not install @fabric/" + native + ", which holds the helpers and guest image for this machine. Check the network and retry.")
    process.exit(1)
  }
' "$install_dir/app/node_modules" "$expected_version" "$platform"
ln -s runtime/bin/node "$install_dir/node"
if [ -n "${release:-}" ] && [ "$release" != "$install_dir/release" ] && [ "${FABRIC_TRANSIENT_RELEASE:-}" != 1 ]; then
  ln -s "$release" "$install_dir/release"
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
# Check this installation, not a checkout build the caller's environment names.
if ! (unset UNKERNEL_BUILD_DIR; "$runtime" "$install_dir/app/node_modules/@fabric/cli/dist/cli/main.mjs" doctor) > "$scratch/doctor"; then
  cat "$scratch/doctor" >&2
  fail "The installed runtime did not pass fabric doctor."
fi
cat "$scratch/doctor"
"$runtime" -e 'require("node:fs").linkSync(process.argv[1], process.argv[2])' "$install_dir/fabric" "$bin"
echo "Installed $bin."
if [ "${FABRIC_TRANSIENT_RELEASE:-}" != 1 ]; then
  echo "Add $prefix/bin to PATH, then run fabric init on the first machine."
fi
