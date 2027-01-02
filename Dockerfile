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
COPY integrations/ /app/integrations/
COPY scripts/ /app/scripts/
RUN pnpm build \
    && mkdir -p /app/rename \
    && cp node_modules/typescript/lib/typescript.js node_modules/typescript/LICENSE.txt \
          node_modules/typescript/ThirdPartyNoticeText.txt /app/rename/

# Keep compilation and the runtime separate. Audio and video stay on the Brain host.
FROM ubuntu:24.04 AS speech-builder
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates cmake curl g++ make \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /speech
RUN curl -fsSL --retry 3 -o source.tar.gz https://codeload.github.com/ggml-org/whisper.cpp/tar.gz/refs/tags/v1.8.2 \
    && echo 'bcee25589bb8052d9e155369f6759a05729a2022d2a8085c1aa4345108523077  source.tar.gz' | sha256sum -c - \
    && tar -xzf source.tar.gz --strip-components=1 \
    && cmake -S . -B build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DWHISPER_BUILD_TESTS=OFF -DGGML_NATIVE=OFF \
    && cmake --build build --target whisper-cli --parallel 4
RUN curl -fsSL --retry 3 -o ggml-tiny.en.bin https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny.en.bin \
    && echo '921e4cf8686fdd993dcd081a5da5b6c365bfde1162e72b08d75ac75289920b1f  ggml-tiny.en.bin' | sha256sum -c -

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
COPY integrations/agent-instructions.md integrations/universal-skill.md /app/integrations/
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
    poppler-utils \
    tesseract-ocr \
    tesseract-ocr-eng \
    ffmpeg \
    util-linux \
    python3 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
RUN mkdir -p /app/static /app/models

COPY --from=speech-builder /speech/build/bin/whisper-cli /usr/local/bin/whisper-cli
COPY --from=speech-builder /speech/ggml-tiny.en.bin /app/speech/ggml-tiny.en.bin
COPY --from=speech-builder /speech/LICENSE /app/speech/whisper.cpp-LICENSE
ENV BRAIN_WHISPER_MODEL=/app/speech/ggml-tiny.en.bin

COPY --from=backend-builder /app/out/brain-server /usr/local/bin/brain-server
COPY --from=backend-builder /app/out/lib/ /usr/local/lib/
RUN ldconfig

COPY --from=frontend-builder /app/frontend/dist /app/static
COPY --from=frontend-builder /usr/local/bin/node /usr/local/bin/node
COPY --from=frontend-builder /app/rename /app/rename
COPY scripts/harvest-local.mjs /app/static/harvest.mjs

ENV STATIC_DIR=/app/static \
    BRAIN_TYPESCRIPT_LIB=/app/rename/typescript.js \
    FASTEMBED_CACHE_DIR=/app/models \
    EMBEDDING_DEVICE=auto \
    BRAIN_PORT=8787 \
    RUST_LOG=info,brain_server=debug

EXPOSE 8787

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=4 \
    CMD curl -fsS http://127.0.0.1:${BRAIN_PORT:-8787}/api/health || exit 1

CMD ["/usr/local/bin/brain-server"]
