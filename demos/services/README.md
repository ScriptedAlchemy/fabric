# Importing services and compute with Module Federation

The Python and Node services are **separate remotes**. Each has a Node script container and a browser ES module container, with its own manifest and content-hashed assets. A consumer can register either remote, both, or two different deployments. The examples use ordinary guest CPython and Node.js binaries.

| Import | What the caller gets |
| --- | --- |
| `python_service/machine` | `boot(options)` starts a fresh Linux VM. Use `vm.exec()` for your own command. A compatible Unkernel root image can be supplied through `distro`. |
| `python_service/startup` | `install(vm)` unpacks the publisher's read-only runtime archive into that VM. `start(vm)` installs and starts the example HTTP service. `launch(options)` boots a fresh machine and starts the service. |
| `node_service/state` | `resume(options)` downloads this publisher's checkpoint and returns an independent VM with the captured service process. Open a new connection with `vm.fetch()`. |
| `spark_a/compute` | `open(credentialFor)` resolves the advertised endpoint. The returned client queries live capabilities and submits work to the provider. |

With these names registered in an ordinary Federation host, the following runs the caller's Python program and resumes a separate Node service.

```js
const machine = await federation.loadRemote("python_service/machine");
const python = await federation.loadRemote("python_service/startup");
const vm = await machine.boot({ memoryMiB: 512 });
try {
  await python.install(vm);
  const answer = await vm.exec("/runtime/lib/ld-linux-aarch64.so.1", [
    "--library-path", "/runtime/lib", "/runtime/bin/python3.11", "-S", "-c", "print(6 * 7)",
  ], { env: { PYTHONHOME: "/runtime" } });
  console.log(answer.stdout);
} finally { await vm.stop(); }

const state = await federation.loadRemote("node_service/state");
const node = await state.resume();
try {
  console.log(await (await node.fetch("http://127.0.0.1:8080/")).json());
} finally { await node.stop(); }
```

The default build exposes the machine. Set `UNKERNEL_REMOTE_NAME` to name a deployment, `UNKERNEL_STARTUP_FILE` to publish an ordinary JS module as `./startup`, and `UNKERNEL_STATE_FILE` to publish a compatible checkpoint as `./state`. Rsbuild emits the snapshot as a separate resource. Importing the startup module or discovering the service does not download the checkpoint. Restore uses the publisher's kernel build. External disks, mounts and devices must match the saved VM. This example puts the runtime in guest RAM and detaches its installation mount before saving.

## Run the Python and Node trial

From the repository root, with a built subtree kernel and Docker available, prepare ARM64 Linux runtimes. The host running the smoke test needs Node and Chromium. It does not need a local Python or Node installation for the **guest** services.

```sh
archives=$(mktemp -d)
docker run --rm --platform linux/arm64 -v "$PWD/demos/services:/src:ro" -v "$archives:/out" \
  node:26.13.1-bookworm sh /src/runtime-archives.sh
CHROME_CHANNEL=chrome npm run test:services -- "$archives"
```

The test builds each publisher, launches its service, sends one request, takes a checkpoint, and builds the remote with its saved state. Separate HTTP servers host the two remotes. The test executes a custom command, cold-starts the service and resumes it on Node from disk and HTTP, and on Chromium over HTTP. It checks the original process ID, random instance UUID and request counter. Each test VM is stopped. The generated builds and checkpoints are temporary, and the two runtime archives remain in the supplied directory for reuse.

## Discover a compute layout

Set `UNKERNEL_PROVIDER_URL` when building the named remote to publish `./compute`. An HTTP(S) URL or a manifest-relative path on an HTTP deployment identifies the provider. The host chooses credentials for the resolved origin. A disk manifest can advertise an absolute provider URL. Browser callers also need the provider to allow their origin.

Register the runtime plugin `fabricDiscovery(onRemote)` to observe expose names in Federation's manifest snapshots. Use `preloadRemote` to discover registered manifests or let discovery happen on a normal import. A snapshot here is Federation's manifest metadata. Guest RAM is downloaded only by the saved-machine API.

```js
const open = async name => (await federation.loadRemote(name + "/compute")).open(origin => credentials.get(origin));
const [sparkA, sparkB, mac] = await Promise.all(["spark_a", "spark_b", "mac"].map(open));
const local = await mac.run("uname", ["-m"], { hosts: 1 });
const distributed = await sparkA.run("cat", ["/sys/devices/system/cpu/online"], {
  cpus: 40, peers: [{ url: sparkB.url, cpus: 20 }],
});
```

Each physical provider has its own remote name, manifest, API origin and credential. The [discovery consumer](../fabric/discover.mjs) accepts a JSON registry mapping each name to `{ entry, origin, tokenFile }`. Passing `--each` starts a separate Linux guest on every provider. Passing `--batch` measures six independent SHA-256 guest jobs across the available hosts. Explicit selection sends the selected peer origins to the primary. The primary must implement authenticated `GET /v1/advert` and trust that origin before the client submits the job. Earlier servers can serve single-host jobs; explicit peer selection fails closed.

The three-provider trial ran a 20-vCPU guest independently on each physical machine. The separate coherent-guest trial used two preconfigured Spark endpoints, negotiated both RDMA channels and booted Linux with CPUs 0–39 and 2 GiB of configured RAM. That run predates explicit per-job peer selection. A three-provider guest has also run across both Sparks and the wired Mac. Linux brought CPUs 0–2 online, and three pinned threads incremented one heap counter to 3,072. With one idle task per 64 KiB fabric page, the same three providers offered 20 cores each. A 2 GiB guest reported CPUs 0–59 and released every provider after the shell command. [60-vCPU run](../cluster/results/mixed-sixty.json)

A running service can admit a new compute provider into a named slot declared at boot. The provider starts the reserved vCPUs and joins the existing guest memory. To relocate the service, save with `vm.snapshot({ stop: true })` and resume with the same kernel, guest CPU count, RAM size and compatible disks. The destination may place the guest’s online vCPUs on different hosts. [CPU admission and reservations](../../README.md#boot-more-than-16-vcpus)

Six independent unmodified guest commands each hashed 64 MiB. Alternating one Spark, all three providers twice, and one Spark again gave 14.39 seconds mean on Spark A and 5.08 seconds across both Sparks and the wired Mac. Each physical host finished two jobs in each three-provider run. Inputs were generated inside each guest; this measures compute placement for independent jobs with small inputs and outputs. [Trial results](../cluster/results/physical-batch.csv).

A provider started with `--concurrency 4` can run four independent one-vCPU jobs at once when it has four free cores. Set `options.cpus` on each batch job, or run the single-Mac discovery example with `FABRIC_TRIAL_CPUS=1`. A job that omits its CPU count takes the provider’s available core budget. On one Mac, eight fresh guests each hashed 64 MiB. Using the available slots reduced median batch time from 23.37 to 5.92 seconds across five paired runs. [Measurements](../cluster/results/provider-batch-slots.json)

The [subtree software-pager experiment](../fabric/user-page-grants.md) exercises a different case: a single guest on the Mac pauses at a user-page access and obtains the bytes from a Spark.


A three-host checkpoint captured a long-running shell with a random value in process memory. Its Linux boot ID and PID 102 survived both a restore with Spark B and the Mac exchanging CPU assignments and a restore entirely on macOS. The 32,442,770-byte snapshot transferred over mutually authenticated HTTPS. The reassigned guest answered in 3.61 seconds. [Trial driver](../fabric/coherent-group.mjs) · [Hardware results](../cluster/results/checkpoint-layouts.csv)
