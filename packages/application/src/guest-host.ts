import type { JsonValue } from "@fabric/contract";
import { peerSmallBytes } from "@fabric/contract/peer";
import { guestLines, protocolError } from "./guest-lines.ts";
import type { GuestServiceRunner } from "./guest-service.ts";
import { connectApplicationMessages, serveApplicationMessages } from "./messages.ts";
import type { ApplicationMessageClientOptions } from "./messages.ts";
import { DEFAULT_MAX_PENDING, messageText } from "./transport.ts";
import type { ApplicationHost } from "./types.ts";

const limits = { maxMessageBytes: peerSmallBytes };
const frame = (value: unknown) => Buffer.from(messageText(value, peerSmallBytes) + "\n");

/** Runs the application message transport on an owned guest command's stdin and stdout. */
export function connectGuestApplicationHost(runner: GuestServiceRunner, command: string, args: readonly string[],
  options: Pick<ApplicationMessageClientOptions, "id" | "signal"> & { cwd: string }) {
  const stop = new AbortController();
  const outgoing: Buffer[] = [];
  let wake = Promise.withResolvers<void>();
  let receive: (message: JsonValue) => void;
  let failed: (error: unknown) => void;
  const lines = guestLines(value => receive(value));
  const notify = () => {
    wake.resolve();
    wake = Promise.withResolvers<void>();
  };
  async function* stdin() {
    while (!stop.signal.aborted) {
      const bytes = outgoing.shift();
      if (bytes) yield bytes;
      else await wake.promise;
    }
  }
  const finished = Promise.resolve().then(() => runner.run(command, args, {
    cwd: options.cwd, signal: stop.signal, stdin: stdin(), onStdout: chunk => lines.write(chunk),
  })).then(result => {
    const detail = (result.error || ("stderr" in result && typeof result.stderr === "string" && result.stderr.trim().slice(-2048))) ||
      `exit ${result.exitCode ?? "unknown"}`;
    failed(lines.partial ? protocolError() : new Error(`Guest application host ended: ${detail}`));
  }, error => { failed(error); }).finally(() => {
    stop.abort(new Error("Guest application host ended."));
    outgoing.length = 0;
    notify();
  });
  return connectApplicationMessages({
    send(message) {
      stop.signal.throwIfAborted();
      if (outgoing.length >= DEFAULT_MAX_PENDING * 2) throw new Error("Guest application host input queue is full.");
      outgoing.push(frame(message));
      notify();
    },
    onMessage(handler) { receive = handler; },
    onExit(handler) { failed = handler; },
    async terminate() {
      stop.abort(new Error("Guest application host closed."));
      outgoing.length = 0;
      notify();
      await finished;
    },
  }, "guest", { ...options, ...limits });
}

/** Serve the application message transport inside the guest process. */
export async function serveGuestApplicationHost(host: ApplicationHost) {
  let receive: (message: JsonValue) => void;
  let disconnected: () => void;
  let closed = false;
  const lines = guestLines(value => receive(value));
  const write = process.stdout.write.bind(process.stdout);
  const server = serveApplicationMessages(host, {
    send: message => { write(frame(message)); },
    onMessage(handler) { receive = handler; },
    onClose(handler) { disconnected = handler; },
    close() {
      if (closed) return;
      closed = true;
      process.stdin.destroy();
      disconnected();
    },
  }, limits);
  try {
    for await (const chunk of process.stdin) lines.write(chunk);
    if (lines.partial) throw protocolError();
  } catch (error) {
    if (!closed) throw error;
  } finally {
    await server.close();
  }
}
