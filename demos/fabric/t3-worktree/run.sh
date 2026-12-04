#!/bin/sh
set -eu
test "$#" -ge 1 && test "$#" -le 2
case "$1" in /*) ;; *) echo "Expected an absolute worktree path" >&2; exit 2;; esac
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
dest=$1
mode=${2:-cold}
clock_ms() { date +%s%3N; }
test "$(node --version)" = v26.13.1
start=$(clock_ms)
clone_ms=0
install_ms=0
case "$mode" in
cold)
    test ! -e "$dest"
    test "$("$here/pnpm" --version)" = 12.14.0
    (
        # upload-pack reads protected configuration independently of the cloning Git process.
        config=$(mktemp)
        trap 'rm -- "$config"' EXIT
        git config --file "$config" safe.directory "$here/source.git"
        GIT_CONFIG_GLOBAL="$config" git clone --quiet --no-local --depth=1 "file://$here/source.git" "$dest"
    )
    after_clone=$(clock_ms)
    clone_ms=$((after_clone-start))
    cd "$dest"
    test "$(git rev-parse HEAD)" = 8c8e9dfb3650ed2085f17ab4f80a16c2f97d5c73
    # pnpm opens its SQLite index read/write even for a frozen offline install.
    store="$dest/.t3-bench-store"
    mkdir -p "$store/v11"
    cp "$here/store/v11/index.db" "$store/v11/index.db"
    ln -s "$here/store/v11/files" "$store/v11/files"
    CI=true XDG_CACHE_HOME="$here/cache" "$here/pnpm" --filter @t3tools/pstack install --offline --frozen-lockfile --ignore-scripts --store-dir="$store" --reporter=append-only
    install_ms=$(( $(clock_ms)-after_clone ))
    ;;
warm) cd "$dest"; test "$(git rev-parse HEAD)" = 8c8e9dfb3650ed2085f17ab4f80a16c2f97d5c73 ;;
*) echo "Expected cold or warm" >&2; exit 2 ;;
esac
tests_start=$(clock_ms)
cd "$dest/packages/pstack"
CI=true ./node_modules/.bin/vp test run --config ../../vite.config.ts src/check.test.ts src/roles.test.ts --reporter=json --outputFile="$dest/.t3-bench-report.json"
node "$here/verify.cjs" "$dest/.t3-bench-report.json"
end=$(clock_ms)
echo "T3_PHASE mode=$mode clone_ms=$clone_ms install_ms=$install_ms tests_ms=$((end-tests_start)) total_ms=$((end-start))"
