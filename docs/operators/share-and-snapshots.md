# Share a directory, publish a snapshot and revoke it

The machine that owns a directory exports it with `fabric share`. A guest on any allowed provider mounts it with a grant that the exporting provider issues for that job only. Joining the fabric grants no files.

| Export kind | Command | Guests see | Use it for |
| --- | --- | --- | --- |
| Live | `fabric share DIR --as NAME` | The directory as it changes, read-write unless `--mode ro` | Outputs, and inputs that change |
| Snapshot | `fabric share DIR --as NAME --snapshot` | A private read-only copy, cached by each guest | Inputs that every job must see the same |

## What you need

The [two-provider lab](providers.md#start-a-two-provider-lab-on-one-machine), with its `fixtures` directory. Open a fourth host terminal in the lab directory for the share command, which runs in the foreground.

## Export a live directory

In terminal 4, export `fixtures` read-only and allow beta:

```sh
BETA_ID=$(FABRIC_HOME=$PWD/.a fabric ls | awk '$1 == "beta" {print $3}')
FABRIC_HOME=$PWD/.a fabric share ./fixtures --as fixtures --allow "$BETA_ID" --mode ro
```

The command prints the directory, the export name and its mode, then the providers that receive grants:

```text
Mount grants are issued to SHA256:0648007f…83b9, SHA256:6e0d7cbc…248b. Each job gets its own grant, valid for that job only.
```

The exporting provider always receives grants for its own export. Repeat `--allow ID` for each other provider, or pass `--allow-all-members` to include members that join later.

## Mount it from a job

In terminal 3:

```sh
FABRIC_HOME=$PWD/.a fabric run --preset fleet --mount fixtures:/work:ro -- sha256sum /work/input.bin
```

It prints `b61615b47ab1b62743b0642135c062e870cd335de57a22ebe88487911ebac4ef  /work/input.bin`.

- The receipt names the provider that ran the job, alpha or beta.
- When that provider is not the exporter, `transfers` lists the mount and the link that carried it. A mount on the exporter's own provider adds no transfer.
- The fleet places a mount job only on a provider that receives grants for every export it mounts.

| To mount from | Write |
| --- | --- |
| `fabric run --preset fleet` | `--mount fixtures:/work:ro` |
| A batch line | `"mounts":[{"export":"fixtures","at":"/work","mode":"ro"}]` |
| A span | `--mount fixtures:/work:ro` |
| A workspace command | Not possible. A workspace command cannot mount an export. |

To let guests write, share with `--mode rw` and mount without `:ro`.

## Publish a snapshot

Keep the source unchanged until the share prints a snapshot ID, because the copy is not atomic against writes. In terminal 4, press Ctrl-C to end the live export, then publish a snapshot:

```sh
FABRIC_HOME=$PWD/.a fabric share ./fixtures --as inputs --snapshot --allow "$BETA_ID"
```

It prints a line with the snapshot ID, a version 4 UUID. Your ID differs from this one:

```text
Mount this snapshot with --mount inputs@1b4e28ba-2fa1-4d3b-a3f5-ef19b5a7633b:/guest/path.
```

In terminal 3, set `SNAPSHOT` to your ID and mount it:

```sh
SNAPSHOT=1b4e28ba-2fa1-4d3b-a3f5-ef19b5a7633b
FABRIC_HOME=$PWD/.a fabric run --preset fleet --mount "inputs@$SNAPSHOT:/inputs" -- sha256sum /inputs/input.bin
```

It prints the same digest with the path `/inputs/input.bin`. A mount that names another ID is refused.

- Each guest mounts that version read-only and caches its names, attributes and pages.
- Edits to `fixtures` after the ID appears do not reach the snapshot.
- The job receipt includes the snapshot ID.
- To publish new bytes, share the directory again under a new name and use the new ID.
- Keep outputs on a separate writable export.

## Revoke access

| To stop | Do | Then |
| --- | --- | --- |
| One export | `FABRIC_HOME=$PWD/.a fabric unshare inputs`, or Ctrl-C in the share terminal | It prints `Stopped exporting "inputs".` and the share command exits |
| Each job's grant sooner | `--ttl 2m` on `fabric share` | Each grant expires after that duration. The default is 10 minutes and the maximum is 24 hours |
| A provider's membership | `fabric revoke ID` on the seed | Its grants stop working for new submissions |

After `unshare`, a job that mounts the export is refused before it starts:

```text
fabric: refused · mount-denied · unknown export inputs
```

## Stop and clean up

Run `fabric unshare NAME` or press Ctrl-C in the share terminal.

- The provider removes a snapshot's copy when its share ends. It reclaims copies left by a crash on its next start.
- A snapshot never changes the source directory.

## Share a directory without enrollment

Fabric's filesystem provider exports one directory over HTTP or HTTPS with a token, for Node and browser guests you boot yourself. The token gives full write access to the tree, so use a dedicated directory. [Filesystem provider setup](../../demos/fabric/workspace-shell.md#share-files-with-browser-and-node-guests)

`node scripts/filesystem-smoke.mjs` serves a temporary directory, mounts it in Node and Chromium guests and checks the writes from a host shell.

## Go further

- [What the share checks cover](../../demos/share/README.md), and `node demos/share/smoke.mjs` on loopback providers.
- `fabric bench mount --rounds 3` times a 1 MiB write and read through a mount on loopback providers.
