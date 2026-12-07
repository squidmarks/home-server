#!/usr/bin/env bash
# The local model server (llama.cpp) as a set of named profiles, so a benchmark run
# can say which one produced it and switching between them is one command.
#
#   ./profiles.sh list             the modifiers, and what is running now
#   ./profiles.sh set mtp3         write the unit, restart, wait for the model to load
#   ./profiles.sh flags mtp3       print the flags a name would produce (changes nothing)
#   ./profiles.sh label            print the running profile's name
#   ./profiles.sh describe         JSON: what is running now, for a result to record
#
# A profile name is its modifiers joined by "-", so they compose and an A/B can
# change one thing at a time:
#
#   model       q6           Qwen3.8-27B at Q6_K instead of Q4_K_M
#               moe          Qwen3.6-35B-A3B, a different model (and a different alias)
#               qwen4        Qwen4-35B-A3B UD-Q4_K_XL, on its own llama.cpp build
#   backend     vk           (qwen4 only) the Vulkan build instead of HIP/ROCm
#   speculate   mtp2|3|5     the MTP draft head, --spec-draft-n-max 2/3/5
#                            (qwen4 carries its MTP head in the same GGUF)
#               ngram        ngram-mod
#   thinking    nopreserve   --no-reasoning-preserve (don't resend earlier thinking)
#   prefill     cachereuse   --cache-reuse 256: reuse a common prefix by KV shifting
#               ctx32k|64k|128k  a smaller KV allocation than the 256K default
#               ub1024|2048  a larger physical batch for prompt processing
#               cram16|cram0 prompt-cache size: 16 GiB, or 0 to turn it off
#   vision      vision       --mmproj: load the vision projector so images work
#   sampling    temp0        --temp 0: greedy. CONTRAINDICATED -- see the note below;
#                            kept only to reproduce the runs that used it
#
# The prefill modifiers exist because prompt processing is where the time actually
# goes: 45% and then 63% of the time inside the model on two measured benchmark
# cases, producing no tokens at all. Every earlier experiment here tuned decode,
# which is the smaller half.
#
# cram exists because the prompt cache is not big enough to hold a case. It
# defaults to 8 GiB and the server log shows it evicting ~1.1 GiB entries mid-run,
# so roughly seven fit while a case makes eleven or more calls with a growing
# prefix -- which is the likeliest reason four calls in one case re-processed
# 7k-23k tokens and accounted for 108 s of its 133 s of prefill. cram0 turns the
# cache off as a control: if that is much worse, the cache is load-bearing and more
# of it should help. The host has 30 GiB of RAM, so 16 GiB is the sensible ceiling.
#
# The context default is the model's own trained maximum: the GGUF declares
# qwen35.context_length = 262144 and rope.freq_base = 1e7 (natively long-context,
# not YaRN-extended), and we had been running half of it for no reason. It is
# affordable because qwen35.full_attention_interval = 4 -- only ~16 of 65 blocks
# hold a growing cache -- so at 4 KV heads x (256+256) the KV is ~34 KB/token:
# ~4.3 GiB at 128K, ~8.6 GiB at 256K, against 31.85 GiB of VRAM with the weights
# taking 15.3. Measured free VRAM at the old 131072 was 9.88 GiB, so the second
# 128K was already paid for. ctx128k steps back down to reproduce earlier runs.
#
# The shared flags carry Qwen's published thinking-mode sampling in full --
# temp 0.6, top-p 0.95, top-k 20, min-p 0. Only top-p and top-k were set before,
# so llama.cpp's own 0.80 default temperature applied and the comment here
# claiming "Qwen's own sampling defaults" was two thirds true.
#
# temp0 exists because nothing was setting a temperature: the router sends none
# and every run sampled creatively and wandered down a different path. In each
# set of repeats measured on 2026-09-22 the slowest run was the one that made the
# MOST tool calls (482 s / 16 calls against 317 s / 10 on the same cell), so the
# spread we were averaging out with three repeats was mostly of our own making.
#
# That diagnosis was right and the fix was wrong. Every Qwen3 model card says
# "DO NOT use greedy decoding, as it can lead to performance degradation and
# endless repetitions", and on 2026-09-29 a probe caught exactly that: an
# event-watcher prompt ran to the 8192-token cap emitting 37k characters of
# reasoning and NO answer, while the same prompt on vLLM finished in 2392
# tokens. inv-event-watcher is also the bench case that took 1853 s and 2828 s
# and scored lowest, so the runs that used temp0 were partly measuring this.
#
# The determinism it bought was illusory anyway: the bench drives a live
# simulator model, and identical cases still varied 2.8x in wall clock. Use the
# shared temp 0.6 default. Reach for temp0 only to reproduce an old run.
#
# "base" means no modifiers. "mtp3-nopreserve" against "mtp3" isolates reasoning
# preserve; plain "nopreserve" against "mtp3" would also drop speculative decoding,
# which is why the old flat names could not be compared. Order does not matter: the
# name is canonicalised (model, speculation, thinking) so one configuration is always
# one results column (e.g. "local-qwen3.8-27b--mtp3-nopreserve").
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
MODELS="${MODELS:-$HOME/models}"
UNIT=/etc/systemd/system/llama-server.service
STATE="${LLAMA_PROFILE_FILE:-$HOME/.llama-profile}"
HOST="${LLAMA_HOST:-172.18.0.1}"
PORT="${LLAMA_PORT:-8090}"

