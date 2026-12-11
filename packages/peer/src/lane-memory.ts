const bytesPerMiB = 1024 * 1024;

export interface HostMemorySample {
  /** The `performance.now()` time the sample was read. */
  readonly at: number;
  readonly availableMiB: number | undefined;
}

/**
 * The provider's memory policy, given as data so this package stays independent of the provider.
 * `sample` reads available memory under the same effective host or cgroup limit as guest admission.
 */
export interface PeerMemoryPolicy {
  /** Host memory that stays free beyond every admitted lane, the provider's `--memory-floor-mib`. */
  readonly floorMiB: number;
  readonly sample: () => HostMemorySample;
}

export interface LaneReservation {
  readonly bytes: number;
  /** The lane memory is registered. A sample read after this moment already counts it. */
  registered(): void;
  release(): void;
}

const mib = (bytes: number) => Math.ceil(bytes / bytesPerMiB);

/**
 * Admits native lanes against one memory policy. A lane holds its bytes from admission until a host
 * sample read after its registration counts them, so lanes set up at once see each other.
 */
export class LaneMemory {
  readonly #policy: PeerMemoryPolicy;
  readonly #lanes = new Set<{ bytes: number; registeredAt?: number }>();

  constructor(policy: PeerMemoryPolicy) {
    if (!Number.isSafeInteger(policy.floorMiB) || policy.floorMiB < 0) {
      throw new RangeError("The peer memory floor must be a non-negative integer of MiB");
    }
    this.#policy = policy;
  }

  /** Reserves `bytes` for a lane, or returns why the host cannot hold it. */
  admit(bytes: number): LaneReservation | string {
    if (!Number.isSafeInteger(bytes) || bytes < 1) throw new RangeError("A lane reserves a positive whole number of bytes");
    const { at, availableMiB } = this.#policy.sample();
    let pending = 0;
    for (const lane of this.#lanes) {
      if (lane.registeredAt === undefined || lane.registeredAt >= at) pending += lane.bytes;
    }
    const floor = this.#policy.floorMiB;
    if (availableMiB === undefined || availableMiB * bytesPerMiB - floor * bytesPerMiB - pending < bytes) {
      const available = availableMiB === undefined ? "available host memory is unknown" : `${availableMiB} MiB of host memory is available`;
      return `the lane needs ${mib(bytes)} MiB beyond a ${floor} MiB floor and ${mib(pending)} MiB held for lanes being set up; ${available}`;
    }
    const lane: { bytes: number; registeredAt?: number } = { bytes };
    this.#lanes.add(lane);
    return {
      bytes,
      registered: () => { lane.registeredAt ??= performance.now(); },
      release: () => { this.#lanes.delete(lane); },
    };
  }
}
