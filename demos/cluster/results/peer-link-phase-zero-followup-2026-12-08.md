# Peer-link phase 0 follow-up

## Scope and method

The Acer `node-gamma` and the GX10 `node-beta` used the direct 200 Gb/s RoCEv2 cable at `10.203.12.2` and `10.203.12.1`. Scratch providers used pinned TLS to admit both queues. The read timings start at the requester host API after admission. They exclude TLS setup, guest execution, cold storage and the other paths in a fleet job.

Both hosts ran Linux `7.0.0-1027-nvidia`, package version `7.0.0-1027.28~24.04.1`. Both hosts reported 4,096-byte pages and ran Node 24.23.0. The SHA-256 of `boot/vmlinuz-7.0.0-1027-nvidia` extracted from the matching cached package on each host was `53a3c376a6fe906e70109f3bb7b4fbaa8ac4cf89371eea8093b1e355bf5f3798`. Permissions on the installed boot file allowed only root to read it. The runs used the hosts' natural load. The tables give the one-minute load averages immediately before and after each sample window.

1. Run `experiments/peer-link/bench.mjs CONFIG matrix` and `check` with the Acer requesting first and the GX10 second. Run 1,000 warmups and 10,000 timed reads in each arm. The 1 ms arm waits at least 1 ms between completed batches and the next submission. The requester spins for up to 25 µs after posting a batch. Both hosts built the addon with SHA-256 `c46d784225ad7b6bc7941a19b99b0eb748813e8293f7d0a08850cbe3d44f93f5`.
2. Run `experiments/peer-link/bench.mjs CONFIG poll` in the same direction order. Use one 4 KiB read at a time with delays of 1, 10 and 100 ms after the previous read. Use 40, 20 and 12 warmups with 2,000, 300 and 100 timed reads respectively. For idle, sample for 3 seconds with one leased handle and zero reads. Keep the requester settings fixed. Both hosts built the addon with SHA-256 `8a112c0f52e973f5502a368ee6f02d8248c77df5df54ae6798de2e7382647e3b`.
3. Install scriptc 0.5.2 in a scratch directory on the Acer with `DO_NOT_TRACK=1`. Run its native installer by hand. Build a scalar archive, then try a library for the open decision. This compilation trial ran on the Acer alone.

The [initial phase 0 record](peer-link-phase-zero-2026-12-08.md) has the comparison with the installed path and the guest-boundary sample.

## Frame class

Both warm single-read medians met the budgets. The warm four-read 4 KiB medians met 30 µs. The warm four-read 1 MiB medians missed 300 µs by 3.86 µs and 7.46 µs. Every 1 ms paced median missed its payload budget. The p95 and p99 describe the measured host API distributions under these loads. They provide no guest or cold-storage bound.

