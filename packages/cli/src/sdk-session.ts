import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createApplicationFabric, snapshotDefinition } from "@fabric/application/fabric";
import { isApplicationContract, type ApplicationContract } from "@fabric/application/contract";
import { connectGuestApplicationHost } from "@fabric/application/guest-host";
import type { ApplicationCallOptions, TypedServiceHandle } from "@fabric/application/types";
import { untilAbort } from "@fabric/client/abort";
import { parsePins, stageRelease } from "@fabric/client/release/cache";
import type { ReleaseFileSource, ReleasePin } from "@fabric/client/release/cache";
import type { JsonValue } from "@fabric/contract";
import { sessionHostModule } from "./build-dir.ts";
import { discoverMembership } from "./enrollment.ts";
import { withProviderRelease } from "./remote-origin.ts";
import { advertisedRelease, readyProviders, type FabricReleaseOptions } from "./sdk-capabilities.ts";
import type { OpenSpan } from "./span-open.ts";

export interface SessionImportOptions extends ApplicationCallOptions {
  readonly release: string;
  readonly configuration?: JsonValue;
}

export interface FabricSession extends Omit<OpenSpan, "workspace"> {
  /** Absolute guest path of the session's private writable workspace. */
  readonly workspace?: string;
  /**
   * Ends the session. Every call returns the same report. `error` is set if an application did not shut down in time
   * and was stopped. A cleanup that fails rejects.
   */
  close(): ReturnType<OpenSpan["close"]>;
  import<C extends ApplicationContract>(contract: C, options: SessionImportOptions): Promise<TypedServiceHandle<C>>;
}

export function sessionReleases(home: string, project: string, options?: FabricReleaseOptions) {
  const pins = parsePins(options?.pins ?? []);
  const directories = new Map(Object.entries(options?.directories ?? {}).map(([digest, directory]) => [digest, resolve(project, directory)]));

  async function stage(pin: ReleasePin, destination: string, signal: AbortSignal) {
    const write = (source: ReleaseFileSource) => stageRelease(source, destination, pin, signal);
    const local = directories.get(pin.artifactManifest);
    if (local !== undefined) {
      return write({ digest: pin.artifactManifest, read: (path, _size, signal) => readFile(join(local, path), { signal }) });
    }
    const membership = await untilAbort(() => discoverMembership(home), signal);
    const provider = readyProviders(membership).find(provider => advertisedRelease(provider, pin) !== undefined);
    if (!provider) throw new Error(`No ready provider advertises pinned release ${pin.artifactManifest}. Configure releases.directories for a local release.`);
    return withProviderRelease(membership, provider.id, home, pin.artifactManifest, signal, write);
  }

  return (workspace: OpenSpan["workspace"]) => {
    const lifetime = new AbortController();
    const staged = new Map<string, ReturnType<typeof stage>>();
    let resident: ReturnType<typeof start> | undefined;

    async function start(files: NonNullable<OpenSpan["workspace"]>) {
      const script = `session-host-${randomUUID()}.mjs`;
      await files.withApplicationFiles(async (directory, signal) => {
        const writing = AbortSignal.any([lifetime.signal, signal]);
        const bytes = await readFile(sessionHostModule, { signal: writing });
        await writeFile(join(directory, script), bytes, { flag: "wx", mode: 0o600, signal: writing });
      });
      // Save the control pipes before Node starts. Application code and children inheriting
      // standard I/O get EOF on stdin and send both output streams to diagnostics.
      const host = await connectGuestApplicationHost({ run: files.runHost }, "/bin/sh",
        ["-c", 'exec node "$@" 3<&0 4>&1 </dev/null >&2', "session-host",
          `${files.applicationPath}/${script}`, files.applicationPath, files.path, JSON.stringify(pins)],
        { id: "span-session", cwd: files.path, signal: lifetime.signal });
      return { host, fabric: createApplicationFabric({ hosts: [host] }) };
    }

    async function importRelease<C extends ApplicationContract>(contract: C, options: SessionImportOptions): Promise<TypedServiceHandle<C>> {
      const { release, signal, configuration } = options;
      const request = signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal;
      request.throwIfAborted();
      if (!isApplicationContract(contract)) throw new TypeError("Session import needs a contract built with capability().");
      const pin = pins.find(pin => pin.artifactManifest === release);
      if (!pin) throw new Error("Session import requires a pinned release digest.");
      if (!workspace) throw new Error("The selected Fabric remote cannot stage session imports.");
      const definition = snapshotDefinition({ name: `import-${randomUUID()}`, contract, release, resources: { workspace: "workspace" },
        ...(configuration !== undefined && { configuration }) });
      let writing = staged.get(release);
      if (!writing) {
        writing = workspace.withApplicationFiles(async (directory, signal) => {
          const staging = AbortSignal.any([lifetime.signal, signal]);
          const temporary = await mkdtemp(join(directory, ".stage-"));
          try {
            const manifest = await stage(pin, temporary, staging);
            staging.throwIfAborted();
            await rename(temporary, join(directory, release));
            return manifest;
          } finally {
            await rm(temporary, { recursive: true, force: true });
          }
        });
        staged.set(release, writing);
        void writing.catch(() => staged.delete(release));
      }
      const manifest = await untilAbort(() => writing, request);
      const listed = manifest.capabilities[contract.id];
      if (listed?.contract !== contract.version) {
        throw new Error(`Pinned release does not provide ${contract.id} at contract version ${contract.version}.`);
      }
      if (listed.descriptor && !contract.accepts(listed.descriptor)) {
        throw new Error(`Pinned release descriptor does not match the contract for ${contract.id}.`);
      }
      request.throwIfAborted();
      if (!resident) {
        resident = start(workspace);
        // A host that never opened received no request, so a later import can start another.
        // One that opened and then exited stays failed, because its calls may have run.
        void resident.catch(() => { resident = undefined; });
      }
      const { fabric } = await untilAbort(() => resident!, request);
      return fabric.create(definition, { signal: request });
    }

    return {
      import: importRelease,
      /** Stops the host. Resolves with why the application did not shut down, or rejects if its own cleanup failed. */
      async close(): Promise<string | undefined> {
        lifetime.abort(new Error("Fabric session closed."));
        const connected = await resident?.catch(() => undefined);
        try {
          if (connected) {
            try { await connected.host.dispose(); }
            catch (error) {
              // Only the local deadline rejects with a DOMException. A failure the application reports is a plain Error.
              if (!(error instanceof DOMException && error.name === "TimeoutError")) throw error;
              return "The session application did not shut down within 30 seconds, so Fabric stopped its process. Its cleanup may not have run.";
            }
            finally { await connected.host.terminate(); }
          }
        } finally {
          await Promise.allSettled(staged.values());
        }
      },
    };
  };
}
