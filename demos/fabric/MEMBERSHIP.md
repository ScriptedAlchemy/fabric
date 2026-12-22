# Enroll providers on a local network

Build the checkout first. Fabric uses OpenSSL to create the provider's TLS key and certificate on its first run. The default state directory is `~/.fabric`. Set `FABRIC_HOME` to use a different owner-only directory.

On the first provider, start the fabric. Keep the process running.

```sh
fabric up --fabric-name lab
```

On that provider, open another terminal and create an invite.

```sh
fabric invite --out lab.invite
```

Transfer the invite file privately to the second provider and set its file mode to `0600`. Run the following command there.

```sh
fabric join --invite-file lab.invite
```

Run `fabric ls` on either provider. Each ready entry has passed a TLS identity check and an authenticated capability and capacity probe. Create a fresh invite for each additional provider. Invites expire after ten minutes and can be used once.

## Guest memory admission

An enrolled provider can admit one single-vCPU job per available core when its guest-RAM budget permits. Jobs that request more vCPUs reserve that many cores. `fabric up --max-jobs N` and `fabric join --max-jobs N` cap the total number of active guest and workspace jobs.

Each provider has one aggregate guest-RAM budget. By default it uses the smaller of physical RAM and Node's reported process or cgroup memory limit, then leaves 10% (at least 128 MiB) for the host and worker overhead. `fabric up --memory-budget-mib N` and `fabric join --memory-budget-mib N` set an explicit budget in MiB. A budget above that effective memory limit is rejected during startup. One native VM guest may take the whole budget. A Wasm guest takes at most 2048 MiB, so a provider without a native VM admits nothing larger, and a larger job that mounts an export or pins the Wasm backend is refused before it starts.

Admission reserves each guest's declared RAM before it starts, for both Wasm and native VMs. Concurrent admissions see the reservation immediately, and cancellation keeps it reserved until the job has stopped. After five minutes of readings, a KVM guest [counts by its measured use](../../docs/operators/providers.md#memory-of-running-guests) instead. Admission also checks live available memory. It uses Linux `MemAvailable` or the sum of free, inactive and purgeable pages from macOS `vm_stat`. `fabric up --memory-floor-mib N` and `fabric join --memory-floor-mib N` set the amount to leave available for other work. The default is 1 GiB or 5% of the effective memory limit (physical RAM capped by Node's process or cgroup limit), whichever is larger.

Every new guest needs its full declared memory in both the aggregate budget and live headroom. Fleet placement counts pending requests, and the provider checks current availability again before accepting a job. If an offer goes stale, the fleet can wait or try another eligible provider. Pinning a job does not bypass admission.

The provider reserves room for running guests to grow. On Linux it subtracts QEMU's resident anonymous memory from what that guest counts for because those pages already reduce available memory. When the guest footprint is unknown, including for Wasm and Apple Virtualization, the full allowance stays reserved. This can reduce concurrency. Operators running multiple providers on one host must divide the host's RAM between their separate declared budgets.

### Host pressure

Every enrolled provider samples host load once a second. CPU usage at or above 95% for five consecutive samples pauses new work. Linux providers also pause when memory PSI `some avg10` reaches 10%. macOS providers pause when the system reports warning or critical memory pressure. On either system, swapping out at least 1,024 pages in each of two consecutive samples also pauses admission.

Existing jobs continue. Admission resumes after ten healthy samples with CPU usage below 95%, swap-out below the threshold and Linux memory PSI below 5% or macOS pressure normal. Manual quiet and update pauses remain independent.

### Shared memory on NVIDIA GB10

Linux ARM64 providers with an NVIDIA GB10 automatically protect shared CPU and GPU memory. Existing service commands and memory limits still apply. Every five seconds the provider reads CUDA compute allocations from `nvidia-smi`. It keeps the peak for the current minute and the previous 15 minutes in `gpu-memory-peak.json` in the provider home, so restarting the provider during a model reload preserves the reservation. An unreadable or stale GPU sample pauses new admissions. A model that has never run here or has been offline longer than the history window has no guaranteed reservation.

The GPU peak limits the total guest budget. During reloads the provider also reserves the difference between the peak and current CUDA allocation against live headroom.

## Grants and provider identity

