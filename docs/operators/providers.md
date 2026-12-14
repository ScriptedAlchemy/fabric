# Enroll providers and keep them running

A provider is the `fabric up` or `fabric join` process on one machine. It admits guest jobs, workspace commands and mounts for that machine.

| Role | Command | Does |
| --- | --- | --- |
| Seed | `fabric up` | The first provider. It holds the membership and issues invites. |
| Member | `fabric join` | Every other provider. It joins with a one-use invite from the seed. |

```mermaid
flowchart LR
  seed["alpha runs fabric up as the seed"] -->|invite file| beta["beta runs fabric join"]
  beta <-->|membership and jobs over pinned TLS| seed
```

## What you need

- The same Fabric build on every machine, with `fabric` on the `PATH`.
- OpenSSL on the `PATH`. The first start creates the provider's TLS key and certificate in `FABRIC_HOME`.
- On Linux, util-linux `flock` on the `PATH` and `/proc/self/fd`. The provider uses them to lock startup in its home and open its local control socket.
- For native guests on Linux, read and write access to `/dev/kvm` for the user that runs the provider.

## Start a two-provider lab on one machine

Open three host terminals in the same empty directory. The other walkthroughs reuse this lab. Each provider keeps its state in its own `FABRIC_HOME` inside the directory, `.a` for alpha and `.b` for beta.

1. In terminal 3, create the inputs that later pages use:

   ```sh
   mkdir alpha beta fixtures
   echo 'echo built alpha' > alpha/build.sh
   echo 'echo built beta' > beta/build.sh
   printf 'fabric\n' > fixtures/input.bin
   ```

2. In terminal 1, start the seed and leave it running:

   ```sh
   FABRIC_HOME=$PWD/.a fabric up --fabric-name lab --name alpha --listen 127.0.0.1:47401 --no-announce --workspace "alpha=$PWD/alpha"
   ```

   Wait for `Fabric lab provider alpha SHA256:… at https://…`.

3. In terminal 3, create a one-use invite:

   ```sh
   FABRIC_HOME=$PWD/.a fabric invite --out lab.invite
   ```

   It prints `Wrote a one-use invite to lab.invite`. The invite expires after ten minutes.

4. In terminal 2, join and leave beta running:

   ```sh
   FABRIC_HOME=$PWD/.b fabric join --name beta --invite-file lab.invite --listen 127.0.0.1:47402 --no-announce --workspace "beta=$PWD/beta"
   ```

5. In terminal 3, list the members:

   ```sh
   FABRIC_HOME=$PWD/.a fabric ls
   ```

Both providers are ready when each has a row like these:

```text
PROVIDER  STATE  ID  BACKENDS
alpha  ready  SHA256:0648007f…83b9  wasm,native-vm,process
beta  ready  SHA256:6e0d7cbc…248b  wasm,native-vm,process
```

Your IDs differ.

- Indented `Offers`, `Selects` and `Alternate` lines under each row show its links and the route this machine picked.
- A provider lists `native-vm` only when its native VM probe passes, and `process` when it declares a `--workspace`.
- Commands you submit with `FABRIC_HOME=$PWD/.a` go through alpha. A fleet job can still run on either provider.

## Enroll a second machine

Run each command in a host shell on the machine named, for example over `ssh`. On a local network where multicast reaches both machines, drop `--listen` and `--no-announce`.

| Step | On | Run |
| --- | --- | --- |
| 1 | Machine A | `fabric up --fabric-name lab --name alpha`, and leave it running |
| 2 | Machine A, second terminal | `fabric invite --out lab.invite` |
| 3 | Machine A | Copy `lab.invite` privately to machine B, for example with `scp` |
| 4 | Machine B | `chmod 600 lab.invite`, then `fabric join --name beta --invite-file lab.invite` |
| 5 | Either machine | `fabric ls` |

