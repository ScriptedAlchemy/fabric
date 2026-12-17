# Module Federation consumer

From a built Fabric checkout, try [publishing a task with its inputs and requirements](../../docs/remote-tasks.md#try-it-on-one-machine), [selecting tests with a published policy](../../docs/operators/federated-checks.md) or [calling a service on an enrolled provider](../../docs/module-federation.md#keep-state-locally-or-on-a-provider). The standalone project below loads the Linux runtime over HTTP.

This project builds a Node app and a browser page that both import
`unkernel_remote/machine`. The machine remote supplies the Linux kernel and
guest runtime over HTTP. Each app boots a guest on the machine running it,
prints the architecture and CPU count, and releases the guest.

Install the project dependencies with Node.js 24.20 or newer. In the checkout,
`npm ci` at the root installs them for this workspace. In a standalone copy,
install the project dependencies and the Fabric tarballs together from a
[release pack](../../RELEASING.md#make-the-tarballs).

Start an installed `fabric open --no-browser` in another terminal and use the
origin of the printed URL, such as `http://127.0.0.1:41235`. From this project:

```sh
UNKERNEL_REMOTE_ORIGIN=http://127.0.0.1:41235 npm run build
npm start
npm run preview
```

Open the web preview URL printed by Rsbuild. Both targets should report
`aarch64` and two online CPUs. The preview sets the cross-origin isolation
headers that Chromium needs for shared guest memory.

Rsbuild downloads the web remote's generated declarations into `@mf-types/`.
The build then runs TypeScript on the browser entry with those declarations.

For an automated check, install Chromium with
`npm exec -- playwright install chromium` and run
`npm test -- /absolute/path/to/fabric-build`. The directory must hold the
`node/` and `web/` remotes, as the installed CLI's `remote/` directory does.
The smoke serves the remotes on loopback, builds both applications, checks
their Linux output, and verifies requests for both remote entries and kernels. With pnpm, pass the directory as `pnpm test /absolute/path/to/fabric-build`.
The runtime-only [Node example](node.mjs) accepts a Node manifest URL directly.
