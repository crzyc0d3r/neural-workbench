# Developing Neural Workbench

[Overview](README.md) · [Architecture](docs/architecture.md) · [Code map](docs/reference.md#code-map) · [Test settings](docs/reference.md#running-tests)

Work from the repository root unless a step says otherwise. Use fictional data and a disposable instance. A running shared Brain can contain private conversations, access tokens and scheduled jobs.

## Choose a development loop

- **Browser changes.** Start the local services using the [quick start](README.md#quick-start). With Node.js 22+ and pnpm installed, run `pnpm --dir frontend install --frozen-lockfile` and `pnpm --dir frontend dev`. Open the URL printed by Vite. Its [development proxy](frontend/vite.config.ts) targets port 8787 for `/api`, `/ws` and `/mcp`. If you change the server port, adjust the proxy too.
- **Server changes.** A Docker rebuild uses the [production build stages](Dockerfile). For a native Linux build, use current stable Rust, a C/C++ toolchain, make, pkg-config and OpenSSL development headers. Run `cargo build --manifest-path backend/Cargo.toml --locked`. For speech, OCR, document and rename workers, see [runtime setup](docs/code-graph.md#runtime-setup).
- **Agent changes.** Edit the shared [skill](integrations/universal-skill.md) and [instruction template](integrations/agent-instructions.md) as appropriate. Run `node integrations/sync-templates.mjs --write` and inspect all generated diffs. The agent ZIP is built from the explicit file list in [Vite](frontend/vite.config.ts). Include only public templates and scripts there.

On an ARM64 development machine with native half-precision support, an assembler error mentioning `fullfp16` in `gemm-f16` can indicate a generic compiler target. For a build that will run on that same machine, use `RUSTFLAGS="-C target-cpu=native" cargo test --manifest-path backend/Cargo.toml --locked`. Keep native CPU flags out of distributed binaries.

## Verify a change

The [focused checks](docs/reference.md#focused-checks) cover the Rust server, agent scripts, TypeScript and browser build. The Docker build uses pnpm 10.30.0. Use Python 3 for the rename worker. The following quick checks run offline with Node 22+.

```sh
node --test tests/documentation.mjs examples/atlas-transit/tests/trip.test.js
node integrations/sync-templates.mjs --check
node scripts/brain-mcp-stdio.mjs --self-test
python3 -m unittest discover -s benchmarks -t .
```

The [architecture benchmarks](benchmarks/README.md) have offline tests for fixtures and scoring. Use Python 3.11+ with SQLite FTS5. For an architecture change, run the relevant comparisons on a disposable host with the same seed, image configuration and corpus before and after the change. Keep case-level failures and record the measurement boundary.

For end-to-end changes, [run the integration suite](docs/reference.md#end-to-end-docker-integration-suite) on a separate test stack with an empty database. It writes memories, creates credentials, runs workflows and exercises restore. The browser tests load Playwright via Node's module resolution. To keep test packages outside the checkout, use a Bash shell with these commands.

```bash
BROWSER_TOOLS="$(mktemp -d)"
npm install --prefix "$BROWSER_TOOLS" playwright
"$BROWSER_TOOLS/node_modules/.bin/playwright" install chromium
export NODE_PATH="$BROWSER_TOOLS/node_modules"
```

`ALLOW_FRESH_DB=1` only relaxes the historical record-count thresholds. It does not create a test database. Check the target URL, Compose project, volumes and credentials before running the suite. Record skips and distinguish local fixture coverage from live provider tests.

## Before opening a pull request

1. Verify the [example project](docs/tutorial.md) if your change affects snapshots, graph analysis or files. Test both an empty workspace and one with earlier snapshots.
2. For database changes, update both [new installs](db/init.sql) and [startup migrations](backend/src/db.rs). Check upgrade and restart on isolated data. Exercise [backup and recovery](docs/operations.md) if the storage format changed.
3. For API or tool changes, update the [reference](docs/reference.md), [MCP guide](docs/mcp-protocol.md), client discovery checks and affected templates. Keep UI labels and limits in the relevant guides current.
4. Check links and screenshots, run `git diff --check` and review staged files for secrets, local paths, personal records and generated build output. Include verification results and compatibility notes in the PR.
