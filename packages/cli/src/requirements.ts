import { guestArchitecture } from "@fabric/contract";
import type { GuestArchitecture, ProviderCapabilities } from "@fabric/contract";
import { UsageError } from "./usage.ts";

export interface Requirements {
  terms: string[];
  architecture?: GuestArchitecture;
  platform?: "linux" | "darwin";
  backend?: "native-vm" | "wasm";
  cuda?: true;
  /** Provider names or IDs that must not take the job. */
  avoid?: string[];
}

const aliases = new Map([
  ["arm", "arm64"], ["aarch64", "arm64"], ["x64", "amd64"], ["x86_64", "amd64"],
  ["darwin", "macos"], ["native-vm", "native"], ["host=darwin", "host=macos"],
]);

export function requirements(tokens: readonly string[], host = false): Requirements {
  const terms = tokens.flatMap(token => token.split(",")).map(term => aliases.get(term) ?? term);
  const result: Requirements = { terms };
  const conflict = () => new UsageError(`Incompatible requirements: ${terms.join(", ")}.`);
  if (!terms.length || terms.some(term => !term)) throw new UsageError("Specify one or more requirements, such as arm,linux.");
  for (const term of terms) {
    if (/^not=./.test(term)) {
      (result.avoid ??= []).push(term.slice(4));
    } else if (term === "arm64" || term === "amd64") {
      if (result.architecture && result.architecture !== term) throw conflict();
      result.architecture = guestArchitecture(term);
    } else if (term === "native" || term === "wasm") {
      const backend = term === "wasm" ? "wasm" : "native-vm";
      if (host || result.backend && result.backend !== backend) throw conflict();
      result.backend = backend;
    } else if (["macos", "cuda", "host=macos", "host=linux", "linux"].includes(term)) {
      if (!host && (term === "macos" || term === "cuda")) {
        throw new UsageError(`${term} needs an approved host workspace. Use fabric on ${term} --workspace NAME -- COMMAND. Linux guests cannot provide ${term}.`);
      }
      if (term === "cuda") result.cuda = true;
      if (term === "linux" && !host) continue;
      const platform = term === "host=macos" || term === "macos" ? "darwin" : "linux";
      if (result.platform && result.platform !== platform) throw conflict();
      result.platform = platform;
    } else {
      throw new UsageError(`Unknown requirement "${term}". Use arm, x64, linux, native, wasm, host=linux, host=macos, macos, cuda or not=PROVIDER.`);
    }
  }
  if (result.architecture && !host) {
    if (result.backend === "wasm") throw conflict();
    result.backend = "native-vm";
  }
  return result;
}

export const avoids = ({ avoid }: Requirements, { id, name }: Pick<ProviderCapabilities, "id" | "name">) =>
  !!avoid?.some(provider => provider === id || provider === name);

export function matchesRequirements(needs: Requirements,
  provider: Pick<ProviderCapabilities, "id" | "name" | "platform" | "architecture" | "nativeAdmissionRefusal"> & { backends: readonly { kind: string }[] }) {
  return !avoids(needs, provider) &&
    (!needs.platform || provider.platform === needs.platform) &&
    (!needs.architecture || provider.architecture === needs.architecture) &&
    (!needs.backend || provider.backends.some(backend => backend.kind === needs.backend)) &&
    !(needs.backend === "native-vm" && provider.nativeAdmissionRefusal);
}
