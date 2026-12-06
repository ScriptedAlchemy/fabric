import { browserBenchmarkCommand } from "@fabric/bench/browser";
import { startBrowserUi } from "@fabric/cli/open";

try {
  process.exitCode = await browserBenchmarkCommand(process.argv.slice(2), startBrowserUi);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
