#!/bin/sh
set -eu
umask 077

fail() { echo "fabric install: $*" >&2; exit 1; }
usage='sh packages/cli/install.sh [--github TAG | --release DIR | --preview COMMIT] [--native | --native-from CHECKOUT]'
repository=ScriptedAlchemy/unkernel-runner-lab
packages='application bench cli client contract guest peer provider'
native=0
native_source=
github_tag=
github_selected=0
release_dir=
release_selected=0
preview_commit=
preview_selected=0
release_version=
native_commit_check() {
  native_label=$1
  native_expected=$2
  native_head=$(git -C "$native_source" rev-parse --verify HEAD 2>/dev/null) || fail "The native checkout is not a Git checkout. Its commit must match the $native_label commit $native_expected."
  case "$native_head" in
    "$native_expected"*) ;;
    *) fail "The native checkout must match the $native_label commit $native_expected (found $native_head)." ;;
  esac
}
check_release_native_commit() {
  case "$release_version" in
    *.g[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f])
      [ -z "$native_source" ] || native_commit_check release "${release_version##*.g}" ;;
  esac
}
while [ "$#" -gt 0 ]; do
  case "$1" in
    --native)
      [ -z "$native_source" ] || fail "--native and --native-from are mutually exclusive."
      native=1
      shift ;;
    --native-from)
      [ "$native" = 0 ] || fail "--native and --native-from are mutually exclusive."
      [ "$#" -ge 2 ] || fail "$usage"
      [ -n "$2" ] || fail "--native-from needs a non-empty checkout path."
      native_source=$(CDPATH='' cd -- "$2" && pwd) || fail "Cannot open the native source checkout."
      [ -f "$native_source/scripts/build-native-vm-image.sh" ] || fail "The checkout has no native VM image recipe."
      native=1
      shift 2 ;;
    --github)
      [ "$#" -ge 2 ] || fail "$usage"
      [ -n "$2" ] || fail "--github needs a non-empty tag."
      github_tag=$2
      github_selected=1
      shift 2 ;;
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
[ "$github_selected" = 0 ] || mode_count=$((mode_count + 1))
[ "$release_selected" = 0 ] || mode_count=$((mode_count + 1))
[ "$preview_selected" = 0 ] || mode_count=$((mode_count + 1))
[ "$mode_count" -le 1 ] || fail "--github, --release and --preview are mutually exclusive."

if [ "$mode_count" -eq 0 ]; then
  script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
  if [ -d "$script_dir/../../release" ]; then
    release_dir="$script_dir/../../release"
  else
    preview_commit=$(git -C "$script_dir" rev-parse --verify HEAD 2>/dev/null) || fail "Supply --github TAG, --release DIR or --preview COMMIT."
  fi
fi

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
    [ "$version" = "$release_version" ] || fail "Use eight tarballs from the same release. Check $found."
    set -- "$@" "$found"
  done
  check_release_native_commit
elif [ -n "$preview_commit" ]; then
  case "$preview_commit" in *[!0-9a-f]*|'') fail "Use the full preview commit SHA." ;; esac
  [ "${#preview_commit}" = 40 ] || fail "Use the full preview commit SHA."
  if [ -n "$native_source" ]; then
    native_commit_check preview "$preview_commit"
  fi
  set -- "https://pkg.pr.new/$repository/@fabric/cli@$preview_commit"
