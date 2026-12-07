#!/usr/bin/env bash
# Put the GPU under one engine or the other. One card, ~32 GiB: they cannot both
# hold a model, so switching is always stop-then-start.
#
#   ./switch-engine.sh qwen-vllm    Qwen3.8 MXFP4 on vLLM (sly-radiance), 8080
#   ./switch-engine.sh qwen4-llama  Qwen4-35B-A3B UD-Q4_K_XL on llama.cpp, 8090
#
# The argument is a KEY from a fixed set, never a path and never flags. The shim
# that calls this proxies request bodies from the studio, so the set of things
# it can ask for has to be closed here rather than assembled there.
#
# This is the ONLY privileged piece of the shim. The shim proxies request bodies
# from the studio, so it must not also hold the right to run arbitrary commands:
# it invokes this with one argument from a fixed set, and everything needing root
# lives here.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/../env.sh"

TARGET="${1:-}"

# The vLLM container. It carries --restart unless-stopped, so `docker stop` is
# what removes it from contention for the card; leaving it running would put two
# engines on one GPU and the next start would die deep in engine init with a
# traceback that names nothing.
stop_vllm() {
  docker ps -q --filter "name=vllm-sly" | grep -q . && { echo ">>> stopping vllm-sly"; docker stop vllm-sly >/dev/null; }
  # docker stop returns when the container is gone, not when the card is free.
  for _ in $(seq 1 30); do
    used=$(rocm-smi --showmemuse 2>/dev/null | grep -oE "VRAM%\): [0-9]+" | grep -oE "[0-9]+$" | head -1)
    [ -z "$used" ] && break
    [ "$used" -lt 5 ] && break
    sleep 2
  done
  return 0
}
stop_llama() {
  if systemctl is-active --quiet llama-server; then echo ">>> stopping llama-server"; sudo systemctl stop llama-server; fi
}

case "$TARGET" in
  qwen-vllm)
    # sly-radiance: 262K context, ~72 tok/s decode, image input.
    stop_llama
    stop_vllm
    exec "$HERE/serve-sly.sh"
    ;;
  qwen4-llama)
    # Measured on the R9700 (2026-12-05): Vulkan decodes ~87 tok/s and prefills
    # ~3,500 against HIP's ~63 and ~2,500, and MTP buys ~3% decode for ~9%
    # prefill, so the default is Vulkan, with the vision projector, no MTP.
    # QWEN4_PROFILE is an override for trying another, not a way in -- the shim
    # only ever passes the key.
    stop_vllm
    P4="${QWEN4_PROFILE:-qwen4-vk-vision}"
    echo ">>> starting llama.cpp on profile $P4"
    "$HERE/profiles.sh" set "$P4" || exit 3
    ;;
  *) echo "usage: $0 qwen-vllm|qwen4-llama" >&2; exit 2 ;;
esac
