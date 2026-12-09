import type { ProviderId } from "@fabric/contract";

const viewLifetimeNs = 1_000_000_000n;
const refreshIntervalMs = 250;

type View = ReadonlySet<ProviderId>;
type LoadView = (signal: AbortSignal) => View | Promise<View>;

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
  readonly #grantDeadline: bigint;
  readonly #now: () => bigint;
  readonly #release: () => void;
  #deadline: bigint;

  constructor(recipient: ProviderId, startingDeadline: bigint, grantDeadline: bigint, now: () => bigint, release: () => void) {
    this.recipient = recipient;
    this.#grantDeadline = grantDeadline;
    this.#now = now;
    this.#release = release;
    this.#deadline = startingDeadline < grantDeadline ? startingDeadline : grantDeadline;
  }

  get deadline() { return this.#deadline; }

  check() {
    if (this.#deadline <= this.#now()) this.close(new Error("Mount membership lease expired"));
    this.signal.throwIfAborted();
  }

  admit(audit: LeaseAdmissions) {
    const time = this.#now();
    const deadline = this.#deadline;
    const allowed = !this.signal.aborted && time < deadline;
    audit.record(time, deadline, allowed);
    if (!allowed && time >= deadline) this.close(new Error("Mount membership lease expired"));
    this.signal.throwIfAborted();
  }

  renew(view: View, deadline: bigint) {
    if (this.signal.aborted) return;
    if (!view.has(this.recipient)) {
      this.close(new Error("Mount member revoked"));
      return;
    }
    if (this.#deadline <= this.#now()) {
      this.close(new Error("Mount membership lease expired"));
      return;
    }
    if (deadline > this.#deadline) this.#deadline = deadline < this.#grantDeadline ? deadline : this.#grantDeadline;
  }

  close(reason = new Error("Mount closed")) {
    if (this.signal.aborted) return;
    this.#controller.abort(reason);
    this.#release();
  }
}

/** One membership refresh for all established mounts in this process. */
export class MembershipLeases {
  readonly #load: LoadView;
  readonly #now: () => bigint;
  readonly #active = new Map<MembershipLease, (deadline: bigint) => void>();
  readonly #lifetime = new AbortController();
  #timer: NodeJS.Timeout | undefined;
  #renewing: Promise<void> | undefined;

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

  async bind(recipient: ProviderId, expiresAt: number, signal: AbortSignal, updateEngine: (deadline: bigint) => void) {
    const grantDeadline = this.#now() + BigInt(Math.max(0, expiresAt - Date.now())) * 1_000_000n;
    const { view, deadline } = await this.#request(signal);
    if (!view.has(recipient)) throw new Error("Mount member revoked");
    const lease = new MembershipLease(recipient, deadline, grantDeadline, this.#now, () => {
      this.#active.delete(lease);
      updateEngine(0n);
      signal.removeEventListener("abort", abort);
      if (!this.#active.size) {
        clearInterval(this.#timer);
        this.#timer = undefined;
      }
    });
    const abort = () => lease.close(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    this.#active.set(lease, updateEngine);
    lease.check();
    updateEngine(lease.deadline);
    this.#timer ??= setInterval(() => { void this.refresh(); }, refreshIntervalMs).unref();
    return lease;
  }

  refresh() {
    for (const lease of this.#active.keys()) if (lease.deadline <= this.#now()) lease.close(new Error("Mount membership lease expired"));
    if (this.#renewing) return this.#renewing;
    if (!this.#active.size) return Promise.resolve();
    // A late view must not revoke or renew bindings admitted after the request began.
    const leases = [...this.#active];
    this.#renewing = this.#request().then(({ view, deadline }) => {
      for (const [lease, updateEngine] of leases) {
        const previous = lease.deadline;
        lease.renew(view, deadline);
        if (!lease.signal.aborted && lease.deadline !== previous) updateEngine(lease.deadline);
      }
    }).catch(() => {
      for (const [lease] of leases) if (lease.deadline <= this.#now()) lease.close(new Error("Mount membership lease expired"));
    }).finally(() => { this.#renewing = undefined; });
    return this.#renewing;
  }

  close() {
    this.#lifetime.abort();
    for (const lease of this.#active.keys()) lease.close();
  }
}
