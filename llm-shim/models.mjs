// What a model id means: which engine serves it, and the one fixed key the
// privileged switch script will accept for it.
//
// Two engines can hold the card -- Qwen3.8 on vLLM and Qwen4 on Radiance -- but
// a caller only ever sees ONE model, the Qwen slot (SLOT.id). Whichever engine is
// running answers for it; which one runs is chosen at the box, on the admin
// page, never by a request. Every id this shim used to publish (the registry
// ids, the engines' own names, the Anthropic route id) still resolves, to the
// slot, so a studio configured with one keeps working.
//
// The cost of a slot is attribution: a result recorded against "Qwen" no longer
// says which model produced it (ADR-0016 is about exactly that). So the shim
// says it on every answer instead -- `local_metrics.model` on a completion,
// `served_model` on the model row -- and a recorder should keep that, not the
// id it asked for.
//
// `key` is the ONLY thing handed to switch-engine.sh. It comes from this fixed
// set and never from a request body: the shim proxies untrusted bodies, so it
// must not be able to turn one into an argument to a privileged script.

/** The one model the shim exposes. */
export const SLOT = {
  id: "local-qwen",
  name: "Qwen",
  // How the Claude desktop app sees it. Its gateway picker accepts only ids that
  // look like Anthropic routes, and rejects outright any id naming another
  // vendor's model ("qwen" included), so the app is offered this id instead and
  // requests for it are pointed back at the resident model before they reach the
  // engine. The row's display name stays the real model's. See withAnthropicFields.
  anthropicId: "claude-local",
  anthropicTier: "sonnet",
};

export const MODELS = {
  "local-qwen3.8-27b-mxfp4": {
    key: "qwen-vllm",
    engine: "vllm",
    name: "Qwen3.8 27B MXFP4 (vLLM)",
    // The ids this engine actually answers /v1/models with. Residency is READ
    // back from the server through these rather than believed from whatever we
    // last asked for -- the old vLLM launcher learned that the hard way, when a
    // failed start left a name file claiming a profile nothing was running and
    // a whole sweep arm ran against a dead engine with every check saying fine.
    served: ["Qwen3.8", "Qwen3.6", "Qwen3.8-MXFP4", "local-qwen3.8-27b-mxfp4"],
    // What a slot request is rewritten to on the way to this engine.
    engineName: "local-qwen3.8-27b-mxfp4",
  },
  "local-qwen4-35b-a3b": {
    key: "qwen4",
    engine: "radiance",
    name: "Qwen4 35B A3B IQ4R-V4 (Radiance)",
    // Radiance answers with its config's model key. The old llama.cpp names stay
    // here so a studio or a recorded result that used one still resolves.
    served: ["qwen4-35b-a3b-iq4r", "local-qwen4-35b-a3b", "Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf"],
    engineName: "qwen4-35b-a3b-iq4r",
  },
};

/** Every key switch-engine.sh is allowed to be called with. */
export const MODEL_KEYS = Object.values(MODELS).map(m => m.key);

/** The registry entry for a model id, or null if we do not serve that id. */
export function modelFor(id) {
  if (!id) return null;
  if (MODELS[id]) return { id, ...MODELS[id] };
  // A caller may address a model by one of the engine's own names.
  for (const [key, m] of Object.entries(MODELS)) {
    if (m.served.includes(id)) return { id: key, ...m };
  }
  return null;
}

/** Pure: is this id a request for the Qwen slot -- the slot, its Anthropic route, or any name it ever answered to? */
export function isSlotRequest(id) {
  return typeof id === "string" && (id === SLOT.id || id === SLOT.anthropicId || modelFor(id) !== null);
}

/**
 * Pure: the name to hand the ENGINE for a requested model id. A request for the
 * slot, or for any name the slot has answered to, goes to the resident model
 * under that engine's own name. Anything else passes through untouched, so an
 * engine's own error about a name this registry does not know is not replaced by
 * our guess -- and so does everything while nothing is resident.
 */
export function engineModelId(id, resident = null) {
  return resident && isSlotRequest(id) ? (resident.engineName ?? id) : id;
}

/** The Claude family tiers an Anthropic client will accept on a model row. */
export const ANTHROPIC_TIERS = ["sonnet", "opus", "haiku", "fable"];

/**
 * Pure: an engine's /v1/models list, as the shim publishes it.
 *
 * The engine answers in OpenAI's shape with every alias it serves; the shim
 * publishes ONE model. With a known model resident the list is two rows, both
 * the same model: the slot (SLOT.id), and the Anthropic route the Claude desktop
 * app can pick (SLOT.anthropicId). The slot row says which model is behind it
 * (`served_model`, `served_model_id`); the route row is named for that model.
 *
 * The desktop app's gateway discovery throws away every row that neither looks
 * like a Claude model nor carries `anthropic_family_tier`, so only the route row
 * is tiered, and it is the only row of the two its picker accepts. Anthropic's
 * common fields are on both, which an OpenAI client ignores. Nothing resident, or
 * a model this registry does not know, means the engine's own rows, untiered --
 * not a guess.
 */
export function withAnthropicFields(body) {
  const rows = Array.isArray(body?.data) ? body.data : [];
  const resident = residentFrom(rows.map(m => m?.id).filter(Boolean));
  const common = m => ({
    ...m,
    type: "model",
    display_name: m.id,
    created_at: new Date(Number.isFinite(m.created) ? m.created * 1000 : 0).toISOString(),
    ...(Number.isFinite(m.max_model_len) ? { max_input_tokens: m.max_model_len } : {}),
  });
  const pick = resident
    && (rows.find(m => m?.id === resident.id) ?? rows.find(m => resident.served.includes(m?.id)));
  let data;
  if (pick) {
    const tier = ANTHROPIC_TIERS.includes(SLOT.anthropicTier) ? SLOT.anthropicTier : "sonnet";
    const slot = {
      ...common(pick),
      id: SLOT.id,
      display_name: SLOT.name,
      served_model: resident.name,
      served_model_id: resident.id,
    };
    data = [slot, { ...slot, id: SLOT.anthropicId, display_name: resident.name, anthropic_family_tier: tier, is_family_default: true }];
  } else {
    data = rows.filter(m => m && typeof m === "object").map(common);
  }
  return {
    ...body,
    data,
    has_more: false,
    first_id: data[0]?.id ?? null,
    last_id: data.at(-1)?.id ?? null,
  };
}

/**
 * Which model is loaded right now, decided from what the engine answers with.
 * Null when nothing is serving or when what is serving matches no known model.
 */
export function residentFrom(servedIds) {
  if (!servedIds?.length) return null;
  for (const [id, m] of Object.entries(MODELS)) {
    if (servedIds.some(s => m.served.includes(s))) return { id, ...m };
  }
  return null;
}
