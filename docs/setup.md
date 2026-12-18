# Set up Fabric

Install Fabric on the machine where you type commands. For a private canary or release candidate, [download a GitHub prerelease](../RELEASING.md#manual-private-github-prereleases). Keep its eight tarballs together and install the CLI tarball with npm, or use the included installer to set up Node as well.

## Install a private GitHub prerelease

Use this on a new machine with the GitHub CLI authenticated for `ScriptedAlchemy/unkernel-runner-lab`. Replace `TAG` with the exact tag from the [private release list](https://github.com/ScriptedAlchemy/unkernel-runner-lab/releases): an experimental prerelease such as `fabric-0.0.0-experimental.20261215T000000Z.g0123456789ab`, or a release candidate such as `fabric-0.0.0-rc.20261215T000000Z.g0123456789ab`. Experimental builds may include uncommitted changes described in their notes; release candidates come from a clean checkout. The command downloads only `SHA256SUMS` and `install.sh` through authenticated `gh`, checks the manifest entry and SHA-256 of `install.sh` before executing it, and never pipes an unauthenticated download into a shell. The installer then downloads all ten release assets through authenticated `gh`, verifies every entry in `SHA256SUMS`, and keeps the eight tarballs in the private installation for later `fabric add` bootstraps.

```sh
TAG='fabric-0.0.0-experimental.20261215T000000Z.g0123456789ab' sh -c '
set -eu
d=$(mktemp -d)
trap "rm -rf -- \"$d\"" EXIT
gh release download "$TAG" -R ScriptedAlchemy/unkernel-runner-lab -p SHA256SUMS -p install.sh -D "$d"
expected=$(awk "\$2 == \"install.sh\" && NF == 2 { count += 1; hash = \$1 } END { if (count == 1) print hash; else exit 1 }" "$d/SHA256SUMS") || { echo "install.sh is missing or repeated in SHA256SUMS." >&2; exit 1; }
[ -n "$expected" ] || { echo "install.sh has no valid SHA256SUMS entry." >&2; exit 1; }
case "$expected" in *[!0-9a-f]*) echo "install.sh has no valid SHA256SUMS entry." >&2; exit 1 ;; esac
[ "${#expected}" = 64 ] || { echo "install.sh has no valid SHA256SUMS entry." >&2; exit 1; }
if command -v sha256sum >/dev/null 2>&1; then actual=$(sha256sum "$d/install.sh"); else actual=$(shasum -a 256 "$d/install.sh"); fi
[ "${actual%% *}" = "$expected" ] || { echo "install.sh SHA-256 mismatch." >&2; exit 1; }
sh "$d/install.sh" --github "$TAG"
'
```

After installation, add the private command directory to `PATH`:

```sh
export PATH="$HOME/.local/bin:$PATH"
fabric doctor
```

The GitHub release directory is stored under `~/.local/lib/fabric-cli/release` (or under your chosen install prefix) with owner-only permissions. The generated launcher sets `FABRIC_RELEASE_DIR` to it, so `fabric add beta` sends the same verified tarballs to a peer without requiring a checkout or a temporary download directory. You can also pass it explicitly as `fabric add beta --release "$FABRIC_RELEASE_DIR"`, or set `FABRIC_RELEASE_DIR` when starting the installed CLI another way. To choose another prefix, set `FABRIC_INSTALL_PREFIX` to an absolute path before the command.

In a Fabric checkout with the eight release tarballs in `release/`, run

```sh
sh packages/cli/install.sh
```

For another release directory, pass `--release /path/to/release`. Keep exactly one tarball per package, all from the same release. To install a published commit, pass `--preview` and the full 40-character commit from its successful preview workflow. With no release directory the installer tries the checkout's current commit. The workflow must have published it. [Build a release or find a preview](../RELEASING.md).

The installer puts the CLI in `~/.local/bin` and its dependencies under `~/.local/lib/fabric-cli`. It keeps a private copy of compatible Node 24.20 or later with WebAssembly JSPI for the launcher and service. If it cannot reuse the host Node and npm, it downloads Node for ARM64 or x86-64 Linux or macOS and checks its archive against the official SHA-256 list over HTTPS. It runs `fabric doctor` before publishing the command. Installation needs network access to fetch missing runtime and npm dependencies. Set `FABRIC_INSTALL_PREFIX` to choose another prefix.

```sh
export PATH="$HOME/.local/bin:$PATH"
fabric init --name alpha
fabric add beta --name beta
fabric status
fabric run --on beta --no-project uname -sm
```

Here `beta` is an SSH host alias. SSH must already recognize its host key and authenticate noninteractively. The `--name beta` flag sets the provider name used by `--on beta`. Both machines need OpenSSL and a user session that can run services. On Linux, sign in with a systemd user session. On macOS, sign in to the desktop with the same account that SSH uses.

`fabric init` starts the seed as a per-user systemd service on Linux or a launch agent on macOS. Repeat it to check the running seed. The provider listens on all IPv4 interfaces by default, prefers the LAN over a VPN or container bridge and remembers the selected port. Both hosts must be able to reach each other's advertised address and port. If you need a specific interface or firewall port, pass, for example, `--listen 192.168.1.20:47401` on first setup, using an address assigned to that machine. A loopback address works only on the same machine.

When the SSH target needs Fabric, `add` installs from the installed release directory named by `FABRIC_RELEASE_DIR`, the original local release directory, or the installed commit preview. Keep the release tarballs accessible for future installs, or supply `fabric add beta --release /path/to/release`. A remote install uses the peer's default private prefix. To use an existing installation elsewhere, put `fabric` on the remote account's noninteractive PATH.

`add` checks a fresh signature from the peer’s Fabric key and sends a ten-minute, one-use guest invite over the same SSH connection. The peer saves its enrollment, removes its temporary invite and starts its service. Run `fabric status` on the seed to see the available CPUs and the separate limit for one guest. If a machine detects a native backend but cannot allocate work disks, the status also shows the reason. If the connection drops during enrollment, check that status and the peer's `fabric service logs` before trying again. A machine with another enrollment or installed service keeps its configuration. The provider guide covers manual starts, CPU and memory limits, scope approvals, logout behavior and revocation. [Manage providers](operators/providers.md).

## Update an installed CLI

If you installed Fabric with `install.sh`, use the same GitHub CLI account that can read the private releases. Pick the exact tag you want.

```sh
gh release list --repo ScriptedAlchemy/unkernel-runner-lab
fabric update --github TAG
fabric doctor
```

Fabric verifies the installer against the release checksums before running it. The installer verifies the packages, rebuilds native support if present and runs `fabric doctor` in a private staging directory. A failed check leaves the current command in place. The checksums come from the same GitHub release, so choose a tag from a publisher you trust.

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

The portable installation runs the stock Linux guest in Wasm and is the default. Docker project images and custom root archives need a native VM. Add `--native` during installation to build the native VM image and, on ARM64 macOS, the signed host virtualization helper from the `setup/` source tree packaged inside the installed `@fabric/cli` package. This needs no source checkout:

```sh
sh packages/cli/install.sh --native --release ./release
```

For a private GitHub installation, append `--native` to the installer call, so the documented command ends with `sh "$d/install.sh" --github "$TAG" --native`. To use a trusted checkout instead of the packaged setup tree, pass `--native-from /path/to/checkout`; the checkout's commit must match the installed release commit. The installer reuses an image in the checkout's `build/native-vm/` directory after comparing the manifest's source hashes with the checkout. Keep that checkout in place. If the hashes differ, rebuild the image using the command in the error and retry. When no image is present, the installer builds one into the private installation with Docker. On ARM64 macOS it uses Xcode tools to build and sign the host virtualization helper and uses the Span assets shipped with the release. Linux needs QEMU and access to KVM. The launcher and service use the selected image, and the installer checks native availability with `fabric doctor`. Set up native support on each host that will run project images. Automatic installation over SSH supplies the portable runtime. [Native runtime prerequisites](../RELEASING.md#what-runs-from-an-installed-package).

## Existing installations

`fabric up`, `join` and `service` remain available. Setup recognizes a running provider for the requested fabric and leaves it running. To change a service's configuration, use the existing service commands. To [update a managed CLI](#update-an-installed-cli), use `fabric update --github TAG`. For a separate installation, choose a new prefix. The installer refuses to overwrite an existing command or installation directory. Removing the service with `fabric service uninstall` preserves enrollment and project files.
