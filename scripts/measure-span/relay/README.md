# Measure Span process streams for issue 59

New samples record `setup.streamPath` as `provider-tls`. The `relay` arm sends full output over the provider link. The `digest` arm sends the compact digest from the placed process. The [historical relay record](../../../demos/cluster/results/span-process-relay-issue-59-2026-12-14.json) predates direct streams and keeps its original samples.

Use three physical hosts. Run the caller and its enrolled provider on one host and one guest provider on each of the other two. Keep the caller on its wired LAN and let the guest providers advertise their direct links. Use the same ARM64 KVM image on both guest hosts and in the caller checkout for digest verification.

Use a separate checkout tag for each experiment. Prepare all three checkouts with the lab's `host-checkout` helper. Build with `host-run`. Run all setup before taking the timing guards. In each shell, use the tag's checkout, set `FABRIC_HOME` to `$PWD/home`, and add the checkout's `node_modules/.bin` and the lab Node directory to `PATH`.

Start the providers in the background through `hssh`. Record the PIDs for cleanup. On the caller host, start the seed and issue one invite per guest host. Transfer the invites into their respective tag directories with mode `0600`.

```sh
fabric up --fabric-name "$FABRIC_RELAY_TAG" --name caller --listen "$FABRIC_RELAY_CALLER_LAN:0" --no-announce --memory-floor-mib 20480
fabric invite --out origin.invite
fabric invite --out peer.invite
```

On the two guest hosts, set `FABRIC_RELAY_ROLE` to `origin` or `peer` and join.

```sh
fabric join --name "$FABRIC_RELAY_ROLE" --listen 0.0.0.0:0 --invite-file join.invite --no-announce --memory-floor-mib 20480
```

Stage the producer in a new `input` directory on the origin's local disk.

```sh
mkdir input
cp scripts/measure-span/relay/producer.sh input/
```

For the archive case, stage both pinned shards beside the producer. Keep the directory and archives unchanged from publication through the last round.

```sh
git archive --format=tar 62d8fbe2 packages scripts > input/source-1.tar
git archive --format=tar 62d8fbe2 native third_party/unkernel/src > input/source-2.tar
sha256sum input/source-1.tar input/source-2.tar
```

For a stream-only run, omit the archives. Publish the producer with `fabric share "$PWD/input" --as relay-input --mode ro --allow-all-members` and keep that command running until the wrapper exits.

Check `fabric ls` on the caller host and `fabric route origin` on the peer. Make a topology JSON file with a `caller`, `origin` and `peer` object. Each has the helper's `ssh` host name, its `tag`, the corresponding remote `checkout` path, optional `node` executable (defaults to `node` on PATH), observed `host` name, `machineIdSha256`, `lan` address and `interfaces` array with the LAN interface first. Add `home` to the caller and `direct` addresses to the guest hosts using the route selected by the peer. For any run that includes `archive`, set `origin.relayInput` to `input` or its absolute path on the origin, and set `archiveSha256` to the two hashes in archive order. Copy this file to `topology.json` in the caller checkout. The issue 59 record contains the lab endpoints and example topology.

From the controller, pass the same topology file to the wrapper. Start with a one-round diagnostic to verify the receipts and tune output size and write size before collecting five alternating pairs. The command below uses the historical equal-payload sizes. Use the sizes selected by the diagnostic for the reported run. The wrapper preflights all three hosts, takes the caller guard first, then lets the lab helper take both guest-host guards in its fixed order. The command requires pinned TLS job receipts over the caller's LAN, a RoCEv2 input mount, and matching TLS stream receipts on the direct provider endpoints.

```sh
python3 scripts/measure-span/relay/run.py --helper-directory "$RUN/bin" \
  --topology "$FABRIC_RELAY_TOPOLOGY" --label relay --output relay.ndjson -- \
  node scripts/measure-span/relay/measure.mjs --topology topology.json --rounds 5 \
  --cases 1,128,256 --cases 8,16,256 --cases 32,4,256 --cases archive
```

Before taking either timing guard, the wrapper checks the real directory and both sources on the origin's local disk and verifies the source hashes. It publishes that directory read-only under a fresh name and holds the publication until Span closes. Every case in the run mounts that publication. Keep `setup.archiveInput` and the round's `closed` record with the samples to verify the backing, the mount, and the preparation receipt.

In both archive arms, the peer streams gzip from `/work/source-1.tar` and the origin streams gzip from `/work/source-2.tar`. Preparation checks each source hash, decodes a gzip stream to check its contents, and records the gzip hash and compressed byte count. The setup and preparation reads warm the host page cache. Each measured arm must return both numbered gzip hashes. The timed reads include peer-link I/O. Report this whole-command comparison separately from the historical archive runs with pre-staged input. The comparison includes input reads, compression, and hash placement, so it cannot isolate routing cost.

Run this command to check the stored summaries and counts against the raw samples. Append `--recompute` to print the calculated values without checking or changing the file.

```sh
node scripts/measure-span/relay/summarize.mjs demos/cluster/results/span-process-relay-issue-59-2026-12-14.json
```
