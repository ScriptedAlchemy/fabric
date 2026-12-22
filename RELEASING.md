# Releasing Fabric

Fabric publishes commit canaries through [pkg.pr.new](https://pkg.pr.new).
Use the [installation instructions](docs/setup.md#install-a-pkgprnew-canary)
with a verified SHA from the workflow summary. The pinned preview ships eight
JavaScript packages and four platform packages. Each release includes
[signed checksums](#commit-previews) for all twelve tarballs.

## Temporary install URL

After `npm run build`, run `npm run test:preview` to serve eight JavaScript packages and four platform packages on an ephemeral loopback port. It checks that `npm exec` fetched every Fabric package from that origin, ran the expected CLI version and booted Linux. npm still needs registry access for third-party dependencies.

To try other commands, run `npm run test:preview -- --serve`. Copy the printed `npm exec` command into an empty directory in another terminal on the same machine. Replace the final `doctor` with `run --preset portable --no-project -- uname -sm` to try a guest. Ctrl-C in the first terminal stops the server and removes its staging directory. Each invocation generates new URLs. Keep local tarballs for offline installation.

## Commit previews

On pushes to `main` or manual dispatch on `main` with `publish_preview=true`, the [GitHub Actions workflow](.github/workflows/unkernel.yml) publishes all twelve packages to pkg.pr.new. Install the CLI with the command in the preview job summary. Its Fabric dependencies resolve to the same commit. Anyone with a URL can download the package.

The canary job checks a local installation and guest boot before publication.
It runs alongside the full test jobs, including the [fleet job](docs/operators/fleet-ci.md) that runs Linux tests in a fresh native guest. Hardware checks require a separate trusted run. CI restores the compressed Wasm pair in
`.github/kernel` only when the source input digest matches. It verifies both
uncompressed files against `SHA256SUMS`. Changed inputs use the source build.

Install the [pkg.pr.new GitHub App](https://github.com/apps/pkg-pr-new) on this repository before the first run. Run `gh workflow run unkernel.yml --ref main -f publish_preview=true` to request a preview. The preview job signs the tarball checksums with GitHub Actions OIDC and saves `SHA256SUMS` and the Sigstore bundle as the `preview-checksums` workflow artifact. It downloads all twelve published tarballs, checks them against `SHA256SUMS`, installs the CLI globally in an empty prefix and boots a portable Linux guest before reporting the link. Then it attaches both files to the prerelease `preview-COMMIT`, where `fabric update` and `fabric fleet update` read them without GitHub credentials.

To verify a full preview, set `COMMIT` to its full 40-character SHA. In an empty directory, verify the signed checksums before you check the twelve tarballs.

```sh
for file in SHA256SUMS SHA256SUMS.sigstore.json; do
  curl -fsSLO "https://github.com/ScriptedAlchemy/fabric/releases/download/preview-$COMMIT/$file"
done
cosign verify-blob --bundle SHA256SUMS.sigstore.json \
  --certificate-identity "https://github.com/ScriptedAlchemy/fabric/.github/workflows/unkernel.yml@refs/heads/main" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com SHA256SUMS
for name in application bench cli client contract guest peer provider \
  native-darwin-arm64 native-darwin-x64 native-linux-arm64 native-linux-x64; do
  curl -fsSL -o "fabric-$name-0.0.0-preview.$COMMIT.tgz" "https://pkg.pr.new/ScriptedAlchemy/fabric/@fabric/$name@$COMMIT"
done
sha256sum --check SHA256SUMS
```

On macOS use `shasum -a 256 --check SHA256SUMS`.

## What a release contains

The pack script produces the eight JavaScript packages below and [four platform packages](#what-runs-from-an-installed-package). The demo projects and root workspace stay private. The ordinary pack keeps the workspace version `0.0.0`. Prereleases and previews set their versions only in the staged manifests.

| Package | Packed | Contents | Packed / unpacked |
| --- | --- | --- | --- |
| `@fabric/contract` | yes | Compiled wire types and parsers | 30 KiB / 153 KiB |
| `@fabric/guest` | yes | Compiled guest runtime: native VM jobs, kernel info, assets, and the bundled unkernel SDK JavaScript | 932 KiB / 3.1 MiB |
| `@fabric/peer` | yes | Pinned peer sessions, file mounts and transport lifecycle | Printed by each pack |
| `@fabric/client` | yes | Compiled enrolled fleet and workspace clients, filesystem access, verified releases and remote loading | 42 KiB / 165 KiB |
| `@fabric/application` | yes | Persistent capability services, local/worker/HTTP hosts, placement and lifecycle management | Printed by each pack |
| `@fabric/provider` | yes | Compiled job admission, workspace, filesystem and membership servers | 26 KiB / 108 KiB |
| `@fabric/bench` | yes | Compiled benchmark harness | 26 KiB / 94 KiB |
| `@fabric/cli` | yes | The `fabric` bin, the Node remote with its Wasm kernels in `remote/node`, and the browser page and web remote in `remote/client` and `remote/web` | 15.4 MiB / 45.0 MiB |

The sizes are historical measurements from [the build before the retired execution APIs were removed](https://github.com/ScriptedAlchemy/fabric/tree/4ccae684386f3666dcdfd517134bae037c504693); the release script prints fresh sizes for each pack. In that build, `remote/node` held `unkernel.wasm` (12.1 MB), `unkernel-memory64.wasm` (21.0 MB) and `unkernel-smp.wasm.gz` (4.2 MB) from `build/` (built by `scripts/build-kernel.sh`), and the federation chunks (4.8 MB). Installing the six tarballs installed 12 packages, 65.6 MiB in `node_modules`: the six, four `@module-federation` runtime packages, `playwright` and `playwright-core`.

Reasons:

- **Compiled JavaScript, not source.** Node strips TypeScript types only outside `node_modules`, so an installed package cannot run the `.ts` exports the checkout uses. `scripts/pack.mjs` stages each package from the `dist/src` that Rslib and TypeScript emit during `npm run build` and rewrites its `exports` to that JavaScript. The installed CLI bin runs the Rslib command bundle. The workspace `package.json` files keep their source exports and `"private": true`, so a fresh clone still tests from source and `npm publish` from a workspace directory refuses to run. `test/packed-cli.test.mjs` checks that no tarball ships `.ts` that Node would strip and that the packed `fabric` passes `doctor` from `node_modules`.
- **`@fabric/bench` is packed separately** because the CLI imports it for `fabric bench`; the CLI needs it at install time.
- **`@fabric/guest` bundles the unkernel SDK's JavaScript.** The guest and the provider's filesystem server call the SDK (`createKernel`, `nodeFs`, snapshots), but the `unkernel` npm package also carries a stock kernel, a GL renderer and a CLI, 14.1 MiB that Fabric never loads. `scripts/pack.mjs` bundles the package into the guest tarball without those files, and the provider reaches the SDK through `@fabric/guest/filesystem`. One install of this tree on macOS arm64 went from 79.7 MiB to 65.6 MiB of `node_modules` (`du -sk`), and `unkernel` within it from 17.2 MiB to 3.0 MiB.
- **`@fabric/cli` carries the Node remote.** `fabric run` loads the guest through Module Federation from `remote/node` beside the bin. The remote is CommonJS, so `remote/package.json` marks it as such inside the ES module package. `fabric open` serves the browser page and web remote from `remote/client` and `remote/web`. The web remote's kernels are the Node remote's files byte for byte, so the pack leaves them out of `remote/web` and the loopback server answers `/web/*.wasm` from `remote/node`. Shipping the browser side added 1.2 MiB packed and 4.7 MiB unpacked to the CLI (14,547 to 15,793 KiB packed, 41,221 to 46,047 KiB unpacked, two packs of this tree); with the kernels repeated it would have added about 15 MiB packed.

## Production bundles of the packed packages

An external host that imports a packed public entry in a production build keeps that entry and drops unused modules. `sideEffects` is false on every `@fabric` package, and production Rspack keeps `usedExports`, `sideEffects`, `providedExports` and `innerGraph` even when the minimizer is off. A host that imports only `ReleaseRefused` does not receive the unkernel SDK, Effect, or the application worker. `browserMachine` includes Effect. Fleet and worker hosts are Effect programs too, so a bundle of those entries is not expected to drop Effect. Guest `boot` is compiled into the Fabric remote, which supplies the SDK aliases, rather than bundled by an outside host.

Module Federation tree-shakes a shared dependency when the installed package sets `"sideEffects": false` and the host actually imports it. `scripts/production-shared.mjs` turns that on. Effect's package lists side-effectful files, so it is not marked. The `unkernel` share in the Fabric remote is explicitly left unshaken: its entry re-exports one core chunk, the fallback still contains the kernel worker, and emitting it would put a second copy of that chunk in `remote/node` and `remote/web`. The web remote also stays unminified (`minify: false`). It is an ES module container whose kernel URLs are resolved with `import.meta.url`; the Rsbuild web target still selects the browser platform, and the `url: false` parser rule leaves those URL expressions for the container to resolve.

## What runs from an installed package

The preview job verifies a global installation, runs `fabric doctor` and boots a portable Linux guest.

`@fabric/cli` ships the Wasm kernels and Span programs. Fabric checks the Span and Bazel binaries against their SHA-256 manifests before it runs them.

- **Wasm kernels** `unkernel.wasm`, `unkernel-memory64.wasm` and `unkernel-smp.wasm.gz` in `remote/node`. They run the portable guest on any macOS or Linux host with Node.js 24.20 or newer.
- **Span guest programs** `fabric-span`, `span-stub` and `span-start` in `remote/span/linux-arm64` and `remote/span/linux-amd64`, and the ARM64 `mix-work`. They run inside Linux guests of that architecture. The submitting host can be any platform.

In a full preview, `@fabric/cli` declares four optional dependencies pinned to the same commit. npm can fetch all four to read their `os` and `cpu` fields. It installs only the matching package. Each includes its host's Bazel helper.

| Platform package | Additional contents in a full preview |
| --- | --- |
| `@fabric/native-darwin-arm64` | Signed `unkernel-vz` helper and ARM64 Linux guest image |
| `@fabric/native-darwin-x64` | No native guest. Use Wasm on Intel Macs. |
| `@fabric/native-linux-arm64` | ARM64 Linux guest images for 4 KiB and 64 KiB pages, `fabric-rdma` and `fabric-peer-link.node` |
| `@fabric/native-linux-x64` | x86-64 Linux guest image |

CI supplies the prebuilt helpers and images through `FABRIC_NATIVE_ASSETS`. The packer checks their digests and source revisions. Packages with an image include its build sources and license. A local pack without those artifacts includes only the Bazel helper in each platform package.

A full preview needs no local compilation. Check the [native guest requirements](docs/setup.md#enable-native-project-images) for Apple Virtualization or QEMU and KVM.

### Optional RoCEv2 transport

On Linux ARM64, the packaged helper and peer addon use libibverbs and librdmacm. The helper also needs `libcrypto.so.3`. `fabric doctor` reports the available addresses. RoCEv2 needs an active interface, a `FABRIC_HOME` on a disk filesystem and a locked-memory limit of at least 132 MiB for each link. The helper refuses to receive into a memory filesystem.

Without these Linux binaries Fabric uses pinned TLS. Root staging sends a TLS archive, and peer sessions carry file frames over TLS with JavaScript file locks. A provider that finds the addon but lacks `libibverbs.so.1` or `librdmacm.so.1` also falls back to TLS. Any other addon load error stops the provider.

To use an installed CLI with a built checkout at the same commit, set `UNKERNEL_BUILD_DIR` to the checkout's `dist` and `FABRIC_NATIVE_IMAGE_DIR` to its matching image directory, such as `build/native-vm/arm64`. Run `fabric doctor`, then `fabric run --no-project --preset local -- uname -sm`. A native receipt reports `native-vm` with `vz` on macOS or `kvm` on Linux.

`fabric bench browser` and `fabric bench mount` find the installed remote and write their records to the working directory. The browser mode needs Playwright Chromium. The mount mode starts two loopback providers from the same CLI. `test/packed-cli.test.mjs` runs both modes in empty directories against the checkout and the packed CLI. Use `--build-dir` for browser, or `UNKERNEL_BUILD_DIR` for either mode, to select a different build.

`fabric bench mount --across` and `fabric bench workspace --local-providers` need a checkout. The installed CLI can run `fabric bench fleet` and `fabric bench workspace --workspace` on enrolled providers. Each workspace owner needs the checkout's benchmark fixtures and dependencies.

## Make the tarballs

For a local release, use the [tarball installer](docs/setup.md#offline-installation-from-tarballs) with the entire release directory. It selects the platform package for the target machine.

```sh
npm ci --ignore-scripts
scripts/build-kernel.sh
npm exec -- playwright install chromium
npm run build
node scripts/pack.mjs release
npm run test:preview
```

Run the standalone demo checks against the local tarballs:

```sh
node scripts/installed-demos.mjs       # npm
node scripts/installed-demos.mjs pnpm  # pnpm
```

## Application packages without kernels

The application runtime needs the client, peer and contract packages, with no guest SDK, Wasm images, Docker or native helper. Build the TypeScript packages and select its dependency closure:

```sh
npm ci --ignore-scripts
npm run typecheck
npm run build:packages -- --packages application
node scripts/pack.mjs release/application --packages application
```

This produces four tarballs: contract, peer, client and application. Install them together in a consuming project:

```sh
npm install --ignore-scripts /path/to/release/application/*.tgz
```

All exports point to compiled JavaScript, including the worker bootstrap entry. The application demo builds and loads real Federation releases with `kernels: []`; these releases retain the same artifact pinning and byte verification as guest releases. [Application usage](packages/application/README.md)

`--packages` accepts comma-separated workspace names, including `@fabric/` prefixes. The package builder and packer use the same transitive workspace dependency closure. The builder includes the guest vendor bundle or CLI command bundle when its selected packages need them. The packer automatically includes transitive workspace dependencies and requires the complete remote build only when the CLI is selected. Packing the CLI also produces all four platform packages. Omitting the option packs all twelve packages.
