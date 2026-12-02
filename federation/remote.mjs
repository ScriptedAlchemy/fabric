import { createInstance } from "@module-federation/enhanced/runtime";

const remoteName = "unkernel_remote";

export function createRemoteLoader(name, { read = fetch, loadEntry, createScript } = {}) {
  let assetBase;
  let registered;
  const federation = createInstance({
    name,
    plugins: [{
      name: "unkernel_artifacts",
      async fetch(url, init) {
        if (url !== registered) return;
        const response = await read(new URL(url), init);
        if (!response.ok) return response;

        const manifest = await response.json();
        const base = new URL(".", response.url || url);
        assetBase = base;
        manifest.metaData.publicPath = base.href;
        return Response.json(manifest);
      },
      ...(loadEntry && { loadEntry }),
      ...(createScript && { createScript }),
    }],
  });

  return (manifestUrl) => {
    const entry = new URL(manifestUrl);
    if (registered !== entry.href) {
      federation.registerRemotes([{
        name: remoteName,
        entry: entry.href,
        type: "script",
      }], { force: Boolean(registered) });
      registered = entry.href;
      assetBase = undefined;
    }

    return {
      load: (name) => federation.loadRemote(`${remoteName}/${name}`),
      asset: (name) => read(new URL(name, assetBase ?? entry)),
    };
  };
}

export async function kernelBytes(remote) {
  const response = await remote.asset("unkernel.wasm");
  if (!response.ok) throw new Error(`Kernel request failed with HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

export async function bootRemote(remote, options) {
  const machine = await remote.load("machine");
  return machine.boot(await kernelBytes(remote), options);
}
