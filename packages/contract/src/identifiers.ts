import { fail, jsonParser, ok, stringAt } from "./validation.ts";
import type {
  ExportName,
  ExportSnapshotId,
  JobInputName,
  GuestArchitecture,
  JobId,
  ParseResult,
  ProviderId,
  PublisherId,
  ReleaseName,
  Sha256,
  WorkspaceName,
  WorkspacePath,
} from "./types.ts";

type BrandParser<T extends string> = (value: unknown, path: string) => ParseResult<T>;

function brandedString<T extends string>(
  expected: string,
  valid: (value: string) => boolean,
): BrandParser<T> {
  return (value, path) => {
    if (typeof value !== "string") return fail(path, "invalid-type", "Expected a string.");
    if (!value.isWellFormed()) return fail(path, "invalid-value", "Expected well-formed Unicode text.");
    if (!valid(value)) return fail(path, "invalid-value", `Expected ${expected}.`);
    return ok(value as T);
  };
}

const safeName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const digest = /^[0-9a-f]{64}$/;
const fingerprint = /^SHA256:[0-9a-f]{64}$/;
const maxPathLength = 4096;
const maxSegmentBytes = 255;
const utf8 = new TextEncoder();

function canonicalFilesystemText(value: string): boolean {
  return value.normalize("NFC") === value &&
    value.split("/").every((segment) => utf8.encode(segment).length <= maxSegmentBytes);
}

/** Validate the exact path string that will also be used for comparisons. */
export function filesystemPathAt(value: unknown, path: string): ParseResult<string> {
  const text = stringAt(value, path, false, maxPathLength);
  if (!text.ok) return text;
  if (!canonicalFilesystemText(text.value)) {
    return fail(path, "invalid-value", "Expected NFC path text with segments of at most 255 UTF-8 bytes.");
  }
  return text;
}

export const providerIdAt = brandedString<ProviderId>(
  "SHA256: followed by 64 lowercase hexadecimal digits",
  (value) => fingerprint.test(value),
);
export const publisherIdAt = brandedString<PublisherId>(
  "SHA256: followed by 64 lowercase hexadecimal digits",
  (value) => fingerprint.test(value),
);
export const sha256At = brandedString<Sha256>("64 lowercase hexadecimal digits", (value) =>
  digest.test(value),
);
export const jobIdAt = brandedString<JobId>(
  "a non-empty identifier of at most 128 letters, digits, dots, underscores, colons, or hyphens",
  (value) => /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value),
);
export const workspaceNameAt = brandedString<WorkspaceName>(
  "a safe workspace name of at most 64 characters",
  (value) => safeName.test(value),
);
export const exportNameAt = brandedString<ExportName>(
  "a safe export name of at most 64 characters",
  (value) => safeName.test(value),
);
export const jobInputNameAt = brandedString<JobInputName>(
  "a file name of at most 255 letters, digits, dots, underscores or hyphens",
  (value) => /^[A-Za-z0-9._-]{1,255}$/.test(value) && value !== "." && value !== "..",
);
export const exportSnapshotAt = brandedString<ExportSnapshotId>(
  "a lowercase version 4 UUID",
  (value) => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value),
);
export const releaseNameAt = brandedString<ReleaseName>(
  "fabric_ followed by the 64-digit lowercase release digest",
  (value) => /^fabric_[0-9a-f]{64}$/.test(value),
);
export const workspacePathAt = brandedString<WorkspacePath>(
  "a /workspace path of at most 4096 characters with a valid workspace name and nonempty segments of at most 255 characters other than dot or parent-directory segments",
  (value) => {
    if (
      value.length > maxPathLength ||
      !canonicalFilesystemText(value) ||
      !value.startsWith("/workspace/") ||
      value.includes("\\") ||
      value.includes("\0") ||
      value.includes(",")
    ) {
      return false;
    }
    const parts = value.slice("/workspace/".length).split("/");
    return safeName.test(parts[0] ?? "") && parts.every((part) => part.length > 0 && part.length <= 255 && part !== "." && part !== "..");
  },
);

export function absolutePathAt(value: unknown, path: string): ParseResult<`/${string}`> {
  const text = filesystemPathAt(value, path);
  if (!text.ok) return text;
  if (
    !text.value.startsWith("/") ||
    text.value.includes("\0") ||
    text.value.split("/").some((part) => part === "." || part === "..")
  ) {
    return fail(path, "invalid-value", "Expected an absolute normalized path.");
  }
  return ok(text.value as `/${string}`);
}

export const guestArchitectureAt = brandedString<GuestArchitecture>(
  "a Linux platform architecture such as amd64 or arm64",
  (value) => /^[a-z][a-z0-9]{1,15}$/.test(value),
);

const nodeArchitectures: Readonly<Partial<Record<string, string>>> = { x64: "amd64", ia32: "386", ppc64: "ppc64le" };

/** The architecture a container platform names for a Node.js `process.arch`. */
export function guestArchitecture(nodeArch: string): GuestArchitecture {
  const parsed = guestArchitectureAt(nodeArchitectures[nodeArch] ?? nodeArch, "$");
  if (!parsed.ok) throw new TypeError(`Unknown architecture ${nodeArch}.`);
  return parsed.value;
}

/** The architecture of a `linux/ARCH` platform. Fabric guests have no platform variants. */
export function parseGuestPlatform(value: unknown): ParseResult<GuestArchitecture> {
  if (typeof value !== "string" || !value.startsWith("linux/")) {
    return fail("$", "invalid-value", "Expected a platform such as linux/amd64 or linux/arm64.");
  }
  return guestArchitectureAt(value.slice(6), "$");
}

export function guestPlatform(architecture: GuestArchitecture): `linux/${string}` {
  return `linux/${architecture}`;
}

export function parseProviderId(value: unknown): ParseResult<ProviderId> {
  return providerIdAt(value, "$");
}

export function parsePublisherId(value: unknown): ParseResult<PublisherId> {
  return publisherIdAt(value, "$");
}

export function parseSha256(value: unknown): ParseResult<Sha256> {
  return sha256At(value, "$");
}

export function parseJobId(value: unknown): ParseResult<JobId> {
  return jobIdAt(value, "$");
}

export function parseWorkspaceName(value: unknown): ParseResult<WorkspaceName> {
  return workspaceNameAt(value, "$");
}

export function parseWorkspacePath(value: unknown): ParseResult<WorkspacePath> {
  return workspacePathAt(value, "$");
}

export function parseExportName(value: unknown): ParseResult<ExportName> {
  return exportNameAt(value, "$");
}

export function parseJobInputName(value: unknown): ParseResult<JobInputName> {
  return jobInputNameAt(value, "$");
}

export function parseExportSnapshot(value: unknown): ParseResult<ExportSnapshotId> {
  return exportSnapshotAt(value, "$");
}

export function parseReleaseName(value: unknown): ParseResult<ReleaseName> {
  return releaseNameAt(value, "$");
}

export const parseProviderIdJson = jsonParser(parseProviderId);
export const parsePublisherIdJson = jsonParser(parsePublisherId);
export const parseSha256Json = jsonParser(parseSha256);
export const parseJobIdJson = jsonParser(parseJobId);
export const parseWorkspaceNameJson = jsonParser(parseWorkspaceName);
export const parseWorkspacePathJson = jsonParser(parseWorkspacePath);
export const parseExportNameJson = jsonParser(parseExportName);
export const parseReleaseNameJson = jsonParser(parseReleaseName);

export function releaseNameFor(manifestDigest: Sha256): ReleaseName {
  return `fabric_${manifestDigest}` as ReleaseName;
}
