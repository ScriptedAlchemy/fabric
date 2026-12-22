import { parseOffer, parseProviderCapabilities } from "./capabilities.ts";
import { providerIdAt } from "./identifiers.ts";
import { decodeJsonText, recordAt } from "./validation.ts";
import type { ProviderId } from "./types.ts";

export const jobScopes = ["guest-jobs", "workspace-commands"] as const;
export type JobScope = typeof jobScopes[number];
export interface RoceProbe {
  readonly port: number;
  readonly token: string;
}

export interface ProviderLink {
  readonly url: string;
  readonly prefix: number;
  readonly mbps: number | null;
  readonly roce?: string;
  readonly roceProbe?: RoceProbe;
}
export interface ProviderLocation { readonly url: string; readonly links?: readonly ProviderLink[] }
export interface ProviderAddress extends ProviderLocation { readonly id: ProviderId }
/** A provider as the seed lists it: where it listens and the name it enrolled with. */
export interface EnrolledProvider extends ProviderAddress { readonly name: string }
export interface Member extends EnrolledProvider { readonly scopes: readonly JobScope[] }
export interface MemberAccess { readonly id: ProviderId; readonly credential: string }
export interface Enrollment { readonly fabricName: string; readonly seed: ProviderAddress; readonly access: MemberAccess }
export interface Invite { readonly fabricName: string; readonly seed: ProviderAddress; readonly code: string }
export interface AuthorityState {
  readonly fabricName: string;
  readonly self: MemberAccess;
  readonly accepted: readonly (Member & { readonly digest: string })[];
  readonly invites: readonly { readonly digest: string; readonly scopes: readonly JobScope[]; readonly expires: number }[];
}
export const maxGrantTtlMs = 24 * 60 * 60 * 1000;
export const membershipBodyLimit = 64 * 1024;
export const membershipProtocol = 1;
export const maxProviderLinks = 8;

/** The most RAM an emulated Wasm guest is given. A larger guest runs only in a native VM. */
export const wasmGuestMaximumMiB = 2048;
/** The reference native image does not boot below this. */
export const nativeVmMinimumMiB = 128;

/** The Fabric Wasm kernel reserves 9 MiB of guest RAM for each possible CPU. */
export const wasmCpuStateMiB = 9;
/** Leave room for the bundled Linux kernel and base userspace after reserving CPU state. */
export const wasmGuestReserveMiB = 32;

/** A preflight limit for the bundled guest, not a guarantee that an arbitrary workload fits. */
export function wasmCpuStateLimit(memoryMiB: number) {
  return Math.max(0, Math.floor((memoryMiB - wasmGuestReserveMiB) / wasmCpuStateMiB));
}

export function wasmCpuStateRefusal(cpus: number, memoryMiB: number) {
  if (cpus <= wasmCpuStateLimit(memoryMiB)) return undefined;
  return `A ${cpus}-vCPU Wasm guest needs ${cpus * wasmCpuStateMiB} MiB for CPU state alone plus a ${wasmGuestReserveMiB} MiB Linux reserve (at least ${cpus * wasmCpuStateMiB + wasmGuestReserveMiB} MiB total); ${memoryMiB} MiB leaves room for at most ${wasmCpuStateLimit(memoryMiB)} vCPUs`;
}

function invalid(field: string): never {
  throw new TypeError(`Invalid membership field ${field}`);
}

function shape(value: unknown, fields: readonly string[], optional: readonly string[] = []) {
  const parsed = recordAt(value, "$");
  if (!parsed.ok) return invalid("$");
  const record = parsed.value;
  for (const field of fields) if (!Object.hasOwn(record, field)) invalid(field);
  for (const field of Object.keys(record)) if (!fields.includes(field) && !optional.includes(field)) invalid(field);
  return record;
}

function object(value: unknown, ...fields: string[]) {
  return shape(value, fields);
}

function list<T>(value: unknown, parse: (item: unknown) => T): T[] {
  if (!Array.isArray(value)) return invalid("list");
  return value.map(parse);
}

export function membershipName(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value)) return invalid("name");
  return value;
}

function integer(value: unknown, field: string, minimum = 0): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) return invalid(field);
  return value;
}

function bytes(value: unknown, pattern: RegExp, field: string): string {
  if (typeof value !== "string" || !pattern.test(value)) return invalid(field);
  return value;
}

export function membershipProviderId(value: unknown): ProviderId {
  const id = providerIdAt(value, "$.id");
  if (!id.ok) return invalid("id");
  return id.value;
}

export function membershipOrigin(value: unknown, field = "url"): string {
  if (typeof value !== "string" || value.length > 512) return invalid(field);
  const parsed = URL.parse(value);
  if (parsed?.protocol !== "https:" || value !== parsed.origin) return invalid(field);
  return value;
}

export function membershipCredential(value: unknown): string {
  return bytes(value, /^[A-Za-z0-9_-]{43}$/, "credential");
}

function digest(value: unknown): string {
  return bytes(value, /^[a-f0-9]{64}$/, "digest");
}

