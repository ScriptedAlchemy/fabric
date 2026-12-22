# Set up Fabric

## Install a pkg.pr.new canary

On macOS or Linux with Node.js 24.20 or newer, install this preview.

```sh
npm install -g --ignore-scripts "https://pkg.pr.new/ScriptedAlchemy/fabric/@fabric/cli@e53c1179e8059321974c38708cf9f3bb22c66399"
fabric doctor
fabric run --preset portable --no-project -- uname -sm
fabric explain last
```

`fabric doctor` should report `wasm (emulated) ready`. The guest prints `Linux aarch64`.
For a project install, omit `-g` and use `npx fabric`.

The [signed checksums](../RELEASING.md#commit-previews) for this commit list all
twelve tarballs. To install a later commit, use the install command from
a successful [Fabric preview job](https://github.com/ScriptedAlchemy/fabric/actions/workflows/unkernel.yml).
Each Fabric dependency uses the same 40-character commit SHA.

A preview contains eight JavaScript packages and four optional platform
packages. Leave optional dependencies enabled. npm may download all four to
read their platform metadata. It installs only the package for your OS and CPU,
even with `--ignore-scripts`. See [native guest requirements](#enable-native-project-images).

### Managed installation

After installing the signed npm preview, run `fabric init --name alpha`. Fabric verifies the signed packages for the same commit and sets up a private service runtime under `$FABRIC_HOME/service` (by default `~/.fabric/service`). It leaves your npm command in place. The same setup runs before redeeming an invite on a peer that already has the npm CLI. A retry reuses a matching installation.

For a separate managed command on your `PATH`, run the installer from a trusted checkout of a full preview.

```sh
COMMIT=$(git rev-parse HEAD)
sh packages/cli/install.sh --preview "$COMMIT"
export PATH="$HOME/.local/bin:$PATH"
```

Add the `PATH` line to your shell profile. Choose one installation method per
prefix.

The installer puts the CLI in `~/.local/bin` and its dependencies under `~/.local/lib/fabric-cli`. It keeps a private copy of compatible Node 24.20 or later with WebAssembly JSPI for the launcher and service. If it cannot reuse the host Node and npm, it downloads Node for ARM64 or x86-64 Linux or macOS and checks its archive against the official SHA-256 list over HTTPS. It runs `fabric doctor` before publishing the command. Installation needs network access to fetch missing runtime and npm dependencies. Set `FABRIC_INSTALL_PREFIX` to choose another prefix.

### Offline installation from tarballs

If the host cannot reach pkg.pr.new, copy all twelve [release tarballs](../RELEASING.md#make-the-tarballs) into `release/` in a Fabric checkout. The installer selects the matching platform package. Passing every tarball directly to npm would request incompatible packages.

```sh
sh packages/cli/install.sh
```

For another release directory, pass `--release /path/to/release`. Keep exactly one tarball per package, all from the same release. With neither `--release` nor `--preview` and no `release/` directory, the installer tries the checkout's current commit as a preview. The workflow must have published it. npm still fetches third-party dependencies from its registry.

## Run, develop and explain

From a project directory, preview what a guest can see, run a command and check where it ran.

```sh
fabric run --dry-run ls -a
fabric run ls -a
fabric explain last
```

The dry run prints the runtime, mounts, placement and network without starting a guest. The run mounts the current directory read-write at `/workspace` in a guest on this machine. Nothing leaves this machine, and the guest has no outbound network.

With a signed full preview, start this machine's provider and open a Linux shell in the same directory.

```sh
fabric init --name alpha
fabric dev
```

Press `Ctrl-]` to detach and run `fabric dev` again to reattach. [Environments](environments.md) covers private Git imports, checks beside the shell and port forwarding. [Files, placement and network](../README.md#files-placement-and-network) lists what a guest can reach and how to allow more.

## Enroll a second machine

After pairing over SSH, `fabric add` reports the new machine’s free slots and checks whether it can accept a portable guest, a native guest and a native guest with direct networking. It samples the offer without launching jobs. If the offer is unavailable, the enrollment still stands. Run `fabric status` to check again.

Both machines need OpenSSL. On beta, and on alpha if you use `fabric init`,
sign in with a systemd user session on Linux or a desktop session on macOS.
Use the same account for SSH and the session on beta.

Start the first provider on `alpha` with one of these commands.

- Run `fabric up --name alpha` in a separate terminal and keep it open.
- Run `fabric init --name alpha` for a per-user service with [automatic setup](#managed-installation) from a signed full preview.

On alpha, use a trusted SSH alias for `beta` that connects without a prompt.

```sh
fabric add beta --name beta
fabric status
fabric run --on beta --no-project uname -sm
```

The `--name beta` flag sets the provider name used by `--on beta`.

Use one fabric for all your machines. Run `fabric add` on the seed for each new machine. Every checkout, worktree and terminal on a machine shares its Fabric home, `~/.fabric` by default. To use providers from a second home, list their IDs in [`fleets.json`](operators/fleet-jobs.md#use-providers-from-another-enrollment).

`fabric init` starts the seed as a per-user systemd service on Linux or a launch agent on macOS. Repeat it to check the running seed. The provider listens on all IPv4 interfaces by default, prefers the LAN over a VPN or container bridge and remembers the selected port. A running provider checks for address changes every 15 seconds and registers changes with the seed. If the seed moves, Fabric looks it up on the LAN and at its known IPv4 addresses. Both hosts still need a working network route. When both machines run Tailscale, Fabric can use their Tailscale addresses automatically.

Discovery uses UDP port 47691. Fabric checks the enrolled TLS key before it sends a credential. Another service on the same machine cannot take over the enrollment. Use `--no-announce` with `fabric up` or `fabric join` to disable discovery replies. If you need a specific interface or firewall port, pass, for example, `--listen 192.168.1.20:47401` on first setup, using an address assigned to that machine. A loopback address works only on the same machine.

If the SSH target needs Fabric, `add` verifies the signed preview for the seed’s commit and sends the tarballs over SSH. For an offline install, keep the original release directory accessible, set `FABRIC_RELEASE_DIR` or pass `fabric add beta --release /path/to/release`. Fabric trusts locally supplied tarballs. A remote install uses the peer's default private prefix. To use an existing installation elsewhere, put `fabric` on the remote account's noninteractive PATH.

`add` checks a fresh signature from the peer’s Fabric key and sends a ten-minute, one-use guest invite over the same SSH connection. The peer saves its enrollment, removes its temporary invite and starts its service. Run `fabric status` on the seed to see the available CPUs and the separate limit for one guest. If a machine detects a native backend but cannot allocate work disks, the status also shows the reason. If the connection drops during enrollment, check that status and the peer's `fabric service logs` before trying again. A machine with another enrollment or installed service keeps its configuration. The provider guide covers manual starts, CPU and memory limits, scope approvals, logout behavior and revocation. [Manage providers](operators/providers.md).

Guests have only loopback networking. A provider accepts a `--network direct` job only after it opts in with `--allow-guest-network` on `fabric up`, `fabric join` or `fabric service install`. `fabric status` prints `direct network approved` for that provider.

## Update an installed CLI

If your installer built a native guest locally or your preview has eight packages, [move to prebuilt guests](#move-to-prebuilt-guests) first. The older updater rejects the twelve-package manifest, including during `fabric fleet update`.

For a global CLI, repeat the npm command with the new commit SHA. To update the service it created, run [`fabric fleet update`](#update-every-provider) on the seed. Updating the global CLI alone leaves the service running its current version.

For a managed installation with prebuilt guests, set `COMMIT` to the full SHA of the new preview and run
`fabric update --preview "$COMMIT"`. The update downloads `SHA256SUMS` and its
Sigstore bundle from the commit's `preview-COMMIT` GitHub release and checks
that the preview job on `main` signed it through GitHub Actions OIDC. It then
downloads all twelve tarballs from pkg.pr.new and checks each signed digest.
The installer checks the versions of the eight JavaScript packages and the
matching platform package, then runs `fabric doctor`. A missing or invalid
signature or a failed check leaves the current command, service and
enrollment in place. This update requires a successful preview job on `main`.

The update replaces the installation in one step and removes the old files. It preserves the command path, enrollment and grants. A service installed with `fabric service install` runs from the managed installation, so it starts the new version when you run `fabric service restart`. That starts the new build beside the running one, and [jobs continue](#jobs-during-an-update). The update also moves a service that ran from another copy onto the managed installation without restarting it. `fabric status` shows the version each provider runs. Update each host separately and check `fabric status` before moving to the next one. Source checkouts and npm installs use their original installation method.

### Move to prebuilt guests

A `lib/fabric-cli/native-vm` directory or symlink under the old prefix identifies a locally built guest. Upgrade into an unused prefix so you can still run the old CLI if the upgrade fails.

[Verify the twelve release tarballs](../RELEASING.md#commit-previews) and set `RELEASE` to their directory. From a trusted checkout of the same commit, run the installer with your existing `FABRIC_HOME`.

```sh
unset FABRIC_NATIVE_IMAGE_DIR UNKERNEL_BUILD_DIR
export FABRIC_INSTALL_PREFIX="$HOME/.local/share/fabric-prebuilt"
sh packages/cli/install.sh --release "$RELEASE" &&
  export PATH="$FABRIC_INSTALL_PREFIX/bin:$PATH" &&
  fabric doctor
```

Check that `fabric doctor` reports the expected version and native backend. Either variable, if exported, points the CLI at the old guest image or build while the service runs the packaged ones, so `fabric doctor` would describe the wrong files. Remove them from your shell profile and keep the new prefix's `bin` first on `PATH` in future shells.

For a fleet, pause submissions and let active jobs finish on every provider. Install the same preview on all hosts. Use each service's original account, working directory, `FABRIC_HOME` and provider options. Run `fabric service install up` on the seed first, then `fabric service install join` on each enrolled member without an invite file. These commands restart the services. Verify the versions and provider IDs with `fabric status --json` before resuming work.

### Update every provider

If any provider predates `fabric fleet update` or [built its native guest locally](#move-to-prebuilt-guests), upgrade the fleet together. Pause submissions, let active jobs finish and install the same signed preview on every host. Restart the seed first, then the other providers. Keep each provider’s existing Fabric home. Check that `fabric status --json` lists the same provider IDs before resuming work. Mixing membership protocol versions can cause an `Invalid membership field name` error.

Once every service supports fleet updates, run either command on the seed.

```sh
fabric fleet update "$COMMIT"
fabric fleet update "$COMMIT" --providers beta,gamma --deadline 2h
```

Each provider must run as a Fabric service, set up by `fabric init`, `fabric add` or `fabric service install`. Foreground providers cannot restart themselves. A provider accepts the update only from its fabric's seed or from itself. It downloads all twelve tarballs and checks their signed checksums and versions as `fabric update` does. It then swaps its managed installation and starts the new build beside the old one. `--deadline` says how long the old build may finish its jobs and defaults to 60 minutes.

The new provider must answer with the new version and boot a guest from the new installation, in its native VM when it has one. If any step fails, the provider swaps the previous installation back and restores the service definition. A build that never started leaves the old one serving. The launcher, service settings and enrollment stay in every case. This machine's provider updates last.

An update never pauses a provider, and it leaves a `fabric quiet` pause as it is. Ctrl-C requests cancellation using the same update ID even if the start reply was lost. Once the provider hands the swap to its helper, the helper finishes or rolls back. If the result is `unknown`, check the provider’s status before retrying.

The command prints one line per provider, such as `beta  updated 0.0.0-preview.1a2b… -> 0.0.0-preview.3c4d…`. Other results are `current`, `cancelled`, `refused`, `failed`, `rolled-back` and `unreachable`. `fabric status` shows the version each provider runs.

### Jobs during an update

The service's own process holds the provider's port and control socket, and runs each build as a child. In a handover the new build does its slow startup first. The old build then stops taking work, and the new one listens on the same sockets. Connections made in between wait in the socket's queue. The old build keeps its guests, their mounts and the exports it published. It exits when they end, and at the deadline the service stops it. Until then its guests count against the machine's cores, memory and job slots.

A new build that fails to start gives the sockets back to the old one. So does one that dies later, as long as an old build still runs. An old build without jobs stays ready for 15 seconds, and `fabric fleet update` reports `updated` only after the new build has lasted that long.

Each build limits new internet connections for its own guests. While two run, the machine can open up to twice `--guest-connection-rate`.

Some things still end or fail.

- `systemctl --user restart fabric.service`, `launchctl bootout`, `fabric service install` over an existing service and a changed `--listen` replace the service's own process, which stops every guest. The service process itself also changes only then.
- The first update from a version without handovers restarts the provider once.
- A guest that mounts an export from the updated machine must have mounted it before the handover. A job that published files and was still waiting for a provider fails with `unknown export`.
- A Span that is still opening on the machine fails at once and can be opened again.

An open Span continues on the old builds of all its members, whatever the new ones run. When a release changes how Span members talk to each other, a new Span opens once every member has the new build, from a client with the same version. Until then it is refused before anything boots.

### Go back to an earlier version

An earlier version that supports handovers installs like any other update, and running jobs continue.

A version from before handovers cannot take over from a running provider. `fabric fleet update` to it fails and leaves the current version serving, with the result `rolled-back` and `The new build did not start`. To go back that far, use the service manager, which stops every guest on the machine. Run these on that machine when it is idle.

```sh
fabric update --preview "$OLD_COMMIT"
# Linux
systemctl --user restart fabric.service
# macOS
launchctl kickstart -k "gui/$UID/fabric"
```

The enrollment stays. `fabric status` shows the version that runs.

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

Project images and custom root archives need a native VM. A [full preview](../RELEASING.md#what-runs-from-an-installed-package)
includes the guest image on supported hosts. You need no compiler, Go, Xcode
or Docker to boot the stock guest. Docker is still needed to export Docker images.

| Host | Native guest requirements |
| --- | --- |
| Apple Silicon | macOS 13 or newer, Apple Virtualization and APFS. The package includes the signed helper. |
| Intel Mac | Use `--preset portable`. Fabric has no native VM on this host. |
| Linux ARM64 | `qemu-system-aarch64` and the Linux requirements below. The package includes 4 KiB and 64 KiB page images. |
| Linux x86-64 | `qemu-system-x86_64` and the Linux requirements below. |

On Linux, enable KVM and give the account running Fabric read and write access
to `/dev/kvm`. Install `setpriv` and `fallocate` from util-linux and `mkfs.ext4`
from e2fsprogs. Keep [work disks](reference.md#work-disks) on local ext4 or XFS.

```sh
fabric doctor
fabric run --preset local --no-project -- uname -sm
```

Look for `native-vm (native) ready via vz` on Apple Silicon or `via kvm` on Linux.
Check that the run's exit line says `native-vm`. The local preset can fall back to Wasm.
For a source checkout, [build the image](reference.md#native-linux-images-and-jobs).

One fabric can hold ARM64 and x86-64 providers. An x86-64 provider runs one-shot
native jobs, such as `fabric on x64 -- uname -m`, and `linux/amd64`
[Spans](span.md) and SDK sessions. `fabric dev` and other environments need an
ARM64 provider for a native guest. On an x86-64 provider, an environment
without an image runs in the Wasm guest.
[Requirement terms](placement.md#requirement-terms) select a provider by
architecture.

## Existing installations

`fabric up`, `join` and `service` remain available. Setup recognizes a running provider for the requested fabric and leaves it running. To change a service's configuration, use the existing service commands. To [update a managed CLI](#update-an-installed-cli), use `fabric update --preview COMMIT`. For a separate installation, choose a new prefix. The installer refuses to overwrite an existing command or installation directory. Removing the service with `fabric service uninstall` preserves enrollment and project files.
