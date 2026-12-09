import { test } from "@rstest/core";
import type { TestContext } from "@rstest/core";

export function capabilityTest(
  name: string,
  reason: string | false | undefined,
  run: (context: TestContext) => void | Promise<void>,
  options: { timeout?: number } = {},
) {
  test.skipIf(Boolean(reason))(name, { ...options, ...(reason && { meta: { skipReason: reason } }) }, run);
}
