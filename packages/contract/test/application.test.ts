import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import * as application from "../src/application.ts";
import type { ParseResult } from "../src/types.ts";

const reference = { host: "host-1", name: "counter" };
const descriptor = { id: "counter", contract: 1, verbs: [{ name: "add", description: "Adds a number", input: { type: "number" }, output: { type: "number" } }] };
const service = { ...reference, capability: "counter", release: "a".repeat(64), contractVersion: 1, descriptor };
const request = { name: "counter", capability: "counter", contractVersion: 1, resources: { store: "database" }, dependencies: { base: reference }, configuration: { initial: 0 } };

test("application wire parser registry covers every JSON boundary, including duplicate keys", () => {
  const fixtures: Record<string, { parser: (value: string) => ParseResult<unknown>; value: unknown }> = {
    parseApplicationServiceReferenceJson: { parser: application.parseApplicationServiceReferenceJson, value: reference },
    parseApplicationServiceRequestJson: { parser: application.parseApplicationServiceRequestJson, value: request },
    parseApplicationServiceInfoJson: { parser: application.parseApplicationServiceInfoJson, value: service },
    parseApplicationHostDescriptionJson: { parser: application.parseApplicationHostDescriptionJson, value: { id: "host-1", kind: "local", resources: ["database"] } },
    parseApplicationHostRequestJson: { parser: application.parseApplicationHostRequestJson, value: { schema: 1, id: "id-1", operation: "create", request } },
    parseApplicationHostResponseJson: { parser: application.parseApplicationHostResponseJson, value: { schema: 1, id: "id-1", ok: true, result: service } },
  };
  assert.deepEqual(Object.keys(application).filter(key => /^parse.*Json$/.test(key)).sort(), Object.keys(fixtures).sort());
  for (const { parser, value } of Object.values(fixtures)) {
    const text = JSON.stringify(value);
    assert.equal(parser(text).ok, true, text);
    assert.equal(parser('{"duplicate":1,"duplicate":2}').ok, false);
    assert.equal(parser(text.slice(0, -1) + ',"unexpected":true}').ok, false);
  }
});

test("application commands parse each operation without accepting mixed or extra fields", () => {
  const commands = [
    { operation: "describe" }, { operation: "cancel" }, { operation: "shutdown" },
    { operation: "create", request }, { operation: "inspect", name: "counter" },
    { operation: "close", name: "counter" },
    { operation: "cancel-create", name: "counter", creation: "2bdf7de5-a12a-4f17-8493-788820df987d" },
    { operation: "invoke", name: "counter", verb: "add", input: 1 },
    { operation: "retain", name: "counter", owner: reference },
    { operation: "release", name: "counter", owner: reference },
  ];
  for (const command of commands) {
    const value = { schema: 1, id: "request", ...command };
    assert.equal(application.parseApplicationHostRequest(value).ok, true);
    assert.equal(application.parseApplicationHostRequest({ ...value, disposeAll: true }).ok, false);
  }
  assert.equal(application.parseApplicationHostRequest({ schema: 1, id: "id", operation: "describe", name: "counter" }).ok, false);
  assert.equal(application.parseApplicationHostRequest({ schema: 1, id: "id", operation: "cancel-create", name: "counter" }).ok, false);
  assert.equal(application.parseApplicationHostRequest({ schema: 1, id: "id", operation: "close", name: "counter", creation: "2bdf7de5-a12a-4f17-8493-788820df987d" }).ok, false);
  assert.equal(application.parseApplicationHostRequest({ schema: 1, id: "id", operation: "invoke", name: "counter", verb: "add", input: NaN }).ok, false);
  assert.equal(application.parseApplicationHostRequest({ schema: 1, id: "id", operation: "__proto__" }).ok, false);
});

test("application identities, release pins, contract versions and resource maps are checked", () => {
  for (const value of ["", "../escape", "two words", "x".repeat(129), "__proto__"]) {
    assert.equal(application.parseApplicationServiceReference({ ...reference, name: value }).ok, false);
  }
  assert.equal(application.parseApplicationServiceRequest({ ...request, release: "latest" }).ok, false);
  assert.equal(application.parseApplicationServiceRequest({ ...request, creation: "not-a-uuid" }).ok, false);
  assert.equal(application.parseApplicationServiceRequest({ ...request, contractVersion: 0 }).ok, false);
  assert.equal(application.parseApplicationServiceRequest({ ...request, contractVersion: [1] }).ok, false);
  assert.equal(application.parseApplicationServiceRequest({ ...request, resources: { store: "../database" } }).ok, false);
  assert.equal(application.parseApplicationServiceInfo({ ...service, contractVersion: 2 }).ok, false);
  assert.equal(application.parseApplicationServiceInfo({ ...service, capability: "other" }).ok, false);
  assert.equal(application.parseApplicationHostDescription({ id: "host", kind: "local", resources: ["store", "store"] }).ok, false);
  assert.equal(application.parseApplicationHostResponse({ schema: 1, id: "id", ok: false, result: null, error: { name: "Error", message: "no" } }).ok, false);
  assert.equal(application.parseApplicationHostResponse({ schema: 1, id: "id", ok: false, error: { name: "Error", message: "x".repeat(4097) } }).ok, false);
});
