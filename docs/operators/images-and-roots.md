# Run your own image against a live checkout

`fabric run --image` boots a native VM on this machine from a Docker image. `--root` boots one from an uncompressed root filesystem tar. A `--mount` path is a live host directory, so the guest reads edits and writes reach the host disk. Use this when one guest with your toolchain is enough. Pick [fleet jobs](fleet-jobs.md) to send the same image to another machine. Pick [Span](../span.md) when one command should use two machines.

The session below ran on `node-alpha`, a GX10, on December 14, 2026, at Fabric `19ec728b`. It tested [T3 Code](https://github.com/pingdotgg/t3code) at `1aeee2d7`, with dependencies installed, in `~/src/t3code`. It is a functional check, so this page gives no times.

## What you need

- `fabric doctor` lists `native-vm` as ready. The portable preset refuses `--image` and `--root`. [Local guests](local-guests.md#what-you-need)
- For `--image`, a local Docker daemon. Fabric uses a local image and pulls a missing reference. `--root` needs no Docker.
- `FABRIC_HOME` on a local disk that can hold [work disks](../reference.md#work-disks): ext4 or XFS on Linux, APFS on a Mac. The guest's root overlay, `/tmp` and home live on its work disk and vanish when the guest stops.

## Test two packages from your image

Work in a new private directory, so the logs overwrite nothing. Pin the image by digest. Run one package at a time, and stop at the first failure with its output on screen:

```sh
work=$(mktemp -d "$HOME/fabric-image.XXXXXX") && cd "$work" && {
	image='docker.io/library/node:24.23-trixie@sha256:7d914ef53d195fe50cf52f47cf5c3db456b81979a83ebee005f89c88ec2a63e6'
	status=0
	for pkg in shared contracts; do
		fabric run --image "$image" --mount "$HOME/src:/work" --cwd "/work/t3code/packages/$pkg" --cpus 4 --memory-mib 3072 \
			--timeout 15m --env NO_COLOR=1 -- sh -ec 'df -T /tmp /work; exec ../../node_modules/.bin/vp test run --config ../../vite.config.ts --dir . --maxWorkers 2' \
			>"$pkg.out" 2>"$pkg.err" || { status=$?; echo "$pkg exit $status"; tail -n 20 "$pkg.out" "$pkg.err"; break; }
		grep 'Tests ' "$pkg.out" || { status=$?; break; }
	done
	(exit "$status")
}
```

```text
      Tests  1288 passed | 2 skipped (1290)
      Tests  142 passed (142)
```

Each `.out` file starts with the guest's view of its disks:

```text
Filesystem     Type    1K-blocks      Used Available Use% Mounted on
overlay        overlay   1959784        52   1943348   1% /
fabric0        9p      959784800 566664624 344291952  63% /work
```

The session set `FABRIC_WORK_DISK_MIB=2048`, so the overlay was about 2 GiB. Without that variable, each guest gets the 8,192 MiB default.

- `/tmp` is on the guest's own overlay, so its temporary files stay private. `/work` is the live `~/src` over 9P.
- The first run printed `fabric: building a root image from docker.io/library/node:24.23-trixie@…` and its receipt had `"cache":"miss"`. The second reused the image, `"cache":"hit"`. Both receipts name the image reference, its identity and `linux/arm64`.
- `vp` printed a note that suggests `vpr test`. The command calls the Vite+ built-in runner on purpose.
- The image's Node 24.23 ran these packages even though T3 Code declares Node 26.14.0. This run is not a compatibility claim.

## Edit on the host, read in the guest

`mktemp` makes a new directory beside the checkout, so the marker replaces no file of yours:

```sh
mark=$(mktemp -d "$HOME/src/fabric-edit.XXXXXX") &&
file=${mark#"$HOME/src/"}/check.txt &&
echo 'saved at 1' > "$HOME/src/$file" &&
fabric run --image "$image" --mount "$HOME/src:/work" --cwd /work --cpus 1 --memory-mib 512 -- cat "$file" &&
echo 'saved at 2' > "$HOME/src/$file" &&
fabric run --image "$image" --mount "$HOME/src:/work" --cwd /work --cpus 1 --memory-mib 512 -- cat "$file" &&
fabric run --image "$image" --mount "$HOME/src:/work:ro" --cwd /work --cpus 1 --memory-mib 512 -- sh -c "echo x >$file"
```

The guests printed `saved at 1` and then `saved at 2`. With `:ro` the write failed with `Read-only file system`, `fabric run` exited 2 and the host file still read `saved at 2`. The recorded session wrote its marker inside the checkout.

- A mount source is `.`, `./dir` or an absolute path, writable unless you add `:ro`. It hides any image files at its destination.
- Fabric applies the image's environment, working directory and user. `--env`, `--cwd` and `--user` override them, and the command after `--` replaces the entrypoint.
- On Linux the guest sees the host's numeric owners. On macOS your files appear owned by root.

## Boot from a root tar

Export a disposable container to a tar, remove the container even when the export fails, then boot the tar:

```sh
id=$(docker create "$image" true) &&
	{ docker export -o exported.tar "$id"; status=$?; docker rm "$id" >/dev/null; test "$status" = 0; } &&
	fabric run --no-project --root exported.tar --cpus 1 --memory-mib 512 -- cat /etc/os-release
```

The guest printed `PRETTY_NAME="Debian GNU/Linux 13 (trixie)"` and nine more lines. Later runs of the same tar reuse its image by path, file identity, link count, size, modification time and change time, and replacing the tar builds a new one. Live `--mount` paths work as with `--image`.

## Stop and clean up

Each run stops its VM when the command ends, and Ctrl-C cancels it.

```sh
cd && rm -r "$work" "$mark"
```

A local run keeps the images it builds under `FABRIC_HOME/roots` for the next run. Keep `FABRIC_HOME` itself. It also holds this machine's identity and enrollment. [Cached images](../reference.md#four-presets) · [Native Linux images](../reference.md#native-linux-images-and-jobs) · [Prepare a root from Node](node-and-federation.md#run-a-native-vm-job)
