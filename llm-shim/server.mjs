// A shim in front of the local inference engines.
//
// It does three things the studio cannot do for itself:
//
//   1. Speaks OpenAI to whichever engine is running, so the studio has one URL
//      and does not care which is behind it.
//   2. Puts a single, consistent metrics object into every response, built from
//      whatever that engine is willing to say about itself. llama.cpp reports
//      per-request timings in the body; vLLM reports engine-wide Prometheus
//      counters and nothing per request. Both come out the same shape here.
//   3. Measures what the request cost at the wall socket, which no engine knows.
//
// Zero dependencies, like the rest of this repo.
//
//   PORT (8091)  BACKEND (llama|vllm, default: whichever answers)
//   SHELLY_URL   POWER_IDLE_WATTS   POWER_RATE_SCHEDULE   POWER_HOLIDAYS
//   SWITCH_CMD   the privileged script that starts/stops engines

import http from "node:http";
import path from "node:path";
import os from "node:os";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { ADAPTERS, adapterFor, detect } from "./adapters/index.mjs";
import { autoloadTarget, readLastModel, writeLastModel } from "./last-model.mjs";
import { energyOf, powerConfig, readPlug } from "./power.mjs";
import { MODELS, SLOT, engineModelId, modelFor, residentFrom, withAnthropicFields } from "./models.mjs";
import { countImages, trimImages } from "./images.mjs";
import { effortsFrom, fitEffort } from "./effort.mjs";
import { readGpu, readHost, queueFrom } from "./telemetry.mjs";
import { isProfileName, switcherFor, readProfile } from "./profiles.mjs";

const PORT = Number(process.env.PORT || 8091);
const HOST = process.env.HOST || "0.0.0.0";
const SWITCH_CMD = process.env.SWITCH_CMD || "";
// profiles.sh lives beside switch-engine.sh.
const SCRIPT_DIR = process.env.PROFILE_DIR || (SWITCH_CMD ? path.dirname(SWITCH_CMD) : "");
const POWER = powerConfig();
const IDLE_WATTS = process.env.POWER_IDLE_WATTS ? Number(process.env.POWER_IDLE_WATTS) : null;
// One card holds one model, and loading another takes minutes. Without a floor
// on how long a model stays put, two studios wanting different models would
// ping-pong the GPU and it would spend the day loading weights and answering
// nothing. Refusing is better than thrashing.
const MIN_RESIDENCY_MS = Number(process.env.MIN_RESIDENCY_MS || 10 * 60_000);
// What a cold start costs, for Retry-After. Only a hint: the real wait is
// whatever the engine takes, and the caller re-checks rather than trusting it.
const SWAP_HINT_S = Number(process.env.SWAP_HINT_S || 240);
// The model the card last held, so a reboot does not leave it empty. Outside
// ~/infra on purpose: deploy.sh rsyncs that tree and would clobber state kept in
// it. AUTOLOAD=0 turns the behaviour off.
const LAST_MODEL_FILE = process.env.LAST_MODEL_FILE
  || path.join(process.env.STATE_DIRECTORY || path.join(os.homedir(), ".local", "state", "llm-shim"), "last-model.json");
const AUTOLOAD = process.env.AUTOLOAD !== "0";
// How long after the shim starts before it concludes nothing is coming up by
// itself: docker and the network may not have settled in the first moments.
const AUTOLOAD_GRACE_MS = Number(process.env.AUTOLOAD_GRACE_MS || 60_000);
// Between automatic load attempts, so a model that will not start is not retried
// by every request that arrives while it is down.
const AUTOLOAD_RETRY_MS = Number(process.env.AUTOLOAD_RETRY_MS || 5 * 60_000);
let lastAutoloadAt = 0;
const run = promisify(execFile);

