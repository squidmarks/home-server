#!/usr/bin/env bash
# Qwen4-35B-A3B on Radiance (StillDeadcode's C++/HIP inference server), IQ4R-V4
# container, one R9700. The Qwen4 engine since 2026-12-10, replacing llama.cpp:
# measured on this card, same model, against llama.cpp Vulkan:
#
#                       llama.cpp   Radiance
#   prefill 8k tok/s       2,700      9,300
#   decode tok/s              78        220      (MTP depth 2)
#   8-stream tok/s            76        545
#   repeated 16k prompt     0.42s      0.08s
#   context                  131k       200k
#
# Images and video (video_url data: URLs) are read by the model's own vision tower.
#
#   ./serve-radiance.sh            start it (idempotent: replaces a running one)
#   ./serve-radiance.sh stop       stop and remove it
#   ./serve-radiance.sh describe   JSON for a benchmark result to record
#
# Host memory: the 19 GiB n-gram table and the token embedding are pinned in RAM, so
# the host needs ~22 GiB free and memlock unlimited (--ulimit memlock=-1). qwen4.radiance.yaml
# has the settings that make that fit alongside prefix reuse on a 30 GiB box.
#
# The model file (42.7 GB) is not in this repo:
#   huggingface.co/davetha/Qwen4-35B-A3B-Radiance-IQ4R-V4  qwen4-35b-a3b-iq4r-v4.rad
# goes in $RAD_MODELS (default ~/models/radiance-qwen4).
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
IMAGE="${RAD_IMAGE:-stilldeadcode/radiance:latest}"
NAME="${RAD_CONTAINER:-radiance-qwen4}"
PORT="${RAD_PORT:-8060}"
HOST_IP="${RAD_HOST:-172.18.0.1}"
DIR="${RAD_MODELS:-$HOME/models/radiance-qwen4}"
CFG="${RAD_CONFIG:-$HERE/qwen4.radiance.yaml}"

gid() { getent group "$1" | cut -d: -f3; }

stop_rad() {
  docker ps -aq --filter "name=^${NAME}$" | grep -q . || return 0
  echo ">>> stopping $NAME"
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  # docker returns before the card is free.
  for _ in $(seq 1 30); do
    used=$(rocm-smi --showmemuse 2>/dev/null | grep -oE "VRAM%\): [0-9]+" | grep -oE "[0-9]+$" | head -1)
    [ -z "$used" ] || [ "$used" -lt 10 ] && break
    sleep 2
  done
}

case "${1:-start}" in
  stop) stop_rad; exit 0 ;;
  describe)
    docker inspect "$NAME" >/dev/null 2>&1 || { echo '{}'; exit 0; }
    printf '{"engine":"radiance","image":"%s","model":"qwen4-35b-a3b-iq4r","maxlen":200000}\n' \
      "$(docker inspect "$NAME" --format '{{.Config.Image}}')"
    exit 0 ;;
esac

[ -f "$DIR/qwen4-35b-a3b-iq4r-v4.rad" ] || { echo "no model file in $DIR" >&2; exit 1; }
[ -f "$CFG" ] || { echo "no config $CFG" >&2; exit 1; }

stop_rad
echo ">>> starting $NAME ($IMAGE)"
# --restart unless-stopped: like the vLLM engine, it comes back after a reboot, and
# `docker stop` (what switch-engine.sh does to the other engine) keeps it down.
# seccomp=unconfined: Docker's default profile refuses io_uring and the NUMA calls the
# ROCm runtime makes for pinned host memory.
docker run -d --name "$NAME" --network host --init --restart unless-stopped --ulimit memlock=-1 \
  --device /dev/kfd --device /dev/dri --security-opt seccomp=unconfined \
  --group-add "$(gid render)" --group-add "$(gid video)" \
  -e ROCR_VISIBLE_DEVICES=0 \
  -v "$DIR:/models/iq4r:ro" \
  -v "$CFG:/etc/radiance/radiance.yaml:ro" \
  "$IMAGE" --config /etc/radiance/radiance.yaml >/dev/null

echo ">>> waiting for $NAME to serve (loads ~40 GB, ~2 min)"
for i in $(seq 1 120); do
  if curl -fs --max-time 4 "http://${HOST_IP}:${PORT}/v1/models" >/dev/null 2>&1; then
    echo ">>> serving after $((i*10))s"
    exit 0
  fi
  docker ps -q --filter "name=^${NAME}$" | grep -q . || {
    echo "!! $NAME exited:"; docker logs "$NAME" 2>&1 | tail -30; exit 1; }
  sleep 10
done
echo "!! $NAME did not serve in 20 minutes"; docker logs "$NAME" 2>&1 | tail -30; exit 1
