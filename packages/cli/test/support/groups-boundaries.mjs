import { openFleet as open } from "../../src/fleet.ts";
export async function openFleet(options) { return open({ ...options, home: process.cwd() }); }
export { describe } from "../../src/fleet.ts";

export const exports = new Map();
export const calls = { images: [], withdrawals: [], onWithdraw: undefined };

export async function attachImage(fleet, request, reference, _platform, signal, providers, workspace) {
  signal.throwIfAborted();
  calls.images.push({ reference, providers });
  await fleet.attach({ archive: "/fixture.tar", architecture: providers[0].capabilities.architecture,
    root: { sha256: "1".repeat(64), archiveBytes: 1024, imageBytes: 4096 } });
  return { ...(workspace && { snapshot: { digest: "3".repeat(64), baseline: new Map() } }), request: { ...request, cwd: "/work", user: "1000", env: { PATH: "/bin" } },
    image: { reference, identity: "sha256:" + "2".repeat(64), platform: "linux/arm64" } };
}

export async function publishExport(_home, publication, publicationId) {
  const entry = { ...publication, publicationId };
  exports.set(entry.name, entry);
  return { response: { destroy() {
    if (exports.get(entry.name) === entry) exports.delete(entry.name);
  } } };
}

export async function withdrawExport(_home, name, publicationId) {
  calls.withdrawals.push(name);
  await calls.onWithdraw?.(exports.get(name));
  if (publicationId !== undefined && exports.get(name)?.publicationId !== publicationId) return false;
  return exports.delete(name);
}