// Requests in flight. The engine's own per-request numbers survive concurrency;
// anything BRACKETED does not. A wall-socket reading cannot be divided between
// two requests, and vLLM's counters are engine-wide, so both are reported only
// when a request had the machine to itself for its whole duration.
let inFlight = 0;
let active = null;                 // the adapter currently proxied to
let switching = null;              // { to, startedAt, log } while a switch runs
// The last request's metrics decision, so the admin page can say why a number
// is missing instead of showing a blank.
let lastRequest = null;
// Which model the engine says it is serving, and when we last looked. Read back
// from /v1/models rather than remembered from what we asked for.
let resident = null;
let residentAt = 0;
// Set when a switch completes, and spent by the first request after it, so a
// cold start is reported as its own number instead of landing inside that
// request\'s TTFT and making the model look catastrophically slow.
let pendingSwapMs = null;
let residentSince = 0;
// The id last written to LAST_MODEL_FILE. Read once at start, so a resident
// model that matches it is not rewritten.
let lastSaved = readLastModel(LAST_MODEL_FILE);

const json = (res, code, body) => {
  // A handler that fails after it has begun answering (a proxied stream that dies
  // mid-way) must end that answer, not try to start a second one: writeHead after
  // headers throws, and an uncaught throw here took the whole shim down.
  if (res.headersSent) { res.end(); return; }
  const s = JSON.stringify(body);
  res.writeHead(code, { "content-type": "application/json", "content-length": Buffer.byteLength(s) });
  res.end(s);
};

async function currentBackend() {
  if (process.env.BACKEND && adapterFor(process.env.BACKEND)) return adapterFor(process.env.BACKEND);
  if (active && (await active.health()) === "up") return active;
  active = await detect();
  return active;
}

/**
 * Which model is loaded, according to the engine itself. Cached briefly so a
 * busy request path does not re-ask on every call, and cleared outright by a
 * switch. Believing our own record instead of asking is what let a failed start
 * leave a stale name behind and a whole sweep arm run against a dead engine.
 */
// The reasoning levels the resident model takes (null: it reports none).
let residentEfforts = null;
async function residentModel(adapter, { maxAgeMs = 5000 } = {}) {
  if (!adapter) return null;
  if (resident && Date.now() - residentAt < maxAgeMs) return resident;
  let served = [];
  try {
    const r = await fetch(`${adapter.baseUrl}/v1/models`, { signal: AbortSignal.timeout(2500) });
    if (r.ok) {
      const rows = (await r.json())?.data ?? [];
      served = rows.map(m => m.id).filter(Boolean);
      residentEfforts = effortsFrom(rows);
    }
  } catch { /* engine down or starting */ }
  resident = residentFrom(served);
  residentAt = Date.now();
  // Remember what the engine says it holds, whoever put it there: an admin
  // switch, a script run by hand, or a container docker brought back. Written
  // only on a change, so this is not a disk write per request.
  if (resident && resident.id !== lastSaved && writeLastModel(LAST_MODEL_FILE, resident.id)) {
    lastSaved = resident.id;
  }
  return resident;
}

/**
 * Is an engine on its way up that the shim did not start? A container docker
 * restarts at boot, or a unit systemd does, answers nothing for minutes while
 * it loads; to /health that looks the same as an empty card. Replacing it would
 * throw the load away, so ask the host instead. Any failure to ask counts as
 * "nothing starting": the worst case is a redundant load, not a stuck box.
 */
async function engineStarting() {
  const yes = async (cmd, args) => { try { return (await run(cmd, args, { timeout: 5000 })).stdout.trim() !== ""; } catch { return false; } };
  return (
    (await yes("docker", ["ps", "-q", "--filter", "name=vllm", "--filter", "status=running"]))
    // Radiance's container takes ~2 minutes to load the model and answers nothing meanwhile.
    || (await yes("docker", ["ps", "-q", "--filter", "name=radiance", "--filter", "status=running"]))
    || (await run("systemctl", ["is-active", "llama-server"], { timeout: 5000 }).then(r => r.stdout.trim() === "active", () => false))
  );
}

/**
 * Load the remembered model if, and only if, the card is empty. Returns the
 * model it started loading, or null when it did nothing. Called once after boot
 * and again by a request that finds no engine, so the first caller after a
 * restart starts the load instead of waiting for someone at the admin page.
 */
