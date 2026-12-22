import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { membershipWire } from "@fabric/contract/membership";
import type { AuthorityState, EnrolledProvider, GrantScope, JobScope, Member, ProviderLocation } from "@fabric/contract/membership";
import type { ProviderId } from "@fabric/contract";
import { privateRead, privateWrite } from "./provider-identity.ts";
import { field } from "@fabric/contract/wire";

const secret = () => randomBytes(32).toString("base64url");
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const equal = (a: string, b: string) => timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));

const replaced = "A newer build of this provider owns its membership. Try again.";

export class MembershipError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export class MemberStore {
  readonly #file: string;
  #state: AuthorityState;
  #writing: Promise<unknown> = Promise.resolve();
  #frozen = false;

  private constructor(file: string, state: AuthorityState) {
    this.#file = file;
    this.#state = state;
  }

  static async open(file: string, id: ProviderId, defaultName: string, fabricName?: string) {
    let bytes: Buffer;
    try { bytes = await privateRead(file); }
    catch (error) {
      if (field(error, "code") !== "ENOENT") throw error;
      const initial = { schema: 1, fabricName: fabricName ?? defaultName, self: { id, credential: secret() }, accepted: [], invites: [] };
      try { await privateWrite(file, JSON.stringify(initial), true); }
      catch (error) { if (field(error, "code") !== "EEXIST") throw error; }
      bytes = await privateRead(file);
    }
    const state = membershipWire.authority(bytes);
    if (state.self.id !== id || (fabricName !== undefined && state.fabricName !== fabricName)) {
      throw new Error("Fabric authority belongs to a different identity or fabric");
    }
    return new MemberStore(file, state);
  }

  settled() { return this.#writing; }

  /** Ends writes here once the pending one lands. The process that replaces this one owns the file from then on. */
  async freeze() {
    this.#frozen = true;
    await this.#writing;
  }

  /** Reads what another process saved. */
  async refresh() { this.#state = membershipWire.authority(await privateRead(this.#file)); }

  async thaw() {
    await this.refresh();
    this.#frozen = false;
  }

  get frozen() { return this.#frozen; }
  get self() { return this.#state.self; }
  get fabricName() { return this.#state.fabricName; }
  providers(): EnrolledProvider[] {
    return this.#state.accepted.map(({ id, url, links, name }) => ({ id, url, ...(links?.length && { links }), name }));
  }

  #change<T>(update: (state: AuthorityState) => { state: AuthorityState; value: T }) {
    if (this.#frozen) return Promise.reject(new MembershipError(503, replaced));
    const operation = this.#writing.then(async () => {
      const { state, value } = update(this.#state);
      if (state !== this.#state) {
        await privateWrite(this.#file, JSON.stringify({ schema: 1, ...state }));
        this.#state = state;
      }
      return value;
    });
    this.#writing = operation.catch(() => {});
    return operation;
  }

  invite(scopes: readonly JobScope[]) {
    const code = secret();
    const now = Date.now();
    return this.#change(state => ({
      state: { ...state, invites: [...state.invites.filter(invite => invite.expires > now),
        { digest: digest(code), scopes, expires: now + 10 * 60_000 }] },
      value: code,
    }));
  }

  join(code: string, fabricName: string, provider: Omit<Member, "scopes">) {
    return this.#change(state => {
      const supplied = digest(code);
      const invite = state.invites.find(entry => entry.expires > Date.now() && equal(entry.digest, supplied));
      if (!invite || fabricName !== this.fabricName) throw new MembershipError(403, "A current invite for this fabric is required");
      if (provider.id === this.self.id) throw new MembershipError(409, "The authority cannot join itself");
      const credential = secret();
      const accepted = state.accepted.filter(member => member.id !== provider.id);
      accepted.push({ ...provider, digest: digest(credential), scopes: invite.scopes });
      return { state: { ...state, accepted, invites: state.invites.filter(entry => entry !== invite) },
        value: { id: provider.id, credential } };
    });
  }

  #principals() {
    return [{ id: this.self.id, digest: digest(this.self.credential), scopes: ["guest-jobs", "workspace-commands"] },
      ...this.#state.accepted];
  }

  authenticate(credential: string) {
    const hash = digest(credential);
    const member = this.#principals().find(entry => equal(entry.digest, hash));
    if (!member) throw new MembershipError(401, "A member credential is required");
    return member;
  }

