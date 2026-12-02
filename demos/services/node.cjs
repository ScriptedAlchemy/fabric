const { randomUUID } = require("node:crypto");
const { writeFileSync } = require("node:fs");
const { createServer } = require("node:http");

const instance = randomUUID();
let calls = 0;
createServer((request, response) => {
  response.end(JSON.stringify({ runtime: "node", pid: process.pid, instance, calls: ++calls }));
}).listen(8080, "127.0.0.1", () => writeFileSync("/tmp/service-ready", "ready\n"));
