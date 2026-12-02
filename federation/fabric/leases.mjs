import { createHmac, timingSafeEqual } from "node:crypto";
import { isIPv4 } from "node:net";

export const leaseTtlMs = 30_000;
const authWindowMs = 60_000;

export function providerOrigin(value) {
  if (typeof value !== "string" || !URL.canParse(value)) return;
  const url = new URL(value);
  if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password &&
      url.pathname === "/" && !url.search && !url.hash) return url.origin;
}

function mac(key, time, body) {
  return createHmac("sha256", key).update(`${time}.`).update(body).digest();
}

export function authenticatePeer(key, headers, body) {
  const time = headers["x-fabric-time"];
  const authorization = /^Peer ([\da-f]{64})$/i.exec(headers.authorization ?? "");
  return Boolean(key && /^\d{1,15}$/.test(time ?? "") && Math.abs(Date.now() - Number(time)) <= authWindowMs &&
    authorization && timingSafeEqual(mac(key, time, body), Buffer.from(authorization[1], "hex")));
}

export async function requestLease(provider, key, method, path, body = "") {
  const time = String(Date.now());
  return fetch(new URL(path, provider), {
    method, body: body || undefined, redirect: "error", signal: AbortSignal.timeout(10_000),
    headers: { authorization: `Peer ${mac(key, time, body).toString("hex")}`, "x-fabric-time": time,
      ...(body && { "content-type": "application/json" }) },
  });
}

export function createLease({ expiresAt, onRelease }) {
  let phase = "granted";
  const controller = new AbortController();
  let timer = setTimeout(expire, Math.min(expiresAt - Date.now(), 2 ** 31 - 1)).unref();

  function expire() {
    const left = expiresAt - Date.now();
    if (left <= 0) end("expired");
    else timer = setTimeout(expire, Math.min(left, 2 ** 31 - 1)).unref();
  }
  function release() {
    onRelease?.();
    onRelease = undefined;
  }

  function end(state) {
    if (phase !== "granted" && phase !== "joined") return;
    const joined = phase === "joined";
    phase = state;
    clearTimeout(timer);
    if (joined && state === "cancelled") controller.abort(new DOMException("The lease was cancelled", "AbortError"));
    else release();
  }

  const cancel = () => end("cancelled");
  return {
    join() {
      if (phase !== "granted") return;
      if (Date.now() >= expiresAt) { end("expired"); return; }
      clearTimeout(timer);
      phase = "joined";
      return { signal: controller.signal, cancel, finish() {
        if (phase === "joined") end("released");
        else release();
      } };
    },
    cancel,
  };
}

export function validLinks(links) {
  return Array.isArray(links) && links.every(link => link && isIPv4(link.address ?? "") &&
    Number.isInteger(link.prefix) && link.prefix >= 0 && link.prefix <= 32 &&
    (link.kind === "tcp" ? ["required", "optional"].includes(link.encryption)
      : link.kind === "rdma" && typeof link.device === "string" && link.device.length > 0 &&
        Number.isSafeInteger(link.port) && link.port > 0 && Number.isSafeInteger(link.gidIndex) &&
        link.gidIndex >= 0 && typeof link.direct === "boolean"));
}
