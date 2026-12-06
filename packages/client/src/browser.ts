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

function untilAbort<T>(start: () => T | Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  signal?.throwIfAborted();
  if (!signal) return Promise.resolve(start());
  let abort: (() => void) | undefined;
  return new Promise<T>((resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve(start()).then(resolve, reject);
  }).finally(() => { if (abort) signal.removeEventListener("abort", abort); });
}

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
  };
}

interface UseRemoteOptions { signal?: AbortSignal | undefined; untilExit?: boolean }

async function useRemote<T>(source: BrowserRemoteSource, use: (remote: RemoteLoader) => Promise<T>,
  { signal, untilExit = false }: UseRemoteOptions = {}): Promise<T> {
  signal?.throwIfAborted();
  if (typeof source === "string" || source instanceof URL) return untilAbort(() => use(createRemote(source)), signal);

  const mount = await mountDirectory(source, signal);
  try {
    const result = await untilAbort(() => use(createRemote(mount.url)), signal);
    // A booted guest may request assets after boot, so the mount lasts until it exits.
    if (untilExit) (result as { exited: Promise<unknown> }).exited.then(mount.close, mount.close);
    return result;
  } catch (error) {
    mount.close();
    throw error;
  }
}

export function bootBrowserMachine(source: BrowserRemoteSource, options?: MachineBootOptions) {
  return useRemote(source, async remote => {
    const vm = await bootRemote(remote, options);
    // A remote that finishes booting after cancellation still needs to be stopped.
    if (options?.signal?.aborted) {
      await vm.stop();
      options.signal.throwIfAborted();
    }
    return vm;
  }, { signal: options?.signal, untilExit: true });
}

/** Directory assets remain available for this page's lifetime, or until signal aborts. */
export function loadBrowserRemote<T = unknown>(source: BrowserRemoteSource, expose: string, { signal }: { signal?: AbortSignal } = {}) {
  return useRemote(source, remote => remote.load<T>(expose), { signal });
}
