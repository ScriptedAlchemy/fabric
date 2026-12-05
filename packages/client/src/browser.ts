import { bootRemote, createRemoteLoader } from "./remote.ts";
import type { MachineBootOptions, RemoteLoader } from "./remote.ts";
import { isRecord } from "./wire.ts";

export type BrowserRemoteSource = string | URL | FileList | readonly File[];

const createRemote = createRemoteLoader("unkernel_browser", {
  createScript({ url }) {
    const script = document.createElement("script");
    script.crossOrigin = "anonymous";
    if (!new URL(url).pathname.endsWith("/remoteEntry.js")) script.type = "module";
    return script;
  },
});

async function mountDirectory(files: FileList | readonly File[]) {
  const mount = `/__disk/${crypto.randomUUID()}/`;
  const assets = new Map(Array.from(files, file => [file.webkitRelativePath.split("/").slice(1).join("/"), file]));
  const reply = ({ data, ports }: MessageEvent<unknown>) => {
    if (!isRecord(data) || data.type !== "unkernel-disk-read" || typeof data.path !== "string" || !data.path.startsWith(mount)) return;
    const path = decodeURIComponent(data.path.slice(mount.length));
    ports[0]?.postMessage(assets.get(path) ?? null);
  };

  navigator.serviceWorker.addEventListener("message", reply);
  try {
    await navigator.serviceWorker.register("/disk-worker.js");
    if (!navigator.serviceWorker.controller) {
      await new Promise<Event>(resolve => navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true }));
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

async function useRemote<T>(source: BrowserRemoteSource, use: (remote: RemoteLoader) => Promise<T>) {
  if (typeof source === "string" || source instanceof URL) return use(createRemote(source));

  const mount = await mountDirectory(source);
  try {
    return await use(createRemote(mount.url));
  } finally {
    mount.close();
  }
}

export function bootBrowserMachine(source: BrowserRemoteSource, options?: MachineBootOptions) {
  return useRemote(source, remote => bootRemote(remote, options));
}

export function loadBrowserRemote<T = unknown>(source: BrowserRemoteSource, expose: string) {
  return useRemote(source, remote => remote.load<T>(expose));
}
