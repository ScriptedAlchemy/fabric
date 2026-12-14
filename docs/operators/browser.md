# Run Linux in a browser tab

`fabric open` serves a page on loopback that boots a Wasm Linux guest inside the tab for each command. When this machine also runs a provider, the same page sends commands to the fleet and to workspace owners.

## What you need

- A [built checkout](README.md#before-you-start).
- Chromium. Install it with `npx playwright install chromium`, or set `CHROMIUM_EXECUTABLE` to an existing installation.

## Run a command in the tab

In a host terminal:

```sh
fabric open
```

Chromium opens a page with `uname -sm` in the command box. Click **Run command**. The page shows `Linux aarch64` and the guest receipt. Each submission boots a fresh guest in the tab.

`fabric open --no-browser` prints the URL, `http://127.0.0.1:PORT/?guest#session=TOKEN`, and leaves the server running for a browser you open yourself. `--build-dir DIR` selects a build outside the checkout's `dist`.

## Send commands to the fleet from the page

With the [two-provider lab](providers.md#start-a-two-provider-lab-on-one-machine) running, open the page with the seed's `FABRIC_HOME`:

```sh
FABRIC_HOME=$PWD/.a fabric open
```

The page lists the providers that `fabric ls` shows. **Run on** offers the fleet and each `/workspace/NAME` with its owner.

- A fleet command boots a guest on a ready provider, as `fabric run --preset fleet` does.
- A workspace command runs `/bin/sh -ec` on its owner, as a `fabric shell` line does. It needs the owner's [approval](workspace-shell.md#approve-the-caller).

The page shows stdout, stderr, the exit code and a receipt that names the provider and backend. Without a running provider, the page says the fleet is unavailable and why, and the in-tab guest still works.

## Keep the URL private

The URL carries a per-session token after `#session=`. The API refuses a request without that token, or one from another origin, and listens on loopback only. Anyone on this machine who has the URL can submit jobs as this provider. Close the server when you finish.

A browser page cannot start a native VM, open a span or act as a provider.

## Boot a remote by hand

To load the guest the way your own web app would, serve the build and use the test page:

```sh
npm run serve:federation
```

1. Open `http://127.0.0.1:4173/`.
2. Enter `http://127.0.0.1:4173/web/mf-manifest.json` in **HTTP manifest**.
3. Click **Boot HTTP remote**.

A browser guest needs cross-origin isolation for shared Wasm memory. The included server sets those headers. Your own host must set them too.

## Stop and clean up

Press Ctrl-C in the terminal running `fabric open` or `npm run serve:federation`. Guests in the tab stop with the page.

## Go further

- `node demos/browser/smoke.mjs` checks the page, a fleet job, a workspace command and the token refusal on loopback providers. [Browser demo](../../demos/browser/README.md)
- [Own a browser guest with an Effect scope](../../packages/client/README.md#use-a-browser-guest-from-effect).
- [Build your own web consumer](node-and-federation.md#add-fabric-to-your-own-module-federation-host).
- `fabric bench browser --rounds 3 --out ./bench-browser` records the browser guest in headless Chromium.
