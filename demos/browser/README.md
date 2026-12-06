# Browser guest

From a built checkout, run `node demos/browser/demo.mjs`. Chromium opens a loopback page with `uname -sm` in the command box. Click **Run command** to see `Linux aarch64` and the guest receipt. Each submission runs in a fresh Wasm Linux guest.

Install Chromium with `npx playwright install chromium` or set `CHROMIUM_EXECUTABLE` to use an existing installation. Pass `--no-browser` to start the server and open the printed URL yourself. Pass `--build-dir DIR` if you built into a different directory.

`node demos/browser/smoke.mjs` checks command output, exit codes, the kernel hash, and the diagnostic when isolation headers are absent.

`node demos/browser/bench.mjs --out DIR` writes a schema-2 measurement for the browser guest on the local host. Use `--rounds N` to set the run count. The command measures the local Chromium flow through loopback. Each record gives the work and kernel hashes, host identity and load, and the limits of the measurement.