| Requester | Payload | Delay | In flight | Measured median / p95 / p99 in µs | Requester load | Exporter load |
| --- | --- | --- | ---: | ---: | --- | --- |
| Acer | 4 KiB | Warm | 1 | 10.54 / 13.25 / 19.89 | 15.37 to 15.37 | 0.18 to 0.18 |
| Acer | 4 KiB | Warm | 4 | 19.89 / 38.19 / 64.82 | 15.37 to 15.37 | 0.18 to 0.18 |
| Acer | 4 KiB | 1 ms | 1 | 199.38 / 1002.10 / 1380.15 | 15.37 to 15.26 | 0.18 to 0.21 |
| Acer | 4 KiB | 1 ms | 4 | 197.97 / 1000.72 / 1819.15 | 15.26 to 14.52 | 0.21 to 0.27 |
| Acer | 1 MiB | Warm | 1 | 166.10 / 227.78 / 995.30 | 14.52 to 14.52 | 0.27 to 0.27 |
| Acer | 1 MiB | Warm | 4 | 303.86 / 409.70 / 981.83 | 14.07 to 14.07 | 0.27 to 0.27 |
| Acer | 1 MiB | 1 ms | 1 | 414.67 / 1259.57 / 1504.83 | 14.07 to 12.59 | 0.25 to 0.26 |
| Acer | 1 MiB | 1 ms | 4 | 556.51 / 1455.68 / 1727.33 | 12.14 to 11.73 | 0.26 to 0.32 |
| GX10 | 4 KiB | Warm | 1 | 10.35 / 12.24 / 14.45 | 0.30 to 0.30 | 11.73 to 11.73 |
| GX10 | 4 KiB | Warm | 4 | 20.64 / 35.46 / 39.86 | 0.30 to 0.30 | 11.73 to 11.73 |
| GX10 | 4 KiB | 1 ms | 1 | 205.87 / 922.71 / 1322.75 | 0.30 to 0.30 | 11.73 to 14.40 |
| GX10 | 4 KiB | 1 ms | 4 | 153.81 / 886.43 / 1420.99 | 0.30 to 0.28 | 14.40 to 14.28 |
| GX10 | 1 MiB | Warm | 1 | 164.51 / 378.00 / 654.78 | 0.28 to 0.28 | 14.28 to 14.28 |
| GX10 | 1 MiB | Warm | 4 | 307.46 / 851.65 / 1372.14 | 0.28 to 0.28 | 14.10 to 14.10 |
| GX10 | 1 MiB | 1 ms | 1 | 473.14 / 1134.66 / 1546.42 | 0.26 to 0.20 | 14.10 to 14.02 |
| GX10 | 1 MiB | 1 ms | 4 | 606.94 / 1381.20 / 1798.53 | 0.20 to 0.26 | 13.70 to 13.40 |

The receive-path fixture refused a changed small-class body and a changed bulk header. It accepted valid frames in both classes. Both hardware directions passed the wrong lane credential, cross-scope access, read-only mode, expiry, truncate, close, lane loss and registered-memory cleanup checks. The fixture tests frame authentication in process. The hardware checks exercise scratch-session behavior.

## Idle exporter

Keep the 0.2 ms tail as the default. At 1 ms spacing it spent about 15% of one core on the exporter in each direction. The two host API medians were above the warm target. At 100 ms it spent less than 0.3% of one exporter core in both directions, and its idle usage rounded to zero. The 5 ms tail met 30 µs at 1 ms spacing at about 99% of one exporter core. At 100 ms every tail let the exporter sleep between requests. Open-handle polling improved those medians and held a core even with no traffic. On a 20-core host at the owner's usual load average of 20 to 40, one more runnable thread competes with other work. The measured loads here were lower than that range, so the run does not establish latency or CPU occupancy at that load.

The 1 ms comparison between 0.2 ms and 5 ms changed only the exporter's polling policy within the same build. The per-read figures divide measured counters by the number of reads. CQ events count notifications observed after the progress loop chose to block. They can include send completions and can combine several completions. Voluntary switches count all voluntary deschedules of that thread. Runnable wait can include time around the snapshots and does not locate an individual wakeup. The requester's main thread also schedules the timer between reads.

| Requester | Exporter policy | CQ events per read, requester / exporter | Voluntary progress switches per read, requester / exporter | Progress runnable wait per read in µs, requester / exporter | Requester main runnable wait per read in µs | Requester load | Exporter load |
| --- | --- | ---: | ---: | ---: | ---: | --- | --- |
| Acer | 0.2 ms | 1.787 / 0.997 | 2.425 / 0.998 | 40.41 / 0.13 | 61.00 | 10.43 to 10.43 | 0.02 to 0.01 |
| Acer | 5 ms | 0.994 / 0.001 | 1.041 / 0.001 | 29.91 / 0.07 | 30.01 | 10.48 to 10.44 | 0.01 to 0.01 |
| GX10 | 0.2 ms | 1.314 / 1.000 | 1.751 / 1.001 | 0.07 / 30.71 | 0.04 | 0.35 to 0.40 | 11.93 to 11.93 |
| GX10 | 5 ms | 1.009 / 0.001 | 1.115 / 0.001 | 0.15 / 7.33 | 0.11 | 0.40 to 0.37 | 11.93 to 11.93 |

