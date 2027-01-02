# Architecture results for Workbench 681a9e9

[Methods and reproduction](README.md) · [Architecture](../docs/architecture.md) · [Tested release](https://github.com/crzyc0d3r/neural-workbench/tree/681a9e967c5092ab0b2fcad369813cf816ce99d9)

**The current design has useful strengths and measurable weaknesses.** Keeping a complete handoff preserved every scripted decision under a tight budget. Acknowledging writes before indexing and sending only changed files saved client time and bandwidth. The search experiments give a good reason to trial an alternative ranker. Impact analysis needs a fallback for missed calls.

## Inspect the evidence

[Download the complete evidence archive](evidence/681a9e9.zip) and open `standard-1729/report.html` after extracting it. Compare strategies, choose **Excluding aliases** in Project search, or select **Δ nDCG** to see paired uncertainty. Expand the observations panel for ranked IDs and expected results. The archive also includes the second seed, connector retry check, raw JSON and CSV files and the runner sources for each experiment. Verify file integrity with `sha256sum -c SHA256SUMS` in the extracted directory.

## What ran

The 2027-01-02 UTC standard run used seed 1729 and three requested passes. Nine suites produced 374 aggregate rows before report-only summaries. The runner used fresh, isolated release containers on a shared ARM64 Linux host with 20 logical CPUs and an NVIDIA GB10. Local CUDA embeddings used `BAAI/bge-small-en-v1.5`. PostgreSQL was 17.12 with vector 1.0.0 and vectorscale 0.9.1. The host used Python 3.12.3 and SQLite 3.45.1. This was a warm benchmark of selected operations on small collections. Concurrent machine load and worker scheduling can affect timing.

| Image | Docker image ID |
| --- | --- |
| Workbench | `sha256:97f822c7f07c7f94d9afcaeeb2db18dab8f9e687069fc70f97866b71cf72701a` |
| Database | `sha256:d2aef0a1b25a1a0acd321d70aa93086fde052280bc048f67f25199fc3b5f5643` |

## Retrieval quality

The [project workload](retrieval.md) has 272 records, including private controls, and 128 questions across 16 projects. The [Cranfield collection](https://ir.dcs.gla.ac.uk/resources/test_collections/) contributes 225 independently judged technical queries against 1,398 nonempty documents. The two corpora answer different questions. A combined average would implicitly assign priorities to their unlike workloads.

| Method | Projects nDCG@10 | Projects recall@10 | Cranfield nDCG@10 | Cranfield recall@10 |
| --- | ---: | ---: | ---: | ---: |
| Workbench hybrid | 0.696 | 0.872 | 0.398 | 0.422 |
| Workbench vector | 0.676 | 0.852 | 0.408 | 0.428 |
| Workbench keyword | 0.453 | 0.508 | 0.023 | 0.016 |
| Workbench graph | 0.180 | 0.288 | 0.000 | 0.000 |
| SQLite BM25 | 0.654 | 0.742 | 0.369 | 0.384 |
| BM25 with entity names | 0.758 | 0.867 | — | — |
| Keyword + vector replay | 0.732 | 0.883 | 0.408 | 0.429 |
| BM25 + vector replay | 0.708 | 0.840 | 0.424 | 0.440 |
| Tagged BM25 + vector replay | 0.787 | 0.918 | — | — |

**Project decisions.** Hybrid minus tagged BM25 + vector was −0.092 nDCG with an exploratory paired 95% interval of [−0.130, −0.051]. Hybrid won 26 questions, tied 61 and lost 41. The graph-only alias questions accounted for much of the difference. Tagged BM25 alone scored 1.000 on those questions and 0.000 on paraphrases. Hybrid scored 0.301 and 0.323 respectively. For a post hoc sensitivity check, exclude the 16 alias questions. Hybrid then scored 0.752 against 0.760 for tagged BM25 + vector. The difference interval [−0.043, +0.027] spans zero. Keyword + vector replay reached 0.804 on that subset.

**Independent retrieval.** There were no supplied entity tags on Cranfield. Workbench automatically links records to shared agents and topics, giving little topic discrimination here. BM25 + vector replay led hybrid by 0.026 nDCG with a paired 95% interval of [0.005, 0.048]. Hybrid won 76 questions, tied 37 and lost 112. Median live retrieval was 40.4 ms for hybrid and 18.7 ms for vector. Replay has no end-to-end serving time. These intervals resample projects or queries, without correcting for multiple comparisons.

**Next experiment.** Compare a live tagged lexical channel and vector fusion with the existing ranker using matched candidate depth, identical filters and held-out agent questions. Record CPU time and latency as well as ranking quality. Check whether exact tag matches should be promoted ahead of broad graph expansion.

## Nearest neighbors and filtering

[The physical index test](indexes.md) executed 5,400 timed in-database probes across the original 1,398 source vectors and a 4,096-row clustered expansion, plus 1,800 pairs of plan inspections. These are 60 distinct query vectors. Overlap measures agreement with exact cosine search, independent of human relevance.

| Eligible rows out of 4,096 | Exact median | HNSW 40 median / overlap | DiskANN 40 median / overlap |
| ---: | ---: | ---: | ---: |
| 4,096 | 0.731 ms | 0.220 ms / 99.67% | 0.398 ms / 100% |
| 410 | 0.323 ms | 0.465 ms / 97.83% | 0.759 ms / 100% |
| 41 | 0.230 ms | 2.085 ms / 99.00% | 2.373 ms / 100% |

At the narrowest filter, a scan took about one tenth the time of DiskANN. The unforced planner selected the index for DiskANN and a scan for HNSW at budget 40 on all those plans. Timings in the table use the forced paths. Test filtering and query planning at production cardinalities before changing the database design.

## Impact analysis

The [generated programs](code-graph.md) contained 190 Python and 209 JavaScript files. Across 54 edits there were 90 true test dependencies. Counts below pool test sets across edit targets. The six deletions were scored separately.

| Method | Correct tests | Extra tests | Missed tests | Recall |
| --- | ---: | ---: | ---: | ---: |
| Workbench symbol impact | 78 | 0 | 12 | 86.7% |
| Workbench file changes | 90 | 6 | 0 | 100% |
| Reverse imports | 90 | 6 | 0 | 100% |
| Binding-aware calls | 84 | 0 | 6 | 93.3% |
| Direct text scan | 6 | 24 | 84 | 6.7% |

Both languages exposed missed aliases and callbacks in symbol impact. File traversal selected unrelated sibling-export tests. Snapshot comparison found all six affected deletion tests, as did the prebuilt dependency maps. These patterns argue for keeping file-level checks and a full test fallback where symbol resolution is uncertain. The fixture grammar favors the small binding-aware baseline. Real repositories, languages and dynamic dispatch need independent validation.

## Agent handoff and write visibility

With four writers on one thread, p95 client release took **27.9 ms** on acknowledgment versus **84.6 ms** with a client readiness barrier. Throughput through the final queue drain was 114.9 versus 72.4 writes/s. Both used the same asynchronous server. Polls, full thread reads and the 10 ms retry delay contribute to the difference. All 216 measured writes passed persistence, ordering and vector checks. Concurrent replay, provenance and private visibility checks passed.

At a 192-byte context limit, complete handoff fields recovered all 18 decisions over three histories. Stale fields recovered 12 and left six wrong. Sending only the last amendment recovered three. Four recent messages recovered two. A deterministic client reducer also recovered all 18 after reading the entire transcript. This measures [explicit decision retention](continuity.md). Maintaining the summary or reading every turn has costs outside that byte budget.

## Storage, connectors and recovery

**Historical files.** All 8,540 read, range and absence checks passed across seven [storage designs](storage.md). This includes 2,440 checks against the live Workbench file endpoints. In the sparse six-version history, full pushes sent 1,293,884 body bytes and incremental pushes sent 372,961, a 71.2% saving. Where almost every asset changed, the saving fell to 3.4%. For one-byte changes across otherwise stable files, whole-file addressing retained 917,524 bytes and a fixed 4 KiB chunk store retained 364,564 bytes. Those are payload counts. Allocation, index and metadata costs differ.

**Connector updates.** With 54 deliveries and 30 distinct source identities, stable connector IDs retained the original evidence and file bytes for every identity. They matched 60% of the latest source states exactly. With revision-specific IDs and a reader selecting the highest revision, Workbench and SQLite history matched 100% while retaining 48 distinct revisions. Last-arrival upserts matched 90% and regressed on an old-only replay. The saved mail connector retained zero files by default, one after opting in, one on retry and the same one after disabling retention. The [connector methods](connectors.md) distinguish an upstream editing policy from an ordinary retry.

**Process loss.** Workbench and SQLite WAL both recovered all 12 acknowledged turns and original attachments, retained the handoff and skipped all 13 replay attempts. Volatile SQLite lost all 12 original records. All Workbench vectors were already ready at the first inspection. The [crash test](durability.md) killed the app while PostgreSQL stayed up. This trial provides no evidence for a power failure, database crash or loss of a host.

## Workflow execution

Eight independent 25 ms waits took a median 317.7 ms in a chain and 118.5 ms with fan-out. Eight SQL aggregations took 227.5 ms and 105.9 ms respectively. Eight local transforms took 105.7 ms and 107.6 ms. The measurements include run submission and polling. Four SQL statements overlapped at peak with fan-out, compared with one for the chain. All expected results, dependency orders, skipped branches and failure controls passed. The [workflow benchmark](workflows.md) shows a scheduling opportunity on work that can overlap. Three samples per shape give only descriptive timing.

## Follow-up checks

Repeating project search and impact with seed 9317 changed identifiers, distractors and dependency shapes. Tagged BM25 + vector scored 0.792 against hybrid at 0.696. Excluding alias questions, the scores were 0.769 and 0.752 with a hybrid-minus-replay interval of [−0.053, +0.020]. File impact found all 95 affected tests and suggested six extras. Symbol impact found 83, again missing 12 with no extra suggestions. This checks sensitivity to generated variations. The underlying questions and mutation patterns stayed the same.

The expanded connector trial repeated the stable and versioned ID results on a fresh instance. In a malformed two-item batch, a missing mapping returned HTTP 400 with zero stored rows. Invalid base64 in the second attachment returned HTTP 400 with one committed row. After correction, resending both items with the original stable IDs skipped one and restored both. The trial verified the exact attachments after retry.

## Reading the evidence

Use the [reproduction commands](README.md#measure-with-the-real-model) with the image revision above. Each measurement file records its own execution environment and raw observations. The report computes the combined edit row and the post hoc search subset from the saved cases. A passing run means the experiments and integrity checks succeeded. A ranker can still miss the best answer, a code graph can miss a dependency and a persistence policy can preserve a superseded decision.
