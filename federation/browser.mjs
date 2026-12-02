import { bootRemote, createRemoteLoader } from "./remote.mjs";

const createRemote = createRemoteLoader("unkernel_browser", {
  createScript({ url }) {
    const script = document.createElement("script");
    script.crossOrigin = "anonymous";
    if (!new URL(url).pathname.endsWith("/remoteEntry.js")) script.type = "module";
    return script;
  },
});

async function mountDirectory(files) {
  const mount = `/__disk/${crypto.randomUUID()}/`;
  const assets = new Map(Array.from(files, file => [file.webkitRelativePath.split("/").slice(1).join("/"), file]));
  const reply = ({ data, ports }) => {
    if (data?.type !== "unkernel-disk-read" || !data.path.startsWith(mount)) return;
    const path = decodeURIComponent(data.path.slice(mount.length));
    ports[0].postMessage(assets.get(path) ?? null);
  };

  navigator.serviceWorker.addEventListener("message", reply);
  try {
    await navigator.serviceWorker.register("/disk-worker.js");
    if (!navigator.serviceWorker.controller) {
      await new Promise(resolve => navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true }));
    }
  } catch (error) {
    navigator.serviceWorker.removeEventListener("message", reply);
    throw error;
  }

  return {
    url: new URL(mount + "mf-manifest.json", location.href),
    close: () => navigator.serviceWorker.removeEventListener("message", reply),
  };
}

export async function bootBrowserMachine(source, options) {
  if (typeof source === "string" || source instanceof URL) return bootRemote(createRemote(source), options);

  const mount = await mountDirectory(source);
  try {
    return await bootRemote(createRemote(mount.url), options);
  } finally {
    mount.close();
  }
}