async function loadLastModelIfEmpty() {
  if (!AUTOLOAD || !SWITCH_CMD) return null;
  const last = readLastModel(LAST_MODEL_FILE);
  if (!last) return null;
  const engineUp = Boolean(await currentBackend());
  const target = autoloadTarget({
    last,
    switching,
    engineUp,
    engineStarting: engineUp ? false : await engineStarting(),
  });
  // Two requests can both get here across the awaits above; the first to reach
  // this line wins, because runSwitch sets `switching` before it returns.
  if (!target || (switching && !switching.finishedAt)) return null;
  // A load that failed leaves the card empty again, and every request after it
  // would otherwise start the same doomed load. Once per cooldown; the admin
  // page is the way to choose something else.
  if (Date.now() - lastAutoloadAt < AUTOLOAD_RETRY_MS) return null;
  lastAutoloadAt = Date.now();
  console.log(`no engine is running; loading ${target}, the model held last`);
  runSwitch(modelFor(target));
  return target;
}

/**
 * The engine's per-prompt image limit, cached. Reading it costs two docker
 * calls, and it changes only when the engine restarts -- which a switch marks
 * by clearing `resident`, so the cache is keyed on that too.
 */
let imgLimit = { value: null, at: 0, adapter: null };
async function imageLimit(adapter) {
  const fresh = Date.now() - imgLimit.at < 60_000 && imgLimit.adapter === adapter && resident;
  if (fresh) return imgLimit.value;
  const value = typeof adapter?.imageLimit === "function" ? await adapter.imageLimit().catch(() => null) : null;
  imgLimit = { value, at: Date.now(), adapter };
  return value;
}

/** The metrics object every response carries, whichever engine served it. */
async function collect(adapter, { body, before, exclusive }) {
  const engine = adapter.fromBody(body) ?? (await adapter.sampleAfter(before?.counters, { exclusive }));
  const energy = energyOf(before?.power, await readPlug(POWER.url), {
    idleWatts: IDLE_WATTS,
    schedule: POWER.schedule,
    ratePerKwh: POWER.ratePerKwh,
  });
  // Which model answered, not which one was asked for: a caller addresses the
  // slot, and what is behind it is the only thing a result can be attributed to.
  const out = { engine: adapter.id, model: resident?.id ?? null };
  if (engine) out.server = engine;
  // Spent once. A cold start belongs to the switch, not to whichever request
  // happened to arrive first -- charging it to that request is the same
  // restart artifact that made every arm of the config sweep look better than
  // the baseline until each arm\'s first cell was dropped.
  if (pendingSwapMs != null) {
    out.swapMs = pendingSwapMs;
    pendingSwapMs = null;
  }
  // Energy is the whole machine's, so it is only this request's when this
  // request was the only one running. Absent beats wrong -- but say WHY it is
  // absent, or a null downstream is indistinguishable from a broken meter.
  if (!energy) out.energyOmitted = "no reading";
  else if (!exclusive) out.energyOmitted = "shared";
  else if (energy.wh === 0) out.energyOmitted = "below meter resolution";
  else out.energy = energy;
  lastRequest = {
    at: new Date().toISOString(),
    engine: adapter.id,
    exclusive,
    energy: out.energy ? { wh: out.energy.wh, meanWatts: out.energy.meanWatts } : null,
    energyOmitted: out.energyOmitted ?? null,
  };
  return out;
}

