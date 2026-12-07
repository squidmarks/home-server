import { test } from "node:test";
import assert from "node:assert/strict";
import { ANTHROPIC_TIERS, MODELS, SLOT, engineModelId, isSlotRequest, modelFor, residentFrom, withAnthropicFields } from "./models.mjs";

// What vLLM answered with on 2026-10-01, trimmed to the fields that matter.
const vllmModels = () => ({
  object: "list",
  data: [
    { id: "local-qwen3.8-27b-mxfp4", object: "model", created: 1790864560, owned_by: "vllm", max_model_len: 262144 },
    { id: "Qwen3.8", object: "model", created: 1790864560, owned_by: "vllm", max_model_len: 262144 },
    { id: "Qwen3.8-MXFP4", object: "model", created: 1790864560, owned_by: "vllm", max_model_len: 262144 },
  ],
});

// The Claude desktop app's two filters, as read out of its bundle (v. 2026-10-01).
// Discovery keeps a row if its id looks like a Claude model or it carries a
// known anthropic_family_tier; the PICKER then keeps only ids that look like an
// Anthropic route, after rejecting any id that names another vendor's model.
// The vendor list here is an excerpt, but "qwen" and "gemma" are on it.
const OTHER_VENDORS = /qwen|gemma|llama|deepseek|gpt|mistral|gemini|glm|kimi/;
const looksAnthropic = id => {
  const t = id.toLowerCase();
  if (OTHER_VENDORS.test(t)) return false;
  return new RegExp(`^(${ANTHROPIC_TIERS.join("|")})(-[\\d.]+)?$`).test(t)
    || ["claude", ...ANTHROPIC_TIERS, "anthropic"].some(w => t.includes(w));
};
const usable = body => body.data.filter(m =>
  looksAnthropic(m.id) || ANTHROPIC_TIERS.includes(String(m.anthropic_family_tier).toLowerCase()));
const picker = body => usable(body).filter(m => looksAnthropic(m.id));

test("the desktop app's picker shows exactly one model: claude-local, named for what it is", () => {
  const out = withAnthropicFields(vllmModels());
  const shown = picker(out);
  assert.equal(shown.length, 1);
  assert.equal(shown[0].id, "claude-local");
  assert.equal(shown[0].display_name, "Qwen3.8 27B MXFP4 (vLLM)");
  assert.equal(shown[0].anthropic_family_tier, "sonnet");
  assert.equal(shown[0].max_input_tokens, 262144);
});

test("a request for the slot, or any name it has answered to, reaches the resident engine as a name it serves", () => {
  const vllm = residentFrom(["Qwen3.8"]);
  const llama = residentFrom(["local-qwen4-35b-a3b"]);
  for (const id of [SLOT.id, SLOT.anthropicId, "local-qwen3.8-27b-mxfp4", "Qwen3.8", "local-qwen4-35b-a3b"]) {
    assert.equal(engineModelId(id, vllm), "local-qwen3.8-27b-mxfp4", `${id} on vLLM`);
    assert.equal(engineModelId(id, llama), "local-qwen4-35b-a3b", `${id} on llama.cpp`);
  }
  // Names this registry does not know pass through, so the engine's own error stands.
  for (const id of ["mystery-7b", "local-gemma-4-26b-a4b", undefined]) {
    assert.equal(engineModelId(id, vllm), id);
  }
  // With nothing resident there is nothing to point it at.
  assert.equal(engineModelId(SLOT.id, null), SLOT.id);
});

test("the slot is a request, never a specific model: autoload and the switch key only know real ones", () => {
  assert.equal(isSlotRequest(SLOT.id), true);
  assert.equal(isSlotRequest("mystery-7b"), false);
  assert.equal(modelFor(SLOT.id), null);
  assert.equal(modelFor(SLOT.anthropicId), null);
});

test("the list is one model: the slot, and the route the desktop app can pick", () => {
  const out = withAnthropicFields(vllmModels());
  assert.equal(out.object, "list");
  assert.deepEqual(out.data.map(m => m.id), [SLOT.id, SLOT.anthropicId]);
  const slot = out.data[0];
  assert.equal(slot.display_name, SLOT.name);
  // Which model is behind it travels with the row, so a recorder can attribute.
  assert.equal(slot.served_model, "Qwen3.8 27B MXFP4 (vLLM)");
  assert.equal(slot.served_model_id, "local-qwen3.8-27b-mxfp4");
  // What the engine said about the model is kept.
  assert.equal(slot.max_model_len, 262144);
  assert.equal(slot.owned_by, "vllm");
});

test("whichever engine is resident is what the slot names", () => {
  const out = withAnthropicFields({
    object: "list",
    data: [
      { id: "local-qwen4-35b-a3b", object: "model", created: 1, owned_by: "llamacpp", max_model_len: 131072 },
      { id: "Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf", object: "model", created: 1 },
    ],
  });
  assert.deepEqual(out.data.map(m => m.id), [SLOT.id, SLOT.anthropicId]);
  assert.equal(out.data[0].served_model_id, "local-qwen4-35b-a3b");
  assert.equal(picker(out)[0].display_name, "Qwen4 35B A3B UD-Q4_K_XL (llama.cpp)");
});

test("every row carries Anthropic's common fields, and the list says it is complete", () => {
  const out = withAnthropicFields(vllmModels());
  for (const m of out.data) {
    assert.equal(m.type, "model");
    assert.equal(typeof m.display_name, "string");
    assert.equal(m.created_at, "2026-10-01T14:22:40.000Z");
  }
  // has_more must be false, or the app pages with after_id and logs a failure.
  assert.equal(out.has_more, false);
  assert.equal(out.first_id, SLOT.id);
  assert.equal(out.last_id, "claude-local");
});

test("an engine that only answers to one of its own aliases still gets claude-local", () => {
  const out = withAnthropicFields({ object: "list", data: [{ id: "Qwen3.8", object: "model", created: 0 }] });
  assert.deepEqual(picker(out).map(m => m.id), ["claude-local"]);
});

test("a model this registry does not know is listed but never tiered", () => {
  const out = withAnthropicFields({ object: "list", data: [{ id: "mystery-7b", object: "model" }] });
  assert.equal(out.data.length, 1);
  assert.equal(usable(out).length, 0);
});

test("an empty or broken engine answer stays empty", () => {
  assert.deepEqual(withAnthropicFields({ object: "list", data: [] }).data, []);
  assert.deepEqual(withAnthropicFields(null).data, []);
});

test("both engines are found by the names they answer with, and switch by a fixed key", () => {
  assert.deepEqual(Object.keys(MODELS), ["local-qwen3.8-27b-mxfp4", "local-qwen4-35b-a3b"]);
  assert.equal(modelFor("Qwen3.8").key, "qwen-vllm");
  assert.equal(modelFor("local-qwen4-35b-a3b").key, "qwen4-llama");
  assert.equal(modelFor("Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf").id, "local-qwen4-35b-a3b");
  assert.equal(residentFrom(["local-qwen4-35b-a3b"]).engine, "llama");
  assert.equal(residentFrom(["Qwen3.8-MXFP4"]).engine, "vllm");
  // Models that were removed no longer resolve to anything.
  for (const id of ["local-gemma-4-26b-a4b", "local-qwen3.8-27b", "local-qwen3.8-flash-next-coder"]) {
    assert.equal(modelFor(id), null);
  }
});
