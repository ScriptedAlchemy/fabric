// Model of packages/contract/src/placement.ts: workspaceOwners and WorkspaceOwners.
// This imports the real workspaceOwners implementation; only the ProviderView inputs are
// encoded as finite tags so TLA-ts can enumerate the bounded views and workspace lists.
import { workspaceOwners } from "../../packages/contract/src/placement.ts";
import type { ProviderView } from "../../packages/contract/src/types.ts";

// Ready A: rAw=["w"], rAwx=["w","x"], rAx=["x"], rAww=["w","w"]
// Ready B: rBw=["w"], rBx=["x"], rBww=["w","w"]
// Unreachable A: uAw=["w"], uAx=["x"], uAww=["w","w"], uAu=workspaces undefined
// Unreachable B: uBw=["w"], uBx=["x"], uBu=workspaces undefined
// none: no view in this slot.
type ViewTag =
  | "none"
  | "rAw" | "rAwx" | "rAx" | "rAww"
  | "rBw" | "rBx" | "rBww"
  | "uAw" | "uAx" | "uAww" | "uAu"
  | "uBw" | "uBx" | "uBu";

type Slot = 1 | 2 | 3;
type Ws = "w" | "x";

let slot1: ViewTag = "none";
let slot2: ViewTag = "none";
let slot3: ViewTag = "none";

interface Info {
  kind: "none" | "ready" | "unreachable";
  id: "a" | "b";
  hasW: boolean;
  hasX: boolean;
}

function info(tag: ViewTag): Info {
  if (tag === "rAw") return { kind: "ready", id: "a", hasW: true, hasX: false };
  if (tag === "rAwx") return { kind: "ready", id: "a", hasW: true, hasX: true };
  if (tag === "rAx") return { kind: "ready", id: "a", hasW: false, hasX: true };
  if (tag === "rAww") return { kind: "ready", id: "a", hasW: true, hasX: false };
  if (tag === "rBw") return { kind: "ready", id: "b", hasW: true, hasX: false };
  if (tag === "rBx") return { kind: "ready", id: "b", hasW: false, hasX: true };
  if (tag === "rBww") return { kind: "ready", id: "b", hasW: true, hasX: false };
  if (tag === "uAw") return { kind: "unreachable", id: "a", hasW: true, hasX: false };
  if (tag === "uAx") return { kind: "unreachable", id: "a", hasW: false, hasX: true };
  if (tag === "uAww") return { kind: "unreachable", id: "a", hasW: true, hasX: false };
  if (tag === "uAu") return { kind: "unreachable", id: "a", hasW: false, hasX: false };
  if (tag === "uBw") return { kind: "unreachable", id: "b", hasW: true, hasX: false };
  if (tag === "uBx") return { kind: "unreachable", id: "b", hasW: false, hasX: true };
  if (tag === "uBu") return { kind: "unreachable", id: "b", hasW: false, hasX: false };
  return { kind: "none", id: "a", hasW: false, hasX: false };
}

function actualView(tag: ViewTag): ProviderView {
  if (tag === "rAw") return { state: "ready", capabilities: { id: "a", workspaces: ["w"] }, offer: {} } as never;
  if (tag === "rAwx") return { state: "ready", capabilities: { id: "a", workspaces: ["w", "x"] }, offer: {} } as never;
  if (tag === "rAx") return { state: "ready", capabilities: { id: "a", workspaces: ["x"] }, offer: {} } as never;
  if (tag === "rAww") return { state: "ready", capabilities: { id: "a", workspaces: ["w", "w"] }, offer: {} } as never;
  if (tag === "rBw") return { state: "ready", capabilities: { id: "b", workspaces: ["w"] }, offer: {} } as never;
  if (tag === "rBx") return { state: "ready", capabilities: { id: "b", workspaces: ["x"] }, offer: {} } as never;
  if (tag === "rBww") return { state: "ready", capabilities: { id: "b", workspaces: ["w", "w"] }, offer: {} } as never;
  if (tag === "uAw") return { state: "unreachable", id: "a", name: "a", lastSeen: 0, why: "offline", workspaces: ["w"] } as never;
  if (tag === "uAx") return { state: "unreachable", id: "a", name: "a", lastSeen: 0, why: "offline", workspaces: ["x"] } as never;
  if (tag === "uAww") return { state: "unreachable", id: "a", name: "a", lastSeen: 0, why: "offline", workspaces: ["w", "w"] } as never;
  if (tag === "uAu") return { state: "unreachable", id: "a", name: "a", lastSeen: 0, why: "offline" } as never;
  if (tag === "uBw") return { state: "unreachable", id: "b", name: "b", lastSeen: 0, why: "offline", workspaces: ["w"] } as never;
  if (tag === "uBx") return { state: "unreachable", id: "b", name: "b", lastSeen: 0, why: "offline", workspaces: ["x"] } as never;
  if (tag === "uBu") return { state: "unreachable", id: "b", name: "b", lastSeen: 0, why: "offline" } as never;
  return { state: "unreachable", id: "a", name: "a", lastSeen: 0, why: "offline" } as never;
}

