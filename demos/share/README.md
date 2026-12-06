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

`fabric share` stays until you interrupt it or run `fabric unshare`. Repeat `--allow` for each provider that may mount the export, or pass `--allow-all-members`. Without either, only guests on the exporting provider receive grants. With `--allow`, the exporting provider receives grants only if it is named too. `fabric run --preset fleet` does not yet take grants into account when it places a mount job, so a job placed on a provider without a grant is refused with `mount-denied · wrong recipient`. `--ttl` limits each grant. The default is 10 minutes.

A batch line can carry the same mount:

```json
{"command":"/bin/sha256sum","args":["/work/input.bin"],"mounts":[{"export":"fixtures","at":"/work","mode":"ro"}]}
```

A workspace command runs as a native process and cannot mount an export. File locks stay inside each guest.

What the checks cover, and what they do not:

- `--allow-all-members` covers members that join after the export is published, not only the members at that moment.
- Any member can list export names and modes. It cannot read or write an export without a grant.
- The exporting provider checks each file operation against the export, the recipient's TLS key, the mode, the expiry and current membership. The binding to one job is checked by the receiving provider before the guest starts.
- While the seed is unreachable, the exporting provider cannot confirm membership, so file operations fail with `EIO` and a running guest loses access to the mount until the seed returns.

```sh
fabric bench mount --across --rounds 3
```

`--local-providers 2` runs both arms on this machine. That record says `local-socket`. It is not a hardware result. The number does not show concurrent writers, lock behaviour, many small files, or a large transfer.
