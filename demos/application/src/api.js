import { Int, Null, String, capability, stream, struct, unary } from "@fabric/application/contract";

export const Counter = capability("demo.counter", 1, {
  add: unary(Int, Int, "Add to the persistent counter"),
  read: unary(Null, Int, "Read the persistent counter"),
  countdown: stream(Int, Int, "Count down from the current value for up to this many steps"),
});

export const Summary = capability("demo.summary", 1, {
  read: unary(Null, struct({ count: Int, release: String }), "Read through the bound counter dependency"),
});
