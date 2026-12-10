# One command across machines from a program

[`span.mjs`](span.mjs) is a Node program that imports `unkernel_remote/span` from the Fabric remote, as
[the consumer demo](../consumer/README.md) imports `unkernel_remote/machine`. It opens a span of one guest per
provider with five vCPUs each and runs one command that starts 40 hashing jobs as separate processes. The origin
guest keeps jobs while it has a free vCPU and starts the rest in another member. The program checks every digest,
prints how many jobs started on each other member and runs a second command on the same booted guests. Then it
closes the span and prints each member's report.

Build the checkout, then run the loopback smoke from the repository root.

```sh
node demos/span/smoke.mjs
```

The smoke starts two providers on this machine, serves the remotes over HTTP and runs the program against the Node
remote's manifest URL. It leaves the backend to `openSpan`, which uses native VM guests on an ARM64 provider that
offers them and Wasm guests otherwise. The program loads the span agent from `span/` beside the remote and checks it against
`span/manifest.json`.

On enrolled machines, run it against any running provider. `fabric open --no-browser` prints an origin that serves
the remotes.

```sh
FABRIC_HOME=~/.fabric node demos/span/span.mjs http://127.0.0.1:41235/node/mf-manifest.json
```

`PROVIDERS=alpha,beta` selects members, the first being the origin. `BACKEND=native-vm` pins the backend.
`JOBS` and `JOB_MIB` set the work. A program needs a provider running on its own machine, because members are
submitted with that provider's enrollment. A browser page cannot open a span.
