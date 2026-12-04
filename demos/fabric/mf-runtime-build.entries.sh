set -eu
export GOMAXPROCS=1 LC_ALL=C
entries='packages/runtime/src/index.ts packages/runtime-core/src/index.ts packages/sdk/src/index.ts packages/error-codes/src/browser.ts'
cat > expected.sha256 <<'HASHES'
c560e90f83625680acaf3bc5198a2c6713b24f33a1af84008ed8a2b844ea329f  runtime/src/index.js
30753d5f23b47ed433cb85c0cc7be0aabf480091a1d0dfbec28b429a14b31918  runtime-core/src/index.js
9c64d2835bd22d0a99548278db8704828c07fa1d75c12fdc4df2efae847f531e  sdk/src/index.js
32e8b454fc0883137091fdd41a1f7b830f1d96666597c633ac4db27b55184e92  error-codes/src/browser.js
HASHES
bundle() {
  ./esbuild "$@" --bundle --minify --platform=browser --format=iife --global-name=ModuleFederationRuntime --target=es2020 \
    --alias:@module-federation/runtime-core=./packages/runtime-core/src/index.ts \
    --alias:@module-federation/sdk=./packages/sdk/src/index.ts \
    --alias:@module-federation/error-codes/browser=./packages/error-codes/src/browser.ts \
    --alias:@module-federation/error-codes=./packages/error-codes/src/index.ts \
    '--define:__VERSION__="2.9.4"' '--define:FEDERATION_DEBUG=""' \
    '--define:process.env.NODE_ENV="production"' --log-level=error --splitting=false \
    --outbase=packages '--entry-names=[dir]/[name]' --outdir="$mode"
}
build() {
  case "$mode" in
    separate) for entry in $entries; do bundle "$entry"; done ;;
    batch) bundle $entries ;;
    *) exit 2 ;;
  esac
  (cd "$mode" && sha256sum -c ../expected.sha256 >/dev/null)
}
for mode in $MF_BUILD_ORDER; do build; done
for mode in $MF_BUILD_ORDER; do
  read -r start unused < /proc/uptime
  for n in 1 2 3 4 5; do build; done
  read -r end unused < /proc/uptime
  printf '%s %s %s\n' "$mode" "$start" "$end"
done
while read -r hash path; do cmp "batch/$path" "separate/$path"; done < expected.sha256
base64 batch/runtime/src/index.js
