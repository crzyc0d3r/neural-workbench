# Exact cosine search, HNSW and StreamingDiskANN

The [index experiment](indexes.py) measures the cost of approximating **the same top ten nearest neighbors** under the same filters. It uses three PostgreSQL tables with the same IDs, eligibility ranks, physical insertion order and 384-dimensional vectors.

* **exact** scans the heap without a vector index and orders candidates by cosine distance.
* **hnsw_40** and **hnsw_200** use pgvector HNSW with `hnsw.ef_search` set to 40 or 200.
* **diskann_40** and **diskann_200** use pgvectorscale StreamingDiskANN with `diskann.query_search_list_size` set to 40 or 200. The index uses the same plain storage layout as [Workbench](../backend/src/db.rs).

All three use the same cosine operator and limit. Similar numeric settings on different algorithms can require different amounts of work. Both algorithms keep their default construction parameters. For more than 10,000 rows the transaction sets `maintenance_work_mem` to 256 MiB for both builds. This gives the larger DiskANN neighbor cache room to finish. The report records extension versions, search defaults, iterative scan settings where available and PostgreSQL memory settings. Inspect these before comparing runs across machines.

## Data and query selection

Use `--suites indexes` with the [benchmark runner](__main__.py). Use a PostgreSQL image containing both pgvector and pgvectorscale, such as the runner default. The default input is the generated Workbench collection. Adding `--cranfield /path/to/cran.tar.gz` selects the checksum-verified Cranfield collection. Every source text and the seeded sample of probe texts go through the live memory endpoint and embedding worker. Ordinal metadata identifies each vector. Separate staging tables keep probes and the server warmup out of the candidate population. The run requires ready, nonzero vectors. The experiment ignores relevance judgments because its ground truth is the nearest neighbors in this particular embedding space. Use the retrieval suite for relevance.

| Scale | Probe texts, up to | Expanded rows | Default timed repeats |
| --- | ---: | ---: | ---: |
| smoke | 8 | 1,024 | 1 |
| standard | 60 | 4,096 | 3 |
| deep | 120 | 16,384 | 5 |

One experiment uses only the source rows. If there are fewer rows than the expansion target, a second keeps every original and adds related vectors until it reaches the target. It cycles through the originals as centers, selects another source with the seeded generator, and adds 10–50% of that second unit vector to the center's unit vector before normalizing the sum. This creates clusters reproducibly without calling a model for synthetic texts. These additional vectors are artificial, so report their results separately from the source-only case.

Each table size gets a seeded permutation of eligibility ranks. The 100% case has no predicate. The 10% and 1% cases retain the first fraction of those ranks rounded up, with the same eligible rows for every probe and method at that size. The selection is independent of semantic similarity. This tests scalar filtering on a vector query. It does not simulate project-specific correlations or enforce application access policy.

## Plan verification and timing

Each size runs in a single disposable PostgreSQL transaction that rolls back at the end. The script builds two indexes, analyzes all tables and disables JIT for the session. A shuffled warmup runs `EXPLAIN ANALYZE` with both the natural planner and the forced access path for every combination of probe, filter and strategy. Natural plans can choose a sequential scan even when a vector index exists. The script records plan nodes, index names and actual loops. It omits text, credentials and literal vectors from results.

For the forced pass and timed ANN calls the script discourages sequential scans with `enable_seqscan=off`. Each ANN table has exactly one index. The run rejects an unexpected forced plan, an unexecuted scan, a missing or duplicated trial, unknown or duplicated candidates, filter violations, or a short exact scan. The script sets the search parameter before each call and checks its registered value in `pg_settings`. This avoids mistaking an unrecognized extension option for a successful setting.

Timed repeats shuffle the full matrix again. The PostgreSQL clock brackets dynamic planning and execution of the same bound query used during warmup, including aggregation of ID and distance pairs. The measurement excludes setting verification, embedding, Docker, network transit, JSON serialization, scoring and plan inspection. The timed calls are separate from the verified warmup. This measures a warm, single-session workload. Real API requests involve additional work and may use a different plan.

## Reading results

| Column | Interpretation |
| --- | --- |
| size, eligible, k | All rows, eligible rows and the smaller of ten or the eligible count |
| probes, n | Unique sampled query ordinals and timed calls including repeats |
| overlap | Mean fraction of exact neighbor slots recovered. Higher is better |
| shortfall | Mean number of slots missing from the returned list, regardless of which neighbors were found |
| incomplete_fraction | Fraction of calls returning fewer than k rows |
| p50_ms, p95_ms | Nearest-rank in-database latencies across timed calls |
| natural_index_fraction | Fraction of warmup probes for which the planner used the available vector index without a hint |
| build_ms, index_bytes | One build and main-fork size per method and table size. Both values are repeated across filters and search budgets |

For **overlap**, every neighbor strictly closer than the exact kth distance needs its own ID. At the boundary any equally distant row can occupy one of the remaining slots. If seven neighbors are strictly closer and three tie slots remain, retrieving four ties and six closer neighbors earns 9/10. A full list can have poor overlap. A short list can never receive full credit.

The JSON under `details.cases` contains source and probe counts, heap sizes, index builds, default settings, plans and per-trial timings, IDs, distances and scores. Use repeated timings for variability and unique probes for coverage. The experiment builds each index once per size. PostgreSQL and extension-level build randomness can still affect rankings. For build variability run independent experiments. Mock-provider runs check the harness only.

Run the offline tests with `python3 -B -m unittest benchmarks.test_indexes`.
