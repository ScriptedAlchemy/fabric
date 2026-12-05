# Sentry frontend build

This trial builds the full Sentry UI from [getsentry/sentry at df0aa54](https://github.com/getsentry/sentry/tree/df0aa54e8f836f1c7829d656160e98c0d9154a8d) with its checked-in Rsbuild configuration and locked dependencies. It compares main-thread and worker-thread execution of the Markdown/MDX, gettext catalog, and Peggy grammar loaders. Both arms retain Rspack's built-in SWC transforms and production optimization. The MDX shim loads Sentry's function-valued Remark and Rehype plugins in the thread that uses them, so Rspack only needs to clone an options object containing the loader kind.

[Per-run timings, output hashes, and worker measurements](../../cluster/results/sentry-loader-parallelism.json)

## Linux control

Prepare a disposable Sentry checkout at `/bench/sentry` in an ARM64 Linux environment. The trial used the official `node` image at `sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f`. Copy `fabric-rsbuild.config.mjs`, `fabric-loader.mjs`, and `measure.mjs` into that checkout as `.fabric-rsbuild.config.mjs`, `.fabric-loader.mjs`, and `.fabric-measure.mjs` respectively. Run the following from the checkout.

```sh
npm install -g pnpm@12.10.1 --ignore-scripts
pnpm install --frozen-lockfile --ignore-scripts
node .fabric-measure.mjs serial parallel parallel serial
```

Use a disposable checkout. Each run clears its emitted `src/sentry/static/sentry/dist` folder and starts a fresh build process. Leave `WEBPACK_CACHE_PATH` and publishing credentials unset. For an untimed worker inventory run `node .fabric-measure.mjs profile-parallel`. The trace counts loader inputs and identifies the worker threads that processed them. Input size measures the transform payload, while wall time includes all compiler phases. Each receipt checks all emitted asset paths and bytes. The compilation receipt excludes Sentry's timestamp metadata.

The separate [clone probe](clone-probe.mjs) sends Sentry’s 44 input catalogs to one warmed Node worker and verifies byte-count acknowledgements. It compares local structured clone to transferring an ArrayBuffer. It excludes parsing, result payloads, Rspack bookkeeping, and network transport.

## Native Fabric guest

Use the same prepared Linux root filesystem and install [init.sh](init.sh) as executable `/init`. Pack it into an ext4 image with `mke2fs -d ROOT_DIRECTORY -t ext4 -m 0`, with enough inodes for the installed dependencies. Ensure the root has `/dev`, `/proc`, `/sys`, `/tmp`, and an initial console device or devtmpfs. The disk is read-only at runtime. The init script mounts a writable overlay for the build and powers off when it finishes. Use an ARM64 kernel with virtio block and console, ext4, overlayfs and SysRq poweroff support.

Build Fabric's Node federation remote and native helpers, then pass its manifest, the Linux ARM64 Image and the root disk.

```sh
node demos/fabric/sentry-build/boot.mjs dist/node/mf-manifest.json /absolute/path/Image /absolute/path/sentry.ext4
```

The native guest exposes 20 vCPUs. The launcher reports successful builds from its serial console and requires a successful guest exit.
