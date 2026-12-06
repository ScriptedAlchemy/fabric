import { bootRemote, createRemoteLoader } from "./remote.mjs";

const createRemote = createRemoteLoader("unkernel_browser", {
  createScript({ url }) {
    const script = document.createElement("script");
    script.crossOrigin = "anonymous";
    if (!new URL(url).pathname.endsWith("/remoteEntry.js")) script.type = "module";
    return script;
  },
});

function untilAbort(start, signal) {
  signal?.throwIfAborted();
  if (!signal) return start();
  let abort;
  return new Promise((resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve(start()).then(resolve, reject);
  }).finally(() => signal.removeEventListener("abort", abort));
}

async function mountDirectory(files, signal) {
  signal?.throwIfAborted();
  const serviceWorker = navigator.serviceWorker;
  const mount = `/__disk/${crypto.randomUUID()}/`;
  const assets = new Map(Array.from(files, file => [file.webkitRelativePath.split("/").slice(1).join("/"), file]));
  const reply = ({ data, ports }) => {
    if (data?.type !== "unkernel-disk-read" || typeof data.path !== "string" || !data.path.startsWith(mount) || !ports?.[0]) return;
    let file;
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
      await untilAbort(() => new Promise(resolve => serviceWorker.addEventListener("controllerchange", resolve, { once: true, signal })), signal);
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

async function useRemote(source, use, { signal, untilExit = false } = {}) {
  signal?.throwIfAborted();
  if (typeof source === "string" || source instanceof URL) return untilAbort(() => use(createRemote(source)), signal);

  const mount = await mountDirectory(source, signal);
  try {
    const result = await untilAbort(() => use(createRemote(mount.url)), signal);
    if (untilExit) result.exited.then(mount.close, mount.close);
    return result;
  } catch (error) {
    mount.close();
    throw error;
  }
}

export function bootBrowserMachine(source, options) {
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
export function loadBrowserRemote(source, expose, { signal } = {}) {
  return useRemote(source, remote => remote.load(expose), { signal });
}
