# Omarchy installer shell

Import `omarchy_installer/startup` to run Bash from the official Omarchy 4.5.0 ARM installer in a browser tab or Node process. The remote boots the repo’s Unkernel kernel, mounts the ISO and its nested SquashFS read-only, checks the installer identity and version, and runs each command inside that filesystem. Bash and the installer tools come from Omarchy. The graphical desktop is in a separate compressed filesystem on the ISO. [Official downloads](https://omarchy.org/#install) · [Installer build profile](https://github.com/omacom/omarchy-iso/blob/quattro/configs/profiledef.sh)

From the repo root, build the named remote using the existing `build/unkernel.wasm`:

```sh
UNKERNEL_REMOTE_NAME=omarchy_installer \
UNKERNEL_STARTUP_FILE="$PWD/demos/omarchy/startup.mjs" \
UNKERNEL_BUILD_DIR=build/omarchy npm run build:federation
```

Run a command in Node. By default it reads ranges of the official 6.07 GB ISO over HTTPS. Set `OMARCHY_ISO` to an existing verified local image or a range-capable HTTP URL to use your own copy.

```sh
node demos/omarchy/shell.mjs build/omarchy/node/mf-manifest.json \
  -c '. /etc/os-release; echo "$ID $BUILD_ID $BASH_VERSION $(uname -m)"'
```

Open the URL printed by this command for a Chromium shell. The development server serves the remote’s web artifacts and forwards same-origin ISO range requests to the official host. Commands share a guest and each runs in a fresh Bash process.

```sh
npm exec -- rsbuild dev -c demos/omarchy/browser.config.mjs
```

In a Module Federation consumer, register `omarchy_installer` with its web manifest (`type: "module"`) or Node manifest (`type: "script"` with the repo’s `nodeRemotes()` plugin). Supply an HTTP ISO URL accessible to your page. Cross-origin ISO hosts must support CORS and expose `Content-Range` and `ETag` or `Last-Modified`. The SDK reads media on demand. Download the full ISO and verify Omarchy’s published signature if you need whole-image authentication.

```js
const { launch, shell } = await federation.loadRemote("omarchy_installer/startup");
const vm = await launch({ iso });
try {
  const { stdout, exitCode } = await shell(vm, ["-c", 'echo "$BASH_VERSION"']);
  console.log(exitCode, stdout);
} finally {
  await vm.stop();
}
```

Node and Chromium 159 both reported `omarchy 4.5.0 5.3.20(1)-release aarch64`. The Chromium probe fetched 5,994,496 bytes in 31 ISO ranges. The vendored Unkernel project also includes a Debian 13 ARM64 launcher for Xfce 4.20 on Xwayland. [Upstream desktop support](https://github.com/pithings/unkernel#-what-you-can-do-with-it)