async function proxy(req, res, adapter) {
  const url = new URL(req.url, "http://x");
  const target = `${adapter.baseUrl}${url.pathname}${url.search}`;
  const chunks = [];
  for await (const c of req) chunks.push(c);
  let raw = Buffer.concat(chunks);
  // Two rewrites, and only these; any other body is forwarded byte for byte.
  //   - A request for the Qwen slot, or for any name it has answered to (the
  //     Anthropic route included), is pointed at the model that is resident,
  //     under the name that engine serves.
  //   - A conversation carrying more images than the engine takes keeps only
  //     the newest (see images.mjs); otherwise every later turn is refused.
  let imagesDropped = 0;
  let effortChanges = "";
  if (req.method === "POST" && raw.length) {
    try {
      let parsed = JSON.parse(raw.toString("utf8"));
      let changed = false;
      const real = engineModelId(parsed?.model, await residentModel(adapter));
      if (typeof parsed?.model === "string" && real !== parsed.model) {
        parsed = { ...parsed, model: real };
        changed = true;
      }
      // A level the resident model's template lacks would be refused outright
      // (see effort.mjs); fit it, and say so.
      const fitted = fitEffort(parsed, residentEfforts);
      if (fitted.changes.length) {
        parsed = fitted.body;
        changed = true;
        effortChanges = fitted.changes.join(",");
        console.log(`reasoning effort: ${effortChanges} (the resident model takes ${residentEfforts.join("/")})`);
      }
      if (url.pathname.endsWith("/messages") && countImages(parsed) > 0) {
        const t = trimImages(parsed, await imageLimit(adapter));
        if (t.dropped) {
          parsed = t.body;
          imagesDropped = t.dropped;
          changed = true;
          console.log(`images: kept the newest ${countImages(parsed)}, replaced ${t.dropped} older with text`);
        }
      }
      if (changed) raw = Buffer.from(JSON.stringify(parsed));
    } catch { /* not json: forward as is */ }
  }
  // Said on the response too, so a caller can tell trimming from a model that
  // simply did not look at its picture.
  if (imagesDropped) res.setHeader("x-shim-images-dropped", String(imagesDropped));
  if (effortChanges) res.setHeader("x-shim-reasoning-effort", effortChanges);
  const wantsMetrics = url.pathname.endsWith("/chat/completions") || url.pathname.endsWith("/completions");

  inFlight += 1;
  const soleAtStart = inFlight === 1;
  // Release the slot when the RESPONSE ends, however it ends -- not at the
  // bottom of this function. A client that disconnects mid-stream throws out of
  // the forwarding loop and never reaches a decrement, and the counter then
  // stays high for the life of the process. That is not a cosmetic leak:
  // everything downstream reads inFlight to decide whether a request had the
  // machine to itself, so ONE leak silently marks every later request "shared"
  // and suppresses its energy permanently. Idempotent because 'close' and
  // 'finish' can both fire.
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    inFlight -= 1;
  };
  res.on("close", release);
  res.on("finish", release);
  const before = wantsMetrics
    ? { power: await readPlug(POWER.url), counters: await adapter.sampleBefore() }
    : null;

  let upstream;
  try {
    upstream = await fetch(target, {
      method: req.method,
      headers: { "content-type": req.headers["content-type"] ?? "application/json" },
      body: ["GET", "HEAD"].includes(req.method) ? undefined : raw,
    });
  } catch (e) {
    release();
    return json(res, 502, { error: { message: `local inference server unreachable: ${e.message}` } });
  }

  const exclusive = () => soleAtStart && inFlight === 1;
  const ct = upstream.headers.get("content-type") ?? "application/json";

  // Streaming: forward every byte untouched, then add one well-formed chunk
  // carrying the metrics just before [DONE]. Adding rather than rewriting, so a
  // client that ignores the extra chunk behaves exactly as it did before.
  if (ct.includes("text/event-stream")) {
    res.writeHead(upstream.status, { "content-type": ct, "cache-control": "no-cache", connection: "keep-alive" });
    const reader = upstream.body.getReader();
    const dec = new TextDecoder();
    let pending = "";
    let lastChunk = null;
    // The upstream's own [DONE] must NOT be forwarded where it lands: a client
    // stops reading at the first one, so anything appended after it is never
    // seen. The first version of this wrote metrics AFTER the upstream
    // sentinel and they were silently dropped by the SDK -- the run looked
    // fine and every shim metric came back null. So the stream is forwarded
    // line-aware, the sentinel is held back, and it is re-emitted at the end
    // once the metrics chunk is in.
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      pending += dec.decode(value, { stream: true });
      // Keep the last partial line for the next read; forward whole ones.
      const cut = pending.lastIndexOf("\n");
      if (cut < 0) continue;
      const whole = pending.slice(0, cut + 1);
      pending = pending.slice(cut + 1);
      let out = "";
      for (const line of whole.split("\n")) {
        if (line.startsWith("data: ") && line.includes("[DONE]")) continue;
        if (line.startsWith("data: ")) {
          try { lastChunk = JSON.parse(line.slice(6)); } catch { /* partial or not json */ }
        }
        out += line + "\n";
      }
      if (out) res.write(out);
    }
    if (pending) res.write(pending);
    const metrics = await collect(adapter, { body: lastChunk, before, exclusive: exclusive() });
    res.write(`data: ${JSON.stringify({
      id: lastChunk?.id ?? "shim",
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: lastChunk?.model ?? "local",
      choices: [],
      local_metrics: metrics,
    })}\n\n`);
    res.end("data: [DONE]\n\n");
    release();
    return;
  }

  const text = await upstream.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* not json */ }
  if (wantsMetrics && body) {
    body.local_metrics = await collect(adapter, { body, before, exclusive: exclusive() });
    release();
    return json(res, upstream.status, body);
  }
  release();
  res.writeHead(upstream.status, { "content-type": ct });
  res.end(text);
}