Run-queue wait followed the busier Acer. With the Acer requesting, the requester progress and Node threads accumulated much more runnable wait than the GX10 exporter. With the GX10 requesting, the Acer exporter accumulated most of the measured progress-thread wait. The 5 ms tail nearly eliminated exporter CQ wakeups in both directions. The requester then consumed nearly every reply during its 25 µs spin. The inferred trigger is the exporter's wake. The requester adds an asynchronous completion when the reply misses its spin. The observed run-queue wait explains only part of the elapsed gap. The counters cannot split interrupt delivery, idle exit, scheduler delay and hardware transit.

The table gives measured medians in µs. Post includes the requester frame and verbs post. Exchange starts before post and ends when the requester observes the reply. Exporter service includes its read. Requester completion starts after reply verification. The intervals overlap.

| Requester | Exporter policy | Post | Exchange | Exporter service | Read inside service | Requester completion | Requester load | Exporter load |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| Acer | 0.2 ms | 6.00 | 169.22 | 17.76 | 5.81 | 15.15 | 10.43 to 10.43 | 0.02 to 0.01 |
| Acer | 5 ms | 3.50 | 10.98 | 0.94 | 0.34 | 0.06 | 10.48 to 10.44 | 0.01 to 0.01 |
| GX10 | 0.2 ms | 0.96 | 120.30 | 9.87 | 3.36 | 8.80 | 0.35 to 0.40 | 11.93 to 11.93 |
| GX10 | 5 ms | 1.65 | 9.18 | 0.98 | 0.40 | 0.06 | 0.40 to 0.37 | 11.93 to 11.93 |

The adaptive policy uses one quarter of the latest request gap and three quarters of the previous estimate. It polls for 1.25 times that estimate within a 0.2 to 20 ms range. The open-handle policy polls even when a leased handle sees no traffic. CPU percentages use each progress thread's scheduler runtime divided by elapsed time on its own host. They exclude Node's main thread and the disk worker. The one-core result is about 5% of a 20-core host's total CPU capacity. The read percentiles include the host API only. With 100 reads, p99 is the second highest sample and does not establish a long-run tail. A value just above 100% reflects the snapshot boundaries and measurement resolution.

