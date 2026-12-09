#!/usr/bin/env bash
set -euo pipefail

# Run in a scratch checkout with a built federation remote.
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
node=$(command -v node)
mode=${1:-}
case "$mode" in
  address) export FABRIC_PEER_SANITIZER=address,undefined ;;
  thread) export FABRIC_PEER_SANITIZER=thread ;;
  *) printf 'Usage: %s address|thread\n' "$0" >&2; exit 2 ;;
esac

"$node" scripts/build-native.mjs
tests=(--test test/peer-link.test.mjs test/peer-session.test.mjs packages/peer/test/*.test.ts test/share-mount.test.mjs)
if [[ $mode == address ]]; then
  LD_PRELOAD=$(gcc -print-file-name=libasan.so) \
    ASAN_OPTIONS="${ASAN_OPTIONS:-detect_leaks=0:abort_on_error=1}" \
    UBSAN_OPTIONS="${UBSAN_OPTIONS:-halt_on_error=1:print_stacktrace=1}" \
    "$node" "${tests[@]}"
else
  # QEMU uses stack switching. Keep the GCC runtime out of that child process.
  shims=$(mktemp -d)
  trap 'rm -rf -- "$shims"' EXIT
  if qemu=$(command -v qemu-system-aarch64); then
    export FABRIC_PEER_TEST_QEMU=$qemu
    cat > "$shims/qemu-system-aarch64" <<'SHIM'
#!/bin/sh
unset LD_PRELOAD
exec "$FABRIC_PEER_TEST_QEMU" "$@"
SHIM
    chmod +x "$shims/qemu-system-aarch64"
  fi
  PATH="$shims:$PATH" setarch "$(uname -m)" -R env \
    LD_PRELOAD="$(gcc -print-file-name=libtsan.so)" \
    TSAN_OPTIONS="${TSAN_OPTIONS:-halt_on_error=1:ignore_noninstrumented_modules=1}" \
    "$node" "${tests[@]}"
fi
