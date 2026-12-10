// Fitting a request's reasoning level to the model that is resident.
//
// Every id this shim has ever answered to is served by whatever model is
// loaded, so a client pinned to an older id keeps asking for the levels that
// older model took ("medium"), and a model whose template has no such level
// refuses the whole request with a 400. The engine reports the levels it takes
// on /v1/models (capabilities.reasoning_efforts); a level outside them is
// replaced by the nearest one, the deeper of two equally near, and the shim
// says so (a response header and its log), so a run never reports a depth it
// did not run at. Nothing is changed when the engine reports no levels.

const ORDER = ["none", "minimal", "low", "medium", "high", "xhigh"];
const rank = l => ORDER.indexOf(l);

/** The levels the engine takes, from its /v1/models rows (the first row that lists any). */
export function effortsFrom(rows) {
  for (const m of Array.isArray(rows) ? rows : []) {
    const l = m?.capabilities?.reasoning_efforts;
    if (Array.isArray(l) && l.length && l.every(x => typeof x === "string")) return l;
  }
  return null;
}

/** The nearest offered level to `asked`, the deeper of two equally near; null when it cannot be ranked. */
export function nearestEffort(asked, offered) {
  const want = rank(asked);
  const known = (offered ?? []).filter(l => rank(l) >= 0);
  if (want < 0 || known.length === 0) return null;
  return known.reduce((best, l) => {
    const d = Math.abs(rank(l) - want), bd = Math.abs(rank(best) - want);
    return d < bd || (d === bd && rank(l) > rank(best)) ? l : best;
  });
}

/**
 * The body with its reasoning level fitted: `reasoning_effort` and
 * `chat_template_kwargs.reasoning_effort`, the two places a client puts it.
 * Returns { body, changes } where changes lists "asked->sent" for each one moved.
 */
export function fitEffort(body, offered) {
  const changes = [];
  if (!body || typeof body !== "object" || !offered?.length) return { body, changes };
  const fit = asked => {
    if (typeof asked !== "string" || offered.includes(asked)) return asked;
    const sent = nearestEffort(asked, offered);
    if (!sent) return asked;
    changes.push(`${asked}->${sent}`);
    return sent;
  };
  let out = body;
  if ("reasoning_effort" in body) out = { ...out, reasoning_effort: fit(body.reasoning_effort) };
  const kw = body.chat_template_kwargs;
  if (kw && typeof kw === "object" && "reasoning_effort" in kw) {
    out = { ...out, chat_template_kwargs: { ...kw, reasoning_effort: fit(kw.reasoning_effort) } };
  }
  return { body: changes.length ? out : body, changes };
}
