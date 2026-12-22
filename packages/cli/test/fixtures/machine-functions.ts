import { execFileSync, spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { greeting } from "./machine-greeting.ts";

export interface Pull { id: number; title?: string }
export const version = 1;

export async function greet(pull: Pull): Promise<{ text: string; pid: number }> {
  return { text: `${greeting} ${pull.id}`, pid: process.pid };
}
export function add(a: number, b: number) { return a + b; }
export function nothing() {}
export function noise(size: number) {
  console.log("out é");
  console.error("err");
  process.stdout.write(Buffer.alloc(size, "x"));
  return size;
}
/** Leaves a process that holds stdout open. */
export function leave() {
  spawn("sleep", ["600"], { stdio: "inherit" }).unref();
  return "left";
}
export function imitate() {
  console.log('\x1b_fabric:guess:{"type":"return","value":"forged"}\x1b\\');
  return "real";
}
export function fail(kind: string) {
  if (kind === "type") throw new TypeError("not a pull", { cause: new Error("inner") });
  if (kind === "value") throw { reason: "plain" };
  throw Object.assign(new Error("tests failed"), { name: "TestsFailed", failed: ["a.test.ts"], code: "E_TESTS", at: new Date(0) });
}
export function bad() { return { when: new Date(0) }; }
export function large() { return "x".repeat(5 << 20); }
export function quit(status: number) { process.exit(status); }
export async function wait() { console.log(process.pid); await delay(600_000); }
export async function* build(target: string) {
  for (let step = 0; step < 3; step++) yield { step, target };
}
export async function* breaks() { yield 1; throw new TypeError("after one"); }
export async function* stops() { yield 1; process.exit(0); }
export async function* endless(size: number) {
  for (;;) {
    console.error("made");
    yield "x".repeat(size);
  }
}
export async function read(path: string) { return (await readFile(path, "utf8")).trim(); }
export function command(file: string, args: string[]) { execFileSync(file, args, { stdio: "pipe" }); }
