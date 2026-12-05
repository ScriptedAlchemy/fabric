import { FabricUnavailableError } from "./errors.mjs";
import { checkRunOptions } from "./job-options.mjs";

const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const byOrigin = (a, b) => compare(a.origin, b.origin) || compare(a.name, b.name);
const positive = n => Number.isSafeInteger(n) && n > 0;

function httpOrigin(value) {
  if (typeof value !== "string" || !URL.canParse(value)) return;
  const url = new URL(value);
  if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password &&
      url.pathname === "/" && !url.search && !url.hash) return url.origin;
}

export function selectProviders(offers, options = {}) {
  checkRunOptions(options);
  const { cpus, memoryMiB } = options;
  if (cpus !== undefined && !positive(cpus)) throw new RangeError("Allow at least one vCPU");
  if (memoryMiB !== undefined && (!positive(memoryMiB) || memoryMiB < 64)) throw new RangeError("Allow at least 64 MiB of guest RAM");
  const ordered = offers.filter(offer => offer?.advert?.api === 1 && positive(offer.advert.freeCores) &&
    positive(offer.advert.maxGuestMemoryMiB) && offer.advert.maxGuestMemoryMiB >= (memoryMiB ?? 64))
    .map(offer => ({ ...offer, origin: httpOrigin(offer.origin) }))
    .filter(offer => offer.origin).sort(byOrigin);
  const seen = new Set();
  let best;
  for (const offer of ordered) {
    if (seen.has(offer.origin)) continue;
    seen.add(offer.origin);
    const { advert } = offer;
    const limit = Math.min(advert.maxGuestCpus ?? Infinity, advert.kernel?.cpuLimit ?? Infinity);
    const capacity = Math.min(advert.freeCores, limit);
    if (positive(limit) && positive(capacity) && (cpus ?? capacity) <= capacity && (!best || (cpus ?? capacity) > best.cpus)) {
      best = { ...offer, cpus: cpus ?? capacity };
    }
  }
  if (!best) throw new FabricUnavailableError("placement", "no available provider satisfies the requested CPUs and guest RAM");
  return best;
}
