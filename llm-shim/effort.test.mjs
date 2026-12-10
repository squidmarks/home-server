import { test } from "node:test";
import assert from "node:assert/strict";
import { effortsFrom, nearestEffort, fitEffort } from "./effort.mjs";

const qwen4 = ["none", "minimal", "low", "high", "xhigh"];

test("the engine's levels are read from the first row that lists any", () => {
  assert.deepEqual(effortsFrom([{ id: "a" }, { id: "b", capabilities: { reasoning_efforts: ["low", "high"] } }]), ["low", "high"]);
  assert.equal(effortsFrom([{ id: "a", capabilities: {} }]), null);
  assert.equal(effortsFrom(null), null);
});

test("the nearest level wins, the deeper of two equally near", () => {
  assert.equal(nearestEffort("medium", qwen4), "high");
  assert.equal(nearestEffort("low", qwen4), "low");
  assert.equal(nearestEffort("xhigh", ["low", "high"]), "high");
  assert.equal(nearestEffort("medium", ["low"]), "low");
  assert.equal(nearestEffort("turbo", qwen4), null);
  assert.equal(nearestEffort("medium", ["fast"]), null);
});

test("a level the engine lacks is replaced in both places a client puts it", () => {
  const { body, changes } = fitEffort({ model: "m", reasoning_effort: "medium", chat_template_kwargs: { reasoning_effort: "medium", enable_thinking: true } }, qwen4);
  assert.equal(body.reasoning_effort, "high");
  assert.deepEqual(body.chat_template_kwargs, { reasoning_effort: "high", enable_thinking: true });
  assert.equal(changes.length, 2);
});

test("a level it takes, a body without one, and an engine that reports none are left alone", () => {
  const a = { chat_template_kwargs: { reasoning_effort: "xhigh" } };
  assert.equal(fitEffort(a, qwen4).body, a);
  const b = { model: "m" };
  assert.equal(fitEffort(b, qwen4).body, b);
  const c = { reasoning_effort: "medium" };
  assert.equal(fitEffort(c, null).body, c);
  assert.deepEqual(fitEffort(c, null).changes, []);
});

test("a depth is dropped when thinking is explicitly off, because the template refuses both", () => {
  // The service merges its default depth ("medium", fitted to "high") into a quick call that switched thinking off.
  const { body, changes } = fitEffort({ chat_template_kwargs: { enable_thinking: false, reasoning_effort: "medium" } }, qwen4);
  assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false });
  assert.equal(changes.length, 2);
  // "none" and "minimal" already mean thinking is off, so they agree with it
  const ok = { chat_template_kwargs: { enable_thinking: false, reasoning_effort: "none" } };
  assert.equal(fitEffort(ok, qwen4).body, ok);
  // thinking on, or unset, keeps the depth
  const on = { chat_template_kwargs: { enable_thinking: true, reasoning_effort: "high" } };
  assert.equal(fitEffort(on, qwen4).body, on);
  // an engine that reports no levels is left alone, as before
  const raw = { chat_template_kwargs: { enable_thinking: false, reasoning_effort: "medium" } };
  assert.equal(fitEffort(raw, null).body, raw);
});
