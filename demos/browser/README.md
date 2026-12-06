# Browser guest

Build the checkout, then open the guest page.

```sh
npm exec -- fabric open
```

Chromium opens a loopback page with `uname -sm` in the command box. Click **Run command**. The page shows `Linux aarch64` and the guest receipt. Each submission starts a fresh Wasm Linux guest.

Install Chromium with `npx playwright install chromium`, or set `CHROMIUM_EXECUTABLE` to an existing installation. Pass `--no-browser` to print the URL and leave the server running. Pass `--build-dir DIR` when the build is not in `dist`.

`node demos/browser/smoke.mjs` checks command output, exit codes, the kernel hash, and the diagnostic when isolation headers are absent.

Record the browser guest with:

```sh
npm exec -- fabric bench browser --rounds N --out DIR
```

The record is schema 2. It names the work, the kernel hash, the host identity, the host load, and the limits of the measurement. The run uses headless Chromium on this machine through loopback.