export function jobScope(value: unknown): JobScope {
  if (value !== "guest-jobs" && value !== "workspace-commands") return invalid("scope");
  return value;
}

function scopes(value: unknown) {
  const parsed = list(value, jobScope);
  if (parsed.length === 0 || new Set(parsed).size !== parsed.length) return invalid("scopes");
  return parsed;
}

function providerLinks(value: unknown, origin: string) {
  if (!Array.isArray(value) || value.length > maxProviderLinks) return invalid("links");
  const { port } = new URL(origin);
  const links = list(value, item => {
    const { url, mbps, prefix, roce, roceProbe } = shape(item, ["url", "mbps", "prefix"], ["roce", "roceProbe"]);
    const link = membershipOrigin(url, "links.url");
    const endpoint = new URL(link);
    if (!/^(?:\d{1,3}\.){3}\d{1,3}$/.test(endpoint.hostname) || endpoint.port !== port) {
      return invalid("links.url");
    }
    const mask = integer(prefix, "links.prefix", 1);
    if (mask > 32) return invalid("links.prefix");
    const device = roce === undefined ? undefined : bytes(roce, /^[A-Za-z0-9_.-]{1,63}$/, "links.roce");
    if (device && /^(0|127|22[4-9]|2[3-5][0-9])\./.test(endpoint.hostname)) return invalid("links.roce");
    let probe: RoceProbe | undefined;
    if (roceProbe !== undefined) {
      if (!device) return invalid("links.roceProbe");
      const { port, token } = object(roceProbe, "port", "token");
      const number = integer(port, "links.roceProbe.port", 1);
      if (number > 65535) return invalid("links.roceProbe.port");
      probe = { port: number, token: digest(token) };
    }
    return { url: link, prefix: mask, mbps: mbps === null ? null : integer(mbps, "links.mbps", 1),
      ...(device && { roce: device }), ...(probe && { roceProbe: probe }) };
  });
  if (new Set(links.map(link => link.url)).size !== links.length) return invalid("links");
  return links;
}

function providerLocation({ url, links }: { url?: unknown; links?: unknown }): ProviderLocation {
  const origin = membershipOrigin(url);
  return links === undefined ? { url: origin } : { url: origin, links: providerLinks(links, origin) };
}

export function providerAddress(value: unknown): ProviderAddress {
  const address = shape(value, ["id", "url"], ["links"]);
  return { id: membershipProviderId(address.id), ...providerLocation(address) };
}

function enrolledProvider(value: unknown): EnrolledProvider {
  const entry = shape(value, ["id", "url", "name"], ["links"]);
  return { id: membershipProviderId(entry.id), ...providerLocation(entry), name: membershipName(entry.name) };
}

function memberAccess(value: unknown): MemberAccess {
  const { id, credential } = object(value, "id", "credential");
  return { id: membershipProviderId(id), credential: membershipCredential(credential) };
}

function enrollment(value: unknown): Enrollment {
  const { schema, fabricName, seed, access } = object(value, "schema", "fabricName", "seed", "access");
  if (schema !== membershipProtocol) return invalid("schema");
  return { fabricName: membershipName(fabricName), seed: providerAddress(seed), access: memberAccess(access) };
}

function invite(value: unknown): Invite {
  const { schema, fabricName, seed, code } = object(value, "schema", "fabricName", "seed", "code");
  if (schema !== membershipProtocol) return invalid("schema");
  return { fabricName: membershipName(fabricName), seed: providerAddress(seed), code: membershipCredential(code) };
}

function authority(value: unknown): AuthorityState {
  const { schema, fabricName, self, accepted, invites } = object(value, "schema", "fabricName", "self", "accepted", "invites");
  if (schema !== membershipProtocol) return invalid("schema");
  const own = memberAccess(self);
  const enrolled = list(accepted, item => {
    const m = shape(item, ["id", "url", "name", "scopes", "digest"], ["links"]);
    return {
      id: membershipProviderId(m.id), ...providerLocation(m), name: membershipName(m.name),
      scopes: scopes(m.scopes), digest: digest(m.digest),
    };
  });
  const ids = new Set([own.id]);
  const digests = new Set<string>();
  for (const member of enrolled) {
    if (ids.has(member.id) || digests.has(member.digest)) return invalid("accepted");
    ids.add(member.id);
    digests.add(member.digest);
  }
  return { fabricName: membershipName(fabricName), self: own, accepted: enrolled, invites: list(invites, item => {
    const i = object(item, "digest", "scopes", "expires");
    return { digest: digest(i.digest), scopes: scopes(i.scopes), expires: integer(i.expires, "expires", 1) };
  }) };
}

function localScopes(value: unknown) {
  const { schema, accepted } = object(value, "schema", "accepted");
  if (schema !== membershipProtocol) return invalid("schema");
  const entries = list(accepted, entry => {
    const member = object(entry, "id", "scopes");
    return { id: membershipProviderId(member.id), scopes: scopes(member.scopes) };
  });
  if (new Set(entries.map(entry => entry.id)).size !== entries.length) return invalid("accepted");
  return entries;
}

