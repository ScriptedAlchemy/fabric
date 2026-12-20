import { join } from "node:path";
import { readFile, realpath, rm as remove } from "node:fs/promises";
import { fabricHome, privateWrite as write } from "@fabric/provider/provider-identity";
import { savedState } from "@fabric/provider/saved-state";
import { providerUpdateTerminal } from "@fabric/contract/update";

export const control = {};
export { fabricHome, readFile, realpath };
export async function privateWrite(file, data) {
  const state = file.endsWith(savedState.update.file) ? savedState.update.parse(Buffer.from(data)) : undefined;
  await control.beforeWrite?.(file, state);
  await write(file, data);
  await control.afterWrite?.(file, state);
  if (state && providerUpdateTerminal.has(state.phase)) setImmediate(control.done.resolve, state);
}
export async function rm(file, options) {
  await control.beforeRemove?.(file);
  await remove(file, options);
}

export const managedInstall = async () => ({ prefix: fabricHome(), launcher: join(fabricHome(), "bin/fabric") });
export const managedInstallAt = managedInstall;
export const serviceLayout = () => ({});
export const managedProgram = () => ({ cli: join(fabricHome(), "cli") });
export const existingService = () => ({ home: fabricHome(), ...managedProgram() });
export function claimStaging() {}
export function stagePreview() { return control.stage.promise; }
export function spawn() {
  control.handoffs++;
  control.atHandoff?.();
  throw new Error("fixture stopped at helper launch");
}
export { spawn as adoptManagedInstall, spawn as restartService, spawn as restoreService, spawn as swapInstall };

export function providerIdentity() { return {}; }
export function discoverMembership() {
  const self = { id: control.self, name: "member" };
  return { self, registry: { list: () => [{ state: "ready", capabilities: self }], target: () => self } };
}
export class PeerSessions {
  connect() { return { frames: { newStream: () => 1, exchange: control.exchange } }; }
  close() {}
}
export function setTimeout() { return control.poll(); }
