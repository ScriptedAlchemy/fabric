# Omarchy in Chromium and Node

The named Module Federation remote runs two environments from Omarchy’s official 4.5.0 ARM64 installation media. Chromium can run the installed Hyprland desktop locally in the tab. Node and Chromium can also open Bash directly from the read-only installer. Both boot the repo’s Unkernel Wasm kernel and execute Omarchy’s ARM64 binaries. [Official ARM download and signature](https://omarchy.org/#install)

![Omarchy’s Hyprland desktop rendered in Chromium](desktop.png)

## Build the remote

From the repo root, with the dependencies installed and the standard subtree kernel at `build/unkernel.wasm`, run the following. This produces Node and web manifests plus the browser’s virgl renderer. The distribution image is supplied separately.

```sh
npm exec -- rsbuild build -c demos/omarchy/remote.config.mjs
```

## Run the installed desktop

On a Linux machine with Btrfs and ext4 loop mounts, `zstd`, GNU coreutils and e2fsprogs, download and verify the [official Omarchy 4.5.0 ARM64 ISO](https://iso.omarchy.org/omarchy-4.5.0-aarch64.iso). Run the preparation script with a new output path. It checks the compressed installed-root SHA-256, mounts the Btrfs root read-only and copies its files into a sparse 22 GiB ext4 image. The measured ext4 allocation was about 10 GiB. Allow additional space for the ISO and the temporary decompressed Btrfs image. The published ARM image targets UEFI hardware. This conversion lets the existing Unkernel kernel mount its installed userspace. [Omarchy’s root image builder](https://github.com/omacom/omarchy-iso/blob/d5136a69782c00fe8d53fc98e4f3a990447d4840/builder/build-root-image.sh)

```sh
sudo bash demos/omarchy/prepare-desktop.sh /path/to/omarchy-4.5.0-aarch64.iso build/omarchy/omarchy.ext4
npm exec -- rsbuild dev -c demos/omarchy/browser.config.mjs
```

On another machine, place the prepared image in `build/omarchy/omarchy.ext4` on the host running the development server. Open the printed URL with `/?desktop=/omarchy.ext4` in Chromium. Click the desktop to send keyboard and pointer input. The guest runs with one vCPU, 1,200 MiB of RAM and a temporary write overlay. Closing the page discards the session.

The startup module keeps Unkernel’s init process in place and starts system and session D-Bus, udev and seatd inside the installed root. It creates an unprivileged user from Omarchy’s skeleton, applies the shipped Tokyo Night theme and runs `start-hyprland`, Omarchy’s Quickshell and the native Wayland terminal Foot. The session turns off guest key repeat for the emulated display. Quickshell uses Qt’s software renderer. Full systemd login, hardware services and first-run provisioning are outside this demo’s coverage. [Omarchy’s shipped Hyprland configuration](https://github.com/omacom/omarchy/blob/v4.5.0/config/hypr/hyprland.lua)

To embed the same desktop, register the web manifest with `type: "module"`. Pass an absolute image URL that supports HTTP byte ranges. The browser host owns the display loop and forwards input through `vm.evdev`; the included page does both. Stop the VM when the view closes.

```js
const { launchDesktop } = await federation.loadRemote("omarchy_installer/startup");
const vm = await launchDesktop({ image, width: canvas.width, height: canvas.height });
vm.gl.gpu.drawFrame(canvas.getContext("2d"));
// At the end of the session
await vm.stop();
```

## Open the installer shell

The shell reads the official ISO over HTTPS by default. Set `OMARCHY_ISO` to a local image or a range-capable URL for the Node entry point.

```sh
node demos/omarchy/shell.mjs build/omarchy/node/mf-manifest.json \
  -c '. /etc/os-release; echo "$ID $BUILD_ID $BASH_VERSION $(uname -m)"'
```

For the Chromium shell, run the same development server and visit its base URL. It forwards same-origin ISO range requests to the official host. Commands share a guest and each runs in a fresh Bash process. The remote mounts the ISO and its installer SquashFS read-only and checks the installer identity before executing commands inside it.

Register the Node manifest with `type: "script"` and the repo’s `nodeRemotes()` plugin for disk-based remotes. For web consumers, supply a browser-accessible HTTP ISO URL. Cross-origin media hosts must permit CORS and expose `Content-Range` and `ETag` or `Last-Modified`.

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

## Verification

Node and Chromium 159 reported `omarchy 4.5.0 5.3.20(1)-release aarch64` from the installer. The range-backed installer probe fetched 5,994,496 bytes in 31 requests. The desktop test separately read the entire 3,794,928,825-byte compressed installed filesystem from the official ISO and matched its embedded SHA-256, `64c292886b3b4e381106b782e9d575b3d52aeb059ff8e6318786a02aec2138b0`. Whole-ISO signature verification was outside that range-backed test.

The Linux conversion preserved the regular-file path list and byte-matched Bash, Hyprland, libaquamarine, the Omarchy CLI and the shipped Hyprland configuration between the two mounted filesystems. The conversion kernel reported one unsupported default ACL on `/var/lib/tpm2-tss/system/keystore`. The captured desktop used virtio-gpu, virgl and WebGL2 on SwiftShader. It exercises the guest graphics stack with software rendering. Hyprland reported a mapped native Wayland Foot window and no configuration errors. The Chromium run fetched 882,114,560 disk bytes in 2,053 local range requests before sending input. The 800 × 600 capture shows the result of clicking the guest terminal and typing `uname -s` through the browser.