| Requester | Delay | Exporter policy | Measured median / p95 / p99 in µs | Measured progress CPU, requester / exporter | Requester load | Exporter load |
| --- | --- | --- | ---: | ---: | --- | --- |
| Acer | 1 ms | 0.2 ms | 238.48 / 1073.30 / 1903.98 | 12.09% / 15.41% | 10.43 to 10.43 | 0.02 to 0.01 |
| Acer | 1 ms | 1 ms | 313.20 / 1039.66 / 1942.58 | 13.33% / 67.89% | 10.48 to 10.48 | 0.01 to 0.01 |
| Acer | 1 ms | 5 ms | 16.21 / 30.13 / 42.67 | 1.37% / 99.50% | 10.48 to 10.44 | 0.01 to 0.01 |
| Acer | 1 ms | 20 ms | 15.60 / 31.18 / 47.65 | 1.33% / 99.99% | 10.44 to 10.44 | 0.01 to 0.09 |
| Acer | 1 ms | Adaptive | 15.04 / 34.75 / 595.60 | 1.70% / 97.25% | 10.44 to 10.24 | 0.09 to 0.09 |
| Acer | 1 ms | Open handle | 15.25 / 27.55 / 39.94 | 1.32% / 100.00% | 10.24 to 10.24 | 0.09 to 0.16 |
| Acer | 10 ms | 0.2 ms | 806.38 / 1246.21 / 1952.99 | 2.28% / 2.36% | 10.24 to 10.22 | 0.16 to 0.16 |
| Acer | 10 ms | 1 ms | 455.90 / 1307.15 / 1996.19 | 2.31% / 9.75% | 10.22 to 10.22 | 0.16 to 0.15 |
| Acer | 10 ms | 5 ms | 817.66 / 1578.75 / 2552.58 | 2.27% / 45.93% | 10.22 to 10.12 | 0.15 to 0.22 |
| Acer | 10 ms | 20 ms | 42.86 / 58.88 / 76.45 | 0.30% / 99.99% | 10.12 to 10.28 | 0.22 to 0.22 |
| Acer | 10 ms | Adaptive | 41.39 / 55.20 / 59.18 | 0.32% / 99.62% | 10.28 to 10.28 | 0.22 to 0.28 |
| Acer | 10 ms | Open handle | 42.48 / 56.46 / 96.93 | 0.29% / 100.05% | 10.33 to 10.33 | 0.28 to 0.34 |
| Acer | 100 ms | 0.2 ms | 814.75 / 1794.21 / 3022.21 | 0.25% / 0.26% | 10.33 to 10.19 | 0.34 to 0.29 |
| Acer | 100 ms | 1 ms | 707.04 / 1747.23 / 2515.91 | 0.25% / 1.05% | 10.65 to 10.79 | 0.29 to 0.24 |
| Acer | 100 ms | 5 ms | 429.15 / 1221.54 / 2051.46 | 0.26% / 5.02% | 10.79 to 10.35 | 0.22 to 0.26 |
| Acer | 100 ms | 20 ms | 884.59 / 1346.99 / 1491.90 | 0.25% / 19.79% | 10.35 to 9.84 | 0.26 to 0.22 |
| Acer | 100 ms | Adaptive | 767.26 / 1350.43 / 2103.52 | 0.25% / 19.85% | 9.84 to 9.96 | 0.22 to 0.26 |
| Acer | 100 ms | Open handle | 45.89 / 67.52 / 126.05 | 0.03% / 99.99% | 9.96 to 10.19 | 0.26 to 0.37 |
| Acer | Idle | 0.2 ms | n/a | 0.00% / 0.00% | 10.19 to 10.19 | 0.37 to 0.34 |
| Acer | Idle | 1 ms | n/a | 0.00% / 0.01% | 10.19 to 10.26 | 0.34 to 0.32 |
| Acer | Idle | 5 ms | n/a | 0.00% / 0.01% | 10.26 to 10.40 | 0.32 to 0.32 |
| Acer | Idle | 20 ms | n/a | 0.00% / 0.00% | 10.40 to 10.40 | 0.32 to 0.29 |
| Acer | Idle | Adaptive | n/a | 0.00% / 0.01% | 10.40 to 11.49 | 0.29 to 0.29 |
| Acer | Idle | Open handle | n/a | 0.00% / 100.01% | 11.49 to 11.49 | 0.29 to 0.35 |
| GX10 | 1 ms | 0.2 ms | 201.41 / 936.91 / 1433.34 | 15.19% / 15.39% | 0.35 to 0.40 | 11.93 to 11.93 |
| GX10 | 1 ms | 1 ms | 39.01 / 854.85 / 1579.22 | 9.74% / 74.53% | 0.40 to 0.40 | 11.93 to 11.93 |
| GX10 | 1 ms | 5 ms | 13.14 / 23.38 / 53.10 | 3.60% / 98.98% | 0.40 to 0.37 | 11.93 to 11.93 |
| GX10 | 1 ms | 20 ms | 12.11 / 22.29 / 404.48 | 2.67% / 97.81% | 0.37 to 0.37 | 11.93 to 12.26 |
| GX10 | 1 ms | Adaptive | 13.02 / 173.76 / 1145.33 | 3.35% / 94.01% | 0.37 to 0.34 | 12.26 to 12.26 |
| GX10 | 1 ms | Open handle | 11.52 / 15.92 / 21.76 | 2.77% / 99.53% | 0.34 to 0.34 | 12.26 to 12.32 |
| GX10 | 10 ms | 0.2 ms | 401.41 / 1155.31 / 1888.35 | 2.35% / 2.14% | 0.34 to 0.31 | 12.32 to 12.32 |
| GX10 | 10 ms | 1 ms | 290.66 / 1106.94 / 1705.03 | 2.33% / 9.58% | 0.31 to 0.45 | 12.53 to 12.53 |
| GX10 | 10 ms | 5 ms | 299.36 / 1154.90 / 1945.79 | 2.37% / 45.33% | 0.45 to 0.45 | 12.53 to 12.73 |
| GX10 | 10 ms | 20 ms | 35.23 / 77.52 / 656.14 | 0.45% / 97.81% | 0.49 to 0.49 | 12.73 to 12.99 |
| GX10 | 10 ms | Adaptive | 34.94 / 61.23 / 78.11 | 0.37% / 99.25% | 0.49 to 0.45 | 12.99 to 12.99 |
| GX10 | 10 ms | Open handle | 34.22 / 64.61 / 853.76 | 0.51% / 99.80% | 0.45 to 0.50 | 12.99 to 13.15 |
| GX10 | 100 ms | 0.2 ms | 513.23 / 1279.38 / 1630.31 | 0.26% / 0.24% | 0.50 to 0.57 | 13.15 to 12.66 |
| GX10 | 100 ms | 1 ms | 469.54 / 1120.11 / 1545.22 | 0.27% / 1.01% | 0.57 to 0.79 | 12.66 to 14.66 |
| GX10 | 100 ms | 5 ms | 446.83 / 1412.51 / 1960.19 | 0.27% / 4.80% | 0.79 to 1.13 | 14.53 to 14.43 |
| GX10 | 100 ms | 20 ms | 661.33 / 1482.83 / 2412.27 | 0.28% / 19.13% | 1.12 to 1.10 | 14.43 to 16.67 |
| GX10 | 100 ms | Adaptive | 618.56 / 1689.78 / 2198.64 | 0.28% / 18.89% | 1.10 to 1.16 | 16.67 to 16.56 |
| GX10 | 100 ms | Open handle | 42.67 / 1133.65 / 1273.07 | 0.09% / 99.02% | 1.16 to 1.29 | 17.96 to 17.20 |
| GX10 | Idle | 0.2 ms | n/a | 0.00% / 0.00% | 1.29 to 1.26 | 17.20 to 17.20 |
| GX10 | Idle | 1 ms | n/a | 0.00% / 0.00% | 1.26 to 1.26 | 17.20 to 16.70 |
| GX10 | Idle | 5 ms | n/a | 0.00% / 0.00% | 1.26 to 1.24 | 16.70 to 16.70 |
| GX10 | Idle | 20 ms | n/a | 0.00% / 0.00% | 1.24 to 1.22 | 16.70 to 18.73 |
| GX10 | Idle | Adaptive | n/a | 0.00% / 0.00% | 1.22 to 1.22 | 18.73 to 18.43 |
| GX10 | Idle | Open handle | n/a | 0.00% / 99.77% | 1.22 to 1.20 | 18.43 to 18.43 |

