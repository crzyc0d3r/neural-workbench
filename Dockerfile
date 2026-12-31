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
# Stage 2: Build Rust Backend (brain-server)
# =============================================================================
FROM rust:1-bookworm AS backend-builder

RUN apt-get update && apt-get install -y --no-install-recommends \
    pkg-config \
    libssl-dev \
    g++ \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app/backend

# Cache cargo dependencies cleanly
COPY backend/Cargo.toml backend/Cargo.lock* ./
RUN mkdir -p src \
    && echo 'fn main() {}' > src/main.rs \
    && cargo build --release --bin brain-server \
    && rm -rf src target/release/brain-server* target/release/deps/brain_server* target/release/.fingerprint/brain-server*

# Build actual backend binary
COPY backend/ ./
RUN touch src/main.rs \
    && cargo build --release --bin brain-server \
    && mkdir -p /app/out/lib \
    && cp target/release/brain-server /app/out/brain-server \
    && find target/release -maxdepth 3 -name 'libonnxruntime*.so*' -exec cp -P {} /app/out/lib/ \;

# =============================================================================
# Stage 3: Minimal Debian Runtime
# =============================================================================
FROM debian:bookworm-slim AS runtime

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    libstdc++6 \
    libssl3 \
    libgomp1 \
    curl \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
RUN mkdir -p /app/static /app/models

COPY --from=backend-builder /app/out/brain-server /usr/local/bin/brain-server
COPY --from=backend-builder /app/out/lib/ /usr/local/lib/
RUN ldconfig

COPY --from=frontend-builder /app/frontend/dist /app/static

ENV STATIC_DIR=/app/static \
    FASTEMBED_CACHE_DIR=/app/models \
    BRAIN_PORT=8787 \
    RUST_LOG=info,brain_server=debug

EXPOSE 8787

HEALTHCHECK --interval=15s --timeout=5s --start-period=15s --retries=3 \
    CMD curl -fsS http://127.0.0.1:${BRAIN_PORT:-8787}/api/health || exit 1

CMD ["/usr/local/bin/brain-server"]
