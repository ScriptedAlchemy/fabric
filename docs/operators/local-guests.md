# Run one command on this machine

`fabric run` boots a fresh Linux guest on this machine, runs one command and stops the guest. Use it for a test, a build step or a quick check that needs one machine. Pick [Span](../span.md) when the command's processes should use a second machine.

The output below came from `node-alpha`, a GX10, on December 14, 2026, at Fabric `ab02611f`. Hashes are shortened.

These examples keep project files out of the guest. Every run appears in `fabric ps`. See [project commands](../project-commands.md) for mounts and network access.

## What you need

[Install Fabric](../setup.md#install-a-pkgprnew-canary) and check the [host requirements](README.md#before-you-start). The verified portable example runs Wasm. A full preview includes the [native guest image](../setup.md#enable-native-project-images) for Apple Silicon and Linux ARM64 or x86-64. Only a [source build](../reference.md#native-linux-images-and-jobs) needs Docker to build the image.

The default `local` preset runs a native VM when available and a Wasm guest otherwise. The `portable` preset always runs Wasm.

## See what this machine can run

```sh
fabric doctor
```

```text
Node.js v24.23.0
Fabric 0.0.0 from the checkout at /home/you/fabric
wasm (emulated) ready. Kernel SHA-256 c80d…2335
native-vm (native) ready via kvm. Image SHA-256 2ffb…0d3d. Guest pages 4 KiB
```

`wasm` ready means the portable guest can boot. `native-vm` ready means this machine can boot a KVM guest from the image with that hash. On Apple Silicon, look for `ready via vz`. If the native guest is unavailable, the `native-vm` line gives the reason. The block leaves out one `Transport` line for each network address.

## Run one command

```sh
fabric run --no-project --cpus 1 --memory-mib 256 -- uname -a
```

```text
Linux fabric 6.12.120 #1 SMP PREEMPT Thu Jan  1 00:00:00 UTC 1970 aarch64 GNU/Linux
```

stderr ends with one line such as `fabric: exit 0 · my-mac native-vm · 0.8 s · fabric explain caea9fbc`. This page omits those lines. `fabric inspect JOB --json` or `--report-fd` gives the full receipt. The receipt for this run had `"backend":{"kind":"native-vm",…}` and `"bootMs":653.562194`, and the command returned in 0.81 seconds. A replay of the same command booted in 157 ms. If `local` falls back to Wasm, stderr includes the reason. [Read a receipt](diagnostics-and-benchmarks.md#read-a-receipt)

## Size the guest, pass input and set limits

```sh
fabric run --no-project --cpus 2 --memory-mib 1024 -- nproc
printf 'echo hello\n' | fabric run --no-project --cpus 1 --memory-mib 256 --stdin -- sh
fabric run --no-project --cpus 1 --memory-mib 256 --timeout 2s -- sleep 30
```

```text
2
hello
fabric: The command exceeded its 2s timeout. Pass --timeout to allow longer.
```

- `nproc` prints 2, the vCPU count of that guest.
- `--stdin` streams your input, and the guest sees EOF when it ends. The guest shell prints no prompt.
- The third command exits 1 after two seconds. A local native run defaults to one hour. For a longer build, use `fabric run --timeout 4h sh build.sh`.
- `--cwd`, `--env KEY=VALUE` and `--user` set the working directory, the environment and the user.
- Without `--cpus` a local run requests all CPUs available to the process. Without `--memory-mib` it requests 2048 MiB. The Wasm kernel and guest memory can limit the CPU count. A Wasm guest takes at most 2048 MiB.

## Use the portable guest

```sh
fabric run --preset portable --cpus 1 --memory-mib 256 -- uname -sm
```

The guest printed `Linux aarch64`, and the receipt had `"backend":{"kind":"wasm",…}`. The Wasm guest needs no hypervisor and emulates the CPU, so it runs the same everywhere and runs slower than a native VM.

## The stock guest has no tools and no network by default

```sh
fabric run --no-project --cpus 1 --memory-mib 256 -- node --version
fabric run --no-project --cpus 1 --memory-mib 256 -- sh -c 'ping -c 1 -W 1 127.0.0.1; echo local:$?; ping -c 1 -W 1 1.1.1.1; echo net:$?'
```

```text
fabric: node: command not found
```

```text
64 bytes from 127.0.0.1: seq=0 ttl=64 time=0.023 ms
ping: sendto: Network is unreachable
local:0
net:1
```

The first command exits 127 because the stock guest has BusyBox and no Node runtime. The second block shows four of the eleven lines `ping` printed. Guests are isolated unless an explicit placement requests `--network direct` and the provider has opted in with `--allow-guest-network`. To run your own tools, [boot a guest from your image](images-and-roots.md).

## Stop and clean up

Each run stops its guest when the command ends, and Ctrl-C cancels it. A native guest writes outside its mounts to a [work disk](../reference.md#work-disks) that Fabric removes when the guest stops. When this machine cannot make that disk, `fabric run` reports why and names `--preset portable`.
