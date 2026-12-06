import { field, isRecord } from "@fabric/contract/wire";

export interface FederationExpose {
  readonly path: string;
  readonly scripts: readonly string[];
}

export interface FederationManifest {
  readonly name: string;
  readonly id: string;
  readonly metaName: string;
  readonly globalName: string;
  readonly exposes: readonly FederationExpose[];
  /** Chunks of the modules the release shares, which its container loads like any other. */
  readonly sharedScripts: readonly string[];
}

function scripts(value: unknown): readonly string[] | undefined {
  if (!isRecord(value) || !isRecord(value.js)) return undefined;
  const sync = value.js.sync;
  const async = value.js.async;
  if (!Array.isArray(sync) || !Array.isArray(async)) return undefined;
  const names: string[] = [];
  for (const item of [...sync, ...async]) {
    if (typeof item !== "string" || item.length === 0) return undefined;
    names.push(item);
  }
  return names;
}

export function readFederationManifest(bytes: Uint8Array): FederationManifest | undefined {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
  if (!isRecord(value) || typeof value.name !== "string" || typeof value.id !== "string" || !isRecord(value.metaData)) return undefined;
  const globalName = value.metaData.globalName;
  const metaName = value.metaData.name;
  if (typeof globalName !== "string" || typeof metaName !== "string" || !Array.isArray(value.exposes)) return undefined;
  const exposes: FederationExpose[] = [];
  for (const expose of value.exposes) {
    if (!isRecord(expose) || typeof expose.path !== "string") return undefined;
    const assets = scripts(field(expose, "assets"));
    if (assets === undefined) return undefined;
    exposes.push({ path: expose.path, scripts: assets });
  }
  const sharedScripts: string[] = [];
  const shared = value.shared ?? [];
  if (!Array.isArray(shared)) return undefined;
  for (const module of shared) {
    const assets = scripts(field(module, "assets"));
    if (assets === undefined) return undefined;
    sharedScripts.push(...assets);
  }
  return { name: value.name, id: value.id, metaName, globalName, exposes, sharedScripts };
}