/**
 * Load a model, through one script, with one key from a fixed set. The key
 * comes from the registry and never from a request body: this process proxies
 * untrusted bodies, so it must not be able to turn one into an argument to a
 * privileged command.
 */
function runSwitch(model) {
  const t0 = Date.now();
  switching = { to: model.id, key: model.key, startedAt: new Date().toISOString(), log: "" };
  // A DELIBERATELY NARROW environment. Node hands a child process.env by
  // default, and this service's own PORT=8091 then reached the launcher, which
  // reads PORT to decide where to serve: vLLM was told to bind the shim's port.
  // It failed in 700ms with "port already in use" and, worse, the health probe
  // that followed hit THIS process, got a 200, and reported the model as
  // serving when nothing had started. Pass only what the scripts need.
  const p = spawn(SWITCH_CMD, [model.key], {
    shell: false,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      USER: process.env.USER,
      LOGNAME: process.env.LOGNAME,
      SHELL: process.env.SHELL,
      LANG: process.env.LANG,
    },
  });
  const add = d => { switching.log = (switching.log + d.toString()).slice(-4000); };
  p.stdout.on("data", add);
  p.stderr.on("data", add);
  p.on("close", code => {
    const ms = Date.now() - t0;
    switching = { ...switching, finishedAt: new Date().toISOString(), exitCode: code, ms };
    active = adapterFor(model.engine);
    // Force the next residency check to ask the engine rather than answer from
    // a cache that predates the switch.
    resident = null;
    residentAt = 0;
    if (code === 0) {
      pendingSwapMs = ms;
      residentSince = Date.now();
    }
    setTimeout(() => { if (switching?.finishedAt) switching = null; }, 60_000);
  });
}

/**
 * The engine's own queue gauges. vLLM exposes them; llama.cpp does not, so this
 * is null on that backend rather than an error -- the page simply omits the row.
 */
async function engineQueue(adapter) {
  if (!adapter?.baseUrl) return null;
  const r = await fetch(`${adapter.baseUrl}/metrics`, { signal: AbortSignal.timeout(2000) });
  if (!r.ok) return null;
  const { parsePrometheus } = await import("./engine-metrics.mjs");
  return queueFrom(parsePrometheus(await r.text()));
}

/** What the box is drawing at the wall, if a smart plug is configured. */
async function plugWatts() {
  if (!POWER.url) return null;
  const s = await readPlug(POWER.url, { timeoutMs: 2000 });
  return typeof s?.watts === "number" ? Math.round(s.watts) : null;
}

async function currentProfile() {
  if (!SCRIPT_DIR) return null;
  const cur = await currentBackend();
  if (!cur) return null;
  return readProfile(await switcherFor(cur.id, { dir: SCRIPT_DIR }));
}

/**
 * Switching a profile reloads the model, so it costs what a model switch costs
 * and takes the same guards: nothing in flight, nothing already switching.
 * Unlike a model switch it does not honour MIN_RESIDENCY_MS -- that guard
 * exists to stop two studios ping-ponging the GPU between different models, and
 * a profile change is a deliberate act by whoever is running an experiment.
 */
