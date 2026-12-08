import * as Effect from "effect/Effect";
import { bootRemote, createRemoteLoader } from "./remote.ts";
import type { MachineBootOptions } from "./remote.ts";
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

async function openBrowserGuest(source: BrowserRemoteSource, options: MachineBootOptions) {
  const { signal } = options;
  signal?.throwIfAborted();
  if (typeof source === "string" || source instanceof URL) return bootRemote(createRemote(source), options);

  const mount = await mountDirectory(source, signal);
  try {
    const vm = await bootRemote(createRemote(mount.url), options);
    if (signal?.aborted) {
      void vm.stop().catch(() => {});
      signal.throwIfAborted();
    }
    mount.closeOnExit(vm.exited);
    return vm;
  } catch (error) {
    mount.close();
    throw error;
  }
}

/** Boot a guest owned by the calling scope. Closing the scope also cancels a pending boot. */
export function browserMachine(source: BrowserRemoteSource, options: MachineBootOptions = {}) {
  const owned = Effect.acquireRelease(
    Effect.sync(() => {
      const controller = new AbortController();
      const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
      return { controller, boot: openBrowserGuest(source, { ...options, signal }) };
    }),
    ({ controller, boot }) => Effect.promise(async () => {
      controller.abort();
      // The loader stops a guest that appears after boot cancellation.
      const vm = await boot.catch(() => undefined);
      if (vm) await vm.stop();
    }),
  );
  return Effect.flatMap(owned, ({ boot }) => Effect.tryPromise({ try: () => boot, catch: error => error }));
}

/** Directory assets remain available for this page's lifetime, or until signal aborts. */
export async function loadBrowserRemote<T = unknown>(source: BrowserRemoteSource, expose: string, { signal }: { signal?: AbortSignal } = {}) {
  if (typeof source === "string" || source instanceof URL) return untilAbort(() => createRemote(source).load<T>(expose), signal);
  const mount = await mountDirectory(source, signal);
  try {
    return await untilAbort(() => createRemote(mount.url).load<T>(expose), signal);
  } catch (error) {
    mount.close();
    throw error;
  }
}