An invite permits guest jobs across the fabric. Each destination's operator grants permission to run workspace commands as that provider's OS user and selects the exported working directories with `--workspace NAME=DIR`. Run these commands against the running destination's `FABRIC_HOME`. Use the caller's ID from `fabric ls`.

```sh
fabric approve PROVIDER_ID --workspace-commands
fabric revoke PROVIDER_ID --workspace-commands
```

A joined destination requires the caller's TLS certificate, a current membership grant for that destination, and an approval for that certificate's key. Each provider runs its own workspace commands without an approval, so `fabric approve` with its own ID changes nothing and succeeds. Approvals survive destination restarts. On the seed, `fabric invite --out FILE --workspace-commands` combines enrollment with workspace approval for the seed itself.

Run `fabric revoke PROVIDER_ID` on the first provider. Revocation invalidates the member's previously issued grants for subsequent submissions. A job admitted before revocation can finish or be cancelled with its original credential. Other members keep their grants. Redeeming a new invite from the same provider replaces its member credential and preserves its provider ID.

The ID is the SHA-256 digest of the TLS public key in SPKI format. The key stays in the provider's state directory. The authority stores member credential digests. The seed operator can issue invites and revoke fabric membership through the seed's local Unix socket. Each provider operator can approve and revoke workspace access on their own provider through its local Unix socket. Administrative privileges are limited to those sockets.

## Restart and routed seeds

Use `fabric up` to restart the authority and `fabric join` to restart an enrolled provider. Pass its workspace options again. A joined provider can omit `--invite-file` once `FABRIC_HOME` holds its membership; the restart registers the current address with the saved authority.

`fabric service install` records `up` or `join`, including its options and `FABRIC_HOME`, and installs a per-user service that runs that command and restarts it on failure. On Linux it writes `~/.config/systemd/user/fabric.service` and runs `systemctl --user enable --now`. On macOS it writes `~/Library/LaunchAgents/fabric.plist` and loads it with `launchctl bootstrap gui/$UID`. The service uses the Node binary and CLI entry that ran the install. After the first join, a restart omits `--invite-file` and reuses the saved membership. `fabric service status`, `fabric service logs`, and `fabric service uninstall` inspect and remove it. When linger is off, install tells you to run `loginctl enable-linger` so a Linux user service survives logout. A wildcard listener checks its IPv4 addresses every 15 seconds. A member registers changes with the seed over authenticated HTTPS. A seed advertises its current endpoint and includes it in new invites. Existing sessions keep their connections.

If the seed connection fails before a request goes out, Fabric asks for its current port on the LAN and at the seed’s known IPv4 addresses, including Tailscale links. Discovery uses UDP port 47691. LAN multicast stays on the local network. The client verifies the enrolled TLS key before sending a credential. A new port needs no fresh invite. An offline seed or a different identity on the same host cannot authorize work.

Use `--no-announce` to turn off UDP replies. For a firewall that requires a fixed endpoint, set `--listen IPv4:PORT` before issuing invites.

Job admission checks the current grant with the authority and fails closed when the authority is unavailable. An active job's submitting credential can cancel that job during an authority outage. Joined workspace jobs also require the same TLS key for cancellation. A live registry keeps a previously verified workspace claim when its owner stops responding. A second claim makes the workspace ambiguous.

Wildcard listeners advertise physical interfaces on distinct subnets and an assigned Tailscale IPv4 address when the local Tailscale client confirms it. After discovery, Node clients and providers prefer a shared subnet, ranked by the slower of the two reported interface speeds when both are known. The same TLS pin applies to every address. If an alternate cannot establish pinned TLS, Fabric tries the next eligible address, then the primary. An explicit IPv4 bind advertises only that address.

Guest filesystem operations still use HTTPS. For an enrolled Wasm guest, the Node provider selects the route to the exporter on the guest's behalf. The grant and the guest's mount path stay the same.

## Local verification

Run `node demos/fabric/membership.mjs` after building. The demo runs the membership CLI entry points in three separate loopback processes, checks late enrollment and restart, and executes a guest job, in the native VM where the provider has one and in Wasm otherwise. It also checks receipt identity across four local guest runs, which requires the native VM backend. Each provider uses temporary state and an ephemeral HTTPS port.

