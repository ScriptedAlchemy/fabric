export type ReleaseRefusalKind =
  | "untrusted-publisher"
  | "digest-mismatch"
  | "unsupported-contract"
  | "invalid-manifest"
  | "missing-expose"
  | "unknown-capability"
  | "descriptor-mismatch"
  | "invalid-input"
  | "unverified-load";

export class ReleaseRefused extends Error {
  readonly kind: ReleaseRefusalKind;
  readonly capability?: string;
  readonly path?: string;

  constructor(kind: ReleaseRefusalKind, detail: { readonly message: string; readonly capability?: string; readonly path?: string }) {
    super(detail.message);
    this.name = "ReleaseRefused";
    this.kind = kind;
    if (detail.capability !== undefined) this.capability = detail.capability;
    if (detail.path !== undefined) this.path = detail.path;
  }
}
