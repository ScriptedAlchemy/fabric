import type { FabricRemoteGate } from "@fabric/client";
import { field } from "@fabric/contract/wire";
import { ApplicationError } from "./errors.ts";
import { lazyStream, streamCall } from "./stream.ts";
import type { ApplicationModuleLoader } from "./types.ts";

function releaseStreams(owner: AbortSignal) {
  owner.throwIfAborted();
  const active = new Set<Promise<void>>();
  const producers = new AbortController();
  const release = new AbortController();
  const end = async (reason: unknown) => {
    producers.abort(reason);
    await Promise.allSettled(active);
  };
  const abort = () => { void end(owner.reason).then(() => release.abort(owner.reason)); };
  owner.addEventListener("abort", abort, { once: true });
  return {
    signal: producers.signal,
    releaseSignal: release.signal,
    hold(ended: Promise<void>) {
      active.add(ended);
      void ended.then(() => active.delete(ended));
    },
    end,
    detach() { owner.removeEventListener("abort", abort); },
  };
}

/** Uses the existing pin, byte-verification and share-scope gate for every open. */
export function createApplicationLoader(gate: Pick<FabricRemoteGate, "open">): ApplicationModuleLoader {
  return async (request, context) => {
    const streams = releaseStreams(context.signal);
    const opened = await gate.open({
      capability: request.capability,
      ...(request.release === undefined ? {} : { release: request.release }),
      ...(request.contractVersion === undefined ? {} : { contractVersion: request.contractVersion }),
    }, {
      signal: streams.releaseSignal,
      waitForCleanup: true,
      context: {
        resources: context.resources,
        dependencies: context.dependencies,
        ...(context.configuration === undefined ? {} : { configuration: context.configuration }),
      },
    }).catch(error => {
      streams.detach();
      throw error;
    });
    let produce: unknown;
    try { produce = field(opened.instance, "stream"); } catch (error) {
      streams.detach();
      try { await opened.close(); } catch (cleanup) { throw new AggregateError([error, cleanup], "Release startup cleanup failed"); }
      throw error;
    }
    return {
      release: opened.release,
      contractVersion: opened.contractVersion,
      descriptor: opened.descriptor,
      instance: opened.instance,
      invoke: opened.invoke,
      ...(typeof produce !== "function" ? {} : {
        stream: (verb, input, options) => lazyStream(signal => {
          const call = streamCall(opened.descriptor, verb, input);
          return { source: produce.call(opened.instance, verb, call.input, { signal }), item: call.item };
        }, options, streams),
      }),
      close() {
        streams.detach();
        return streams.end(new ApplicationError("service-closed", `${request.capability} is closing`)).then(() => opened.close());
      },
    };
  };
}
