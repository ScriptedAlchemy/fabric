function usable(link) {
  if (!link || !["tcp", "rdma"].includes(link.kind) || !Number.isInteger(link.prefix) ||
      link.prefix < 0 || link.prefix > 32 || typeof link.address !== "string") return false;
  const octets = link.address.split(".");
  return octets.length === 4 && octets.every(s => /^(0|[1-9]\d{0,2})$/.test(s) && Number(s) <= 255);
}

function network(address, prefix) {
  const bits = address.split(".").reduce((value, octet) => (value << 8) | Number(octet), 0);
  return prefix === 0 ? 0 : bits >>> (32 - prefix);
}

export function pairLinks(mine, theirs) {
  let best, rank = 0;
  const remote = theirs.filter(usable);
  for (const local of mine.filter(usable)) {
    for (const peer of remote) {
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

export function directRdmaPair(pair) {
  return pair?.local.kind === "rdma" && pair.local.direct === true && pair.peer.direct === true;
}
