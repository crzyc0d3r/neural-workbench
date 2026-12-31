#!/usr/bin/env bash
# Smart launcher for Neural Workbench:
# Probes at startup whether the host has an NVIDIA GPU accessible to Docker.
# - If a GPU is available, automatically merges docker-compose.gpu.yml so brain-server
#   detects CUDA at startup and runs local DiskANN embeddings on GPU.
# - Otherwise, starts cleanly on CPU without failing on non-GPU hosts.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

ARGS=("$@")
if [ ${#ARGS[@]} -eq 0 ]; then
  ARGS=(up -d --build)
fi

GPU_AVAILABLE=0
if command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi -L >/dev/null 2>&1; then
  if docker info --format '{{json .Runtimes}}' 2>/dev/null | grep -qi 'nvidia'; then
    GPU_AVAILABLE=1
  elif docker run --rm --gpus all --entrypoint true nvidia/cuda:12.8.1-runtime-ubuntu24.04 >/dev/null 2>&1; then
    GPU_AVAILABLE=1
  elif docker run --rm --gpus all --entrypoint true debian:bookworm-slim >/dev/null 2>&1; then
    GPU_AVAILABLE=1
  fi
fi

if [ "$GPU_AVAILABLE" -eq 1 ]; then
  echo "[neural-workbench] NVIDIA GPU detected — enabling automatic GPU passthrough (docker-compose.gpu.yml)"
  exec docker compose -f docker-compose.yml -f docker-compose.gpu.yml "${ARGS[@]}"
else
  echo "[neural-workbench] No Docker-accessible NVIDIA GPU detected — starting in CPU mode"
  exec docker compose -f docker-compose.yml "${ARGS[@]}"
fi