MODEL_DEFAULT="$MODELS/Qwen3.8-27B-UD-Q4_K_M.gguf"
MTP_DRAFT="$MODELS/mtp-Qwen3.8-27B-Q4_0.gguf"
MMPROJ="${MMPROJ:-$MODELS/mmproj-F16.gguf}"
QWEN4_MMPROJ="${QWEN4_MMPROJ:-$MODELS/qwen4/mmproj-F16.gguf}"

# Qwen4 needs a llama.cpp newer than the one the other profiles run on (its
# architecture landed on master in PR 33626), so it has its own checkout and two
# builds of it side by side: HIP for gfx1201 and Vulkan (RADV). Nothing about the
# default binary changes. The model's 11.5 GB per-layer-embedding table is read
# from disk on demand by llama.cpp's --lazy-mode (default auto: any tensor over
# 4 GiB), so the card holds the ~25 GB of experts and attention, not the 36 GB file.
LLAMA_BIN_DEFAULT="$HOME/llama.cpp/build/bin/llama-server"
QWEN4_MODEL="${QWEN4_MODEL:-$MODELS/qwen4/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf}"
QWEN4_BIN_HIP="${QWEN4_BIN_HIP:-$HOME/llama.cpp-qwen4/build-hip/bin/llama-server}"
QWEN4_BIN_VK="${QWEN4_BIN_VK:-$HOME/llama.cpp-qwen4/build-vk/bin/llama-server}"
# Qwen4's own thinking-mode context default of 128K: it has far fewer attention
# layers than a dense model, but the card is shared with 25 GB of weights.
QWEN4_CTX="${QWEN4_CTX:-131072}"

MODIFIERS="qwen4 vk q6 moe mtp2 mtp3 mtp5 ngram nopreserve cachereuse ctx32k ctx64k ctx128k ub1024 ub2048 cram16 cram0 vision temp0"
EXAMPLES="base qwen4 qwen4-mtp2 qwen4-vk qwen4-vk-mtp2 mtp3 mtp3-temp0 mtp3-vision mtp3-ngram mtp3-nopreserve mtp3-cachereuse mtp3-ctx64k mtp3-ub2048 q6-mtp3 moe"
CACHE_REUSE_CHUNK="${CACHE_REUSE_CHUNK:-256}"

