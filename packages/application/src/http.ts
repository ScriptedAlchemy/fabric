import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { createServer as createHttpsServer, request as httpsRequest } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { SecureContextOptions } from "node:tls";
import {
  parseApplicationHostDescription, parseApplicationHostRequestJson, parseApplicationHostResponseJson,
} from "@fabric/contract/application";
import type { ApplicationHostRequest } from "@fabric/contract/application";
import type { ApplicationHost } from "./types.ts";
import { ApplicationCreateNotSent, createBeforeDispatch } from "./errors.ts";
import {
  DEFAULT_MAX_PENDING, DEFAULT_MESSAGE_BYTES, DEFAULT_REQUEST_TIMEOUT_MS,
  dispatchApplicationRequest, errorResponse, messageText, parsed, positiveLimit,
  remoteApplicationHost, responseValue,
} from "./transport.ts";

export const APPLICATION_HOST_PATH = "/application/v1";
const SESSION_HEADER = "x-fabric-application-session";

function tokenBytes(token: string): Buffer {
  if (typeof token !== "string" || !/^[A-Za-z0-9._~-]{32,512}$/.test(token)) {
    throw new TypeError("Application host token must contain 32–512 ASCII token characters");
  }
  return Buffer.from(`Bearer ${token}`);
}

function loopback(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

function endpoint(value: string | URL): URL {
  const url = new URL(value);
  if (url.username || url.password || url.hash || url.search ||
      (url.protocol !== "https:" && (url.protocol !== "http:" || !loopback(url.hostname)))) {
    throw new TypeError("Application hosts require HTTPS, or HTTP on loopback, without credentials, query, or fragment");
  }
  if (url.pathname === "/") url.pathname = APPLICATION_HOST_PATH;
  if (url.pathname !== APPLICATION_HOST_PATH) throw new TypeError(`Application host URL must use ${APPLICATION_HOST_PATH}`);
  return url;
}

async function raceAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort: () => void = () => undefined;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
  try { return await Promise.race([operation, cancelled]); }
  finally { signal.removeEventListener("abort", abort); }
}

export interface HttpApplicationHostOptions {
  readonly url: string | URL;
  readonly token: string;
  /** An expected identity, checked against the authenticated server before returning. */
  readonly id?: string;
  readonly ca?: SecureContextOptions["ca"];
  readonly timeoutMs?: number;
  readonly maxMessageBytes?: number;
  readonly maxPending?: number;
}

