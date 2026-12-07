#!/usr/bin/env python3
"""A quick, engine-neutral benchmark of whatever the shim currently serves.

Run it on the inference box against the shim (default http://localhost:8091), once
per engine or per engine version, with a label, and compare the JSON files:

    python3 quickbench.py --label qwen4-llama-vk
    python3 quickbench.py --label radiance-0.4.0
    python3 quickbench.py --compare ~/bench-results/quick-*.json

It measures what a studio feels, not what an engine can do on its best day:

  prefill      time to first token for cold prompts of 2k / 8k / 32k / 64k tokens
  decode       tokens per second after the first token, short and at 32k depth
  concurrency  1 / 2 / 4 / 8 simultaneous streams: aggregate tok/s and TTFT
  prefix       a follow-up on a 16k prompt that was just answered (cache hit?)
  image        an invoice picture, if /tmp/doc.png exists
  quality      needle-in-a-haystack at three depths, 20 word problems, tool calls

Speed tests ask for reasoning_effort=low so output length is bounded and equal on
both engines; the quality tests use each engine's own default, as a studio would.
Every prompt starts with a random nonce so no run is served from a prefix cache
unless a test is about exactly that. Stdlib only.
"""
import argparse, base64, glob, http.client, json, os, random, re, statistics, string, sys, threading, time
from urllib.parse import urlparse

FILLER = (
    "The committee reviewed the quarterly logistics report and noted that shipments "
    "from the northern depot arrived on schedule while the southern route saw minor "
    "delays caused by weather. Inventory counts were reconciled against the ledger, "
    "and the auditors flagged two discrepancies that were resolved the same day. "
)


def nonce():
    return "".join(random.choices(string.ascii_lowercase + string.digits, k=10))


def filler(tokens, rng=random):
    """About `tokens` tokens of varied filler (≈4.2 chars/token for this text)."""
    sentences = FILLER.split(". ")
    out, chars, target = [], 0, int(tokens * 4.2)
    while chars < target:
        s = rng.choice(sentences) + f" (ref {rng.randint(1000, 9999)}). "
        out.append(s)
        chars += len(s)
    return "".join(out)


class Client:
    def __init__(self, base, model, timeout=900):
        u = urlparse(base)
        self.host, self.port, self.model, self.timeout = u.hostname, u.port or 80, model, timeout

    def chat(self, messages, max_tokens=256, effort=None, tools=None, stream=True, extra=None):
        body = {"model": self.model, "messages": messages, "max_tokens": max_tokens, "stream": stream}
        if stream:
            body["stream_options"] = {"include_usage": True}
        if effort:
            body["chat_template_kwargs"] = {"reasoning_effort": effort}
        if tools:
            body["tools"] = tools
        if extra:
            body.update(extra)
        conn = http.client.HTTPConnection(self.host, self.port, timeout=self.timeout)
        t0 = time.time()
        conn.request("POST", "/v1/chat/completions", json.dumps(body), {"Content-Type": "application/json"})
        resp = conn.getresponse()
        if resp.status != 200:
            err = resp.read().decode()[:300]
            conn.close()
            return {"error": f"{resp.status} {err}", "total_s": time.time() - t0}
        r = {"ttft_s": None, "text": "", "tool_calls": {}, "usage": None, "total_s": None}
        if not stream:
            d = json.loads(resp.read())
            conn.close()
            r["total_s"] = time.time() - t0
            m = d["choices"][0]["message"]
            r["text"] = m.get("content") or ""
            r["reasoning"] = m.get("reasoning_content") or m.get("reasoning") or ""
            r["tool_calls"] = m.get("tool_calls") or []
            r["usage"] = d.get("usage")
            return r
        buf = b""
        while True:
            chunk = resp.read1(65536) if hasattr(resp, "read1") else resp.read(4096)
            if not chunk:
                break
            buf += chunk
            while b"\n" in buf:
                line, buf = buf.split(b"\n", 1)
                line = line.strip()
                if not line.startswith(b"data:"):
                    continue
                payload = line[5:].strip()
                if payload == b"[DONE]":
                    continue
                try:
                    d = json.loads(payload)
                except ValueError:
                    continue
                if d.get("usage"):
                    r["usage"] = d["usage"]
                for ch in d.get("choices") or []:
                    delta = ch.get("delta") or {}
                    piece = delta.get("content") or ""
                    thought = delta.get("reasoning_content") or delta.get("reasoning") or ""
                    if (piece or thought or delta.get("tool_calls")) and r["ttft_s"] is None:
                        r["ttft_s"] = time.time() - t0
                    r["text"] += piece
                    for tc in delta.get("tool_calls") or []:
                        slot = r["tool_calls"].setdefault(tc.get("index", 0), {"name": "", "arguments": ""})
                        fn = tc.get("function") or {}
                        slot["name"] += fn.get("name") or ""
                        slot["arguments"] += fn.get("arguments") or ""
        conn.close()
        r["total_s"] = time.time() - t0
        r["tool_calls"] = list(r["tool_calls"].values())
        return r


