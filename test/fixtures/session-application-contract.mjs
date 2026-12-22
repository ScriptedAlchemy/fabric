import { Int, Null, String, capability, stream, struct, unary } from "@fabric/application/contract";

export const CI = capability("test.ci", 2, {
  branch: unary(Null, String, "Log and return the configured branch"),
  identity: unary(Null, struct({ platform: String, boot: String, pid: Int, workspace: String, asset: String }), "Identify the guest"),
  build: unary(String, String, "Write a workspace file"),
  wait: unary(Null, Null, "Wait for cancellation"),
  block: unary(Int, Null, "Block the event loop for a number of milliseconds"),
  fail: unary(Null, Null, "Fail this call"),
  crash: unary(Null, Null, "Exit the guest host"),
  events: stream(Null, Int, "Stream build events"),
});