function runProfileSwitch(script, name) {
  const t0 = Date.now();
  switching = { to: name, key: name, kind: "profile", startedAt: new Date().toISOString(), log: "" };
  const p = spawn(script, ["set", name], {
    shell: false,
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, USER: process.env.USER,
      LOGNAME: process.env.LOGNAME, SHELL: process.env.SHELL, LANG: process.env.LANG,
    },
  });
  const add = d => { switching.log = (switching.log + d.toString()).slice(-4000); };
  p.stdout.on("data", add);
  p.stderr.on("data", add);
  p.on("close", code => {
    switching = { ...switching, finishedAt: new Date().toISOString(), exitCode: code, ms: Date.now() - t0 };
    residentSince = Date.now();
    setTimeout(() => { if (switching?.finishedAt) switching = null; }, 60_000);
  });
}

// The config page and its /admin/* API can switch models and engines, so only
// this box and the hosts in ADMIN_ALLOW_IPS (home: Caddy's gated llm.<domain>
// and the bench) may use them. The inference API stays open to the tailnet.
// Set in the gitignored shim.env next to llm-shim.service, e.g.
//   ADMIN_ALLOW_IPS=<home's tailnet IPv4>,<home's tailnet IPv6>
const ADMIN_ALLOW = new Set(["127.0.0.1", "::1",
  ...(process.env.ADMIN_ALLOW_IPS || "").split(",").map(s => s.trim()).filter(Boolean)]);
export function adminAllowed(remote) {
  const ip = (remote || "").replace(/^::ffff:/, "");
  return ADMIN_ALLOW.has(ip);
}

