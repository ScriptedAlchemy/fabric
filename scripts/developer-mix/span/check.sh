#!/bin/sh
# check.sh: build Rspack and test T3 Code at the same time.
# Each job keeps its output in its own shared directory on disk, mounted at /scratch/build and /scratch/tests. The tests use
# SQLite, which needs every connection in one guest, so everything the tests job starts stays in the guest that job runs in.
case ${1-} in
build) cd rspack && CARGO_TARGET_DIR=/scratch/build/target exec pnpm run build:cli:dev ;;
tests) cd t3code && TMPDIR=/scratch/tests FABRIC_SPAN=local exec pnpm --filter @t3tools/shared --filter @t3tools/contracts --filter @t3tools/provider-core test ;;
*)
  job() {
    start=$(date +%s)
    FABRIC_SPAN_COST=cpu:10m sh check.sh "$1" >"$1.log" 2>&1
    code=$?
    echo "$1: exit $code after $(($(date +%s) - start)) s"
    return "$code"
  }
  job tests &
  tests=$!
  job build &
  build=$!
  wait "$build"; failed=$?
  wait "$tests" || failed=1
  exit "$failed"
esac
