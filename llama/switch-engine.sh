#!/usr/bin/env bash
# Put the GPU under one engine or the other. One card, ~32 GiB: they cannot both
# hold a model, so switching is always stop-then-start.
#
#   ./switch-engine.sh qwen-vllm    Qwen3.8 MXFP4 on vLLM (sly-radiance), 8080
#   ./switch-engine.sh qwen4        Qwen4-35B-A3B IQ4R-V4 on Radiance, 8060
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
# The Radiance container carries --restart unless-stopped as well, so it is
# stopped, not removed, for the same reason.
stop_radiance() {
  docker ps -q --filter "name=radiance-qwen4" | grep -q . && { echo ">>> stopping radiance-qwen4"; docker stop radiance-qwen4 >/dev/null; }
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
    # sly-radiance 1.15.7: 262K context, ~105 tok/s decode, image input.
    stop_llama
    stop_radiance
    stop_vllm
    exec "$HERE/serve-sly.sh"
    ;;
  qwen4)
    # Radiance: ~220 tok/s decode, ~9,000 prefill, 200K context, images and video.
    # (llama.cpp Vulkan did ~78 and ~2,700; see serve-radiance.sh.)
    stop_llama
    stop_vllm
    exec "$HERE/serve-radiance.sh"
    ;;
  *) echo "usage: $0 qwen-vllm|qwen4" >&2; exit 2 ;;
esac
