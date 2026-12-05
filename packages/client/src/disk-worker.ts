interface WorkerLifetimeEvent {
  waitUntil(promise: Promise<unknown>): void;
}

interface WorkerFetchEvent extends WorkerLifetimeEvent {
  request: Request;
  clientId: string;
  respondWith(response: Promise<Response>): void;
}

// This script is copied and registered as a service worker, where self is not a Window.
declare const self: {
  location: Location;
  skipWaiting(): Promise<void>;
  clients: {
    claim(): Promise<void>;
    get(id: string): Promise<{ postMessage(message: unknown, transfer: Transferable[]): void } | undefined>;
  };
  addEventListener(type: "install" | "activate", listener: (event: WorkerLifetimeEvent) => void): void;
  addEventListener(type: "fetch", listener: (event: WorkerFetchEvent) => void): void;
};

export type {};

self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", event => {
  const url = new URL(event.request.url);
  if (url.origin === self.location.origin && url.pathname.startsWith("/__disk/")) {
    event.respondWith(readLocalAsset(event.clientId, url.pathname));
  }
});

async function readLocalAsset(clientId: string, path: string) {
  const client = clientId && await self.clients.get(clientId);
  if (!client) return new Response(null, { status: 404 });

  const { port1, port2 } = new MessageChannel();
  const file = await new Promise<File | null>(resolve => {
    const timeout = setTimeout(() => {
      port1.close();
      resolve(null);
    }, 5_000);
    port1.onmessage = ({ data }: MessageEvent<unknown>) => {
      clearTimeout(timeout);
      port1.close();
      resolve(data instanceof File ? data : null);
    };
    client.postMessage({ type: "unkernel-disk-read", path }, [port2]);
  });
  if (!file) return new Response(null, { status: 404 });

  const type = path.endsWith(".wasm") ? "application/wasm"
    : path.endsWith(".json") ? "application/json"
    : "text/javascript";
  return new Response(file, { headers: { "Content-Type": type } });
}
