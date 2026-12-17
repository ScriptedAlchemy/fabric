# Releasing Fabric

`node scripts/release-pack.mjs` builds the checkout, packs the tarballs into `release/`, and checks that they install and run. It does not publish.

## Manual private GitHub prereleases

### Install a prerelease

Choose an experimental tag from the [private release list](https://github.com/ScriptedAlchemy/unkernel-runner-lab/releases) and set `TAG` to that value. In a new directory, with Node 24.20 or newer, npm and `gh` authenticated for this repository, run

```sh
gh release download "$TAG" -R ScriptedAlchemy/unkernel-runner-lab -D packages &&
  (cd packages && shasum -a 256 -c SHA256SUMS) &&
  npm install --ignore-scripts ./packages/fabric-cli-*.tgz &&
  ./node_modules/.bin/fabric doctor
```

On systems with GNU coreutils you can use `sha256sum -c SHA256SUMS`. Only `gh` needs GitHub access. npm reads the other seven Fabric tarballs beside the CLI through relative `file:` dependencies and fetches third-party dependencies from the registry. Keep all eight tarballs in `packages/` for future installs and `npm ci`. Use a fresh directory for each release.

For a per-user command with automatic Node setup, download and verify the assets as above, then run `sh packages/install.sh --release packages` in place of the npm install. The [setup guide](docs/setup.md) explains how the installer reuses these files when adding another machine.

### Check or publish a build

Use a checkout with the build prerequisites and a current kernel. The build prefers a local ARM64 Linux compiler or Zig for the static Span shims. It uses Docker if neither is available. To check the build locally, run

```sh
npm run release:github
```

This builds eight private npm packages with one experimental version, stages `install.sh` and `SHA256SUMS`, and installs the CLI tarball in a temporary project with a fresh npm cache. It checks all eight versions and sibling references, verifies the installed kernel files byte-for-byte against the selected federation build artifacts, runs `doctor`, boots Linux and reads the job output through the SDK. The local check removes the temporary files and needs no GitHub access.

### Release candidates

Run `npm run release:github -- --rc` for a local check from a clean checkout. To publish the current commit on `main`, dispatch the [Unkernel smoke test](.github/workflows/unkernel.yml) with the release option enabled.

```sh
gh workflow run unkernel.yml --ref main -f release_rc=true
```

The release job runs after the checks and both smoke jobs. It signs the checksum manifest with GitHub Actions OIDC before upload. The workflow stores the Sigstore bundle in the `rc-checksum-signature` artifact. The GitHub release retains its ten-file layout. A release dispatch skips the separate commit preview.

The version and tag are `0.0.0-rc.<UTC timestamp>.g<12-character SHA>` and `fabric-0.0.0-rc.<UTC timestamp>.g<12-character SHA>`. The checkout must be clean before the build and remains exact after the build; `--notes` cannot override that rule. RC publication still requires the private repository and the exact full SHA on GitHub. The release script ignores inherited `GIT_*` variables when it reads the checkout's commit and status, so an external Git environment cannot spoof the clean-checkout check or the commit named in the tag; it rechecks that exact commit and cleanliness after the build and before upload.

RC verification adds three installed-package proofs to the experimental checks. A missing `--on` provider in an empty `FABRIC_HOME` must exit nonzero and record a refused job with no invented guest exit code. A portable project run must read a file through guest I/O, and the SDK must read that same successful job and retained output from the isolated history. The installed `fabric dashboard` must bind loopback with its private token and return the SDK job and its marker output through its jobs and logs endpoints. The checks run before publication and again from the downloaded release assets.

Publishing repeats the local check, confirms the repository is still private, and uploads the assets as a prerelease without changing the latest stable release. It then downloads the release, compares every asset's SHA-256 and repeats the installation and guest checks with another fresh cache. RC downloads repeat the RC evidence as well. If the post-publish download, checksum, installation or guest verification fails, the script deletes the GitHub prerelease and its tag that this run created so unverified assets are not left published. Neither command publishes to npm or pkg.pr.new.

## Temporary install URL

After `npm run build`, run `npm run test:preview` to serve the eight packages on an ephemeral loopback port. It checks that `npm exec` fetched every Fabric package from that origin, ran the expected CLI version and booted Linux. npm still needs registry access for third-party dependencies.

To try other commands, run `npm run test:preview -- --serve`. Copy the printed `npm exec` command into an empty directory in another terminal on the same machine. Replace the final `doctor` with `run --preset portable --no-project -- uname -sm` to try a guest. Ctrl-C in the first terminal stops the server and removes its staging directory. Each invocation generates new URLs. Use the private release tarballs for a lasting installation.

## Commit previews

Only when manually dispatched on `main` with `publish_preview=true` and `release_rc=false`, the [GitHub Actions workflow](.github/workflows/unkernel.yml) publishes all eight compiled packages to pkg.pr.new. Install the CLI with the command in the preview job summary. Its Fabric dependencies resolve to the same commit. Anyone with a URL can download the package.

Install the [pkg.pr.new GitHub App](https://github.com/apps/pkg-pr-new) on this repository before the first run. Run `gh workflow run unkernel.yml --ref main -f publish_preview=true` to request a preview. The preview job signs the tarball checksums with GitHub Actions OIDC and saves them and the Sigstore bundle as the `preview-checksums` workflow artifact. It installs the published CLI in an empty directory and boots a portable Linux guest before reporting the link.

## What a release contains

The pack script produces a tarball for each of the eight Fabric packages below. The demo projects and root workspace stay private. The ordinary pack keeps the workspace version `0.0.0`. Prereleases and previews set their versions only in the staged manifests.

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

The sizes are historical measurements from [the build before the retired execution APIs were removed](https://github.com/ScriptedAlchemy/unkernel-runner-lab/tree/4ccae684386f3666dcdfd517134bae037c504693); the release script prints fresh sizes for each pack. In that build, `remote/node` held `unkernel.wasm` (12.1 MB), `unkernel-memory64.wasm` (21.0 MB) and `unkernel-smp.wasm.gz` (4.2 MB) from `build/` (built by `scripts/build-kernel.sh`), and the federation chunks (4.8 MB). Installing the six tarballs installed 12 packages, 65.6 MiB in `node_modules`: the six, four `@module-federation` runtime packages, `playwright` and `playwright-core`.

Reasons:

- **Compiled JavaScript, not source.** Node strips TypeScript types only outside `node_modules`, so an installed package cannot run the `.ts` exports the checkout uses. `scripts/pack.mjs` stages each package from the `dist/src` that Rslib and TypeScript emit during `npm run build` and rewrites its `exports` to that JavaScript. The installed CLI bin runs the Rslib command bundle. The workspace `package.json` files keep their source exports and `"private": true`, so a fresh clone still tests from source and `npm publish` from a workspace directory refuses to run. `test/packed-cli.test.mjs` checks that no tarball ships `.ts` that Node would strip and that the packed `fabric` passes `doctor` from `node_modules`.
- **`@fabric/bench` is packed separately** because the CLI imports it for `fabric bench`; the CLI needs it at install time.
- **`@fabric/guest` bundles the unkernel SDK's JavaScript.** The guest and the provider's filesystem server call the SDK (`createKernel`, `nodeFs`, snapshots), but the `unkernel` npm package also carries a stock kernel, a GL renderer and a CLI, 14.1 MiB that Fabric never loads. `scripts/pack.mjs` bundles the package into the guest tarball without those files, and the provider reaches the SDK through `@fabric/guest/filesystem`. One install of this tree on macOS arm64 went from 79.7 MiB to 65.6 MiB of `node_modules` (`du -sk`), and `unkernel` within it from 17.2 MiB to 3.0 MiB.
- **`@fabric/cli` carries the Node remote.** `fabric run` loads the guest through Module Federation from `remote/node` beside the bin. The remote is CommonJS, so `remote/package.json` marks it as such inside the ES module package. `fabric open` serves the browser page and web remote from `remote/client` and `remote/web`. The web remote's kernels are the Node remote's files byte for byte, so the pack leaves them out of `remote/web` and the loopback server answers `/web/*.wasm` from `remote/node`. Shipping the browser side added 1.2 MiB packed and 4.7 MiB unpacked to the CLI (14,547 to 15,793 KiB packed, 41,221 to 46,047 KiB unpacked, two packs of this tree); with the kernels repeated it would have added about 15 MiB packed.

## Production bundles of the packed packages

An external host that imports a packed public entry in a production build keeps that entry and drops unused modules. `sideEffects` is false on every `@fabric` package, and production Rspack keeps `usedExports`, `sideEffects`, `providedExports` and `innerGraph` even when the minimizer is off. A host that imports only `ReleaseRefused` does not receive the unkernel SDK, Effect, or the application worker. `browserMachine` includes Effect. Fleet and worker hosts are Effect programs too, so a bundle of those entries is not expected to drop Effect. Guest `boot` is compiled into the Fabric remote, which supplies the SDK aliases, rather than bundled by an outside host.

Module Federation tree-shakes a shared dependency when the installed package sets `"sideEffects": false` and the host actually imports it. `scripts/production-shared.mjs` turns that on. Effect's package lists side-effectful files, so it is not marked. The `unkernel` share in the Fabric remote is explicitly left unshaken: its entry re-exports one core chunk, the fallback still contains the kernel worker, and emitting it would put a second copy of that chunk in `remote/node` and `remote/web`. The web remote also stays unminified (`minify: false`). It is an ES module container whose kernel URLs are resolved with `import.meta.url`; the Rsbuild web target still selects the browser platform, and the `url: false` parser rule leaves those URL expressions for the container to resolve.

## What runs from an installed package

Proven on every release pack: `fabric doctor`, `fabric run --preset portable -- COMMAND` (Wasm, emulated), `fabric bench portable --rounds 1` (the record goes to the working directory), and `fabric open --no-browser` serving the page, the web remote and its kernel, on the host and, when Docker is running, in a clean `node:24-bookworm` container. The pack checks fetch the page over HTTP. `fabric bench local` takes the same paths as `portable` and adds the native arm when the native VM is set up as below.

Not shipped as prebuilt binaries or images, and how to get them today:

- **Native setup sources.** `@fabric/cli` ships the source inputs under `setup/` for the per-host native VM image, the macOS ARM64 virtualization helper and its scripts. Installing with `--native` builds them from that packaged tree without a source checkout; `--native-from CHECKOUT` uses a trusted checkout override whose commit must match the release commit. The [setup guide](docs/setup.md#enable-native-project-images) covers both options and leaves the portable Wasm default unchanged.
- **The native VM helper (`unkernel-vz`, macOS ARM64).** It is built per host and signed ad hoc with the virtualization entitlement, so no tarball contains a prebuilt helper. `--native` builds it from the installed package's `setup/` tree; in a checkout `npm run build` builds it too.
- **The RoCEv2 helper (Linux ARM64).** `npm run build` includes it when `pkg-config` finds the libibverbs and librdmacm development files. OpenSSL needs only its runtime library, `libcrypto.so.3`: without the development package the helper declares what it uses. `fabric doctor` says whether the transfer is ready and on which addresses. The provider needs access to an active RoCEv2 interface, a `FABRIC_HOME` on a disk filesystem and a locked-memory limit of at least 132 MiB for each link. The helper refuses to receive into a memory filesystem. The fleet uses its pinned TLS archive path wherever the helper is unavailable.
- **The reference Linux image for the native VM.** `--native` builds it per host from the installed package's `setup/` tree; in a checkout, `scripts/build-native-vm-image.sh arm64` builds it with Docker, taking a few minutes. On Linux the hypervisor is the system QEMU with KVM.

To use a native VM or helpers from an installed CLI without `--native`, set `UNKERNEL_BUILD_DIR` to the checkout's `dist` (for native helpers) and `FABRIC_NATIVE_IMAGE_DIR` to its `build/native-vm/arm64`. `fabric doctor` prints exactly this when the native VM is unavailable. The macOS path was run once from an installed CLI (`fabric run --no-project --preset local -- uname -sm` reported `native-vm` via `vz`); the Linux path was not run from an installed package.

`fabric bench browser` and `fabric bench mount` find the installed remote and write their records to the working directory. The browser mode needs Playwright Chromium. The mount mode starts two loopback providers from the same CLI. `test/packed-cli.test.mjs` runs both modes in empty directories against the checkout and the packed CLI. Use `--build-dir` for browser, or `UNKERNEL_BUILD_DIR` for either mode, to select a different build.

`fabric bench mount --across` and `fabric bench workspace --local-providers` need a checkout. The installed CLI can run `fabric bench fleet` and `fabric bench workspace --workspace` on enrolled providers. Each workspace owner needs the checkout's benchmark fixtures and dependencies.

## Make the tarballs

```sh
npm ci --ignore-scripts
scripts/build-kernel.sh
npm exec -- playwright install chromium
node scripts/release-pack.mjs
```

The script lists each tarball's files and sizes, then in a fresh empty directory on this host and in `node:24-bookworm` (skipped with a message when Docker is not running) runs `npm install` of the tarballs, `npx fabric doctor` and `npx fabric run --preset portable -- uname -sm`, and checks for a ready Wasm kernel, a `Linux <machine>` line and a receipt. `npm install` fetches the third-party dependencies from the registry.

The release pack also installs [hello](demos/hello/README.md),
[application](demos/application/README.md), and
[the Module Federation consumer](demos/consumer/README.md) in three fresh
projects. They run the installed CLI, the kernel-free application service
graph, and the Node and Chromium bundles against the installed CLI's remotes.
To repeat just the demo checks after a build:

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
npm install /path/to/release/application/*.tgz
```

All exports point to compiled JavaScript, including the worker bootstrap entry. The application demo builds and loads real Federation releases with `kernels: []`; these releases retain the same artifact pinning and byte verification as guest releases. [Application usage](packages/application/README.md)

`--packages` accepts comma-separated workspace names, including `@fabric/` prefixes. The package builder and packer use the same transitive workspace dependency closure. The builder includes the guest vendor bundle or CLI command bundle when its selected packages need them. The packer automatically includes transitive workspace dependencies and requires the complete remote build only when the CLI is selected. Omitting the option packs all eight packages.

## Publish

Registry publication is deferred. The checkout has no GitHub release Action for npm. Before a registry release, choose a version and distribution tag for the planned `@module-federation/fabric` release and configure trusted publishing through GitHub Actions with OIDC. Do not publish from a checkout or with a local token.

Licensing: the owner accepted the current licensing on 2026-12-06. The `@fabric/cli` tarball ships the unkernel kernels, which are GPL-2.0 (Linux, BusyBox) under unkernel's own notices: `remote/node/LICENSE`, `remote/node/LICENSE-MIT` and `remote/node/THIRD-PARTY.md`, copied from `third_party/unkernel`, sit beside the kernels and say where their source is.
