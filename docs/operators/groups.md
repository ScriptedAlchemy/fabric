# Run separate builds and publish verified results

`fabric groups` runs each command of a plan in its own native guest from one image. Each guest has a private writable root, its own `/tmp` and its own local sockets. Fabric publishes the declared outputs together, and only after every group succeeds and every output passes its check.

Use groups when commands can run apart but would collide on shared paths, such as two builds that both write `dist/`. Keep processes that share live state in one group. For one command whose children share files across guests, use [Span](../span.md#open-a-span).

## What you need

- The [two-provider lab](providers.md#start-a-two-provider-lab-on-one-machine), with `native-vm` listed for both providers in `fabric ls`. Groups run only in native guests of one architecture.
- A Docker image with a shell and `cat`. This page uses `debian:bookworm-slim`.
- On a Linux client, GNU `mv` with `--no-copy`.

## Run two groups

In terminal 3, save this plan as `groups.json`. Both groups write the same temporary path, and neither sees the other's file.

```json
{
	"groups": [
		{
			"id": "first", "provider": "alpha", "cpus": 1, "memoryMiB": 512,
			"command": ["/bin/sh", "-ec", "echo 0 >/tmp/same; cat /tmp/same >/out/proof"],
			"outputs": [{"path": "proof", "sha256": "9a271f2a916b0b6ee6cecb2426f0b3206ef074578be55d9bc94f6f3fe3ab86aa"}]
		},
		{
			"id": "second", "provider": "beta", "cpus": 1, "memoryMiB": 512,
			"command": ["/bin/sh", "-ec", "echo 1 >/tmp/same; cat /tmp/same >/out/proof"],
			"outputs": [{"path": "proof", "sha256": "4355a46b19d348dc2f57c046f8ef63d4538ebb936000f3c9ee954a27460dd865"}]
		}
	]
}
```

Run it and read the published files:

```sh
FABRIC_HOME=$PWD/.a fabric groups groups.json --image debian:bookworm-slim --out results --deadline 12m --json
cat results/first/proof results/second/proof
```

The second command prints `0` and `1` on separate lines. Each group wrote its own `/tmp/same`.

- The `--json` report lists each guest's provider, outcome and timings in plan order.
- `results` must not exist yet. Fabric refuses an existing output path.

A plan follows these rules:

- Each group needs a unique `id` ignoring case, a `command` argv, `cpus`, `memoryMiB` and `outputs`.
- Declare every file the command writes under `/out`. Fabric computes each file's SHA-256 and checks any `sha256` you supply.
- Omit `provider` to let the fleet choose. A top-level `"providers": ["alpha", "beta"]` limits scheduling to those providers.
- `--deadline` bounds the wait for admission.

## Give each group a private checkout

`--workspace DIR` copies a directory into every guest at `/workspace` and starts each command there. Each guest writes to its own copy.

```sh
mkdir checkout
echo original > checkout/message.txt
```

Save this plan as `edit.json`:

```json
{
	"groups": [
		{
			"id": "edit", "cpus": 1, "memoryMiB": 512,
			"command": ["sh", "-ec", "echo edited >>message.txt"],
			"changes": ["message.txt"], "outputs": []
		},
		{
			"id": "check", "cpus": 1, "memoryMiB": 512,
			"command": ["sh", "-ec", "cat message.txt >/out/original"],
			"outputs": [{"path": "original"}]
		}
	]
}
```

```sh
FABRIC_HOME=$PWD/.a fabric groups edit.json --workspace ./checkout --image debian:bookworm-slim --out ./results-edit --deadline 12m --json
cat results-edit/check/original
cat results-edit/edit/.fabric-changes.json
cat checkout/message.txt
```

| File | Holds | Shows |
| --- | --- | --- |
| `results-edit/check/original` | `original` | The `check` group read the starting version, not the other group's edit |
| `results-edit/edit/.fabric-changes.json` | `message.txt` with its `before` and `after` entries | The change the `edit` group selected. `.fabric-changes.bin` beside it holds the new file contents. |
| `checkout/message.txt` | `original` | Fabric never writes edits back into the source directory |

Follow these rules for the source directory:

- Keep it unchanged while Fabric captures it.
- Keep `--out` and `FABRIC_HOME` outside it.
- Use an image that leaves `/workspace` unused.
- Choose a directory you are willing to share. Every selected provider receives all of it, including hidden files.

## Repeat builds with small edits

Add `--incremental` to `--workspace DIR` on a local filesystem with stable inode numbers and fine-grained change times. Later runs reuse the cached copy and send up to 128 changed regular files with each job. Larger changes, new or removed paths and permission changes trigger a full capture.

## Stop and clean up

Press Ctrl-C to cancel a run. A cancelled or failed run publishes nothing. Remove the outputs and inputs when you are done:

```sh
rm -rf results results-edit checkout groups.json edit.json
```

## Go further

- [Change manifest format, snapshot rules and incremental limits](../reference.md#give-each-group-a-private-checkout).
- [Plan fields, providers and output checks](../reference.md#run-independent-commands-across-hosts).
- [Why a group waits for its image](../../demos/fleet/README.md#when-a-job-waits-for-an-image).
- [A build, browser, install and test example](../../native/span/mix-work/README.md#compare-independent-fleet-guests).
