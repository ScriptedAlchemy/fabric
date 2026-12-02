import { createInstance } from "@module-federation/enhanced/runtime";
import { nodeRemotes } from "../../federation/node-remotes.mjs";
import { verify } from "./verify.mjs";

const [python, node, expected, mode = "resume"] = process.argv.slice(2);
const federation = createInstance({ name: "service_consumer", plugins: [nodeRemotes()], remotes: [
  { name: "python_service", entry: python, type: "script" },
  { name: "node_service", entry: node, type: "script" },
] });
console.log(JSON.stringify(await verify(federation, JSON.parse(expected), mode)));
