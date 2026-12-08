import type { ApplicationFabric } from "@fabric/application";
import { Counter, Summary } from "./src/api.js";

export async function checkDemoTypes(fabric: ApplicationFabric) {
  const counter = await fabric.create({ name: "counter", contract: Counter });
  const count: number = await counter.add(1);
  // @ts-expect-error The add verb requires an integer.
  await counter.add("1");

  const summary = await fabric.create({ name: "summary", contract: Summary });
  const release: string = (await summary.read(null)).release;
  // @ts-expect-error The read verb requires null.
  await summary.read({});

  return { count, release };
}