/** Opens a connection. It never owns or destroys the services on the server. */
export async function createHttpApplicationHost(options: HttpApplicationHostOptions): Promise<ApplicationHost> {
  const url = endpoint(options.url);
  const authorization = tokenBytes(options.token).toString();
  const timeoutMs = positiveLimit(options.timeoutMs, DEFAULT_REQUEST_TIMEOUT_MS, "timeoutMs");
  const maxBytes = positiveLimit(options.maxMessageBytes, DEFAULT_MESSAGE_BYTES, "maxMessageBytes");
  const maxPending = positiveLimit(options.maxPending, DEFAULT_MAX_PENDING, "maxPending");
  const connection = new AbortController();
  let pending = 0;
  let session: string | undefined;

  async function exchange(message: ApplicationHostRequest, outer?: AbortSignal) {
    const managed = message.operation === "create" && message.request.creation !== undefined;
    const body = createBeforeDispatch(managed, () => {
      connection.signal.throwIfAborted();
      outer?.throwIfAborted();
      if (pending >= maxPending) throw new Error("Application host connection has too many pending requests");
      return messageText(message, maxBytes);
    });
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any(outer === undefined ? [connection.signal, deadline] : [connection.signal, outer, deadline]);
    pending++;
    try {
      return await new Promise<ReturnType<typeof responseValue>>((resolve, reject) => {
        const send = url.protocol === "https:" ? httpsRequest : httpRequest;
        let mayHaveDispatched = false;
        const request = createBeforeDispatch(managed, () => send(url, {
          method: "POST", signal,
          headers: { authorization, "content-type": "application/json", "content-length": Buffer.byteLength(body),
            ...(session === undefined ? {} : { [SESSION_HEADER]: session }) },
          ...(options.ca === undefined ? {} : { ca: options.ca }),
        }, response => {
          const responseSession = response.headers[SESSION_HEADER];
          if (typeof responseSession !== "string" || !/^[0-9a-f-]{36}$/.test(responseSession) ||
              (session !== undefined && responseSession !== session)) {
            response.destroy();
            reject(new Error("Application host session changed or is missing; stale observers cannot reconnect to a replacement host"));
            return;
          }
          if (response.statusCode !== 200) {
            response.destroy();
            reject(new Error(`Application host returned HTTP ${response.statusCode ?? "unknown"}`));
            return;
          }
          if (!/^application\/json(?:\s*;|$)/i.test(response.headers["content-type"] ?? "")) {
            response.destroy();
            reject(new TypeError("Application host returned a non-JSON response"));
            return;
          }
          const chunks: Buffer[] = [];
          let bytes = 0;
          response.on("data", (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes > maxBytes) {
              response.destroy();
              reject(new RangeError(`Application response exceeds ${maxBytes} bytes`));
            } else chunks.push(chunk);
          });
          response.on("aborted", () => reject(new Error("Application response was interrupted; the operation was not retried")));
          response.on("error", reject);
          response.on("end", () => {
            try {
              const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
              const value = responseValue(parsed(parseApplicationHostResponseJson(text)), message.id);
              session ??= responseSession;
              resolve(value);
            } catch (error) { reject(error); }
          });
        }));
        request.on("socket", socket => {
          // A connected socket can already have accepted the request bytes. On
          // a new connection, never conclude the HTTP request failed to send
          // once the underlying connection has opened.
          if (!socket.connecting) mayHaveDispatched = true;
          else socket.once("connect", () => { mayHaveDispatched = true; });
        });
        request.on("error", error => {
          const failure = signal.aborted ? signal.reason :
            new Error("Application connection failed; the operation may have run and was not retried", { cause: error });
          reject(managed && !mayHaveDispatched ? new ApplicationCreateNotSent(failure) : failure);
        });
        request.end(body);
      });
    } finally { pending--; }
  }

  try {
    const description = parsed(parseApplicationHostDescription(await exchange({ schema: 1, id: "describe", operation: "describe" })));
    if (options.id !== undefined && description.id !== options.id) throw new Error("Application host identity does not match the configured id");
    return remoteApplicationHost(description, "http", exchange, () => connection.abort(new Error("Application HTTP connection is closed")));
  } catch (error) {
    connection.abort(error);
    throw error;
  }
}

export interface ServeApplicationHostOptions {
  readonly host: ApplicationHost;
  readonly token: string;
  readonly hostname?: string;
  readonly port?: number;
  readonly tls?: SecureContextOptions;
  readonly requestTimeoutMs?: number;
  readonly maxMessageBytes?: number;
  readonly maxPending?: number;
}

export interface ApplicationHostServer {
  readonly url: string;
  /** Stops accepting observers. The caller still owns the underlying host. */
  close(options?: { readonly disposeHost?: boolean }): Promise<void>;
}