export const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if ((url.pathname === "/admin" || url.pathname.startsWith("/admin/")) && !adminAllowed(req.socket.remoteAddress)) {
    res.writeHead(403, { "content-type": "text/plain" });
    res.end("The inference admin page is at https://llm.<your domain>/admin/ (sign-in required).\n");
    return;
  }
  try {
    if (url.pathname === "/admin/status") {
      const states = {};
      for (const [id, a] of Object.entries(ADAPTERS)) states[id] = { name: a.name, url: a.baseUrl, health: await a.health() };
      const cur = await currentBackend();
      const have = await residentModel(cur, { maxAgeMs: 0 });
      const heldFor = residentSince ? Date.now() - residentSince : null;
      return json(res, 200, {
        backend: cur?.id ?? null,
        engines: states,
        // The model the ENGINE says it is serving, and everything we know how
        // to load. A studio addresses models by these ids; the engine behind
        // one is ours to change and not the studio\'s to know.
        model: have?.id ?? null,
        // What callers address. Whichever model is resident answers for it.
        slot: { id: SLOT.id, name: SLOT.name },
        models: Object.entries(MODELS).map(([id, m]) => ({
          id, name: m.name, engine: m.engine, resident: have?.id === id,
        })),
        residency: { heldForMs: heldFor, minMs: MIN_RESIDENCY_MS,
                     canSwitchAt: heldFor != null && heldFor < MIN_RESIDENCY_MS
                       ? new Date(residentSince + MIN_RESIDENCY_MS).toISOString() : null },
        switching,
        inFlight,
        power: { plug: POWER.url || null, idleWatts: IDLE_WATTS, schedule: POWER.schedule?.name ?? null },
        canSwitch: Boolean(SWITCH_CMD),
        lastRequest,
        // Live telemetry for the page. Each is null when it cannot be read --
        // an absent sensor must not arrive as a zero, which reads as "idle".
        // Which configuration the engine was started with, as opposed to which
        // model it holds. Observed: see profiles.mjs on why a name file is not
        // good enough.
        profile: await currentProfile().catch(() => null),
        gpu: await readGpu().catch(() => null),
        host: await readHost(os.cpus().length).catch(() => null),
        queue: await engineQueue(cur).catch(() => null),
        wallWatts: await plugWatts().catch(() => null),
      });
    }
    if (url.pathname === "/admin/backend" && req.method === "POST") {
      const chunks = []; for await (const c of req) chunks.push(c);
      let to = "";
      try { to = JSON.parse(Buffer.concat(chunks).toString()).backend; } catch {}
      if (!adapterFor(to)) return json(res, 400, { error: `unknown backend: ${to}` });
      if (!SWITCH_CMD) return json(res, 501, { error: "no switch command configured (SWITCH_CMD)" });
      if (switching && !switching.finishedAt) return json(res, 409, { error: `already switching to ${switching.to}` });
      if (inFlight > 0) return json(res, 409, { error: `${inFlight} request(s) in flight; try again when idle` });
      runSwitch(to);
      return json(res, 202, { switching: true, to });
    }
    // Loading a model is an ADMIN action and never a side effect of a request.
    // The studio\'s model picker is configuration -- set rarely, deliberately,
    // by someone who is watching -- so that is when the cold start gets paid,
    // not four hours later when a user happens to send a message.
    if (url.pathname === "/admin/profile" && req.method === "GET") {
      const p = await currentProfile();
      return p ? json(res, 200, p) : json(res, 503, { error: "no engine is up" });
    }
    if (url.pathname === "/admin/profile" && req.method === "POST") {
      const chunks = []; for await (const c of req) chunks.push(c);
      let want = null;
      try { want = JSON.parse(Buffer.concat(chunks).toString()).profile; } catch {}
      // Shape first, and never interpolated: this body is untrusted.
      if (!isProfileName(want)) return json(res, 400, { error: "a profile is lower-case words joined by - (e.g. mtp3-cram16)" });
      if (!SCRIPT_DIR) return json(res, 501, { error: "no profile scripts configured (SWITCH_CMD/PROFILE_DIR)" });
      const cur = await currentBackend();
      if (!cur) return json(res, 503, { error: "no engine is up" });
      const sw = await switcherFor(cur.id, { dir: SCRIPT_DIR });
      if (!sw?.switchable) {
        return json(res, 409, { error: `the ${cur.id} engine that is running has no profiles (it is ${sw?.fixed ?? "a fixed configuration"})` });
      }
      if (switching && !switching.finishedAt) return json(res, 409, { error: `already switching to ${switching.to}` });
      if (inFlight > 0) return json(res, 409, { error: `${inFlight} request(s) in flight; try again when idle` });
      const now = await readProfile(sw);
      if (now?.profile === want) return json(res, 200, { profile: want, alreadyRunning: true });
      // The script is the authority on which names exist -- profiles.sh composes
      // them from modifiers, so they cannot be enumerated here -- but reject an
      // obvious miss early rather than after a reload.
      if (now?.available?.length && !now.available.includes(want) && !/-/.test(want)) {
        return json(res, 400, { error: `unknown profile: ${want}`, available: now.available });
      }
      runProfileSwitch(sw.script, want);
      return json(res, 202, { switchingTo: want, engine: cur.id, estimateS: SWAP_HINT_S });
    }
    if (url.pathname === "/admin/model" && req.method === "POST") {
      const chunks = []; for await (const c of req) chunks.push(c);
      let want = null;
      try { want = modelFor(JSON.parse(Buffer.concat(chunks).toString()).model); } catch {}
      if (!want) return json(res, 400, { error: "unknown model", models: Object.keys(MODELS) });
      if (!SWITCH_CMD) return json(res, 501, { error: "no switch command configured (SWITCH_CMD)" });
      if (switching && !switching.finishedAt) return json(res, 409, { error: `already loading ${switching.to}` });
      if (inFlight > 0) return json(res, 409, { error: `${inFlight} request(s) in flight; try again when idle` });
      const have = await residentModel(await currentBackend(), { maxAgeMs: 0 });
      if (have?.id === want.id) return json(res, 200, { model: want.id, alreadyResident: true });
      // The thrash guard. Forcing past it is allowed, but has to be asked for.
      const held = residentSince ? Date.now() - residentSince : Infinity;
      const force = new URL(req.url, "http://x").searchParams.get("force") === "1";
      if (held < MIN_RESIDENCY_MS && !force) {
        const waitS = Math.ceil((MIN_RESIDENCY_MS - held) / 1000);
        res.writeHead(409, { "content-type": "application/json", "retry-after": String(waitS) });
        return res.end(JSON.stringify({
          error: `${have?.name ?? "the current model"} has only been loaded ${Math.round(held / 1000)}s; `
               + `minimum residency is ${Math.round(MIN_RESIDENCY_MS / 1000)}s. Add ?force=1 to override.`,
          retryAfterS: waitS,
        }));
      }
      runSwitch(want);
      return json(res, 202, { loading: want.id, engine: want.engine, estimateS: SWAP_HINT_S });
    }
    if (url.pathname === "/admin" || url.pathname === "/admin/") {
      const { adminPage } = await import("./admin-page.mjs");
      const html = adminPage();
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(html);
    }
    // Both engines must answer this the same way. vLLM reports max_model_len
    // here already; llama.cpp reports nothing and keeps n_ctx on /props, so the
    // shim fills it in. Without this a caller has to know which engine it is
    // talking to, which is the one thing this service exists to hide -- and a
    // caller that instead keeps its own hardcoded number gets it wrong the
    // first time the engine behind a model id changes, silently.
    if (url.pathname === "/v1/models" && req.method === "GET") {
      const cur = await currentBackend();
      if (!cur) return json(res, 503, { error: { message: "no engine is up", type: "no_backend" } });
      const r = await fetch(`${cur.baseUrl}/v1/models`, { signal: AbortSignal.timeout(4000) });
      const body = await r.json().catch(() => null);
      if (!r.ok || !Array.isArray(body?.data)) return json(res, r.status || 502, body ?? { error: { message: "engine did not answer /v1/models" } });
      let ctx = null;
      if (body.data.some(m => !Number.isFinite(m?.max_model_len))) {
        ctx = typeof cur.contextWindow === "function" ? await cur.contextWindow().catch(() => null) : null;
      }
      // How many images one PROMPT may carry -- and a prompt is the whole
      // conversation, not the latest message, so a caller that sends history
      // has to count images across all of it. The engine publishes this
      // nowhere, so it is observed from how the engine was started. Omitted
      // when unknown: absent means "decide for yourself", 0 means "refused".
      const imgs = typeof cur.imageLimit === "function" ? await cur.imageLimit().catch(() => null) : null;
      // One answer for OpenAI and Anthropic callers alike: the Anthropic fields
      // are additive, so an OpenAI client reads the same rows it always has.
      return json(res, 200, withAnthropicFields({
        ...body,
        data: body.data.map(m => ({
          ...m,
          ...(Number.isFinite(m?.max_model_len) || ctx == null ? {} : { max_model_len: ctx }),
          ...(imgs == null ? {} : { max_images_per_prompt: imgs }),
        })),
      }));
    }

    if (url.pathname === "/health") return json(res, 200, { ok: true, backend: (await currentBackend())?.id ?? null });

    const adapter = await currentBackend();
    if (!adapter) {
      // Nothing is serving. After a restart that is the normal state, and the
      // request that finds it starts loading what the card held last.
      const loading = (await loadLastModelIfEmpty()) ?? (switching && !switching.finishedAt ? switching.to : null);
      res.writeHead(503, { "content-type": "application/json", "retry-after": String(SWAP_HINT_S) });
      return res.end(JSON.stringify({
        error: {
          message: loading
            ? `no engine was running; loading ${modelFor(loading)?.name ?? loading}. Retry shortly.`
            : "no local inference engine is running",
          type: loading ? "model_loading" : "no_backend",
        },
        loading,
      }));
    }
    return await proxy(req, res, adapter);
  } catch (e) {
    return json(res, 500, { error: { message: e.message } });
  }
});

if (process.argv[1]?.endsWith("server.mjs")) {
  server.listen(PORT, HOST, () => console.log(`llm-shim on ${HOST}:${PORT}`));
  // After a restart, load the model the card last held -- once the grace period
  // says nothing is coming up on its own.
  setTimeout(() => loadLastModelIfEmpty().catch(e => console.log(`autoload: ${e.message}`)), AUTOLOAD_GRACE_MS).unref();
  // Keep the remembered model current without waiting for a request to ask, so
  // a switch made by hand is still the one that comes back after a reboot.
  setInterval(async () => {
    try { const a = await currentBackend(); if (a) await residentModel(a, { maxAgeMs: 0 }); } catch { /* next tick */ }
  }, 60_000).unref();
}
