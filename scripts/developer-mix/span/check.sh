#!/bin/sh
# check.sh: build Rspack and test T3 Code at the same time.
case ${1-} in
build) cd rspack && CARGO_TARGET_DIR=/dev/shm/target exec pnpm run build:cli:dev ;;
tests) cd t3code && TMPDIR=/dev/shm exec pnpm --filter @t3tools/shared --filter @t3tools/contracts --filter @t3tools/provider-core test ;;
*)
  job() {
    start=$(date +%s)
    sh check.sh "$1" >"$1.log" 2>&1
    code=$?
    echo "$1: exit $code after $(($(date +%s) - start)) s"
    return "$code"
  }
  (export FABRIC_SPAN=remote; job build) &
  build=$!
  job tests &
  tests=$!
  wait "$build"; failed=$?
  wait "$tests" || failed=1
  exit "$failed"
esac
