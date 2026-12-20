# Test packages in private copies and publish the results together

`fabric groups` gives each plan command its own native guest and writable checkout copy. Fabric publishes declared outputs only after every group succeeds. Use Groups when commands would collide on shared paths, such as two builds writing `dist/`, or when results must be all or none. Pick [fleet jobs](fleet-jobs.md) when commands can share one live directory. Pick [Span](../span.md) when one command's processes should share files while running.

The session below ran on December 14, 2026, at Fabric `19ec728b`, on two GX10s: alpha on `node-alpha` and beta on `node-beta`. It tested [T3 Code](https://github.com/pingdotgg/t3code) at `1aeee2d7` with its dependencies already installed. It is a functional check, so this page gives no times.

## What you need

- Two [enrolled providers](providers.md#enroll-a-second-machine) of one architecture, both listing `native-vm` in `fabric ls`. This session started each with `--no-announce --memory-floor-mib 20480 --memory-budget-mib 4096 --work-disk-mib 2048 --max-jobs 2`.
- Docker on the machine where you type `fabric groups`. Fabric exports the image there once and sends it to each provider.
- The checkout on a local disk. Every selected provider receives all of it, hidden files included. This one held 265,527 files in 5.4 GiB.
- On a Linux client, GNU `mv` with `--no-copy` or `/usr/bin/python3` with libc support for `renameat2`. Both publish the directory atomically without replacing an existing destination.

## Run two packages on two machines

Make a new private directory outside the checkout and work there:

```sh
work=$(mktemp -d "$HOME/fabric-groups.XXXXXX") && cd "$work"
```

Save this plan there as `plan.json`. Each group runs one package's tests with the Vite+ runner and the checkout's root config. Each writes its log to its own `/tmp`, prints the last lines on failure and exits 1, and copies the log to `/out` only on success.

```json
{
	"groups": [
		{
			"id": "contracts", "provider": "alpha", "cpus": 4, "memoryMiB": 3072,
			"command": ["sh", "-ec", "cd packages/contracts; cat /proc/sys/kernel/random/boot_id; df -T /tmp /workspace; NO_COLOR=1 ../../node_modules/.bin/vp test run --config ../../vite.config.ts --dir . --maxWorkers 2 > /tmp/tests.log 2>&1 || { tail -50 /tmp/tests.log; exit 1; }; cp /tmp/tests.log /out/tests.log; tail -10 /tmp/tests.log"],
			"outputs": [{"path": "tests.log"}]
		},
		{
			"id": "shared", "provider": "beta", "cpus": 4, "memoryMiB": 3072,
			"command": ["sh", "-ec", "cd packages/shared; cat /proc/sys/kernel/random/boot_id; df -T /tmp /workspace; NO_COLOR=1 ../../node_modules/.bin/vp test run --config ../../vite.config.ts --dir . --maxWorkers 2 > /tmp/tests.log 2>&1 || { tail -50 /tmp/tests.log; exit 1; }; cp /tmp/tests.log /out/tests.log; tail -10 /tmp/tests.log"],
			"outputs": [{"path": "tests.log"}]
		}
	]
}
```

Pin the image by digest, run the plan and read the published logs only when it succeeds:

```sh
image='docker.io/library/node:24.23-trixie@sha256:7d914ef53d195fe50cf52f47cf5c3db456b81979a83ebee005f89c88ec2a63e6'
status=0
fabric groups plan.json --image "$image" --workspace "$HOME/src/t3code" --out results --deadline 30m --json >groups.json || status=$?
echo "groups exit $status"
test "$status" = 0 && grep -h 'Tests ' results/*/tests.log
```

```text
groups exit 0
      Tests  142 passed (142)
      Tests  1288 passed | 2 skipped (1290)
```

- `groups.json` lists each group's provider, exit code, stdout and receipt in plan order, then `"published":true` and the absolute `--out` path. The session wrote its results to `$HOME/t3-results`.
- Alpha ran `contracts` and beta ran `shared`. Both guests booted the same root image, and their boot IDs differed. `df` showed `/` and `/tmp` as an overlay on each guest's own disk.
- Each log was published under its group's ID, and the checkout gained no `tests.log`.
- Both groups built the root image on first use, so the receipts say `"cache":"miss"`. Beta's root and its `/out` mount crossed the RoCEv2 link.
- The image's Node 24.23 ran these packages. T3 Code declares Node 26.14.0, so this shows only these two packages passing.
- `vp` printed a note that suggests `vpr test`. The plan calls the Vite+ built-in runner on purpose.

If either group fails, `fabric groups` exits 1 and publishes nothing. The failing group's `outcome.stdout` in `groups.json` ends with the last 50 lines of its log. The session did not exercise a failure.

## Plan rules

- Each group needs an `id` that is unique ignoring case, a `command` argv, `cpus`, `memoryMiB` and `outputs`.
- Declare every file the command leaves under `/out`. Fabric records each file's SHA-256 and checks any `sha256` you give.
- Omit `provider` to let the fleet choose. A top-level `"providers": ["alpha", "beta"]` limits the choice.
- `--out` must not exist yet. `--deadline` bounds the wait for admission.
- With `--workspace`, keep the checkout unchanged while Fabric copies it, keep `--out` and `FABRIC_HOME` outside it, and use an image that leaves `/workspace` unused.

A group can also publish selected edits to the checkout, and `--incremental` reuses an earlier copy. [Changes and incremental copies](../reference.md#give-each-group-a-private-checkout)

## Stop and clean up

Ctrl-C cancels a run, and a cancelled or failed run publishes nothing. Fabric never writes into the checkout. Copy out any results you want to keep, then remove the directory:

```sh
cd && rm -r "$work"
```

Each provider keeps the root image in its cache for the next run. [Why a group waits for its image](../../demos/fleet/README.md#when-a-job-waits-for-an-image)
