import { readFile, readdir } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";

function gidAddress(gid) {
  if (!gid) return;
  const mapped = /^(?:::|(?:0{1,4}:){5})ffff:([\da-f]{1,4}):([\da-f]{1,4})$/i.exec(gid);
  if (mapped) {
    const [high, low] = mapped.slice(1).map(value => Number.parseInt(value, 16));
    return [high >> 8, high & 255, low >> 8, low & 255].join(".");
  }
  const tail = gid.replace(/^(?:::|(?:0{1,4}:){5})ffff:/i, "");
  if (gid !== tail && isIPv4(tail)) return tail;
}

export async function discoverLinks({
  interfaces = networkInterfaces,
  list = readdir,
  read = path => readFile(path, "utf8"),
  probeRdma,
  transport = {},
} = {}) {
  const nics = Object.values(interfaces()).flat().filter(nic => nic && !nic.internal && isIPv4(nic.address) && nic.cidr);
  const tcp = nics.filter(nic => !transport.address || transport.address === nic.address).map(({ address, cidr }) => ({
    kind: "tcp", address, prefix: Number(cidr.split("/")[1]), encryption: transport.encryption === "off" ? "optional" : "required",
  }));
  if (transport.rdma === false) return tcp;

  const root = "/sys/class/infiniband";
  const names = path => list(path).catch(() => []);
  const value = path => read(path).then(text => text.trim(), () => "");
  const rdma = [];
  for (const device of (await names(root)).sort()) {
    if (transport.device && device !== transport.device) continue;
    const ports = `${root}/${device}/ports`;
    for (const name of (await names(ports)).sort()) {
      const port = Number(name);
      if (transport.port !== undefined && port !== transport.port) continue;
      const dir = `${ports}/${name}`;
      if (!/\bACTIVE\b/.test(await value(`${dir}/state`))) continue;
      for (const index of (await names(`${dir}/gids`)).sort()) {
        const gidIndex = Number(index);
        if (transport.gidIndex !== undefined && gidIndex !== transport.gidIndex) continue;
        if (await value(`${dir}/gid_attrs/types/${index}`) !== "RoCE v2") continue;
        const address = gidAddress(await value(`${dir}/gids/${index}`));
        const nic = nics.find(nic => nic.address === address);
        if (!nic || (transport.address && address !== transport.address)) continue;
        const probe = await probeRdma?.({ device, port, gidIndex });
        if (probe && !probe.available) continue;
        rdma.push({ kind: "rdma", device, port, gidIndex, address, prefix: Number(nic.cidr.split("/")[1]), direct: Boolean(probe?.direct) });
      }
    }
  }
  return [...rdma, ...tcp];
}

function network(address, prefix) {
  const bits = address.split(".").reduce((value, octet) => (value << 8) | Number(octet), 0);
  return prefix === 0 ? 0 : bits >>> (32 - prefix);
}

export function pairLinks(mine, theirs) {
  let best, rank = 0;
  for (const local of mine) {
    for (const peer of theirs) {
      if (local.kind !== peer.kind || local.address === peer.address) continue;
      const prefix = Math.max(local.prefix, peer.prefix);
      if (network(local.address, prefix) !== network(peer.address, prefix)) continue;
      const score = local.kind === "tcp" ? 1 : local.direct && peer.direct ? 3 : 2;
      if (score > rank) {
        best = { local, peer };
        rank = score;
      }
    }
  }
  return best;
}
