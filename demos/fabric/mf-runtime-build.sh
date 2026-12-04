#!/bin/sh
set -eu
export GOMAXPROCS=1
./esbuild packages/runtime/src/index.ts \
  --bundle --minify --platform=browser --format=iife --global-name=ModuleFederationRuntime --target=es2020 \
  --alias:@module-federation/runtime-core=./packages/runtime-core/src/index.ts \
  --alias:@module-federation/sdk=./packages/sdk/src/index.ts \
  --alias:@module-federation/error-codes/browser=./packages/error-codes/src/browser.ts \
  --alias:@module-federation/error-codes=./packages/error-codes/src/index.ts \
  '--define:__VERSION__="2.9.4"' '--define:FEDERATION_DEBUG=""' \
  '--define:process.env.NODE_ENV="production"' --log-level=error \
  --metafile=runtime-meta.json --outfile=runtime.js
sha256sum runtime.js
