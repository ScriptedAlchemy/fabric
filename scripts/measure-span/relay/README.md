# Measure the Span process relay for issue 59

Use three physical hosts. Run the caller and its enrolled provider on one host and one guest provider on each of the other two. Keep the caller on its wired LAN and let the guest providers advertise their direct links. Use the same ARM64 KVM image on both guest hosts and in the caller checkout for digest verification.

Use isolated tags beginning with `b2c-`. Prepare all three checkouts with the lab's `host-checkout` helper. Build with `host-run`. Run all setup before taking the timing guards. In each shell, use the tag's checkout, set `FABRIC_HOME` to `$PWD/home`, and add the checkout's `node_modules/.bin` and the lab Node directory to `PATH`.

Start the provider and export commands in the background through `hssh`. Record the PIDs for cleanup. On the caller host, start the seed and issue one invite per guest host. Transfer the invites into their respective tag directories with mode `0600`.

```sh
fabric up --fabric-name "$FABRIC_RELAY_TAG" --name caller --listen "$FABRIC_RELAY_CALLER_LAN:0" --no-announce --memory-floor-mib 20480
fabric invite --out origin.invite
fabric invite --out peer.invite
```

On the two guest hosts, set `FABRIC_RELAY_ROLE` to `origin` or `peer` and join.

```sh
fabric join --name "$FABRIC_RELAY_ROLE" --listen 0.0.0.0:0 --invite-file join.invite --no-announce --memory-floor-mib 20480
```

Stage and publish the source on the origin. The producer and both archives must be in the same export.

```sh
mkdir -p input
cp scripts/measure-span/relay/producer.sh input/
git archive --format=tar 62d8fbe2 packages scripts > input/source-1.tar
git archive --format=tar 62d8fbe2 native third_party/unkernel/src > input/source-2.tar
sha256sum input/source-1.tar input/source-2.tar
fabric share "$PWD/input" --as relay-input --mode ro --allow-all-members
```

Check `fabric ls` on the caller host and `fabric route origin` on the peer. Make a topology JSON file with a `caller`, `origin` and `peer` object. Each has the helper's `ssh` host name, its `tag`, observed `host` name, `machineIdSha256`, `lan` address and `interfaces` array with the LAN interface first. Add `home` to the caller and `direct` addresses to the guest hosts using the route selected by the peer. Set `archiveSha256` at the top level to the two hashes in archive order. Copy this file to `topology.json` in the caller checkout. The issue 59 record contains the lab endpoints and example topology.

From the controller, pass the same topology file to the wrapper. Start with a one-round diagnostic to verify the receipts and tune output size and write size before collecting five alternating pairs. The command below uses the historical equal-payload sizes. Use the sizes selected by the diagnostic for the reported run. The wrapper preflights all three hosts, takes the caller guard first, then lets the lab helper take both guest-host guards in its fixed order. The command requires pinned TLS job receipts over the caller's LAN and a RoCEv2 input mount between the guest hosts.

```sh
python3 scripts/measure-span/relay/run.py --helper-directory "$RUN/bin" \
  --topology "$FABRIC_RELAY_TOPOLOGY" --label b2c-relay --output relay.ndjson -- \
  node scripts/measure-span/relay/measure.mjs --topology topology.json --rounds 5 \
  --cases 1,128,256 --cases 8,16,256 --cases 32,4,256 --cases archive
```

Run this command to check the stored summaries and counts against the raw samples. Append `--recompute` to print the calculated values without checking or changing the file.

```sh
node scripts/measure-span/relay/summarize.mjs demos/cluster/results/span-process-relay-issue-59-2026-12-14.json
```