# Flags shared by every profile: all layers on the GPU, one slot (runs are serial),
# an 8-bit KV cache, and Qwen's own sampling defaults. The context size is passed in
# because a modifier can change it, and it keeps its place in the line so a profile
# that does not touch it renders exactly as before.
common() {
  echo "-ngl 99 -c ${1:-262144} -np 1 --cache-type-k q8_0 --cache-type-v q8_0 --temp 0.6 --top-p 0.95 --top-k 20 --min-p 0 --jinja --metrics"
}

# Read a profile name into P_MODEL, P_FLAGS, P_ALIAS and the canonical P_NAME.
# Fails on an unknown modifier, two of a kind, or a pairing we have no files for.
parse_profile() {
  local name="$1" part model="" vk="" mtp="" ngram="" nopreserve="" cachereuse="" ctx="" ub="" cram="" vision="" temp0=""
  for part in ${name//-/ }; do
    case "$part" in
      base) ;;
      q6 | moe | qwen4)
        [ -z "$model" ] || { echo "two model modifiers in '$name'" >&2; return 1; }
        model="$part" ;;
      mtp2 | mtp3 | mtp5)
        [ -z "$mtp" ] || { echo "two MTP modifiers in '$name'" >&2; return 1; }
        mtp="${part#mtp}" ;;
      vk) vk=1 ;;
      ngram) ngram=1 ;;
      nopreserve) nopreserve=1 ;;
      cachereuse) cachereuse=1 ;;
      ctx32k) ctx=32768 ;;
      ctx64k) ctx=65536 ;;
      ctx128k) ctx=131072 ;;
      ub1024) ub=1024 ;;
      ub2048) ub=2048 ;;
      cram16) cram=16384 ;;
      cram0) cram=0 ;;
      vision) vision=1 ;;
      temp0) temp0=1 ;;
      *) echo "unknown modifier '$part' in '$name' (have: base $MODIFIERS)" >&2; return 1 ;;
    esac
  done

  case "$model" in
    q6) P_MODEL="$MODELS/Qwen3.8-27B-UD-Q6_K.gguf"; P_ALIAS=local-qwen3.8-27b ;;
    moe) P_MODEL="$MODELS/Qwen3.6-35B-A3B-UD-Q4_K_M.gguf"; P_ALIAS=local-qwen3.6-35b-a3b ;;
    qwen4) P_MODEL="$QWEN4_MODEL"; P_ALIAS=local-qwen4-35b-a3b ;;
    *) P_MODEL="$MODEL_DEFAULT"; P_ALIAS=local-qwen3.8-27b ;;
  esac

  # The binary follows the model: only the Qwen4 checkout has a Vulkan build, and
  # only it knows the Qwen4 architecture.
  P_BIN="$LLAMA_BIN_DEFAULT"
  if [ "$model" = qwen4 ]; then
    if [ -n "$vk" ]; then P_BIN="$QWEN4_BIN_VK"; else P_BIN="$QWEN4_BIN_HIP"; fi
  elif [ -n "$vk" ]; then
    echo "vk is only built for qwen4; use qwen4-vk, not '$name'" >&2
    return 1
  fi

  # The draft head is Qwen3.8-27B's own, so it follows that model through a
  # requantisation but has no counterpart for the MoE.
  if [ -n "$mtp" ] && [ "$model" = moe ]; then
    echo "no MTP draft head for the MoE; drop mtp from '$name'" >&2
    return 1
  fi

  local flags=() spec=()
  # Qwen4's published thinking-mode sampling is temp 1.0 (Qwen3's is 0.6, which
  # the shared flags carry). Later flags win, so this and temp0 both override it.
  [ "$model" = qwen4 ] && flags+=(--temp 1.0)
  if [ -n "$mtp" ]; then
    # Qwen4's MTP head is inside its own GGUF; the older models' is a second file.
    [ "$model" = qwen4 ] || flags+=(--model-draft "$MTP_DRAFT" -ngld 99)
    spec+=(draft-mtp)
  fi
  [ -n "$ngram" ] && spec+=(ngram-mod)
  if [ ${#spec[@]} -gt 0 ]; then
    flags+=(--spec-type "$(IFS=,; echo "${spec[*]}")")
  fi
  [ -n "$mtp" ] && flags+=(--spec-draft-n-max "$mtp")
  [ -n "$nopreserve" ] && flags+=(--no-reasoning-preserve)
  [ -n "$cachereuse" ] && flags+=(--cache-reuse "$CACHE_REUSE_CHUNK")
  [ -n "$ub" ] && flags+=(-ub "$ub")
  # An empty string means "leave the default"; 0 is a real value, so test for set.
  [ -n "${cram+set}" ] && [ -n "$cram" ] && flags+=(--cache-ram "$cram")
  # The vision projector, kept OFF the card. llama.cpp's automatic VRAM
  # calculation under-reserves for the encoder and the failure lands when an
  # image ARRIVES ("CUDA error: the resource allocation failed"), not at
  # startup -- the same shape as vLLM's --skip-mm-profiling, which is why that
  # is not set on the vLLM side either. At 262144 this profile already uses
  # 27.5 of 31.9 GiB, so there is no room to gamble; the host has ~24 GiB free
  # and the encoder runs there instead. Vision gets slower, text is untouched.
  #
  # Unlike vLLM there is no --limit-mm-per-prompt here: llama.cpp caps images
  # only by context, so a conversation can carry many rather than one.
  if [ -n "$vision" ]; then
    # A projector belongs to one model: Qwen4 has its own, the rest share one.
    local proj="$MMPROJ"
    [ "$model" = qwen4 ] && proj="$QWEN4_MMPROJ"
    [ -f "$proj" ] || { echo "vision needs $proj (not found)" >&2; return 1; }
    flags+=(--mmproj "$proj")
    # Qwen4's cache is small (linear attention), so the card has room for the
    # encoder; the CPU encoder took ~10 s for a 640x400 image.
    [ "$model" = qwen4 ] || flags+=(--no-mmproj-offload)
  fi
  # Greedy: top-p and top-k in the shared flags stop mattering once this is set.
  [ -n "$temp0" ] && flags+=(--temp 0)
  P_FLAGS="${flags[*]:-}"
  P_CTX="$ctx"
  [ "$model" = qwen4 ] && P_CTX="${ctx:-$QWEN4_CTX}"

  local parts=()
  [ -n "$model" ] && parts+=("$model")
  [ -n "$vk" ] && parts+=(vk)
  [ -n "$mtp" ] && parts+=("mtp$mtp")
  [ -n "$ngram" ] && parts+=(ngram)
  [ -n "$nopreserve" ] && parts+=(nopreserve)
  [ -n "$cachereuse" ] && parts+=(cachereuse)
  [ "$ctx" = 32768 ] && parts+=(ctx32k)
  [ "$ctx" = 65536 ] && parts+=(ctx64k)
  [ "$ctx" = 131072 ] && parts+=(ctx128k)
  [ -n "$ub" ] && parts+=("ub$ub")
  [ "$cram" = 16384 ] && parts+=(cram16)
  [ "$cram" = 0 ] && parts+=(cram0)
  [ -n "$vision" ] && parts+=(vision)
  [ -n "$temp0" ] && parts+=(temp0)
  if [ ${#parts[@]} -eq 0 ]; then
    P_NAME=base
  else
    P_NAME="$(IFS=-; echo "${parts[*]}")"
  fi
}

write_unit() {
  [ -f "$P_MODEL" ] || { echo "no model file: $P_MODEL" >&2; return 1; }
  [ -x "$P_BIN" ] || { echo "no llama-server binary: $P_BIN" >&2; return 1; }
  sudo tee "$UNIT" >/dev/null <<EOF
[Unit]
Description=llama.cpp server (profile: $P_NAME)
After=network-online.target docker.service
Wants=network-online.target

[Service]
User=$USER
Group=$USER
SupplementaryGroups=render video
ExecStart=$P_BIN -m $P_MODEL $(common "$P_CTX") $P_FLAGS --host $HOST --port $PORT -a $P_ALIAS
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
}

case "${1:-list}" in
  list)
    echo "modifiers: base $MODIFIERS"
    echo "examples:  $EXAMPLES"
    echo "running:   $(cat "$STATE" 2>/dev/null || echo unknown)"
    grep -o 'llama-server .*' "$UNIT" 2>/dev/null | cut -c1-200 || true
    ;;
  label) cat "$STATE" 2>/dev/null || echo unknown ;;
  describe)
    # What the server is ACTUALLY running, as JSON, for a benchmark result to record.
    # Read from the unit and the state file - never from a name passed in - so the
    # recorded value is an observation rather than a claim. A result that carries the
    # whole ExecStart line still means something after a profile is redefined.
    name=$(cat "$STATE" 2>/dev/null || echo unknown)
    exec_line=$(grep -m1 '^ExecStart=' "$UNIT" 2>/dev/null | sed 's/^ExecStart=//')
    active=$(systemctl is-active llama-server 2>/dev/null || true)
    # WHICH llama.cpp built the running server, not just how it was invoked. The
    # kernels that decide performance - the RDNA patches, the speculative-decoding
    # paths - live in the shared libraries, not in the small launcher, so a hash of
    # the binary would say nothing. The source is a git checkout, so identify it by
    # commit, branch and whether the tree was dirty: a patched build (git am onto a
    # branch) is then visibly a different thing from stock. Nothing is executed here,
    # so this is safe to call while a case is running.
    bin=${exec_line%% *}
    src=$(cd "$(dirname "$bin")/../.." 2>/dev/null && pwd || echo "")
    commit=$(git -C "$src" rev-parse --short HEAD 2>/dev/null || echo unknown)
    branch=$(git -C "$src" rev-parse --abbrev-ref HEAD 2>/dev/null || echo unknown)
    dirty=false
    [ -n "$(git -C "$src" status --porcelain --untracked-files=no 2>/dev/null)" ] && dirty=true
    # The newest artifact in the build directory. A source tree that moved on without
    # being rebuilt cannot then pass as the build that actually ran.
    newest=$(find "$(dirname "$bin")" -maxdepth 1 -type f -printf '%T@\n' 2>/dev/null | sort -rn | head -1)
    built=""
    [ -n "$newest" ] && built=$(date -u -d "@${newest%.*}" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || echo "")
    PROFILE="$name" EXEC="$exec_line" ACTIVE="$active" SRC="$src" COMMIT="$commit" \
    BRANCH="$branch" DIRTY="$dirty" BUILT="$built" python3 -c 'import json,os
e=os.environ
print(json.dumps({"profile":e["PROFILE"],"execStart":e["EXEC"],"active":e["ACTIVE"],
  "build":{"source":e["SRC"],"commit":e["COMMIT"],"branch":e["BRANCH"],
           "dirty":e["DIRTY"]=="true","builtAt":e["BUILT"] or None}}))'
    ;;
  flags)
    parse_profile "${2:?which profile}"
    echo "$P_NAME: $P_BIN -m $P_MODEL $(common "$P_CTX") $P_FLAGS -a $P_ALIAS"
    ;;
  set)
    parse_profile "${2:?which profile}"
    write_unit
    sudo systemctl daemon-reload
    sudo systemctl restart llama-server
    echo "$P_NAME" > "$STATE"
    for _ in $(seq 1 120); do
      curl -fs "http://$HOST:$PORT/health" >/dev/null 2>&1 && { echo "llama-server up on profile $P_NAME"; exit 0; }
      sleep 5
    done
    echo "llama-server did not become healthy; check: journalctl -u llama-server -n 40" >&2
    exit 1
    ;;
  *) sed -n '2,22p' "$0"; exit 1 ;;
esac