/** The token grants access to this whole host. Use separate hosts for separate authorities. */
export async function serveApplicationHost(options: ServeApplicationHostOptions): Promise<ApplicationHostServer> {
  const expected = tokenBytes(options.token);
  const hostname = options.hostname ?? "127.0.0.1";
  if (!loopback(hostname) && options.tls === undefined) throw new TypeError("A non-loopback application host must configure TLS");
  const port = options.port ?? 0;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new TypeError("port must be between 0 and 65535");
  const timeoutMs = positiveLimit(options.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS, "requestTimeoutMs");
  const maxBytes = positiveLimit(options.maxMessageBytes, DEFAULT_MESSAGE_BYTES, "maxMessageBytes");
  const maxPending = positiveLimit(options.maxPending, DEFAULT_MAX_PENDING, "maxPending");
  const active = new Set<AbortController>();
  const session = randomUUID();
  let stopped = false;

  function send(response: ServerResponse, status: number, value: unknown) {
    if (response.destroyed || response.writableEnded) return;
    const text = messageText(value, maxBytes);
    response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), "cache-control": "no-store", [SESSION_HEADER]: session });
    response.end(text);
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    let authorizationCount = 0;
    for (let index = 0; index < request.rawHeaders.length; index += 2) if (request.rawHeaders[index]?.toLowerCase() === "authorization") authorizationCount++;
    const actual = Buffer.from(request.headers.authorization ?? "");
    if (authorizationCount !== 1 || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      response.setHeader("connection", "close");
      send(response, 401, { error: "Unauthorized" });
      return;
    }
    if (request.headers.origin !== undefined) { send(response, 403, { error: "Browser origins are not accepted" }); return; }
    if (request.method !== "POST" || request.url !== APPLICATION_HOST_PATH) { send(response, 404, { error: "Unknown application endpoint" }); return; }
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] ?? "")) { send(response, 415, { error: "Expected application/json" }); return; }
    if (Number(request.headers["content-length"] ?? 0) > maxBytes) {
      response.setHeader("connection", "close");
      send(response, 413, { error: `Application request exceeds ${maxBytes} bytes` });
      return;
    }
    if (stopped || active.size >= maxPending) { send(response, 503, { error: "Application host is busy" }); return; }
    const controller = new AbortController();
    active.add(controller);
    let id = "invalid";
    const timer = setTimeout(() => controller.abort(new DOMException("Application request timed out", "TimeoutError")), timeoutMs);
    timer.unref();
    const disconnect = () => {
      if (!response.writableEnded) controller.abort(new Error("Application observer disconnected"));
    };
    request.once("aborted", disconnect);
    response.once("close", disconnect);
    try {
      const read = (async () => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const value of request) {
          const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
          bytes += chunk.length;
          if (bytes > maxBytes) throw new RangeError(`Application request exceeds ${maxBytes} bytes`);
          chunks.push(chunk);
        }
        return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
      })();
      const text = await raceAbort(read, controller.signal);
      const message = parsed(parseApplicationHostRequestJson(text));
      id = message.id;
      const receivedSession = request.headers[SESSION_HEADER];
      if (receivedSession !== session && (message.operation !== "describe" || receivedSession !== undefined)) {
        send(response, 409, errorResponse(id, new Error("Application host session changed; reconnect and explicitly attach to this host")));
        return;
      }
      if (message.operation === "cancel" || message.operation === "shutdown") throw new TypeError("This control operation is unavailable over HTTP");
      const result = await raceAbort(dispatchApplicationRequest(options.host, message, controller.signal), controller.signal);
      send(response, 200, result);
    } catch (error) {
      const status = error instanceof RangeError ? 413 : controller.signal.aborted ? 408 : 200;
      try { send(response, status, errorResponse(id, error)); } catch { response.destroy(); }
    } finally {
      clearTimeout(timer);
      request.removeListener("aborted", disconnect);
      response.removeListener("close", disconnect);
      active.delete(controller);
    }
  }

  const listener = (request: IncomingMessage, response: ServerResponse) => {
    void handle(request, response).catch(() => response.destroy());
  };
  const server = options.tls === undefined ? createHttpServer(listener) : createHttpsServer(options.tls, listener);
  server.requestTimeout = timeoutMs;
  server.headersTimeout = Math.min(timeoutMs, 60_000);
  await new Promise<void>((resolve, reject) => {
    const failed = (error: Error) => reject(error);
    server.once("error", failed);
    server.listen(port, hostname, () => { server.removeListener("error", failed); resolve(); });
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Application server did not bind a TCP address");
  const advertised = hostname.includes(":") ? `[${hostname}]` : hostname;
  const url = `${options.tls === undefined ? "http" : "https"}://${advertised}:${address.port}${APPLICATION_HOST_PATH}`;
  let closing: Promise<void> | undefined;
  return {
    url,
    close(closeOptions = {}) {
      if (closing === undefined) closing = (async () => {
        if (closeOptions.disposeHost) await options.host.dispose();
        stopped = true;
        for (const controller of active) controller.abort(new Error("Application server is closing"));
        await new Promise<void>((resolve, reject) => {
          server.close(error => error ? reject(error) : resolve());
          server.closeAllConnections();
        });
      })().catch(error => { closing = undefined; throw error; });
      return closing;
    },
  };
}
