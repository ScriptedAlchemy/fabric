# Unkernel runner lab

This lab tests whether [Unkernel](https://github.com/pithings/unkernel/tree/v0.3.0-261130-3ef745b) can run Linux commands from Node.js on a developer machine and on x86-64 and ARM64 GitHub-hosted Ubuntu runners.

Unkernel compiles the Linux kernel to WebAssembly. An emulator linked into that kernel runs ARM64 Linux programs. The guest kernel handles system calls, scheduling, and filesystems. GitHub Actions launches Node as a regular job step, and Node boots the guest. Running the GitHub Actions runner application inside the guest is a separate experiment.

## Run locally

With Node.js 24 or later:

```sh
npm ci --ignore-scripts
npm test
```

The tests boot both the bundled base system and a pinned Alpine image, inline and in a Node worker thread. They verify the guest OS and architecture, a guest filesystem write, stdout, stderr, and a nonzero exit status. The first Alpine run downloads a release image on the host and verifies its checksum. The guests run with networking disabled and no host directory mounts.

The [GitHub Actions workflow](.github/workflows/unkernel.yml) runs the same tests on `ubuntu-24.04` (x86-64) and `ubuntu-24.04-arm` (ARM64) with Node.js 24, on pushes to `main` and on manual dispatch. Both hosts boot the same pinned Alpine ARM64 guest image through Unkernel's ARM64 emulator.

## Move a persistent guest disk

The manual [disk handoff workflow](.github/workflows/disk-handoff.yml) writes a file in Alpine on an x86-64 host, shuts the guest down, and transfers its ext4 data disk to an ARM64 host. A fresh Alpine guest reads the file there. The workflow deletes the temporary transfer artifact after the check.

## Federated remotes

```sh
npm run build:federation
npm run serve:federation
```

Open `http://127.0.0.1:4173`. Enter `http://127.0.0.1:4173/web/mf-manifest.json` to boot the HTTP remote, or select the built `dist/web` directory. In directory mode a service worker serves the selected files to the page for that boot. Node callers use `bootNodeMachine()` from `federation/node.mjs` with an HTTP manifest URL or a `file:` URL to `dist/node/mf-manifest.json`.

Rsbuild emits CommonJS for the Node remote and a script entry with URL-loaded module chunks for the browser remote. Both use an explicit `script` registration and load the Wasm binary alongside the manifest. The builds contain no Node native add-ons.

The Node-only [memory plugin](federation/shared-memory.mjs) makes named shares such as `memory/testingtesting` available through `loadShare()`. The result contains a shared buffer, byte offset and byte length. In the smoke test, two Node workers load the federated memory module over separate transports and update the same backing memory with atomics. Sharing between workers on one host uses the same RAM. Unkernel guests still have separate address spaces.

Run the four boot paths and the shared-memory check with `npm exec -- playwright install chromium` followed by `npm run test:federation`.
