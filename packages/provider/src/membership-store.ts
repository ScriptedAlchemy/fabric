import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { membershipWire } from "@fabric/contract/membership";
import type { AuthorityState, GrantScope, JobScope, Member, ProviderAddress } from "@fabric/contract/membership";
import type { ProviderId } from "@fabric/contract";
import { privateRead, privateWrite } from "./provider-identity.ts";
import { field } from "./wire.ts";

const secret = () => randomBytes(32).toString("base64url");
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const equal = (a: string, b: string) => timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));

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

  get self() { return this.#state.self; }
  get fabricName() { return this.#state.fabricName; }
  providers(): ProviderAddress[] { return this.#state.accepted.map(({ id, url }) => ({ id, url })); }

  #change<T>(update: (state: AuthorityState) => { state: AuthorityState; value: T }) {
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

  register(credential: string, id: ProviderId, url: string) {
    return this.#change(state => {
      const member = this.authenticate(credential);
      if (member.id !== id || id === this.self.id) throw new MembershipError(403, "Registration requires the member's TLS key");
      const accepted = state.accepted.map(entry => entry.id === id ? { ...entry, url } : entry);
      return { state: { ...state, accepted }, value: id };
    });
  }

  revoke(id: ProviderId) {
    return this.#change(state => {
      const accepted = state.accepted.filter(member => member.id !== id);
      return { state: { ...state, accepted }, value: accepted.length !== state.accepted.length };
    });
  }

  #grant(member: { id: ProviderId; digest: string }, audience: ProviderId, scope: GrantScope) {
    return createHmac("sha256", this.self.credential)
      .update(JSON.stringify([member.id, member.digest, audience, scope])).digest();
  }

  issue(credential: string, audience: ProviderId, scope: GrantScope) {
    const member = this.authenticate(credential);
    if (scope !== "discovery" && !member.scopes.includes(scope)) throw new MembershipError(403, `Member lacks ${scope}`);
    if (audience !== this.self.id && !this.#state.accepted.some(entry => entry.id === audience)) {
      throw new MembershipError(404, "Unknown grant audience");
    }
    return this.#grant(member, audience, scope).toString("base64url");
  }

  verify(token: string, audience: ProviderId, scope: GrantScope) {
    const bytes = Buffer.from(token, "base64url");
    const member = bytes.length === 32 && bytes.toString("base64url") === token && this.#principals().find(entry =>
      (scope === "discovery" || entry.scopes.includes(scope)) && timingSafeEqual(this.#grant(entry, audience, scope), bytes));
    if (!member) throw new MembershipError(401, "A current grant for this provider and scope is required");
    return member.id;
  }
}
