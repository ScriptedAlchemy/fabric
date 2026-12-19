# Set up Fabric

## Install a pkg.pr.new canary

Use Node.js 24.20 or newer. Copy the full 40-character commit SHA from a
successful [Fabric preview job](https://github.com/ScriptedAlchemy/fabric/actions/workflows/unkernel.yml).
Use a commit you trust. Each Fabric dependency resolves to that same commit.
The commit below is a verified canary that runs these commands as written.

```sh
COMMIT=1b7e5cf2c27a5f4cd385329b937b2841bd7f86fa
npm install -g --ignore-scripts "https://pkg.pr.new/ScriptedAlchemy/fabric/@fabric/cli@$COMMIT"
fabric doctor
fabric run --preset portable --no-project -- uname -sm
```

npm puts `fabric` in its global bin directory, which a standard Node
installation already has on the `PATH`. `doctor` reports `wasm (emulated) ready`
and the last command prints `Linux aarch64`. To install into one project, drop
`-g` and run `npx fabric`. The preview job signs `SHA256SUMS` for the eight
package tarballs. [Check a canary](../RELEASING.md#commit-previews).

The canary ships the Wasm kernels and boots the portable guest on macOS and
Linux. Native VM images, the macOS virtualization helper and the optional Linux
RoCEv2 binaries are built on each host. [What a canary ships](../RELEASING.md#what-runs-from-an-installed-package).

### Managed installation

The managed installer keeps a private Node runtime for the launcher and the
per-user service, and `fabric update` replaces it in one step. From a trusted
checkout of that commit, run

```sh
sh packages/cli/install.sh --preview "$COMMIT"
export PATH="$HOME/.local/bin:$PATH"
```

Add the `PATH` line to your shell profile. Choose one installation method per
prefix.

The installer puts the CLI in `~/.local/bin` and its dependencies under `~/.local/lib/fabric-cli`. It keeps a private copy of compatible Node 24.20 or later with WebAssembly JSPI for the launcher and service. If it cannot reuse the host Node and npm, it downloads Node for ARM64 or x86-64 Linux or macOS and checks its archive against the official SHA-256 list over HTTPS. It runs `fabric doctor` before publishing the command. Installation needs network access to fetch missing runtime and npm dependencies. Set `FABRIC_INSTALL_PREFIX` to choose another prefix.

### Offline installation from tarballs

For a host without access to pkg.pr.new, [build the eight release tarballs](../RELEASING.md#make-the-tarballs) and copy them to `release/` in a Fabric checkout. Then run

```sh
sh packages/cli/install.sh
```

For another release directory, pass `--release /path/to/release`. Keep exactly one tarball per package, all from the same release. With neither `--release` nor `--preview` and no `release/` directory, the installer tries the checkout's current commit as a preview. The workflow must have published it. npm still fetches third-party dependencies from its registry.

## Enroll a second machine

```sh
fabric init --name alpha
fabric add beta --name beta
fabric status
fabric run --on beta --no-project uname -sm
```

Here `beta` is an SSH host alias. SSH must already recognize its host key and authenticate noninteractively. The `--name beta` flag sets the provider name used by `--on beta`. Both machines need OpenSSL and a user session that can run services. On Linux, sign in with a systemd user session. On macOS, sign in to the desktop with the same account that SSH uses.

`fabric init` starts the seed as a per-user systemd service on Linux or a launch agent on macOS. Repeat it to check the running seed. The provider listens on all IPv4 interfaces by default, prefers the LAN over a VPN or container bridge and remembers the selected port. Both hosts must be able to reach each other's advertised address and port. If you need a specific interface or firewall port, pass, for example, `--listen 192.168.1.20:47401` on first setup, using an address assigned to that machine. A loopback address works only on the same machine.

When the SSH target needs Fabric, `add` installs from the installed release directory named by `FABRIC_RELEASE_DIR`, the original local release directory, or the installed commit preview. A global canary install counts as a commit preview, and the peer gets a managed installation of the same commit. If you installed from tarballs, keep them accessible for future installs or supply `fabric add beta --release /path/to/release`. A remote install uses the peer's default private prefix. To use an existing installation elsewhere, put `fabric` on the remote account's noninteractive PATH.

`add` checks a fresh signature from the peer’s Fabric key and sends a ten-minute, one-use guest invite over the same SSH connection. The peer saves its enrollment, removes its temporary invite and starts its service. Run `fabric status` on the seed to see the available CPUs and the separate limit for one guest. If a machine detects a native backend but cannot allocate work disks, the status also shows the reason. If the connection drops during enrollment, check that status and the peer's `fabric service logs` before trying again. A machine with another enrollment or installed service keeps its configuration. The provider guide covers manual starts, CPU and memory limits, scope approvals, logout behavior and revocation. [Manage providers](operators/providers.md).

## Update an installed CLI

For a global installation, repeat the npm command with the new commit SHA.
For a managed installation created by the canary installer, run
`fabric update --preview "$COMMIT"`. The installed script stages the new
packages, checks all eight versions, rebuilds native support if present and
runs `fabric doctor`. A failed check leaves the current command in place.

The update replaces the installation in one step and removes the old files. It preserves the command path, enrollment and grants. Update each host separately. If a provider runs from that installation, wait for its jobs to finish before restarting the service. Check `fabric status` before moving to the next host. Source checkouts and npm installs use their original installation method.

## Find a machine on the LAN

On a fresh machine with Fabric installed, run

```sh
fabric add --available
```

Keep that terminal open. It prints the provider ID and its LAN address. On the seed, run `fabric discover`. Match the full ID with the one shown on the waiting machine, then run the `fabric add --nearby` command printed there. Pass `--user USER` when the peer uses a different SSH account. The seed's SSH client must already trust the host key for that IP and authenticate to the account that owns the displayed ID. An SSH alias is also usable with `fabric add HOST`.

Advertising stops after enrollment or Ctrl-C. Discovery sends multicast requests on the provider's selected IPv4 interfaces. An announcement contains the public ID and an address hint. The seed verifies the peer's signed response over SSH before issuing an invite and checks the saved enrollment after the service starts. Discovery also lists active providers. Pairing recognizes an existing member of this fabric, and a provider in another fabric refuses the request. If multicast is unavailable or several addresses advertise the same ID, use a trusted SSH host alias or an invite file.

## Use an invite file

When SSH setup is unavailable, run `fabric invite --out beta.invite` on the seed. Transfer the owner-only file to beta over a private channel and run

```sh
fabric add --invite-file ./beta.invite --name beta
```

After it reports readiness, delete the one-use invite copies. `fabric run` uses isolated Linux guests. Trusted host workspace access requires separate registration and approval. [Workspace shell permissions](operators/workspace-shell.md).

## Resume an interrupted setup

Run `fabric status` on both machines. Check that the SSH account uses the same `FABRIC_HOME` as the interactive shell. Its default is `~/.fabric`.

- If the peer has saved its membership and has no service, repeat `fabric add beta --name beta` on the seed. The peer can also run `fabric join --name beta` in the foreground without another invite.
- If a service exists, check `fabric service status` and `fabric service logs` on that machine. Setup leaves existing files in place. For an unloaded service, confirm the recorded home and command before using the start command printed by `fabric status`. On Linux, `loginctl enable-linger` keeps a user service running after logout.
- If only the service record remains, use `fabric service status` to check whether the service manager still has it loaded. Compare the record, account, command and unit or agent path before changing anything. If they match, follow the printed steps to reload the systemd user manager or unload the cached launch agent. Stopping the service interrupts running jobs. Once the manager no longer lists the service, repeat `fabric service install` from the recorded working directory with the same installation, home, command and options. A modified or unrelated service needs manual review.
- If the seed lists a member but that peer has lost its membership, check the account and restore the original Fabric home from a private backup. Keep the identity and membership together. Automatic pairing refuses to replace an existing member's credentials. The [provider guide](operators/providers.md) covers deliberate revocation.

## Enable native project images

The portable installation runs the stock Linux guest in Wasm and is the default. Docker project images and custom root archives need a native VM. A global npm install ships no native VM image. The managed installer builds the native VM image and, on Apple Silicon, the signed virtualization helper from the `setup/` sources in `@fabric/cli`. The Mac build requires macOS 13 or later, the Xcode Command Line Tools and Go 1.26 or later.

```sh
sh packages/cli/install.sh --preview "$COMMIT" --native
```

For an offline Mac install, cache the helper’s dependencies while connected. Run `go -C native/vz/network mod download` from a checkout of the same commit, using the same account and Go module cache as the installer. Set `npm_config_offline=true` during installation to prevent npm and the Go helper build from downloading dependencies. You also need a prebuilt VM image from that checkout or the inputs for the Docker build.

For an offline release directory, run `sh packages/cli/install.sh --native --release ./release`. To use a trusted checkout instead of the packaged setup tree, pass `--native-from /path/to/checkout`. The checkout's commit must match the installed release commit. The installer reuses an image in the checkout's `build/native-vm/` directory after comparing the manifest's source hashes with the checkout. Keep that checkout in place. If the hashes differ, rebuild the image using the command in the error and retry. When no image is present, the installer builds one into the private installation with Docker. On ARM64 macOS the installer builds and signs the helper and reuses the Span assets shipped with the release. Linux needs QEMU and access to KVM. The installer builds no RoCEv2 helper or peer addon on Linux. The launcher and service use the selected image, and the installer checks native availability with `fabric doctor`. Set up native support on each host that will run project images. Automatic installation over SSH supplies the portable runtime. [Native runtime prerequisites](../RELEASING.md#what-runs-from-an-installed-package).

## Existing installations

`fabric up`, `join` and `service` remain available. Setup recognizes a running provider for the requested fabric and leaves it running. To change a service's configuration, use the existing service commands. To [update a managed CLI](#update-an-installed-cli), use `fabric update --preview COMMIT`. For a separate installation, choose a new prefix. The installer refuses to overwrite an existing command or installation directory. Removing the service with `fabric service uninstall` preserves enrollment and project files.