function join(value: unknown) {
  const { code, name, url, links, fabricName } = shape(value, ["code", "name", "url", "fabricName"], ["links"]);
  return { code: membershipCredential(code), name: membershipName(name), ...providerLocation({ url, links }), fabricName: membershipName(fabricName) };
}

export function grantToken(value: unknown): string {
  return bytes(value, /^[A-Za-z0-9_-]{43}$/, "token");
}

function grantRequest(value: unknown) {
  const { audience, scope } = object(value, "audience", "scope");
  return { audience: membershipProviderId(audience), scope: scope === "discovery" ? scope : jobScope(scope) } as const;
}

function grantCheck(value: unknown) {
  const { token, scope } = object(value, "token", "scope");
  return { token: grantToken(token), scope: scope === "discovery" ? scope : jobScope(scope) } as const;
}

function snapshot(value: unknown) {
  const { fabricName, self, providers } = object(value, "fabricName", "self", "providers");
  return { fabricName: membershipName(fabricName), self: enrolledProvider(self), providers: list(providers, enrolledProvider) };
}

function local(value: unknown) {
  const { enrollment: entry, self } = object(value, "enrollment", "self");
  const declared = providerAddress(self);
  const parsed = enrollment(entry);
  if (declared.id !== parsed.access.id) return invalid("self");
  return { origin: declared.url, enrollment: parsed, self: declared };
}

function revoked(value: unknown) {
  const parsed = object(value, "revoked").revoked;
  if (typeof parsed !== "boolean") return invalid("revoked");
  return parsed;
}

function membershipDecoder<T>(parse: (value: unknown) => T) {
  return (source: Uint8Array): T => {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(source);
    const decoded = decodeJsonText(text);
    if (!decoded.ok) return invalid("JSON");
    return parse(decoded.value);
  };
}

/**
 * The response header of a view that states the host's available memory. Providers update one at a time and readers
 * refuse an offer with a field they do not know, but every reader ignores a header it does not know.
 */
export const hostMemoryHeader = "fabric-host-available-mib";

export function parseHostMemory(header: unknown) {
  return typeof header === "string" && /^\d{1,9}$/.test(header) ? { hostAvailableMiB: Number(header) } : {};
}

function view(value: unknown) {
  const { capabilities, offer } = object(value, "capabilities", "offer");
  const parsed = parseProviderCapabilities(capabilities);
  const capacity = parseOffer(offer);
  if (!parsed.ok) return invalid("capabilities");
  if (!capacity.ok || capacity.value.provider !== parsed.value.id) return invalid("offer");
  return { capabilities: parsed.value, offer: capacity.value };
}

function hostSample(value: unknown) {
  const { identity, loadAverage } = object(value, "identity", "loadAverage");
  const { platform, architecture, hardwareModel, cores, id } = object(identity, "platform", "architecture", "hardwareModel", "cores", "id");
  if (typeof hardwareModel !== "string" || !hardwareModel.trim() || hardwareModel.length > 512) return invalid("hardwareModel");
  if (!Array.isArray(loadAverage) || loadAverage.length !== 3) return invalid("loadAverage");
  function average(item: unknown) {
    if (typeof item !== "number" || !Number.isFinite(item) || item < 0) return invalid("loadAverage");
    return item;
  }
  return { identity: { platform: membershipName(platform), architecture: membershipName(architecture), hardwareModel,
    cores: integer(cores, "cores", 1), id: digest(id) },
  loadAverage: [average(loadAverage[0]), average(loadAverage[1]), average(loadAverage[2])] as const };
}

export const membershipWire = {
  view: membershipDecoder(view),
  hostSample: membershipDecoder(hostSample),
  access: membershipDecoder(memberAccess),
  authority: membershipDecoder(authority),
  enrollment: membershipDecoder(enrollment),
  invite: membershipDecoder(invite),
  inviteRequest: membershipDecoder(value => scopes(object(value, "scopes").scopes)),
  join: membershipDecoder(join),
  address: membershipDecoder(providerAddress),
  registration: membershipDecoder(value => providerLocation(shape(value, ["url"], ["links"]))),
  grantRequest: membershipDecoder(grantRequest),
  grantCheck: membershipDecoder(grantCheck),
  grant: membershipDecoder(value => grantToken(object(value, "token").token)),
  principal: membershipDecoder(value => membershipProviderId(object(value, "id").id)),
  snapshot: membershipDecoder(snapshot),
  local: membershipDecoder(local),
  localScopes: membershipDecoder(localScopes),
  revoked: membershipDecoder(revoked),
  document: membershipDecoder(value => value),
  workspaceAccessChanged: membershipDecoder(value => {
    const { changed } = object(value, "changed");
    if (typeof changed !== "boolean") return invalid("changed");
    return changed;
  }),
};

export type GrantScope = ReturnType<typeof grantRequest>["scope"];
