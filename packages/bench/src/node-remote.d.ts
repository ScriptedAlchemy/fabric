// The workspace's JavaScript loader does not ship declarations yet.
declare module "@fabric/client/node" {
  export function loadNodeRemote(manifest: URL, expose: string): Promise<unknown>;
}
