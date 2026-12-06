import { openCommand } from "../../packages/cli/src/open.ts";

try {
  await openCommand(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