  register(credential: string, id: ProviderId, location: ProviderLocation) {
    return this.#change(state => {
      const member = this.authenticate(credential);
      if (member.id !== id || id === this.self.id) throw new MembershipError(403, "Registration requires the member's TLS key");
      const accepted = state.accepted.map(entry => {
        if (entry.id !== id) return entry;
        const { links: _links, ...member } = entry;
        return { ...member, ...location };
      });
      return { state: { ...state, accepted }, value: id };
    });
  }

  revoke(id: ProviderId) {
    return this.#change(state => {
      const accepted = state.accepted.filter(member => member.id !== id);
      return { state: { ...state, accepted }, value: accepted.length !== state.accepted.length };
    });
  }

  setWorkspaceAccess(id: ProviderId, allowed: boolean) {
    return this.#change(state => {
      if (!state.accepted.some(entry => entry.id === id)) return { state, value: false };
      const accepted = state.accepted.map(entry => {
        if (entry.id !== id) return entry;
        const scopes: JobScope[] = entry.scopes.filter(scope => scope !== "workspace-commands");
        if (allowed) scopes.push("workspace-commands");
        return { ...entry, scopes };
      });
      return { state: { ...state, accepted }, value: true };
    });
  }

  #grant(member: { id: ProviderId; digest: string }, audience: ProviderId, scope: GrantScope) {
    return createHmac("sha256", this.self.credential)
      .update(JSON.stringify([member.id, member.digest, audience, scope])).digest();
  }

  issue(credential: string, audience: ProviderId, scope: GrantScope) {
    const member = this.authenticate(credential);
    if (scope === "workspace-commands" && audience !== this.self.id) {
      throw new MembershipError(403, "Only the destination can grant workspace access");
    }
    if (scope !== "discovery" && !member.scopes.includes(scope)) throw new MembershipError(403, `Member lacks ${scope}`);
    if (audience !== this.self.id && !this.#state.accepted.some(entry => entry.id === audience)) {
      throw new MembershipError(404, "Unknown grant audience");
    }
    return this.#grant(member, audience, scope).toString("base64url");
  }

  verify(token: string, audience: ProviderId, scope: GrantScope) {
    if (scope === "workspace-commands" && audience !== this.self.id) {
      throw new MembershipError(403, "Only the destination can grant workspace access");
    }
    const bytes = Buffer.from(token, "base64url");
    const member = bytes.length === 32 && bytes.toString("base64url") === token && this.#principals().find(entry =>
      (scope === "discovery" || entry.scopes.includes(scope)) && timingSafeEqual(this.#grant(entry, audience, scope), bytes));
    if (!member) throw new MembershipError(401, "A current grant for this provider and scope is required");
    return member.id;
  }
}

export class LocalMemberScopes {
  readonly #file: string;
  #accepted: ReturnType<typeof membershipWire.localScopes>;
  #writing: Promise<unknown> = Promise.resolve();
  #frozen = false;

  private constructor(file: string, accepted: ReturnType<typeof membershipWire.localScopes>) {
    this.#file = file;
    this.#accepted = accepted;
  }

  static async open(file: string) {
    try { return new LocalMemberScopes(file, membershipWire.localScopes(await privateRead(file))); }
    catch (error) {
      if (field(error, "code") !== "ENOENT") throw error;
      return new LocalMemberScopes(file, []);
    }
  }

  settled() { return this.#writing; }

  async freeze() {
    this.#frozen = true;
    await this.#writing;
  }

  async thaw() {
    this.#accepted = (await LocalMemberScopes.open(this.#file)).#accepted;
    this.#frozen = false;
  }

  allows(id: ProviderId, scope: JobScope) {
    return this.#accepted.some(member => member.id === id && member.scopes.includes(scope));
  }

  setWorkspaceAccess(id: ProviderId, allowed: boolean) {
    if (this.#frozen) return Promise.reject(new MembershipError(503, replaced));
    const operation = this.#writing.then(async () => {
      const existing = this.#accepted.find(member => member.id === id);
      if (!allowed && !existing?.scopes.includes("workspace-commands")) return false;
      const scopes: JobScope[] = existing?.scopes.filter(scope => scope !== "workspace-commands") ?? [];
      if (allowed) scopes.push("workspace-commands");
      const accepted = this.#accepted.filter(member => member.id !== id);
      if (scopes.length) accepted.push({ id, scopes });
      await privateWrite(this.#file, JSON.stringify({ schema: 1, accepted }));
      this.#accepted = accepted;
      return true;
    });
    this.#writing = operation.catch(() => {});
    return operation;
  }
}
