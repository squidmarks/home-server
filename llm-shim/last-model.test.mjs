import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { autoloadTarget, readLastModel, writeLastModel } from "./last-model.mjs";

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "last-model-")), "state", "last-model.json");

test("a model written is the model read back", () => {
  const f = tmp();
  assert.equal(writeLastModel(f, "local-qwen3.8-27b-mxfp4"), true);
  assert.equal(readLastModel(f), "local-qwen3.8-27b-mxfp4");
});

test("a later write replaces the earlier one", () => {
  const f = tmp();
  writeLastModel(f, "local-qwen3.8-27b-mxfp4");
  writeLastModel(f, "local-gemma-4-26b-a4b");
  assert.equal(readLastModel(f), "local-gemma-4-26b-a4b");
});

test("a missing, corrupt or foreign state file reads as nothing", () => {
  const f = tmp();
  assert.equal(readLastModel(f), null);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, "{not json");
  assert.equal(readLastModel(f), null);
  fs.writeFileSync(f, JSON.stringify({ model: "some-model-we-do-not-serve" }));
  assert.equal(readLastModel(f), null);
});

test("an engine's own name reads back as the registry id", () => {
  const f = tmp();
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ model: "Qwen3.8-MXFP4" }));
  assert.equal(readLastModel(f), "local-qwen3.8-27b-mxfp4");
});

test("an unwritable location is reported, not thrown", () => {
  assert.equal(writeLastModel("/proc/nope/last-model.json", "local-qwen3.8-27b-mxfp4"), false);
});

const idle = { last: "local-qwen3.8-27b-mxfp4", switching: null, engineUp: false, engineStarting: false };

test("an empty card loads the remembered model", () => {
  assert.equal(autoloadTarget(idle), "local-qwen3.8-27b-mxfp4");
});

test("nothing remembered means nothing to load", () => {
  assert.equal(autoloadTarget({ ...idle, last: null }), null);
  assert.equal(autoloadTarget({ ...idle, last: "not-a-model" }), null);
});

test("a serving engine is left alone", () => {
  assert.equal(autoloadTarget({ ...idle, engineUp: true }), null);
});

test("an engine that is still starting is not replaced", () => {
  assert.equal(autoloadTarget({ ...idle, engineStarting: true }), null);
});

test("a switch in progress is not doubled, a finished one does not block", () => {
  assert.equal(autoloadTarget({ ...idle, switching: { to: "x", startedAt: "t" } }), null);
  assert.equal(autoloadTarget({ ...idle, switching: { to: "x", finishedAt: "t", exitCode: 1 } }), "local-qwen3.8-27b-mxfp4");
});
