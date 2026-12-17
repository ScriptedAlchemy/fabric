# Run Linux in a browser tab

`fabric open` serves a page on loopback that boots a Wasm Linux guest in the tab for each command. Use it to run a command from a page, for a demo or for a teammate. Pick [Span](../span.md) when a build should spread over machines.

The session ran on `node-alpha` on December 14, 2026, at Fabric `ab02611f`, with alpha on that GX10 and beta on `node-beta`. Chromium ran in a container on the same GX10. The token and IDs are shortened.

## Open the page

```sh
fabric open --no-browser
```

```text
http://127.0.0.1:33023/?guest#session=TUzc…U0bw
```

Plain `fabric open` opens that URL in Chromium. Install it with `npx playwright install chromium`, or set `CHROMIUM_EXECUTABLE`. `node-alpha` had no Chromium, so plain `fabric open` stopped with `fabric: Could not open Chromium. Run npx playwright install chromium, or pass --no-browser to open the URL yourself.` With `--no-browser`, open the URL in a browser you have.

## Run a command in the tab

The command box holds `uname -sm`. Type `uname -sm; nproc; grep MemTotal /proc/meminfo` instead, leave **Run on** at **This tab (Wasm guest)** and click **Run command**. The page showed:

```text
Command exited with code 0.
Linux aarch64
1
MemTotal:         117884 kB
```

Each submission boots a fresh guest in the tab with one CPU and 128 MiB. The receipt below the output has `"backend":"browser-wasm"`.

## Send the same command to the fleet

Alpha runs a provider, and `fabric open` read its enrollment from the same `FABRIC_HOME`. The page lists the providers that `fabric ls` shows:

```text
alpha · ready · SHA256:a461…b0e2
beta · ready · SHA256:bfca…7da1
```

**Run on** now offers **Fleet (any ready provider)**. Choose it and run the same command:

```text
Command exited with code 0 on alpha (native-vm).
Linux aarch64
1
MemTotal:        2037600 kB
```

The fleet job booted a native guest with 1,990 MiB on alpha. During this session, when both providers were full, the same click answered `The job was queued. queued · alpha (ready): 0 free cores for 1 · beta (ready): 0 free cores for 1`, and a second click a few minutes later ran. The job runs in the stock guest, which has BusyBox, no Node, no image and no mount. Running `node --version` on the fleet shows it:

```text
Command exited with code 127 on alpha (native-vm).
/bin/sh: node: not found
```

For a job that needs your tools, use [`fabric run --preset fleet`](fleet-jobs.md) with `--image`. A provider that owns a workspace also appears under **Run on**, and its commands run as [`fabric shell`](workspace-shell.md) lines do.

## Keep the URL private

The token after `#session=` authorizes the page's API. A request without it is refused. Each `fabric open` listens on a new port, so replace `33023` with the port yours printed:

```sh
curl -s -X POST http://127.0.0.1:33023/api/providers
```

```text
{"error":"Open the URL printed by fabric open: this request lacks its session token."}
```

The server listens on loopback and also refuses another origin. Anyone on this machine who has the URL can submit jobs as this provider, so keep it to yourself.

## Limits

- A browser page cannot start a native VM, open a span or act as a provider.
- A page of your own needs cross-origin isolation for shared Wasm memory. `fabric open` sends `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`, and a server of yours must too.

Press Ctrl-C in the terminal running `fabric open` to stop it. Guests in the tab stop with the page.

## Go further

- `node demos/browser/smoke.mjs` checks the page, a fleet job, a workspace command and the token refusal on loopback providers. [Browser demo](../../demos/browser/README.md)
- [Own a browser guest with an Effect scope](../../packages/client/README.md#use-a-browser-guest-from-effect).
- [Load the same remote from your own Module Federation host](node-and-federation.md).
- [See which Fabric code a page loads and what a browser skips when it loads a release](../module-federation.md).
