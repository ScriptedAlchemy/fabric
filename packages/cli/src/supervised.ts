// A provider build's side of the Fabric service that started it. `provider-supervisor.ts` is the other side.
import { nothingHeld } from "@fabric/provider/job-server";
import type { HeldResources } from "@fabric/provider/job-server";
import { errorMessage } from "@fabric/contract/wire";

/** Set on a build the service starts, which then waits for its turn instead of opening its own sockets. */
export const supervisedEnv = "FABRIC_SUPERVISED";
/** How long a replaced build may finish its jobs. */
export const defaultRetireMs = 60 * 60_000;

/** How long a replaced build without work stays ready to serve again. A new build that fails sooner is rolled back. */
export const standbyMs = 15_000;

/** What a replaced build still holds. The current build counts it against the machine. */
export interface RetiredBuild extends HeldResources {
  readonly pid: number;
  /** When it was measured, in milliseconds since the epoch. */
  readonly at: number;
  /** Root images its jobs run on. */
  readonly roots: readonly string[];
}

/**
 * The two builds of a handover can come from different releases, and the service from a third, so a message may only
 * gain fields. `sockets` carries the control socket and the message after it the TCP one: a message holds one handle.
 */
export type ToBuild =
  /** Listen on both sockets, then report `serving`. Sent to a prepared build, and to a retired one when its replacement failed. */
  | { readonly type: "control" }
  | { readonly type: "tcp"; readonly port: number; readonly retired: readonly RetiredBuild[] }
  /** Stop listening and take no new work, but stay able to listen again. */
  | { readonly type: "retire" }
  /** The replacement serves. Exit once the remaining work ends. */
  | { readonly type: "finish" }
  | { readonly type: "retired-builds"; readonly retired: readonly RetiredBuild[] }
  | { readonly type: "handover-result"; readonly result?: HandoverResult; readonly error?: string };

export type ToService =
  /** Everything slow is done. The build waits for the sockets. */
  | { readonly type: "prepared" }
  | { readonly type: "serving"; readonly version: string }
  | { readonly type: "held"; readonly held: RetiredBuild }
  | { readonly type: "handover"; readonly retireMs: number };

export interface HandoverResult { readonly pid: number; readonly version: string }

export interface Turn { readonly port: number; readonly control: object; readonly tcp: object }

interface BuildHooks {
  /** Stops new work and returns once nothing here writes state the next build owns. */
  retire(): Promise<void>;
  resume(turn: Turn): Promise<void>;
  /** What the remaining work holds, or undefined when nothing is left. */
  remaining(): RetiredBuild | undefined;
  /** Ends this process. */
  exit(): void;
}

const pollMs = 250;
const reportMs = 1_000;
/** As for a guest of this process: an older measurement no longer describes the guests, which then count in full. */
const staleMs = 5_000;

/** The service that started this process, or undefined for a provider started on its own. */
export function supervisedBuild() {
  if (process.env[supervisedEnv] !== "1" || !process.send) return undefined;
  // Commands this provider starts are not builds of the service.
  delete process.env[supervisedEnv];
  let retired: readonly RetiredBuild[] = [];
  let control: object | undefined;
  let hooks: BuildHooks | undefined;
  let reporting: NodeJS.Timeout | undefined;
  let serves = "", mayExit = false;
  let handingOver: PromiseWithResolvers<HandoverResult> | undefined;
  let quit = () => {};
  const turn = Promise.withResolvers<Turn>();
  const send = (message: ToService) => { if (process.connected) process.send!(message, () => {}); };

  const report = (held: RetiredBuild) => send({ type: "held", held });
  const nothing = () => ({ pid: process.pid, at: Date.now(), ...nothingHeld, roots: [] });

  /** Reports what the remaining work holds, and ends the process once there is none and the service allows it. */
  function wind(build: BuildHooks) {
    let reported = 0;
    clearInterval(reporting);
    reporting = setInterval(() => {
      const held = build.remaining();
      if (!held && mayExit && !handingOver) {
        clearInterval(reporting);
        build.exit();
      } else if (Date.now() - reported >= reportMs) {
        reported = Date.now();
        report(held ?? nothing());
      }
    }, pollMs);
  }

  async function receive(message: ToBuild, handle?: object) {
    switch (message.type) {
      case "control": control = handle; return;
      case "tcp": {
        retired = message.retired;
        if (!handle || !control) throw new Error("The Fabric service sent no socket");
        const next = { port: message.port, control, tcp: handle };
        if (hooks) {
          clearInterval(reporting);
          mayExit = false;
          await hooks.resume(next);
          send({ type: "serving", version: serves });
        } else turn.resolve(next);
        return;
      }
      case "retire":
        await hooks?.retire();
        report(hooks?.remaining() ?? nothing());
        if (hooks) wind(hooks);
        return;
      case "finish": mayExit = true; return;
      case "retired-builds": retired = message.retired; return;
      case "handover-result":
        if (message.result) handingOver?.resolve(message.result);
        else handingOver?.reject(new Error(message.error ?? "The new build did not start"));
        handingOver = undefined;
    }
  }
  const onMessage = (message: unknown, handle: unknown) => {
    void receive(message as ToBuild, handle as object | undefined).catch(error => {
      process.stderr.write(`fabric: ${errorMessage(error)}\n`);
      quit();
    });
  };
  process.on("message", onMessage);
  // Without its service, nothing would restart this build or end it.
  process.once("disconnect", () => quit());

  return {
    /** The builds this one replaced that still have work. */
    retired: () => retired.map(build => Date.now() - build.at < staleMs ? build
      : { ...build, memoryMiB: build.declaredMiB, growthMiB: build.declaredGrowthMiB }),
    /** Waits until the previous build has stopped taking work. */
    async turn(signal: AbortSignal): Promise<Turn> {
      quit = () => turn.reject(new Error("The Fabric service stopped"));
      signal.addEventListener("abort", quit, { once: true });
      if (signal.aborted || !process.connected) quit();
      send({ type: "prepared" });
      try { return await turn.promise; }
      finally { signal.removeEventListener("abort", quit); }
    },
    serving(version: string, build: BuildHooks) {
      hooks = build;
      serves = version;
      quit = build.exit;
      if (!process.connected) quit();
      send({ type: "serving", version });
    },
    /** Asks the service to start the installed build beside this one and give it the machine's new work. */
    handover(retireMs: number): Promise<HandoverResult> {
      if (handingOver) return Promise.reject(new Error("Another build is already starting"));
      handingOver = Promise.withResolvers<HandoverResult>();
      send({ type: "handover", retireMs });
      return handingOver.promise;
    },
    [Symbol.dispose]() {
      clearInterval(reporting);
      quit = () => {};
      process.off("message", onMessage);
      if (process.connected) process.disconnect();
    },
  };
}

export type SupervisedBuild = NonNullable<ReturnType<typeof supervisedBuild>>;
