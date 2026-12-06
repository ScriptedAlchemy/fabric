import "./boot.js";
import equal from "fast-deep-equal";

// Loads a second chunk on first call, and uses a module the release shares.
export async function value() {
  const { late } = await import("./late.js");
  return { late, equal: equal({ a: [1] }, { a: [1] }) };
}

// Resolves a module the way Node would from this file, without the bundler.
export function load(name) {
  return __non_webpack_require__(name);
}