function activeViews(): ProviderView[] {
  const views: ProviderView[] = [];
  if (slot1 !== "none") views.push(actualView(slot1));
  if (slot2 !== "none") views.push(actualView(slot2));
  if (slot3 !== "none") views.push(actualView(slot3));
  return views;
}

export const setSlot = (which: Slot, tag: ViewTag) => {
  if (which === 1) slot1 = tag;
  if (which === 2) slot2 = tag;
  if (which === 3) slot3 = tag;
};

interface ClaimSummary {
  aSeen: boolean;
  aReady: boolean;
  bSeen: boolean;
  bReady: boolean;
  first: "" | "a" | "b";
}

function claimsFor(ws: Ws): ClaimSummary {
  let aSeen = false;
  let aReady = false;
  let bSeen = false;
  let bReady = false;
  let first: "" | "a" | "b" = "";
  const tags: ViewTag[] = [slot1, slot2, slot3];
  for (const tag of tags) {
    const inf = info(tag);
    const claims = inf.kind !== "none" && (ws === "w" ? inf.hasW : inf.hasX);
    if (!claims) continue;
    if (inf.id === "a") {
      if (!aSeen && first === "") first = "a";
      aSeen = true;
      if (inf.kind === "ready") aReady = true;
    } else {
      if (!bSeen && first === "") first = "b";
      bSeen = true;
      if (inf.kind === "ready") bReady = true;
    }
  }
  return { aSeen, aReady, bSeen, bReady, first };
}

function checkWorkspace(owners: ReturnType<typeof workspaceOwners>, ws: Ws): boolean {
  const cs = claimsFor(ws);
  const total = (cs.aSeen ? 1 : 0) + (cs.bSeen ? 1 : 0);
  const has = owners.has(ws);
  const result = owners.get(ws);
  if (total === 0) return !has && result === undefined;
  if (!has || result === undefined) return false;
  if (total === 1) {
    const only = cs.aSeen ? "a" : "b";
    const ready = cs.aSeen ? cs.aReady : cs.bReady;
    if (result.ok) return ready && result.owner === only;
    if (ready) return false;
    const expectedWhy = only === "a" ? "Provider a is unreachable: offline" : "Provider b is unreachable: offline";
    return result.error.kind === "owner-unavailable" &&
      result.error.workspace === ws &&
      result.error.provider === only &&
      result.error.state === "unreachable" &&
      result.error.why === expectedWhy;
  }
  const other = cs.first === "a" ? "b" : "a";
  if (result.ok) return false;
  if (result.error.kind !== "ambiguous-owner") return false;
  if (result.error.workspace !== ws) return false;
  if (result.error.providers.length !== 2) return false;
  if (cs.first !== "a" && cs.first !== "b") return false;
  return result.error.providers[0] === cs.first && result.error.providers[1] === other;
}

export const exactClassification = () => {
  const owners = workspaceOwners(activeViews());
  const wClaimed = claimsFor("w");
  const xClaimed = claimsFor("x");
  const expectedSize = ((wClaimed.aSeen || wClaimed.bSeen) ? 1 : 0) + ((xClaimed.aSeen || xClaimed.bSeen) ? 1 : 0);
  return owners.size === expectedSize && checkWorkspace(owners, "w") && checkWorkspace(owners, "x");
};

export const noDuplicateProviders = () => {
  const owners = workspaceOwners(activeViews());
  const w = owners.get("w");
  const x = owners.get("x");
  let ok = true;
  if (w !== undefined && !w.ok && w.error.kind === "ambiguous-owner") {
    const ps = w.error.providers;
    if (ps.length < 2) ok = false;
    for (let i = 0; i < ps.length; i++) {
      for (let j = i + 1; j < ps.length; j++) if (ps[i] === ps[j]) ok = false;
    }
  }
  if (x !== undefined && !x.ok && x.error.kind === "ambiguous-owner") {
    const ps = x.error.providers;
    if (ps.length < 2) ok = false;
    for (let i = 0; i < ps.length; i++) {
      for (let j = i + 1; j < ps.length; j++) if (ps[i] === ps[j]) ok = false;
    }
  }
  return ok;
};
