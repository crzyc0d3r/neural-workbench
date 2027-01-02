# Architecture benchmarks

[Workbench overview](../README.md) · [Measured results](baseline.md) · [Server architecture](../docs/architecture.md) · [Runner](__main__.py)

Which parts of Workbench earn their cost? These experiments give the running application and competing designs the same tasks. They preserve misses, wrong answers, empty results and negative controls. The most useful outcome is often a counterexample. A method that finds more tests can waste time by selecting unrelated ones. A service that acknowledges writes quickly can still leave readers waiting for the index.

## Experiment map

| Suite | Claim to challenge | Comparisons and evidence |
| --- | --- | --- |
| [`retrieval`](retrieval.md) | Hybrid ranking finds more of the right project records | Four live search modes, BM25 with and without flattened entity tags, ingestion order and four fusion strategies. Eight question families with scoped and private distractors. |
| [`cranfield`](retrieval.md#independent-collection) | The same ranking strategy generalizes beyond the fixture | Published relevance judgments, no supplied graph. Count wins and losses on each question and resample queries in pairs. |
| [`indexes`](indexes.md) | Approximation makes nearest-neighbor search faster at acceptable loss | Exact cosine scans against two search budgets each for HNSW and StreamingDiskANN, three filter selectivities, raw and expanded tables. Verify query plans, neighbor overlap, missing results, build cost and size. |
| [`code_graph`](code-graph.md) | Symbol-aware traversal can safely narrow test selection | Two languages, ten mutation patterns, snapshots before and after deletion. Compare text, reverse imports, resolved calls and Workbench impact queries against executable program behavior. |
| [`continuity`](continuity.md) | Async persistence releases writers sooner, and a compact handoff preserves critical decisions | Compare write acknowledgments and client readiness barriers under contention. Compare six ways of packing current, stale and partial decisions at three byte budgets. Verify delivery, isolation and attribution. |
| [`storage`](storage.md) | Incremental snapshots and whole-file content addressing handle common edits efficiently | Full and incremental Workbench sync, hard links, four SQLite layouts, five histories. Recover original bytes after deletion and replacement, then compare upload traffic, stored payloads, allocation and latency. |
| [`connectors`](connectors.md) | Replaying an upstream record is safe and preserves intended evidence | Compare stable and versioned connector IDs with seven SQLite policies. Reorder edits, collide IDs, send stale retries and change files. Test opt-in mail attachment retention separately. |
| [`workflows`](workflows.md) | Scheduling independent steps concurrently shortens equivalent computations | Compare fan-out with chains on local transforms, SQL aggregation and injected waits. Verify joins, order, branch selection and failures. |
| [`durability`](durability.md) | Acknowledged evidence survives loss of the application process | Kill the disposable app after writes and compare against SQLite WAL and an in-memory control. Verify IDs, handoff, messages, attachment bytes, search and retries. |
| [`custom`](retrieval.md#your-own-judgments) | Published and synthetic results transfer to the intended workload | Supply a separately judged collection using opaque IDs. Keep repeated questions from one project together in the bootstrap. |

## Run from the repository root

Use a native Linux Docker host with direct access to bridge addresses, Python 3.11+ with SQLite FTS5, and Node 22+ for the JavaScript mutation audit. The runner uses the Python standard library. Docker access allows privileged actions on the host. Use trusted images, a local daemon, space for temporary database storage and a quiet machine for timing.

### Check the harness

```sh
python3 -m unittest discover -s benchmarks -t .
node --test tests/documentation.mjs
docker pull timescale/timescaledb-ha:pg17
docker build --label "org.opencontainers.image.revision=$(git rev-parse HEAD)" -t nwb-lab:local .
python3 -m benchmarks --image nwb-lab:local --provider mock --scale smoke \
  --suites storage,workflows,durability
```

The offline tests require no running service. Supply `CRANFIELD_ARCHIVE=/path/to/cran.tar.gz` for the optional archive parsing check. Mock embeddings only test execution and correctness plumbing. The runner rejects mock vectors for standard or deep measurements.

### Measure with the real model

Use a **populated Docker volume** for the same embedding engine. The CPU ONNX cache and the CUDA Candle cache are different. A normal local Workbench with a ready embedded note will have populated the cache for its active device. To locate the volume on a Compose installation, run `docker inspect "$(docker compose ps -q brain)" --format '{{range .Mounts}}{{if eq .Destination "/app/models"}}{{.Name}}{{end}}{{end}}'`. The benchmark mounts only this cache read-only. A cold cache cannot download models on the isolated network.

```sh
export MODEL_VOLUME=your_populated_model_volume
mkdir -p benchmarks/results
curl -fL https://ir.dcs.gla.ac.uk/resources/test_collections/cran/cran.tar.gz \
  -o benchmarks/results/cran.tar.gz
python3 -m benchmarks --image nwb-lab:local --models "$MODEL_VOLUME" \
  --device cuda --scale standard --seed 1729 \
  --cranfield benchmarks/results/cran.tar.gz --out benchmarks/results/standard-1729
```

Use `--device cpu` for a CPU cache. CUDA requires Docker GPU access. The optional [Glasgow archive](https://ir.dcs.gla.ac.uk/resources/test_collections/) is checksum-verified. Omit `--cranfield` for a fully generated workload. With the option, `indexes` also draws vectors from those source documents. For quick comparisons pass `--suites retrieval,cranfield` or any subset in the table above. `--dataset` adds `custom`. `--db-image` accepts a locally cached compatible PostgreSQL image with the required extensions.

| Scale | Default repeats | Purpose |
| --- | ---: | --- |
| `smoke` | 1 | Check fixtures, database setup, data flow and output. The public search sample has ten questions. |
| `standard` | 3 | Use the full public query set, 16 project scenarios with eight questions each, 60 change targets, and six versions per file history. |
| `deep` | 5 | Increase distractors, table sizes, program variants, writers, retained assets, workflow width and crash cycles. Keep the same authored decisions and published judgments. |

Override the timing repeat count with `--repeats N`. Storage repeats reads and connector trials replay deliveries. Crash cycles and corpus sizes follow the scale. Timing repeats on a single query contribute one accuracy observation. More repeats cannot substitute for more independent cases.

## Read and reproduce a result

Open `report.html` locally. No web server or internet connection is needed. Select an experiment, a scenario and a metric. In **Inspect individual observations**, look for misses and exact prediction sets. Under **Checks and environment**, verify the model, provider, application revision, Docker image IDs, database extensions, CPU count, GPU, host load, Python and SQLite versions. A mock run is labeled.

- `report.md` carries the comparison tables. Each suite's `.csv` contains aggregate measurements. Each `.json` retains its per-case evidence, notes and environment. Regenerate both reports with `python3 -m benchmarks.report benchmarks/results/standard-1729`.
- The runner refuses an existing output directory. It saves completed suites separately, records exceptions in `failures.json`, continues independent suites, and exits nonzero for failed execution or integrity checks. Scored misses remain visible even in successful runs. Recovery of the deliberately volatile control would invalidate that control.
- Preserve the raw directory alongside the tested source and container image digests. The source hash covers runner Python modules in lexical filename order, each name and contents followed by a zero byte, excluding tests. It does not authenticate the results. The model name alone does not pin a model revision. Save an exact cache copy for replication.
- To compare versions, build one image per revision and hold the runner, model cache, device, seed, corpus, scale, database image and concurrency constant. Alternate version order across runs. Rebuild fresh indexes, record competing load and keep per-run distributions. Concurrent scheduling and approximate index construction can change results despite identical seeds.

## How to decide

1. Define what the workflow must preserve before seeing results. Missing an impacted test, returning a private record and taking an extra millisecond have different consequences. Keep hard requirements separate from accuracy and latency tradeoffs.
2. Compare equivalent tasks and boundaries. A replay of precomputed rankings cannot predict serving latency. A local SQLite call omits the server, HTTP, graph and background workers. A client readiness barrier estimates the cost of waiting with polling. It cannot predict the performance of a different synchronous server implementation.
3. Choose a primary metric and a practically meaningful tolerance. Inspect uncertainty and individual failures. An interval that includes zero leaves the direction unresolved. Comparing many rows produces exploratory leads. Confirm a chosen change on fresh cases and independent runs.
4. Keep supported conclusions narrow. The lab tests architectural choices and several complete alternative storage and ingestion implementations. It does not compare every product, estimate hosted costs, simulate a power loss, benchmark LLM answers or establish a universal winner.

## Isolation and cleanup

Each suite creates an internal Docker network, a database and a secured Workbench with fresh credentials. There is no existing-service URL option, published port, production database mount, agent configuration mount or provider credential. Only fixture data and optional collections enter these instances. Enrichment and scheduled connector polling are disabled. For `durability` the lab verifies the generated ownership label and full container ID before killing its own app. The runner removes its containers, anonymous volumes and network in a cleanup block. An abrupt host failure can interrupt cleanup. Review `docker ps -a --filter label=org.neural-workbench.lab` and `docker network ls --filter name=nwb-experiment-` and remove only confirmed leftovers from the interrupted run.

Keep optional data and results private. Custom document and query text is omitted from successful retrieval reports. Identifiers, family and group names, relevance labels and ranked IDs are included. Logs from failed requests can contain diagnostic snippets. The default `benchmarks/results/` directory is Git-ignored. The Docker build excludes the entire benchmark tree.
