import type { ProviderId } from "@fabric/contract";

const viewLifetimeNs = 1_000_000_000n;
const refreshIntervalMs = 250;

type View = ReadonlySet<ProviderId>;
type LoadView = (signal: AbortSignal) => View | Promise<View>;

const expired = () => new Error("Mount membership lease expired");

type AdmissionObservation = { time: bigint; deadline: bigint };

/** Keeps counts and the timestamps that bracket the cutoff without retaining requests. */
export class LeaseAdmissions {
  #accepted = 0;
  #late = 0;
  #expired = 0;
  #admitted?: AdmissionObservation;
  #refused?: AdmissionObservation;

  record(time: bigint, deadline: bigint, admitted: boolean) {
    if (admitted) {
      this.#accepted++;
      if (time >= deadline) this.#late++;
      this.#admitted = { time, deadline };
    } else if (time >= deadline) {
      this.#expired++;
      if (!this.#refused || deadline > this.#refused.deadline) {
        this.#refused = { time, deadline };
      }
    }
  }

  stats() {
    return { admittedOperations: this.#accepted, lateAdmissions: this.#late, expiredOperations: this.#expired,
      lastAdmissionNs: Number(this.#admitted?.time ?? 0n), lastAdmissionDeadlineNs: Number(this.#admitted?.deadline ?? 0n),
      firstRefusalNs: Number(this.#refused?.time ?? 0n), firstRefusalDeadlineNs: Number(this.#refused?.deadline ?? 0n) };
  }
}

export class MembershipLease {
  readonly #controller = new AbortController();
  readonly signal: AbortSignal = this.#controller.signal;
  readonly recipient: ProviderId;
  readonly #now: () => bigint;
  readonly #release: () => void;
  readonly #lapse: { readonly limit: bigint; refresh(): void } | undefined;
  #resumed: PromiseWithResolvers<void> | undefined;
  #deadline: bigint;

  constructor(recipient: ProviderId, startingDeadline: bigint, now: () => bigint, release: () => void,
    lapse?: { readonly limit: bigint; refresh(): void }) {
    this.recipient = recipient;
    this.#now = now;
    this.#release = release;
    this.#lapse = lapse;
    this.#deadline = startingDeadline;
  }

  get deadline() { return this.#deadline; }

  /** Reports whether the deadline has passed. A lease that cannot lapse, or has lapsed past its limit, closes. */
  closeIfExpired() {
    const now = this.#now();
    if (this.#deadline > now) return false;
    if (!this.#lapse || now >= this.#deadline + this.#lapse.limit) this.close(expired());
    return true;
  }

  /**
   * Nothing while the lease is live. Once its deadline has passed, a promise that settles when a fresh view renews
   * the lease or closes it, so a process that stalled past its deadline holds operations instead of losing the mount.
   */
  ready(): Promise<void> | undefined {
    if (!this.closeIfExpired() || this.signal.aborted) return;
    this.#resumed ??= Promise.withResolvers<void>();
    this.#lapse?.refresh();
    return this.#resumed.promise;
  }

  check() {
    const late = this.closeIfExpired();
    this.signal.throwIfAborted();
    if (late) throw expired();
  }

  admit(audit: LeaseAdmissions) {
    const time = this.#now();
    const deadline = this.#deadline;
    const allowed = !this.signal.aborted && time < deadline;
    audit.record(time, deadline, allowed);
    if (!allowed) this.check();
  }

  renew(view: View, deadline: bigint) {
    if (this.signal.aborted) return;
    if (deadline < this.#deadline) {
      this.closeIfExpired();
      return;
    }
    if (!view.has(this.recipient)) {
      this.close(new Error("Mount member revoked"));
      return;
    }
    if (this.closeIfExpired() && (this.signal.aborted || deadline <= this.#now())) return;
    if (deadline > this.#deadline) this.#deadline = deadline;
    this.#resume();
  }

  close(reason = new Error("Mount closed")) {
    if (this.signal.aborted) return;
    this.#controller.abort(reason);
    this.#release();
    this.#resume();
  }

  #resume() {
    this.#resumed?.resolve();
    this.#resumed = undefined;
  }
}

/** One membership refresh for all established mounts in this process. */
export class MembershipLeases {
  readonly #load: LoadView;
  readonly #now: () => bigint;
  readonly #active = new Map<MembershipLease, (deadline: bigint) => void>();
  readonly #lifetime = new AbortController();
  #timer: NodeJS.Timeout | undefined;
  #renewing: { started: bigint; done: Promise<void> } | undefined;

  constructor(load: LoadView, now = process.hrtime.bigint) {
    this.#load = load;
    this.#now = now;
  }

  async #request(signal?: AbortSignal) {
    const lifetime = AbortSignal.any([this.#lifetime.signal, ...(signal ? [signal] : []), AbortSignal.timeout(1000)]);
    lifetime.throwIfAborted();
    const deadline = this.#now() + viewLifetimeNs;
    const view = await this.#load(lifetime);
    lifetime.throwIfAborted();
    if (this.#now() >= deadline) throw new Error("Mount membership view arrived after its deadline");
    return { view, deadline };
  }

  /** `lapseLimitNs` is how long a lease past its deadline waits for a fresh view. Without it the lease closes at once. */
  async bind(recipient: ProviderId, signal: AbortSignal, updateEngine: (deadline: bigint) => void, lapseLimitNs?: bigint) {
    const { view, deadline } = await this.#request(signal);
    if (!view.has(recipient)) throw new Error("Mount member revoked");
    this.#lifetime.signal.throwIfAborted();
    signal.throwIfAborted();
    const lease = new MembershipLease(recipient, deadline, this.#now, () => {
      this.#active.delete(lease);
      updateEngine(0n);
      signal.removeEventListener("abort", abort);
      if (!this.#active.size) {
        clearInterval(this.#timer);
        this.#timer = undefined;
      }
    }, lapseLimitNs === undefined ? undefined : { limit: lapseLimitNs, refresh: () => { void this.refresh(); } });
    const abort = () => lease.close(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    this.#active.set(lease, updateEngine);
    lease.check();
    updateEngine(lease.deadline);
    this.#timer ??= setInterval(() => { void this.refresh(); }, refreshIntervalMs).unref();
    return lease;
  }

  refresh() {
    for (const lease of this.#active.keys()) lease.closeIfExpired();
    if (!this.#active.size) return Promise.resolve();
    const started = this.#now();
    if (this.#renewing && started - this.#renewing.started < BigInt(refreshIntervalMs) * 1_000_000n) {
      return this.#renewing.done;
    }
    // A late view must not revoke or renew bindings admitted after the request began.
    const leases = [...this.#active];
    const done = this.#request().then(({ view, deadline }) => {
      for (const [lease, updateEngine] of leases) {
        const previous = lease.deadline;
        lease.renew(view, deadline);
        if (!lease.signal.aborted && lease.deadline !== previous) updateEngine(lease.deadline);
      }
    }).catch(() => {
      for (const [lease] of leases) lease.closeIfExpired();
    }).finally(() => {
      if (this.#renewing?.done === done) this.#renewing = undefined;
    });
    this.#renewing = { started, done };
    return done;
  }

  close() {
    this.#lifetime.abort();
    for (const lease of this.#active.keys()) lease.close();
  }
}
