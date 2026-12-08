import { readFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import type { ProviderLocation } from "./membership.ts";

export function interfaceSpeedMbps(name: string) {
  if (process.platform !== "linux") return undefined;
  try {
    const speed = Number(readFileSync(`/sys/class/net/${name}/speed`, "utf8"));
    return Number.isSafeInteger(speed) && speed > 0 ? speed : undefined;
  } catch {
    return undefined;
  }
}

function ipv4Number(address: string) {
  return address.split(".").reduce((value, octet) => (value << 8) | Number(octet), 0);
}

export function sharedProviderLinks(target: ProviderLocation, interfaces = networkInterfaces(), speed = interfaceSpeedMbps) {
  const networks = Object.entries(interfaces).flatMap(([name, entries]) => (entries ?? []).flatMap(entry => {
    if (entry.family !== "IPv4") return [];
    const mask = ipv4Number(entry.netmask);
    return [{ name, mask, subnet: ipv4Number(entry.address) & mask, prefix: mask >>> 0 }];
  })).sort((a, b) => b.prefix - a.prefix);
  function network(url: string) {
    const host = new URL(url).hostname;
    if (!isIPv4(host)) return undefined;
    const ip = ipv4Number(host);
    return networks.find(({ mask, subnet }) => (ip & mask) === subnet);
  }
  const primary = network(target.url);
  const primarySpeed = primary === undefined ? 0 : speed(primary.name) ?? 0;
  return (target.links ?? []).flatMap(link => {
    const local = network(link.url);
    if (!local) return [];
    const mbps = Math.min(link.mbps, speed(local.name) ?? Infinity);
    return mbps > primarySpeed ? [{ url: link.url, mbps }] : [];
  }).sort((a, b) => b.mbps - a.mbps || a.url.localeCompare(b.url)).map(link => link.url);
}