def rate(r):
    """Decode tokens/s after the first token, or None."""
    u = r.get("usage") or {}
    n = u.get("completion_tokens")
    if not n or r.get("ttft_s") is None or n < 8:
        return None
    dt = r["total_s"] - r["ttft_s"]
    return (n - 1) / dt if dt > 0 else None


def med(xs):
    xs = [x for x in xs if x is not None]
    return round(statistics.median(xs), 2) if xs else None


def say(*a):
    print(*a, flush=True)


# ----------------------------------------------------------------------- tests

def t_prefill(c, sizes, reps):
    out = {}
    for n in sizes:
        runs = []
        for _ in range(reps):
            r = c.chat([{"role": "user", "content": f"[{nonce()}]\n{filler(n)}\n\nReply with the single word OK."}],
                       max_tokens=8, effort="low")
            if "error" in r:
                runs.append({"error": r["error"]})
                say(f"  prefill {n}: {r['error'][:100]}")
                continue
            pt = (r["usage"] or {}).get("prompt_tokens")
            runs.append({"prompt_tokens": pt, "ttft_s": round(r["ttft_s"], 2),
                         "prefill_tok_s": round(pt / r["ttft_s"]) if pt and r["ttft_s"] else None})
            say(f"  prefill ~{n}: {pt} tok, ttft {r['ttft_s']:.2f}s, {runs[-1]['prefill_tok_s']} tok/s")
        out[str(n)] = runs
    return out


def t_decode(c, reps, depth):
    prompt = "Explain, in a few paragraphs, how a transformer neural network works."
    out = {}
    for label, d in (("short", 0), (f"{depth}k_deep", depth)):
        runs = []
        for _ in range(reps):
            ctx = f"[{nonce()}]\n{filler(d * 1000)}\n\n" if d else f"[{nonce()}] "
            r = c.chat([{"role": "user", "content": ctx + prompt}], max_tokens=300 if d == 0 else 200, effort="low")
            if "error" in r:
                runs.append({"error": r["error"]})
                continue
            runs.append({"decode_tok_s": rate(r) and round(rate(r), 1), "ttft_s": round(r["ttft_s"], 2),
                         "completion_tokens": (r["usage"] or {}).get("completion_tokens")})
            say(f"  decode {label}: {runs[-1]['decode_tok_s']} tok/s (ttft {runs[-1]['ttft_s']}s)")
        out[label] = runs
    return out


def t_concurrency(c, levels):
    out = {}
    for n in levels:
        results, lock = [], threading.Lock()

        def one(i):
            r = c.chat([{"role": "user", "content": f"[{nonce()}] Write a detailed explanation of how a refrigerator works."}],
                       max_tokens=300, effort="low")
            with lock:
                results.append(r)

        t0 = time.time()
        ts = [threading.Thread(target=one, args=(i,)) for i in range(n)]
        [t.start() for t in ts]
        [t.join() for t in ts]
        wall = time.time() - t0
        ok = [r for r in results if "error" not in r]
        toks = sum((r["usage"] or {}).get("completion_tokens", 0) for r in ok)
        ttfts = sorted(r["ttft_s"] for r in ok if r.get("ttft_s") is not None)
        out[str(n)] = {"streams": n, "ok": len(ok), "wall_s": round(wall, 1),
                       "aggregate_tok_s": round(toks / wall, 1) if wall else None,
                       "ttft_p50_s": round(statistics.median(ttfts), 2) if ttfts else None,
                       "ttft_max_s": round(ttfts[-1], 2) if ttfts else None,
                       "per_stream_tok_s": med([rate(r) for r in ok])}
        say(f"  concurrency {n}: {out[str(n)]['aggregate_tok_s']} tok/s aggregate, "
            f"ttft p50 {out[str(n)]['ttft_p50_s']}s max {out[str(n)]['ttft_max_s']}s, "
            f"{out[str(n)]['per_stream_tok_s']} tok/s per stream")
    return out


def t_prefix(c, tokens):
    base = f"[{nonce()}]\n{filler(tokens)}\n\n"
    a = c.chat([{"role": "user", "content": base + "Reply with the single word OK."}], max_tokens=8, effort="low")
    b = c.chat([{"role": "user", "content": base + "Now reply with the single word DONE."}], max_tokens=8, effort="low")
    if "error" in a or "error" in b:
        return {"error": (a.get("error") or b.get("error"))}
    out = {"prompt_tokens": (a["usage"] or {}).get("prompt_tokens"),
           "first_ttft_s": round(a["ttft_s"], 2), "repeat_ttft_s": round(b["ttft_s"], 2),
           "speedup": round(a["ttft_s"] / b["ttft_s"], 1) if b["ttft_s"] else None}
    say(f"  prefix: first {out['first_ttft_s']}s, repeat {out['repeat_ttft_s']}s ({out['speedup']}x)")
    return out