## Compiled TypeScript

Keep scriptc out of phase 1. Version 0.5.2 built the scalar library and the calling C pthread received the expected results. The actual `parseMountGrantJson` import failed in library mode. Static lowering reached dependent code with unsupported conditional record spreads, generic types and `Object.defineProperty`. Importing only `parseWorkspacePath` still hit the generic `jsonParser` diagnostic. The reduced frame parser with numeric scope, mode and lease checks failed with `SC3004: spawnSync clang ENOENT`. The scalar build with `--sanitize` failed with the same diagnostic. The upstream library CLI rejected `--print native-link-info` in library mode.

The scalar profile used format 1, LLVM emission, prefix `pl_`, init symbol `pl_init`, panic sink symbol `pl_set_panic_sink`, collect symbol `pl_collect`, null result reset and `instance_per_thread: true`. It used `localize_runtime: false` and exported `pl_check` with two `f64` inputs and an `f64` result. The open profile used `localize_runtime: true`. It declared one bytes argument, four `f64` arguments and a string return for the open decision.

```sh
scriptc build --lib --profile profile.json
gcc -pthread -Wl,--gc-sections smoke.c .scriptc/smoke.lib.a -lm -ldl -o smoke
gcc -shared -fPIC -pthread -Wl,--gc-sections,-z,defs smoke.c .scriptc/smoke.lib.a -lm -ldl -o smoke.so
```

The scalar archive measured 4,173,296 bytes. GCC produced a 157,008-byte executable and a 1,944,712-byte shared object. These are scalar artifacts and provide no size estimate for the open path. The executable initialized scriptc on its own pthread and exited after two scalar calls. The scalar probe required no event loop in its caller. It did not inspect runtime-created threads or exercise exception behavior or reference counting across open calls. No linked open decision ran, so this trial provides no open latency in either direction. The library ABI is experimental and tied to the runtime version.
