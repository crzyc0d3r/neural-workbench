# =============================================================================
# Stage 1: Build Frontend (React + Vite + TypeScript with pnpm)
# =============================================================================
FROM node:22-slim AS frontend-builder

RUN npm install -g pnpm@10.30.0

WORKDIR /app/frontend

COPY frontend/package.json frontend/pnpm-lock.yaml* ./
RUN if [ -f pnpm-lock.yaml ]; then \
        pnpm install --frozen-lockfile; \
    else \
        pnpm install; \
    fi

COPY frontend/ ./
RUN pnpm build

# =============================================================================
# Stage 2: Build Rust Backend with Automatic CUDA + CPU Support (amd64 & arm64)
# =============================================================================
FROM nvidia/cuda:12.8.1-devel-ubuntu24.04 AS backend-builder

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
    curl \
    pkg-config \
    libssl-dev \
    g++ \
    make \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

ENV RUSTUP_HOME=/usr/local/rustup \
    CARGO_HOME=/usr/local/cargo \
    PATH=/usr/local/cargo/bin:/usr/local/cuda/bin:${PATH}

RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | \
    sh -s -- -y --profile minimal --default-toolchain stable

# Compile CUDA kernels to forward-compatible compute_80 PTX so the NVIDIA driver
# JIT-compiles cleanly on Ampere (sm_80/86), Ada (sm_89), Hopper (sm_90), and
# Blackwell / DGX Spark GB10 (sm_100/120/121) without requiring a GPU at build time.
ARG CUDA_COMPUTE_CAP=80
ENV CUDA_COMPUTE_CAP=${CUDA_COMPUTE_CAP}

WORKDIR /app/backend

# Cache cargo dependencies cleanly
COPY backend/Cargo.toml backend/Cargo.lock* ./
RUN mkdir -p src \
    && echo 'fn main() {}' > src/main.rs \
    && cargo build --release --features cuda --bin brain-server \
    && rm -rf src target/release/brain-server* target/release/deps/brain_server* target/release/.fingerprint/brain-server*

# Build actual backend binary
COPY backend/ ./
RUN touch src/main.rs \
    && cargo build --release --features cuda --bin brain-server \
    && mkdir -p /app/out/lib \
    && cp target/release/brain-server /app/out/brain-server \
    && find target/release -maxdepth 3 -name 'libonnxruntime*.so*' -exec cp -P {} /app/out/lib/ \;

# =============================================================================
# Stage 3: Multi-Arch CUDA + CPU Runtime (runs on GPU when present, CPU otherwise)
# =============================================================================
FROM nvidia/cuda:12.8.1-runtime-ubuntu24.04 AS runtime

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    libstdc++6 \
    libssl3t64 \
    libgomp1 \
    curl \
    sqlite3 \
    python3-minimal \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
RUN mkdir -p /app/static /app/models

COPY --from=backend-builder /app/out/brain-server /usr/local/bin/brain-server
COPY --from=backend-builder /app/out/lib/ /usr/local/lib/
RUN ldconfig

COPY --from=frontend-builder /app/frontend/dist /app/static
COPY scripts/harvest-local.mjs /app/static/harvest.mjs

ENV STATIC_DIR=/app/static \
    FASTEMBED_CACHE_DIR=/app/models \
    EMBEDDING_DEVICE=auto \
    BRAIN_PORT=8787 \
    RUST_LOG=info,brain_server=debug

EXPOSE 8787

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=4 \
    CMD curl -fsS http://127.0.0.1:${BRAIN_PORT:-8787}/api/health || exit 1

CMD ["/usr/local/bin/brain-server"]