def t_image(c, path):
    if not os.path.exists(path):
        return {"skipped": f"{path} not found"}
    b64 = base64.b64encode(open(path, "rb").read()).decode()
    runs = []
    for _ in range(3):
        r = c.chat([{"role": "user", "content": [
            {"type": "image_url", "image_url": {"url": "data:image/png;base64," + b64}},
            {"type": "text", "text": "What is the invoice number and the total due? One line."}]}],
            max_tokens=400, effort="low")
        if "error" in r:
            runs.append({"error": r["error"]})
            say(f"  image: {r['error'][:100]}")
            continue
        ok = "4821" in r["text"] and "384.8" in r["text"]
        runs.append({"total_s": round(r["total_s"], 1), "ttft_s": round(r["ttft_s"], 2), "correct": ok,
                     "prompt_tokens": (r["usage"] or {}).get("prompt_tokens")})
        say(f"  image: {runs[-1]['total_s']}s total, correct={ok}")
    return {"runs": runs}


def t_needle(c, depths, ctx_tokens):
    hits = []
    for depth in depths:
        key = str(random.randint(10000, 99999))
        body = filler(ctx_tokens)
        at = int(len(body) * depth)
        body = body[:at] + f" IMPORTANT: the secret pass key is {key}. Remember it. " + body[at:]
        r = c.chat([{"role": "user", "content": f"[{nonce()}]\n{body}\n\nWhat is the secret pass key? Answer with the number only."}],
                   max_tokens=4096)
        ok = "error" not in r and key in r["text"]
        hits.append({"depth": depth, "ok": ok, "ttft_s": r.get("ttft_s") and round(r["ttft_s"], 1),
                     "total_s": round(r["total_s"], 1), **({"error": r["error"]} if "error" in r else {})})
        say(f"  needle {ctx_tokens // 1000}k @ {depth:.0%}: {'found' if ok else 'MISSED'} ({hits[-1]['total_s']}s)")
    return hits


def problems(n, seed=1234):
    rng = random.Random(seed)
    qs = []
    for _ in range(n):
        a, b, x, y = rng.randint(2, 9), rng.randint(3, 12), rng.randint(2, 9), rng.randint(2, 9)
        cost = a * x + b * y
        z = (cost // 10 + 1) * 10
        qs.append((f"Maria buys {x} pens at ${a} each and {y} notebooks at ${b} each. She pays with ${z}. "
                   f"How much change does she get, in dollars? Answer with the number only.", z - cost))
    return qs


def t_math(c, n):
    right, wall = 0, 0.0
    for q, ans in problems(n):
        r = c.chat([{"role": "user", "content": q}], max_tokens=4096)
        wall += r["total_s"]
        nums = re.findall(r"-?\d+(?:\.\d+)?", r.get("text") or "")
        ok = bool(nums) and float(nums[-1]) == float(ans)
        right += ok
    say(f"  math: {right}/{n} correct, {wall / n:.1f}s per problem")
    return {"correct": right, "of": n, "mean_s": round(wall / n, 1)}


def t_tools(c):
    tools = [{"type": "function", "function": {
        "name": "get_weather", "description": "Get the current weather for a city.",
        "parameters": {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]}}}]
    ok = 0
    cities = ["Paris", "Tokyo", "Calgary"]
    for city in cities:
        r = c.chat([{"role": "user", "content": f"What's the weather like in {city} right now?"}],
                   max_tokens=2048, tools=tools, stream=False)
        good = False
        for tc in r.get("tool_calls") or []:
            fn = tc.get("function", tc)
            try:
                args = json.loads(fn.get("arguments") or "{}")
            except ValueError:
                args = {}
            good = good or (fn.get("name") == "get_weather" and city.lower() in str(args.get("city", "")).lower())
        ok += good
    say(f"  tools: {ok}/{len(cities)} valid tool calls")
    return {"valid": ok, "of": len(cities)}


# ------------------------------------------------------------------------ main

