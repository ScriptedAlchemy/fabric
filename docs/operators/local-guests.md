# Run a command in a local guest

`fabric run` boots a fresh Linux guest on this machine, runs one command and stops the guest. The guest is a native VM when this machine can run one, and a Wasm guest otherwise.

| Preset | Backend | Use it when |
| --- | --- | --- |
| `local`, the default | Native VM, or Wasm with the reason in the receipt | You want the fastest guest this machine offers |
| `portable` | Wasm, always | You want the same guest on every host and in the browser |

The `fleet` preset sends the job to an enrolled provider, which can be the one on this machine. See [Fleet run and batch](fleet-jobs.md).

## What you need

- A [built checkout or installed package](README.md#before-you-start).
- For a native VM on a Mac, Apple Silicon. `npm run build` builds and signs the Virtualization.framework helper.
- For a native VM on Linux, the QEMU system emulator for your architecture, util-linux `setpriv` and read and write access to `/dev/kvm`. Add your user to the `kvm` group rather than running Fabric as root.
- For either native host, the guest image. Build it once with Docker:

```sh
scripts/build-native-vm-image.sh arm64
```

## Check what this machine can run

In a host terminal:

```sh
fabric doctor
```

`fabric doctor` reports each backend. On a Mac with the native VM image built, it prints:

```text
Node.js v26.12.1
Fabric 0.0.0 from the checkout at /path/to/checkout
wasm (emulated) ready. Kernel SHA-256 62dcd1f5…561ea
native-vm (native) ready via vz. Image SHA-256 ca3a57ae…251270. Guest pages 4 KiB
```

Your version, path and digests differ. Without the image, the `native-vm` line names what is missing and the command that builds it. Until then, `fabric run` falls back to Wasm.

## Run one command

```sh
fabric run -- uname -a
fabric run --preset portable -- uname -sm
```

Each run prints the command's output on stdout and a receipt on stderr. The second command prints `Linux aarch64`. A receipt looks like this, shortened:

```text
fabric: receipt {"job":"caea9fbc-…","provider":{"id":"SHA256:600d…","name":"my-mac"},…,"backend":{"kind":"native-vm","cost":"native","hypervisor":"vz",…},…}
```

| Check | Expect |
| --- | --- |
| `backend.kind` | `native-vm` or `wasm` |
| `fallback` | Present on a Wasm receipt from the `local` preset. It says why the native VM was not used. |

The [hello demo](../../demos/hello/README.md) explains each receipt field.

## Size the guest, pass input and set limits

```sh
fabric run --cpus 2 --memory-mib 1024 -- nproc
printf 'hello\n' | fabric run --stdin -- cat
fabric run --timeout 30s -- sleep 5
fabric run --report-fd 3 -- uname -m 3>report.txt
```

| Flag | Does | In the example |
| --- | --- | --- |
| `--cpus N`, `--memory-mib N` | Size the guest. Without them a guest gets 2048 MiB. A Wasm guest takes at most 2048 MiB. | `nproc` prints `2`, the guest's vCPUs |
| `--stdin` | Streams your input into the command. The guest sees EOF when the input ends. | `cat` prints `hello` |
| `--timeout DURATION` | Stops the command after a duration in `ms`, `s`, `m` or `h`. A local native run stops after one hour without it. | `sleep 5` finishes inside its 30 seconds |
| `--report-fd FD` | Writes the report lines to an open descriptor of 3 or higher and leaves stderr to the command | `report.txt` gets the receipt line |
| `--cwd`, `--env KEY=VALUE`, `--user` | Set the working directory, the environment and the user. Repeat `--env` for several variables. | |

`report.txt` holds text lines, not bare JSON. Each line starts with `fabric: `, and a fallback notice can come before the receipt. To get the JSON alone:

```sh
sed -n 's/^fabric: receipt //p' report.txt
```

To type commands into the guest, run `fabric run --stdin -- sh`. The guest shell has no prompt. Press Ctrl-D to end it.

## Stop and clean up

Each run stops its guest when the command ends. Press Ctrl-C to cancel a run. A guest's writes outside a live mount disappear when it stops, so there is nothing to remove.

## Go further

- [Use a Docker image or a root tar](images-and-roots.md) for your own toolchain.
- [Run the same command from Node](node-and-federation.md#run-a-command-from-node).
- [Boot guests larger than 16 GiB](cpu-and-snapshots.md#boot-a-large-guest).
