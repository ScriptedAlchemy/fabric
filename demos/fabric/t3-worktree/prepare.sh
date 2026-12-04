#!/bin/sh
set -eu
if [ "$#" != 2 ]; then
    echo "Usage: prepare.sh T3_CHECKOUT EMPTY_OUTPUT_PATH (Linux ARM64, Node 26.13.1)" >&2
    exit 2
fi
test "$(uname -sm)" = "Linux aarch64"
test "$(node --version)" = v26.13.1
source_repo=$(CDPATH='' cd -- "$1" && pwd)
parent=$(CDPATH='' cd -- "$(dirname -- "$2")" && pwd)
dest="$parent/$(basename -- "$2")"
test ! -e "$dest"
scripts=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
pin=8c8e9dfb3650ed2085f17ab4f80a16c2f97d5c73
git -C "$source_repo" cat-file -e "$pin^{commit}"
stage=$(mktemp -d "$parent/.t3-prepare.XXXXXX")
trap 'rm -r -- "$stage"' EXIT
out="$stage/t3"
mkdir "$out"
git init --quiet --bare --initial-branch=fixture "$out/source.git"
git -C "$out/source.git" -c maintenance.auto=false fetch --quiet --no-tags --depth=1 "file://$source_repo" "$pin:refs/heads/fixture"
rm -- "$out/source.git/FETCH_HEAD"
curl --fail --silent --show-error --location --proto '=https' \
    'https://registry.npmjs.org/@pnpm/exe.linux-arm64/-/exe.linux-arm64-12.14.0.tgz' >"$stage/pnpm.tgz"
echo "ee3a064a1678e0d9375a9354fbad09a0e3e3097960c61240ab5d52d94895b700940e04deaf5c933cf7f1196f29c5a0fad38e9a72d60b2180db64d96e6c75acd0  $stage/pnpm.tgz" | sha512sum --check --strict
tar -xOzf "$stage/pnpm.tgz" package/pnpm >"$out/pnpm"
echo "a41a079692ebef7415797237ae3bd20dc792447eaf1aaf758d3b6916c276783a  $out/pnpm" | sha256sum --check --strict
chmod 755 "$out/pnpm"
git clone --quiet --no-local --depth=1 "file://$out/source.git" "$stage/source"
(cd "$stage/source" && CI=true XDG_CACHE_HOME="$stage/cache" "$out/pnpm" --filter @t3tools/pstack install --frozen-lockfile --ignore-scripts --store-dir="$out/store")
mkdir -p "$out/cache/pnpm"
cp "$stage/cache/pnpm/lockfile-verified.jsonl" "$out/cache/pnpm/"
if [ -d "$out/store/v11/projects" ]; then rm -r -- "$out/store/v11/projects"; fi
cp "$scripts/run.sh" "$scripts/verify.cjs" "$out/"
mv -- "$out" "$dest"