def compare(paths):
    runs = [json.load(open(p)) for p in paths]
    names = [r["label"] for r in runs]

    def pick(r, *keys):
        for k in keys:
            r = r.get(k) if isinstance(r, dict) else None
            if r is None:
                return None
        return r

    rows = []
    for n in ("2000", "8000", "32000", "64000"):
        rows.append((f"prefill {int(n) // 1000}k tok/s", [med([x.get("prefill_tok_s") for x in pick(r, "prefill", n) or []]) for r in runs]))
    for k in ("short", "32k_deep"):
        rows.append((f"decode {k} tok/s", [med([x.get("decode_tok_s") for x in pick(r, "decode", k) or []]) for r in runs]))
    for n in ("1", "2", "4", "8"):
        rows.append((f"{n} streams: aggregate tok/s", [pick(r, "concurrency", n, "aggregate_tok_s") for r in runs]))
        rows.append((f"{n} streams: ttft max s", [pick(r, "concurrency", n, "ttft_max_s") for r in runs]))
    rows.append(("prefix repeat ttft s", [pick(r, "prefix", "repeat_ttft_s") for r in runs]))
    rows.append(("prefix speedup x", [pick(r, "prefix", "speedup") for r in runs]))
    rows.append(("image total s (median)", [med([x.get("total_s") for x in pick(r, "image", "runs") or []]) for r in runs]))
    rows.append(("image correct", [f"{sum(1 for x in pick(r, 'image', 'runs') or [] if x.get('correct'))}/3" for r in runs]))
    rows.append(("needle found", [f"{sum(1 for x in r.get('needle') or [] if x.get('ok'))}/{len(r.get('needle') or [])}" for r in runs]))
    rows.append(("math correct", [f"{pick(r, 'math', 'correct')}/{pick(r, 'math', 'of')}" for r in runs]))
    rows.append(("math s/problem", [pick(r, "math", "mean_s") for r in runs]))
    rows.append(("tool calls valid", [f"{pick(r, 'tools', 'valid')}/{pick(r, 'tools', 'of')}" for r in runs]))
    w = max(len(r[0]) for r in rows) + 2
    print(" " * w + "".join(f"{n:>24}" for n in names))
    for name, vals in rows:
        print(f"{name:<{w}}" + "".join(f"{str(v):>24}" for v in vals))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--label")
    ap.add_argument("--base", default="http://localhost:8091")
    ap.add_argument("--model", default="local-qwen")
    ap.add_argument("--out", default=os.path.expanduser("~/bench-results"))
    ap.add_argument("--image", default="/tmp/doc.png")
    ap.add_argument("--max-prefill", type=int, default=64000, help="skip prefill/needle sizes above this (context limit)")
    ap.add_argument("--only", help="comma list: prefill,decode,concurrency,prefix,image,needle,math,tools")
    ap.add_argument("--compare", nargs="+")
    a = ap.parse_args()
    if a.compare:
        return compare(sorted(a.compare) if len(a.compare) == 1 and "*" in a.compare[0] else a.compare)
    if not a.label:
        ap.error("--label is required")
    only = set(a.only.split(",")) if a.only else None
    want = lambda k: only is None or k in only
    c = Client(a.base, a.model)
    random.seed(7)
    # What is behind the slot, from the shim's own account.
    try:
        conn = http.client.HTTPConnection(c.host, c.port, timeout=10)
        conn.request("GET", "/v1/models")
        rows = json.loads(conn.getresponse().read())["data"]
        served = next((m.get("served_model") for m in rows if m.get("served_model")), None)
    except Exception:
        served = None
    say(f"== {a.label}: {served or a.model} via {a.base}")
    res = {"label": a.label, "served_model": served, "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "base": a.base}
    c.chat([{"role": "user", "content": "warm up"}], max_tokens=16, effort="low")
    sizes = [s for s in (2000, 8000, 32000, 64000) if s <= a.max_prefill]
    if want("prefill"):
        say("prefill"); res["prefill"] = t_prefill(c, sizes, 3)
    if want("decode"):
        say("decode"); res["decode"] = t_decode(c, 3, min(32, a.max_prefill // 1000))
    if want("concurrency"):
        say("concurrency"); res["concurrency"] = t_concurrency(c, (1, 2, 4, 8))
    if want("prefix"):
        say("prefix cache"); res["prefix"] = t_prefix(c, 16000)
    if want("image"):
        say("image"); res["image"] = t_image(c, a.image)
    if want("needle"):
        say("needle in a haystack")
        res["needle"] = t_needle(c, (0.1, 0.5, 0.9), min(32000, a.max_prefill))
    if want("math"):
        say("word problems"); res["math"] = t_math(c, 20)
    if want("tools"):
        say("tool calls"); res["tools"] = t_tools(c)
    os.makedirs(a.out, exist_ok=True)
    path = os.path.join(a.out, f"quick-{a.label}-{time.strftime('%Y%m%d-%H%M%S')}.json")
    json.dump(res, open(path, "w"), indent=1)
    say(f"wrote {path}")


if __name__ == "__main__":
    main()
