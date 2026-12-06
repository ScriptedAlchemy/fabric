import { bootRemote, createRemoteLoader } from "./remote.ts";
import type { MachineBootOptions, RemoteLoader } from "./remote.ts";
import { artifactPlugin } from "./artifact-plugin.ts";
import { isRecord } from "@fabric/contract/wire";
import { untilAbort } from "./abort.ts";

export type BrowserRemoteSource = string | URL | FileList | readonly File[];

const createRemote = createRemoteLoader("unkernel_browser", artifactPlugin({
  createScript({ url }) {
    const script = document.createElement("script");
    script.crossOrigin = "anonymous";
    if (!new URL(url).pathname.endsWith("/remoteEntry.js")) script.type = "module";
    return script;
  },
}));

async function mountDirectory(files: FileList | readonly File[], signal: AbortSignal | undefined) {
  signal?.throwIfAborted();
  const serviceWorker = navigator.serviceWorker;
  const mount = `/__disk/${crypto.randomUUID()}/`;
  const assets = new Map(Array.from(files, file => [file.webkitRelativePath.split("/").slice(1).join("/"), file]));
  const reply = ({ data, ports }: MessageEvent<unknown>) => {
    if (!isRecord(data) || data.type !== "unkernel-disk-read" || typeof data.path !== "string" || !data.path.startsWith(mount) || !ports[0]) return;
    let file: File | undefined;
    try { file = assets.get(decodeURIComponent(data.path.slice(mount.length))); } catch { /* Invalid URL encoding is not an asset. */ }
    ports[0].postMessage(file ?? null);
  };
  const close = () => {
    serviceWorker.removeEventListener("message", reply);
    signal?.removeEventListener("abort", close);
  };

  serviceWorker.addEventListener("message", reply);
  signal?.addEventListener("abort", close, { once: true });
  try {
    await untilAbort(() => serviceWorker.register("/disk-worker.js"), signal);
    if (!serviceWorker.controller) {
      await untilAbort(() => new Promise<Event>(resolve => serviceWorker.addEventListener("controllerchange", resolve,
        { once: true, ...(signal && { signal }) })), signal);
    }
  } catch (error) {
    close();
    throw error;
  }

  return {
    url: new URL(mount + "mf-manifest.json", location.href),
    close,
    closeOnExit(exited: Promise<unknown>) {
      // The boot signal stops governing the mount once the guest is running.
      signal?.removeEventListener("abort", close);
      exited.then(close, close);
    },
  };
}

interface UseRemoteOptions { signal?: AbortSignal | undefined; untilExit?: boolean }
interface BootedRemote { exited: Promise<unknown>; stop(): Promise<unknown> }

async function useRemote<T>(source: BrowserRemoteSource, use: (remote: RemoteLoader) => Promise<T>,
  { signal, untilExit = false }: UseRemoteOptions = {}): Promise<T> {
  signal?.throwIfAborted();
  const stopLateGuest = untilExit ? (result: T) => (result as BootedRemote).stop() : undefined;
  if (typeof source === "string" || source instanceof URL) return untilAbort(() => use(createRemote(source)), signal, stopLateGuest);

  const mount = await mountDirectory(source, signal);
  try {
    const result = await untilAbort(() => use(createRemote(mount.url)), signal, stopLateGuest);
    // A booted guest may request assets after boot, so the mount lasts until it exits.
    if (untilExit) {
      const vm = result as BootedRemote;
      if (signal?.aborted) {
        void Promise.resolve().then(() => vm.stop()).catch(() => {});
        signal.throwIfAborted();
      }
      mount.closeOnExit(vm.exited);
    }
    return result;
  } catch (error) {
    mount.close();
    throw error;
  }
}

export function bootBrowserMachine(source: BrowserRemoteSource, options?: MachineBootOptions) {
  return useRemote(source, remote => bootRemote(remote, options), { signal: options?.signal, untilExit: true });
}

/** Directory assets remain available for this page's lifetime, or until signal aborts. */
export function loadBrowserRemote<T = unknown>(source: BrowserRemoteSource, expose: string, { signal }: { signal?: AbortSignal } = {}) {
  return useRemote(source, remote => remote.load<T>(expose), { signal });
}
