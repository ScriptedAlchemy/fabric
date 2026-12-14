# Run in your own image or root filesystem

`--image` starts a native VM from a Docker image. `--root` starts one from an uncompressed tar of a root filesystem. Use either one to bring your own toolchain while the guest reads and writes a live directory on the host.

## What you need

- `fabric doctor` reports `native-vm` as ready. See [Local and portable guests](local-guests.md#what-you-need). The portable preset refuses `--image` and `--root`.
- For `--image`, a local Docker daemon. Fabric uses local images, including ones you built, and pulls a missing reference.
- For `--root`, no Docker. Any uncompressed tar works, such as one that `docker export` writes.

## Run a Docker image against your checkout

In a host terminal, from the directory you want the guest to see:

```sh
fabric run --image debian:bookworm-slim --mount .:/work:ro --cwd /work -- ls
```

The guest lists your directory. The first run builds a read-only disk image under `FABRIC_HOME/roots`. Run the command again and it reuses that image. The receipt shows both:

| Run | Receipt has |
| --- | --- |
| First | `"root":{"sha256":…,"cache":"miss","buildMs":…}` |
| Later | `"root":{"sha256":…,"cache":"hit"}` |
| Both | `root.image.reference`, `root.image.identity` and `root.image.platform`, which name the image Fabric used |

For your own project, build an image with its tools and dependencies, and install the dependencies outside `/work`. Then drop `:ro` so the tests can write:

```sh
fabric run --image my-project:deps --mount .:/work --cwd /work -- pnpm test
```

These rules apply to a live mount:

- A mount source is `.`, `./directory` or an absolute path. It is writable unless you append `:ro`.
- The mount hides any image files at its destination.
- Writes to the root overlay use the guest's private disk space and disappear when the VM stops. The guest still uses reclaimable RAM for cached files. [Work disks](../reference.md#work-disks)
- On macOS, files owned by your user appear as owned by root in the guest. On Linux, the guest sees the host's numeric owners.
- Fabric applies the image's environment, working directory and user. Override them with `--env`, `--cwd` and `--user`. A command after `--` replaces the image's entrypoint and command.

## Run from a root tar

```sh
docker create --name fabric-root debian:bookworm-slim
docker export fabric-root -o root.tar
docker rm fabric-root
fabric run --root root.tar -- cat /etc/os-release
```

The guest prints Debian's `os-release`. The first run builds the image, and later runs of the same archive reuse it by path, size and modification time. Replacing the archive builds a new image and removes the old one. Live `--mount` paths work the same way as with `--image`.

## Send the image to another provider

With [enrolled native providers](providers.md), add `--preset fleet`:

```sh
fabric run --preset fleet --image debian:bookworm-slim -- uname -m
fabric run --preset fleet --root root.tar --deadline 5m -- uname -m
```

- The job can land on any native provider of the image's platform, including the one on this machine.
- The fleet preset refuses path mounts. Mount a [Fabric export](share-and-snapshots.md) by name, such as `--mount fixtures:/work:ro`.
- Fabric exports the image once for the platform its native providers run, and keeps the archive in `FABRIC_HOME/image-archives`. With providers of several platforms, pass `--platform linux/arm64` or `--platform linux/amd64`.
- The first use uploads the archive to the chosen provider. Later runs of the same content send no root bytes to that provider.
- `--deadline` bounds the wait for a provider. Raise it for a large first upload. `--timeout` starts at guest admission.

## Stop and clean up

Each run stops its VM when the command ends. To drop cached images, wait until no run is using them, then remove the cache directories:

```sh
rm root.tar
rm -rf "${FABRIC_HOME:-$HOME/.fabric}/roots" "${FABRIC_HOME:-$HOME/.fabric}/image-archives"
```

Providers manage their own cache. Each counts stored images against a 64 GiB cap, keeps 10 GiB free on the cache filesystem and reclaims the least recently used idle images.

## Go further

- [How the root image is built and what it keeps](../reference.md#native-linux-images-and-jobs).
- [Prepare a root from Node](node-and-federation.md#run-a-native-vm-job) with `prepareRoot()` and `runNativeJob()`.
- [Why a group waits for its image](../../demos/fleet/README.md#when-a-job-waits-for-an-image).