On a routed network, give the seed a fixed address before you issue invites, such as `--listen 192.0.2.10:47401 --no-announce`. The invite carries that address and the seed's key. Create a fresh invite for each provider. [Enrollment, restarts and routed networks](../../demos/fabric/MEMBERSHIP.md)

## Inspect the fabric

| Question | Command | Look for |
| --- | --- | --- |
| Which backends and links does this machine have? | `fabric doctor` | `ready` lines, TCP and RoCEv2 links |
| Which providers are ready, and with which backends? | `fabric ls` | `ready` in the `STATE` column |
| Which route reaches one provider? | `fabric route beta` | JSON with `selected` and ordered `candidates` |
| Is the background service healthy? | `fabric service status` | The service manager's status |

## Limit what a provider admits

A provider admits jobs while their CPUs and declared RAM fit. Pass these flags to `fabric up` or `fabric join`:

- `--max-jobs N` caps concurrent guest and workspace jobs. `--max-jobs 1` runs them one at a time.
- `--memory-budget-mib N` caps the declared RAM of active guests. The default leaves 10% of the effective memory limit for the host.
- `--memory-floor-mib N` keeps live memory available for other work. The default is 1 GiB or 5% of the effective memory limit, whichever is larger.
- `--work-disk-mib N` sizes the [work disk](../reference.md#work-disks) of each native guest. The default is 8192. The provider allocates it under `FABRIC_HOME/work-disks` before it admits the job and keeps 10 GiB of the filesystem free. The provider admits native guests within its CPU, RAM, job-slot, and disk limits. If the disk does not fit, Fleet can try another provider.

A job that no provider can take stays queued until its deadline and names the short resource. A cancelled guest keeps its declared RAM reserved until its worker stops. [Guest memory admission](../../demos/fabric/MEMBERSHIP.md#guest-memory-admission)

## Grant and remove access

An invite lets a provider run guest jobs. Host commands and mounts need their own grants.

| To | Run on | Command |
| --- | --- | --- |
| Let a caller run workspace commands here | The destination | `fabric approve ID --workspace-commands` |
| Withdraw that approval | The destination | `fabric revoke ID --workspace-commands` |
| Remove a member from the fabric | The seed | `fabric revoke ID` |
| Let a provider mount a directory | The directory's owner | `fabric share DIR --allow ID`. See [Share, snapshot and revoke](share-and-snapshots.md) |

Take `ID` from `fabric ls`. A revoked member's grants stop working for new submissions. A job admitted before the revocation can finish or be cancelled.

## Run a provider as a background service

`fabric service install` records an `up` or `join` command and the current `FABRIC_HOME`. It then installs a per-user service that runs that command and restarts it after a failure. Install it with the options you would pass to the foreground command:

```sh
fabric service install up --fabric-name lab --name alpha
fabric service status
fabric service logs
```

On a joining machine, install `join` with the invite. After the first join saves membership, restarts omit the invite.

```sh
fabric service install join --name beta --invite-file lab.invite
```

| Host | Install does |
| --- | --- |
| Linux | Prints `Installed ~/.config/systemd/user/fabric.service and started it with systemctl --user enable --now.` If linger is off, it tells you to run `loginctl enable-linger` so the service keeps running after logout. |
| macOS | Installs `~/Library/LaunchAgents/fabric.plist` and loads it with `launchctl bootstrap gui/$UID`. |

- Install refuses a checkout with no build, or a build that cannot read the saved files in `FABRIC_HOME`. It then leaves a running service alone.
- A service inherits its groups from `systemd --user`. If you joined the `kvm` group after you logged in, install and status say the service lacks it. Guests fall back to Wasm until the user manager restarts.

## Stop and clean up

- Press Ctrl-C in terminal 2, then in terminal 1.
- Run `fabric service uninstall`. It prints `Removed the Fabric service.` and leaves `FABRIC_HOME` in place.
- Delete the lab directory, which holds `.a`, `.b` and `lab.invite`.

Restart a provider with the same command and `FABRIC_HOME`. A joined provider can omit `--invite-file` once it has saved membership.
