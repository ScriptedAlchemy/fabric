#!/usr/bin/env bash
# Run one fleet CI step for a commit on a Linux ARM64 provider host.
#
#   fleet-ci.sh gate SHA   npm run gate, which fails on a skip whose capability this host has
#   fleet-ci.sh span SHA   scripts/span-two-host.mjs with this host as origin and FABRIC_CI_PEER as the second machine
set -euo pipefail
mode=${1:?usage: fleet-ci.sh gate|span SHA}
sha=${2:?usage: fleet-ci.sh gate|span SHA}
workspace=$PWD
checkout=$workspace/checkout
# shellcheck source=/dev/null
[ -f "$workspace/fleet-ci.env" ] && . "$workspace/fleet-ci.env"
test "$(git -C "$checkout" rev-parse HEAD)" = "$sha"

if [ -n "${FABRIC_CI_GUARD:-}" ] && [ -z "${FABRIC_CI_GUARDED:-}" ]; then
  exec "$FABRIC_CI_GUARD" run -- env FABRIC_CI_GUARDED=1 bash "$0" "$@"
fi
export PATH=${FABRIC_CI_PATH:+$FABRIC_CI_PATH:}$PATH GOTOOLCHAIN=local KERNEL_VOLUME=fabric-fleet-ci-kernel

run=$(mktemp -d "$workspace/run-XXXXXX")
trap 'rm -rf -- "$run"' EXIT
export FABRIC_HOME=$run/home
umask 022

echo "fleet-ci: $mode $sha on $(uname -m), $(getconf PAGESIZE)-byte pages, load $(cut -d' ' -f1-3 /proc/loadavg)"

restore_wasm_kernels() {
  local inputs cache file
  inputs=$(git ls-tree -r HEAD -- third_party/unkernel scripts/build-kernel.sh scripts/build-kernel-common.sh \
    scripts/extract-userland.mjs scripts/replace-kwbox.mjs package-lock.json | sha256sum | cut -d' ' -f1)
  mkdir -p build
  if [ "$inputs" = "$(cat .github/kernel/inputs)" ]; then
    for file in unkernel.wasm unkernel-memory64.wasm; do gzip -dc ".github/kernel/$file.gz" >"build/$file"; done
    sha256sum -c .github/kernel/SHA256SUMS
  else
    cache=$workspace/kernel/$inputs
    if [ ! -f "$cache/unkernel-memory64.wasm" ]; then
      echo "fleet-ci: building the Wasm kernels for inputs $inputs"
      JOBS=$(nproc) scripts/build-kernel.sh
      rm -rf "$cache.tmp"
      mkdir -p "$cache.tmp"
      cp build/unkernel.wasm build/unkernel-memory64.wasm "$cache.tmp/"
      mv -T "$cache.tmp" "$cache"
    fi
    cp "$cache/unkernel.wasm" "$cache/unkernel-memory64.wasm" build/
  fi
}

prepare() {
  cd "$checkout"
  git clean -ffdxq
  npm ci --no-audit --no-fund
  restore_wasm_kernels
  npm exec -- playwright install chromium
}

case $mode in
gate)
  prepare
  npm run gate
  echo "$sha" >"$checkout/.fleet-ci-built"
  ;;
span)
  peer=${FABRIC_CI_PEER:?this host has no FABRIC_CI_PEER in fleet-ci.env}
  if [ "$(cat "$checkout/.fleet-ci-built" 2>/dev/null)" != "$sha" ]; then
    prepare
    npm run build
    node scripts/build-native-vm-images.mjs
    echo "$sha" >"$checkout/.fleet-ci-built"
  fi
  cd "$checkout"
  if [ -n "${FABRIC_CI_PEER_GUARD:-}" ]; then
    coproc peer_lock { ssh -o BatchMode=yes -o ConnectTimeout=10 "$peer" "$FABRIC_CI_PEER_GUARD run -- sh -c 'echo held; exec cat >/dev/null'"; }
    read -r held <&"${peer_lock[0]}"
    test "$held" = held
  fi
  rsync -a --delete -e "ssh -o BatchMode=yes" "$checkout/" "$peer:${FABRIC_CI_PEER_DIR:?}/"
  status=0
  node scripts/span-two-host.mjs --build "$checkout" --peer-build "$FABRIC_CI_PEER_DIR" --peer "$peer" \
    --peer-node "${FABRIC_CI_PEER_NODE:-node}" --listen "${FABRIC_CI_LISTEN:?}" --peer-listen "${FABRIC_CI_PEER_LISTEN:?}" \
    --out "$run/span" || status=$?
  if [ -f "$run/span/runs.json" ]; then
    # shellcheck disable=SC2016
    node -e 'for (const r of JSON.parse(require("fs").readFileSync(process.argv[1])))
      console.log(`${r.file} ${r.arm} exit=${r.code} members=${(r.receipt.members ?? [r.receipt]).length}`)' "$run/span/runs.json"
  fi
  [ -f "$run/span/cleanup.json" ] && echo "cleanup $(cat "$run/span/cleanup.json")"
  exit "$status"
  ;;
*)
  echo "usage: fleet-ci.sh gate|span SHA" >&2
  exit 64
  ;;
esac
