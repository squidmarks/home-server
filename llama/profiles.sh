#!/usr/bin/env bash
# The llama.cpp server for Qwen4-35B-A3B as a set of named profiles, so a
# benchmark run can say which one produced it and switching between them is one
# command.
#
#   ./profiles.sh list             the modifiers, and what is running now
#   ./profiles.sh set qwen4-vk-vision   write the unit, restart, wait for the model to load
#   ./profiles.sh flags qwen4-vk   print the flags a name would produce (changes nothing)
#   ./profiles.sh label            print the running profile's name
#   ./profiles.sh describe         JSON: what is running now, for a result to record
#
# A profile name is its modifiers joined by "-", so they compose and an A/B can
# change one thing at a time. The model is always Qwen4; "qwen4" and "base" are
# accepted and mean no more than that.
#
#   backend     vk           the Vulkan (RADV) build instead of HIP/ROCm. Measured on
#                            the R9700 (2026-12-05): ~87 tok/s decode and ~3,500
#                            prefill against HIP's ~63 and ~2,500.
#   thinking    nopreserve   --no-reasoning-preserve (don't resend earlier thinking)
#   prefill     cachereuse   --cache-reuse 256: reuse a common prefix by KV shifting
#               ctx32k|64k|128k  a smaller KV allocation than the 128K default
#               ub1024|2048  a larger physical batch for prompt processing
#               cram16|cram0 prompt-cache size: 16 GiB, or 0 to turn it off
#   vision      vision       --mmproj: load the vision projector so images work, with
#                            the encoder on the GPU (the CPU encoder took ~10 s for a
#                            small image; the card has room because Qwen4 has few
#                            attention layers)
#   sampling    temp0        --temp 0: greedy. CONTRAINDICATED -- Qwen's model cards
#                            say greedy decoding degrades output and causes endless
#                            repetition. Kept only to reproduce an old run.
#
# The prefill modifiers exist because prompt processing is where the time goes,
# not decode. cram exists because the prompt cache (8 GiB by default) is smaller
# than a long agent case's growing prefix; the host has 30 GiB of RAM, so 16 GiB
# is the sensible ceiling.
#
# The shared flags carry Qwen4's published thinking-mode sampling: temp 1.0,
# top-p 0.95, top-k 20, min-p 0. Later flags win, so temp0 still overrides.
#
# Qwen4 has a llama.cpp of its own (its architecture landed on master in PR
# 33626): ~/llama.cpp-qwen4, with HIP (gfx1201) and Vulkan builds side by side.
# Its 11.5 GB per-layer-embedding table is read from disk on demand by llama.cpp's
# --lazy-mode (default auto: any tensor over 4 GiB), so the card holds the ~25 GB
# of experts and attention, not the 36 GB file. Its MTP head is inside the GGUF
# but is not used: ~3% decode for ~9% prefill.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
MODELS="${MODELS:-$HOME/models}"
UNIT=/etc/systemd/system/llama-server.service
STATE="${LLAMA_PROFILE_FILE:-$HOME/.llama-profile}"
HOST="${LLAMA_HOST:-172.18.0.1}"
PORT="${LLAMA_PORT:-8090}"

QWEN4_MODEL="${QWEN4_MODEL:-$MODELS/qwen4/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf}"
QWEN4_MMPROJ="${QWEN4_MMPROJ:-$MODELS/qwen4/mmproj-F16.gguf}"
QWEN4_BIN_HIP="${QWEN4_BIN_HIP:-$HOME/llama.cpp-qwen4/build-hip/bin/llama-server}"
QWEN4_BIN_VK="${QWEN4_BIN_VK:-$HOME/llama.cpp-qwen4/build-vk/bin/llama-server}"
# 128K: far fewer attention layers than a dense model, but the card is shared
# with 25 GB of weights.
QWEN4_CTX="${QWEN4_CTX:-131072}"
ALIAS=local-qwen4-35b-a3b

MODIFIERS="qwen4 vk nopreserve cachereuse ctx32k ctx64k ctx128k ub1024 ub2048 cram16 cram0 vision temp0"
EXAMPLES="qwen4 qwen4-vk qwen4-vk-vision qwen4-vk-vision-cachereuse qwen4-vk-vision-cram16"
CACHE_REUSE_CHUNK="${CACHE_REUSE_CHUNK:-256}"

# Flags shared by every profile: all layers on the GPU, one slot (runs are serial),
# an 8-bit KV cache, and Qwen's thinking-mode sampling. The context size is passed
# in because a modifier can change it.
common() {
  echo "-ngl 99 -c ${1:-$QWEN4_CTX} -np 1 --cache-type-k q8_0 --cache-type-v q8_0 --temp 1.0 --top-p 0.95 --top-k 20 --min-p 0 --jinja --metrics"
}

# Read a profile name into P_MODEL, P_BIN, P_FLAGS, P_CTX and the canonical P_NAME.
# Fails on an unknown modifier.
parse_profile() {
  local name="$1" part vk="" nopreserve="" cachereuse="" ctx="" ub="" cram="" vision="" temp0=""
  for part in ${name//-/ }; do
    case "$part" in
      base | qwen4) ;;
      vk) vk=1 ;;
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
      *) echo "unknown modifier '$part' in '$name' (have: $MODIFIERS)" >&2; return 1 ;;
    esac
  done

  P_MODEL="$QWEN4_MODEL"
  if [ -n "$vk" ]; then P_BIN="$QWEN4_BIN_VK"; else P_BIN="$QWEN4_BIN_HIP"; fi

  local flags=()
  [ -n "$nopreserve" ] && flags+=(--no-reasoning-preserve)
  [ -n "$cachereuse" ] && flags+=(--cache-reuse "$CACHE_REUSE_CHUNK")
  [ -n "$ub" ] && flags+=(-ub "$ub")
  # An empty string means "leave the default"; 0 is a real value, so test for set.
  [ -n "${cram+set}" ] && [ -n "$cram" ] && flags+=(--cache-ram "$cram")
  if [ -n "$vision" ]; then
    [ -f "$QWEN4_MMPROJ" ] || { echo "vision needs $QWEN4_MMPROJ (not found)" >&2; return 1; }
    flags+=(--mmproj "$QWEN4_MMPROJ")
  fi
  # Greedy: top-p and top-k in the shared flags stop mattering once this is set.
  [ -n "$temp0" ] && flags+=(--temp 0)
  P_FLAGS="${flags[*]:-}"
  P_CTX="${ctx:-$QWEN4_CTX}"

  local parts=(qwen4)
  [ -n "$vk" ] && parts+=(vk)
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
  P_NAME="$(IFS=-; echo "${parts[*]}")"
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
ExecStart=$P_BIN -m $P_MODEL $(common "$P_CTX") $P_FLAGS --host $HOST --port $PORT -a $ALIAS
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
}

case "${1:-list}" in
  list)
    echo "modifiers: $MODIFIERS"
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
    echo "$P_NAME: $P_BIN -m $P_MODEL $(common "$P_CTX") $P_FLAGS -a $ALIAS"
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
