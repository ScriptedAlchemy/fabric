#!/usr/bin/env bash
# scripts/build-vitest-disk.sh /path/to/t3code /path/outside/git/vitest.img
# Uses the committed checkout and its Node and pnpm pins. The t3code web
# unit project runs in a read-only Linux/arm64 container with --network none
# before export. VITEST_GLOB can select files relative to apps/web (Bash glob).
# Keep the image private, as it contains the checkout and its dependencies.
# SCENARIOS=vitest VITEST_DISK=/path/to/vitest.img node lab/demos/fabric/scenarios.mjs KERNEL PIN
set -euo pipefail
if [[ $# != 2 ]]; then
  echo "Usage: $0 <t3code checkout> <output.img>" >&2
  exit 2
fi
umask 077
checkout="$(cd "$1" && pwd)"
output="$(cd "$(dirname "$2")" && pwd)/$(basename "$2")"
if [[ -e "$output" ]]; then
  echo "Output already exists: $output" >&2
  exit 2
fi
scripts="$(cd "$(dirname "$0")" && pwd)"
commit="$(git -C "$checkout" rev-parse HEAD)"
manifest="$(git -C "$checkout" show "$commit:package.json")"
node_version="$(node -p 'JSON.parse(require("node:fs").readFileSync(0)).engines.node' <<<"$manifest")"
pnpm="$(node -p 'JSON.parse(require("node:fs").readFileSync(0)).packageManager' <<<"$manifest")"
[[ "$node_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$pnpm" =~ ^pnpm@[0-9]+\.[0-9]+\.[0-9]+$ ]] || {
  echo "Expected exact Node and pnpm versions in t3code package.json" >&2
  exit 2
}

stage="$(mktemp -d "$(dirname "$output")/.vitest-disk.XXXXXXXX")"
proof="" workspace=""
cleanup() {
  if [[ -n "$proof" ]]; then docker rm -f "$proof" >/dev/null; fi
  if [[ -n "$workspace" ]]; then docker volume rm "$workspace" >/dev/null; fi
  rm -rf "$stage"
}
trap cleanup EXIT
base="node:$node_version-bookworm"

# Mirror the web unit project's include/exclude and record the exact file set
# independently of Vitest discovery. Use the same list in Docker and the guest.
git -C "$checkout" ls-tree -rz --name-only "$commit" -- apps/web/src |
  while IFS= read -r -d '' file; do
    file="${file#apps/web/}"
    case "$file" in
      *.browser.test.ts|*.browser.test.tsx) continue ;;
      *.test.ts|*.test.tsx)
        if [[ "$file" == ${VITEST_GLOB:-*} ]]; then printf '%s\n' "$file"; fi ;;
    esac
  done >"$stage/expected-files"
if (( $(wc -l <"$stage/expected-files") < 16 )); then
  echo "Expected at least 16 t3code unit test files" >&2
  exit 1
fi
cp "$scripts/vitest-guest/"{run.sh,summarize.mjs} "$stage/"
workspace="$(docker volume create)"

# pnpm fetches the locked dependencies from the registry. Install scripts are
# disabled so application and dependency lifecycle hooks cannot run online.
git -C "$checkout" archive "$commit" |
  docker run --rm -i --platform linux/arm64 -e CI=1 -v "$workspace:/work" "$base" bash -euc '
  mkdir -p /work/t3code
  cd /work/t3code
  tar -xf -
  npm install --global --no-audit --no-fund --ignore-scripts "$1"
  pnpm install --filter @t3tools/web... --filter @t3tools/monorepo \
    --frozen-lockfile --ignore-scripts --trust-lockfile --reporter=append-only --store-dir /work/store
  rm -rf /work/store
' bash "$pnpm"

echo "Validating $(wc -l <"$stage/expected-files") files from $commit with Docker networking disabled" >&2
proof="$(docker create --network none --read-only --tmpfs /tmp --platform linux/arm64 \
  -v "$workspace:/work:ro" -v "$stage:/opt/vitest:ro" -e HOME=/tmp -e LANG=C.UTF-8 -e CI=1 \
  "$base" bash -ec 'bash /opt/vitest/run.sh 16; cat /tmp/vitest-observed.json >&2')"
docker start -a "$proof"
[[ "$(docker inspect -f '{{.State.ExitCode}}' "$proof")" = 0 ]]

docker export "$proof" | docker run --rm -i --network none --platform linux/arm64 \
  -v "$workspace:/work:ro" -v "$stage:/out" "$base" bash -euo pipefail -c '
    mkdir /tree
    tar -xpf - -C /tree
    # Docker export omits mounts. Include the exact workspace and runner from the proof.
    mkdir -p /tree/work /tree/opt/vitest /tree/pin
    cp -a /work/. /tree/work
    cp /out/expected-files /out/run.sh /out/summarize.mjs /tree/opt/vitest
    kib="$(du -sk /tree | cut -f1)"
    inodes="$(find /tree | wc -l)"
    truncate -s "$((kib * 5 / 4 + 131072))K" /out/root.ext4
    /usr/sbin/mke2fs -q -t ext4 -b 4096 -m 0 -N "$((inodes * 5 / 4))" -d /tree /out/root.ext4
    /usr/sbin/e2fsck -fn /out/root.ext4
  '
chmod 600 "$stage/root.ext4"
mv "$stage/root.ext4" "$output"
printf '%s bytes in %s\n' "$(wc -c <"$output")" "$output"
