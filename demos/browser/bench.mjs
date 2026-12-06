import { browserBenchmarkCommand } from "../../packages/bench/src/browser-cli.ts";
import { startBrowserUi } from "../../packages/cli/src/open.ts";

try {
  process.exitCode = await browserBenchmarkCommand(process.argv.slice(2), startBrowserUi);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
