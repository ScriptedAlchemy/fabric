import "./private-home.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { buildArguments } from "../scripts/build-packages.mjs";
import { selectedPackages } from "../scripts/package-scope.mjs";

const libraries = args => args.filter((_, index) => args[index - 1] === "--lib");

test("application builds include the same kernel-free dependency closure as packed releases", () => {
  const expected = ["contract", "peer", "client", "application"];
  assert.deepEqual(libraries(buildArguments(["--packages", "application"])), expected);
  assert.deepEqual(libraries(buildArguments(["--packages=@fabric/application,client"])), expected);
  assert.deepEqual(selectedPackages(["application"]), expected);
});

test("selected guest and CLI builds include their additional runtime bundles", () => {
  assert.deepEqual(libraries(buildArguments(["--packages", "guest"])), ["contract", "guest", "guest-vendor"]);
  const cli = libraries(buildArguments(["--packages", "cli"]));
  assert.deepEqual(cli, [...selectedPackages(["cli"]), "guest-vendor", "command", "session-host"]);
  assert.equal(new Set(cli).size, cli.length);
});

test("the default package build and explicit Rslib options keep their meaning", () => {
  assert.deepEqual(buildArguments(), ["build"]);
  assert.deepEqual(buildArguments(["--lib", "client", "--mode", "development"]), ["build", "--lib", "client", "--mode", "development"]);
  assert.deepEqual(buildArguments(["--packages", "contract", "--mode", "development"]), ["build", "--lib", "contract", "--mode", "development"]);
});

test("invalid package selections fail before starting a build", () => {
  for (const args of [["--packages"], ["--packages="], ["--packages", "--mode"], ["--packages", "contract", "--packages", "client"], ["--packages", "contract", "--lib", "client"], ["--packages", "missing"], ["--packages", "application,"]]) {
    assert.throws(() => buildArguments(args), TypeError);
  }
});
