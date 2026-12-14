# Check health and measure

Use the health checks to find out why a job did not run where you expected. Use `fabric bench` to record a measurement with its method, its hosts and what it does not show.

## Check health

| Question | Command | Look for |
| --- | --- | --- |
| Can this machine run guests? | `fabric doctor` | `wasm (emulated) ready` and `native-vm (native) ready`, or the reason and the build command |
| Which links can this machine use? | `fabric doctor` | TCP and RoCEv2 lines, or why RoCEv2 is unavailable |
| Which providers are ready? | `fabric ls` | `ready` in `STATE`, and `native-vm` in `BACKENDS` |
| Which route reaches a provider? | `fabric route NAME` | `selected` and the ordered `candidates`, each with its round trip |
| Where did a job run, and on what? | Any `fabric run` | The receipt's `provider`, `backend`, `fallback`, `root` and `transfers` |
| Is the provider service running? | `fabric service status` | The service manager's status, and any missing group such as `kvm` |
| Why did the service stop? | `fabric service logs` | The last lines of its log |

### Save the evidence of a run

| To save | Run | You get |
| --- | --- | --- |
| A run's report lines | `fabric run --report-fd 3 ... 3>report.txt` | Text lines that start with `fabric: `. The receipt line is `fabric: receipt {…}`. |
| The receipt JSON alone | `sed -n 's/^fabric: receipt //p' report.txt` | One JSON object |
| A span's processes | `fabric span --record FILE ...` | JSON Lines with the root and each process that ran on another member |
| A span's vCPUs and placement | `fabric span ... 2>span.err`, then the [receipt helper](../span.md#count-the-cores) | Each member's `onlineCpus` and `processes`, and the total vCPUs |
| A batch's outcomes | `fabric batch FILE --json` | JSON Lines with one object per job and a summary |

## Measure a mode

Every `fabric bench` mode takes `--rounds N`, `--out DIR` and `--json`.

| Exit status | Means |
| --- | --- |
| 0 | Every arm passed |
| 1 | A run failed |
| 2 | A usage error |
| 3 | An arm was skipped. The record gives the reason. |

| Mode | Compares | Where it runs |
| --- | --- | --- |
| `fabric bench local` | Native VM with Wasm | This host |
| `fabric bench portable` | Wasm only | This host |
| `fabric bench browser` | The browser guest | Headless Chromium on this host |
| `fabric bench mount` | A guest beside an export with one on another provider | Two loopback providers, or enrolled providers with `--across` |
| `fabric bench fleet` | One provider with every ready provider, on 24 digest-checked jobs. Guests are Wasm unless you pass `--backend native-vm`. | Loopback with `--local-providers N`, or the enrolled fleet |
| `fabric bench workspace` | One worktree owner with several | Loopback with `--local-providers N`, or named `--workspace` owners |
| `fabric bench span` | One guest, a wider guest, a span and independent fleet jobs | Loopback with `--local-providers`, or `--provider` members |
| `fabric bench speed` | Host ceilings, links, Fabric reads, root transfers and guest I/O | Loopback with `--local-providers 2`, or enrolled providers |

## Check the method on loopback first

These runs start their own providers on this machine. Use a fresh output directory for each.

```sh
fabric bench fleet --local-providers 2 --rounds 1 --out ./bench-fleet
fabric bench mount --rounds 1 --out ./bench-mount
fabric bench span --workload hash --local-providers 2 --rounds 1 --out ./bench-span
fabric bench speed --local-providers 2 --size-mib 1 --out ./bench-speed
```

> [!NOTE]
> A loopback record is labelled `local-socket`. It checks that the method works and that outputs match. It is not a hardware result, and its times do not predict a run across machines.

## Compare machines

A comparison across machines needs providers on at least two different physical machines. Before you report a result, confirm these from the record:

1. Each machine is a distinct physical host.
2. Each machine did useful work. A controller or an exporter alone does not count.
3. The combined output verified.

```sh
fabric bench fleet --backend native-vm --rounds 3 --out ./fleet-native
fabric bench span --workload hash --backend native-vm --job-mib 64 \
	--provider "$ORIGIN" --provider "$PEER" --cpus 5 --memory-mib 1024 \
	--matched-controls --rounds 3 --out ./span-native
```

- For the fleet, the fleet must have exactly two ready providers on different machines. Read `fleetComparison` and `jobsByHost` in the record. [Fleet comparison](../../demos/fleet/README.md#compare-one-machine-with-two)
- For Span, set `ORIGIN` and `PEER` to enrolled provider names on different machines. Read the `comparisons` rows. [Span comparison](../../demos/span/README.md#compare-one-machine-with-two)
- Rerun the same command with the same `--out` to fill in missing runs. A complete record runs nothing.

[Published measurements and their limits](../../demos/cluster/BENCHMARKS.md)

## Test the checkout

```sh
npm test
npm run test:demos
npm run gate
```

| Command | Runs |
| --- | --- |
| `npm test` | The Node, Federation and browser test projects |
| `npm run test:demos` | The demo smokes on loopback providers |
| `npm run gate` | A clean build, the tests and demos, the filesystem smoke and the native VM checks |

Pass a file or a quoted glob to `npm test` to run only those tests, such as `npm test -- packages/application/test/contract.test.ts`.

## Clean up

Delete the `--out` directories you no longer need. Loopback benchmark runs stop the providers they started.
