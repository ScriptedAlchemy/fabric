# Browser guest

Build the checkout, then open the guest page.

```sh
npm exec -- fabric open
```

Chromium opens a loopback page with `uname -sm` in the command box. Click **Run command**. The page shows `Linux aarch64` and the guest receipt. Each submission starts a fresh Wasm Linux guest.

Install Chromium with `npx playwright install chromium`, or set `CHROMIUM_EXECUTABLE` to an existing installation. Pass `--no-browser` to print the URL and leave the server running. Pass `--build-dir DIR` when the build is not in the checkout's `dist`.

## Fleet and workspaces

When this machine runs a Fabric provider (`fabric up` or `fabric join` with the same `FABRIC_HOME`), the page also lists the providers `fabric ls` shows, and **Run on** offers the fleet and each `/workspace/NAME` with its owner. A fleet job boots a guest on any ready provider, as `fabric run --preset fleet` does. A workspace command runs `/bin/sh -ec` in that directory on its owner, as a `fabric shell` line does, and needs the owner's `fabric approve PROVIDER_ID --workspace-commands` for this machine. The page shows stdout, stderr, the exit code and the receipt, which names the provider and backend. This machine's provider submits both kinds of job with its own credentials. A browser cannot start a native VM and cannot be a provider.

The URL `fabric open` prints carries a per-session token in its fragment. The API under `/api/` listens on loopback only and refuses a request without that token, or one whose `Origin` is not the page's own. Keep the URL to yourself: anyone on this machine who has it can submit jobs as this provider.

Without a running provider, the page says the fleet is unavailable and why, and the in-tab guest still works. A static copy of the build served elsewhere has no API, so it offers the in-tab guest only.

`node demos/browser/smoke.mjs` checks command output, exit codes, the kernel hash, and the diagnostic when isolation headers are absent. It then starts two loopback providers, runs `fabric open --no-browser` as the seed, and checks the provider list, a fleet job, a workspace command and the refusal of API calls without the token. `packages/cli/test/open.test.ts` checks the token and `Origin` refusals in `npm test`.

Record the browser guest with:

```sh
npm exec -- fabric bench browser --rounds N --out DIR
```

The record is schema 2. It names the work, the kernel hash, the host identity, the host load, and the limits of the measurement. The run uses headless Chromium on this machine through loopback.