elif [ -n "$github_tag" ]; then
  case "$github_tag" in
    -*|.*|/*|*[!A-Za-z0-9._/-]*|*..*|*//*|*/|*.|*/.*|*.lock) fail "Use a valid GitHub release tag." ;;
  esac
  [ "${#github_tag}" -le 128 ] || fail "Use a valid GitHub release tag."
  command -v gh >/dev/null 2>&1 || fail "Install and authenticate the GitHub CLI (gh) before using --github."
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
sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum < "$1" | awk '{print $1}'
  else
    shasum -a 256 < "$1" | awk '{print $1}'
  fi
}
if [ -n "$github_tag" ]; then
  release="$install_dir/release"
  mkdir "$release"
  chmod 700 "$release"
  gh release download "$github_tag" --repo "$repository" --dir "$release"
  manifest="$release/SHA256SUMS"
  [ -f "$manifest" ] && [ ! -L "$manifest" ] || fail "The GitHub release has no regular SHA256SUMS file."
  release_version=
  manifest_count=0
  install_seen=0
  install_expected_hash=
  seen_packages=
  while IFS= read -r line || [ -n "$line" ]; do
    manifest_count=$((manifest_count + 1))
    [ "$manifest_count" -le 9 ] || fail "SHA256SUMS must cover exactly eight tarballs and install.sh."
    case "$line" in
      *"  "*) ;;
      *) fail "Malformed SHA256SUMS line." ;;
    esac
    expected_hash=${line%%  *}
    asset=${line#*  }
    [ "${#expected_hash}" = 64 ] || fail "Malformed SHA256SUMS hash for $asset."
    case "$expected_hash" in *[!0-9a-f]*) fail "Malformed SHA256SUMS hash for $asset." ;; esac
    case "$asset" in ''|.|..|*/*) fail "SHA256SUMS must name sibling files only: $asset." ;; esac
    [ ! -L "$release/$asset" ] || fail "SHA256SUMS lists a symlink: $asset."
    [ -f "$release/$asset" ] || fail "SHA256SUMS lists a missing file: $asset."
    actual_hash=$(sha256_file "$release/$asset")
    [ "$actual_hash" = "$expected_hash" ] || fail "SHA-256 mismatch for $asset."
    if [ "$asset" = install.sh ]; then
      install_seen=1
      install_expected_hash=$expected_hash
      continue
    fi
    asset_matched=0
    for package in $packages; do
      case "$asset" in
        "fabric-$package-"*.tgz)
          asset_matched=1
          suffix=${asset#"fabric-$package-"}
          case "$suffix" in .tgz|*[!a-zA-Z0-9.+-]*) fail "Invalid release tarball name: $asset." ;; esac
          version=${suffix%.tgz}
          [ -n "$version" ] || fail "Invalid release tarball name: $asset."
          release_version=${release_version:-"$version"}
          [ "$version" = "$release_version" ] || fail "Use eight tarballs from the same release. Check $asset."
          case " $seen_packages " in
            *" $package "*) fail "SHA256SUMS lists @fabric/$package more than once." ;;
          esac
          seen_packages=$seen_packages" $package"
          ;;
      esac
    done
    [ "$asset_matched" = 1 ] || fail "SHA256SUMS covers an unexpected asset: $asset."
  done < "$manifest"
  [ "$manifest_count" = 9 ] || fail "SHA256SUMS must cover exactly eight tarballs and install.sh."
  [ "$install_seen" = 1 ] || fail "SHA256SUMS must cover install.sh."
  for package in $packages; do
    case " $seen_packages " in
      *" $package "*) ;;
      *) fail "SHA256SUMS is missing @fabric/$package." ;;
    esac
  done
  [ "$github_tag" = "fabric-$release_version" ] || fail "The GitHub tag $github_tag does not match the release version fabric-$release_version."
  [ -f "$0" ] || fail "Cannot read the running installer to verify it against SHA256SUMS install.sh."
  running_hash=$(sha256_file "$0")
  [ "$running_hash" = "$install_expected_hash" ] || fail "The running installer does not match the SHA256SUMS install.sh entry."
  check_release_native_commit
  inventory_count=0
  for path in "$release"/* "$release"/.[!.]* "$release"/..?*; do
    [ -e "$path" ] || [ -L "$path" ] || continue
    inventory_count=$((inventory_count + 1))
    [ ! -L "$path" ] || fail "Release directory contains a symlink: ${path##*/}."
    [ -f "$path" ] || fail "Release directory contains a non-file path: ${path##*/}."
  done
  [ "$inventory_count" = 10 ] || fail "Release directory must contain exactly SHA256SUMS, install.sh and eight tarballs."
  set --
  for package in $packages; do
    found="$release/fabric-$package-$release_version.tgz"
    [ -f "$found" ] && [ ! -L "$found" ] || fail "Missing tarball for @fabric/$package."
    set -- "$@" "$found"
  done
fi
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
' "$install_dir/app/node_modules" "$expected_version"
ln -s runtime/bin/node "$install_dir/node"
if [ -n "${release:-}" ] && [ "$release" != "$install_dir/release" ] && [ "${FABRIC_TRANSIENT_RELEASE:-}" != 1 ]; then
  ln -s "$release" "$install_dir/release"
fi
if [ "$native" = 1 ]; then
  if [ -n "$native_source" ]; then
    native_root=$native_source
  else
    native_root="$install_dir/app/node_modules/@fabric/cli/setup"
    [ -d "$native_root" ] && [ ! -L "$native_root" ] || fail "The installed @fabric/cli package has no native setup tree at $native_root. Install from a release that includes setup/ or pass --native-from CHECKOUT."
    [ -f "$native_root/scripts/build-native-vm-image.sh" ] || fail "The native setup tree has no VM image recipe at $native_root/scripts/build-native-vm-image.sh."
  fi
  os=$(uname -s)
  case "$os:$(uname -m)" in
    Darwin:arm64) variant=arm64 ;;
    Linux:aarch64|Linux:arm64)
      variant=arm64
      if [ "$(getconf PAGESIZE)" = 65536 ]; then variant=arm64-64k; fi ;;
    Linux:x86_64) variant=x86_64 ;;
    *) fail "Native guests need ARM64 macOS or Linux on ARM64 or x86-64." ;;
  esac
  image="$native_root/build/native-vm/$variant"
  if [ -e "$image/manifest.json" ] || [ -L "$image/manifest.json" ]; then
    [ -f "$native_root/scripts/native-image-check.mjs" ] || fail "The native setup tree is missing scripts/native-image-check.mjs."
    "$runtime" "$native_root/scripts/native-image-check.mjs" "$image" "$variant" || fail "The native VM image at $image is stale or invalid."
    ln -s "$image" "$install_dir/native-vm"
  else
    NATIVE_VM_IMAGE_DIR="$install_dir/native-vm" "$native_root/scripts/build-native-vm-image.sh" "$variant" || fail "The native VM image could not be built. Check the host prerequisites, such as Docker, or pass --native-from CHECKOUT with a prebuilt image."
  fi
  if [ "$os" = Darwin ]; then
    [ -f "$native_root/scripts/build-native.mjs" ] || fail "The native setup tree is missing scripts/build-native.mjs."
    "$runtime" "$native_root/scripts/build-native.mjs" --vz-only "$install_dir/app/node_modules/@fabric/cli/remote" || fail "The macOS virtualization helper could not be built. Install the Xcode command line tools or pass --native-from CHECKOUT."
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
if [ "$native" = 1 ]; then
  grep -q '^native-vm (native) ready' "$scratch/doctor" || fail "The native guest runtime is unavailable on this machine."
fi
"$runtime" -e 'require("node:fs").linkSync(process.argv[1], process.argv[2])' "$install_dir/fabric" "$bin"
echo "Installed $bin."
if [ "${FABRIC_TRANSIENT_RELEASE:-}" != 1 ]; then
  echo "Add $prefix/bin to PATH, then run fabric init on the first machine."
fi
