# Run a repository test suite in a native Linux guest

Build a native image and verify that `fabric doctor` reports the native VM ready.
Prepare a trusted, uncompressed Linux root filesystem tar for the host architecture.
Include the checkout, test dependencies, and any test runtimes needed offline. The
archive must have `bin/sh`, `usr/bin/env`, and `etc` at its root. For example,
`docker export` can export a prepared container whose checkout and dependencies
live in its writable layer. Docker excludes mounted volumes from its export.

Keep the archive in a private directory dedicated to the archive. Fabric mounts
that entire directory read-only. From the built Fabric checkout, run a test
command with the archive path, vCPU count, guest RAM in MiB, timeout in
milliseconds, and working directory inside the archive.

```sh
node demos/guest-suite/run.mjs /path/to/private/root.tar 12 24576 1800000 /work ./test.sh
```

The guest unpacks the archive into tmpfs and runs the command in a chroot with
loopback available. The tmpfs has the Linux default limit of half the guest
RAM. Leave room for the running tests. Output streams back to the caller.
Standard error carries
the guest memory high-water sample and a JSON receipt with the image digest,
exit status, and timings. The memory figure samples `MemTotal - MemAvailable`
once per second and includes tmpfs. Elapsed time includes image verification,
boot, unpacking, command execution, and teardown. The VM discards changes on
exit, including test reports. Emit any results you need on stdout or stderr.
The command starts as root. A permission-sensitive suite can switch to an
unprivileged user after preparing its writable directories. Suites that check
orphan-process cleanup can include a subreaper in the archive
and pass it as the command, for example `/usr/local/bin/tini -s -g -- ./test.sh`.

On Linux, the same script can stage the archive in a network-isolated container
for a baseline. Use the same CPU allocation and test command. The container
needs `SYS_ADMIN` for its private mounts. The guest memory line reads the host
kernel's memory totals when run in Docker, so use it only for VM measurements.

```sh
docker run --rm --network none --cap-add SYS_ADMIN --security-opt apparmor=unconfined \
  --cpuset-cpus 0-11 --memory 24g --shm-size 1g \
  --mount type=bind,source=/path/to/private,target=/input,readonly \
  alpine:latest sh -ec "$(cat demos/guest-suite/run-in-root.sh)" suite \
  /input/root.tar /work ./test.sh
```

Time the test command inside both environments for a comparison that excludes
archive preparation and boot.

`fabric run` currently lacks a native host-directory attachment, a reusable
root filesystem, and provider-side staging for those inputs. This demo calls
the public guest API on the Linux or macOS host that boots the VM.
