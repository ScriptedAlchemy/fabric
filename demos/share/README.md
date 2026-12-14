# Share a directory with a guest on another machine

Build the checkout, then run the loopback smoke from the repository root.

```sh
node demos/share/smoke.mjs
```

The smoke starts two providers. The first exports a directory. A guest on the second reads that file, writes another, and prints a digest. The smoke hashes both files on the exporting machine and requires the same digest.

On enrolled machines, export from the machine that owns the directory. A job on another machine can mount it only with a grant that exporting provider issues for that export, that provider, that job, a mode, and an expiry. The grant is bound to the recipient's TLS key. Membership does not grant the files.

```sh
fabric share ./fixtures --as fixtures --allow PROVIDER_ID --mode rw
fabric run --preset fleet --mount fixtures:/work:ro -- sha256sum /work/input.bin
fabric unshare fixtures
```

`fabric share` stays until you interrupt it or run `fabric unshare`. Repeat `--allow` for each provider that may mount the export, or pass `--allow-all-members`. The exporting provider always receives grants for its own export. `fabric run --preset fleet` and `fabric batch` place a mount job only on a provider that receives grants for every export it mounts. The job waits for one of those providers to have room, and is refused before it starts when no ready provider receives grants. `--ttl` sets how long each job has to bind its mount. The default is 10 minutes, and a mount that has bound keeps working after that.

A batch line can carry the same mount:

```json
{"command":"/bin/sha256sum","args":["/work/input.bin"],"mounts":[{"export":"fixtures","at":"/work","mode":"ro"}]}
```

A workspace command runs as a native process and cannot mount an export. Fabric coordinates advisory record locks at the export owner.

What the checks cover, and what they do not:

- `--allow-all-members` covers members that join after the export is published, not only the members at that moment.
- Any member can list export names, modes and recipients. It cannot read or write an export without a grant.
- The exporting provider binds the grant to the recipient's TLS identity, the export, the job, the mode and the expiry. A binding needs a live decision from the seed.
- The exporting provider checks established access against a membership view at most one second old. If the seed stops responding, the mount closes when its lease expires.
- A Node guest uses its provider's peer session for mounted files. The session uses RoCEv2 on a shared link and pinned TLS when it cannot open that link.

```sh
fabric bench mount --across --rounds 3
```

Without `--across`, `fabric bench mount` starts two loopback providers on this machine and runs both arms on them, the guest beside the export and the guest on the other provider. That record says `local-socket`. It is not a hardware result. Each round writes and reads 1 MiB through the mount over pinned TLS, and the exporting host checks the guest's digest. The number does not show concurrent writers, lock behaviour, many small files, or a large transfer.
