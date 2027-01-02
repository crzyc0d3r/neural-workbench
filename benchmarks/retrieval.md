# Does hybrid ranking find the right evidence?

[Run the experiments](README.md) · [Question generator and parsers](corpus.py) · [Rankers](retrieval.py) · [Scoring](metrics.py) · [Measured results](baseline.md)

An agent needs to recover a prior decision under a small reading budget. The first test asks whether the most relevant evidence ranks near the top. The second asks whether the reader can recover **all** relevant records in ten slots. Judge these against the supplied answers. The [physical index test](indexes.md) asks a separate question about reproducing a distance order.

## Project decisions

Each project has one approved policy with an identifier, a supporting test note, a superseded draft, a private exact-match trap, a public meeting agenda repeating the question without answering it and several unrelated proposals. Standard uses 12 proposals per project and deep uses 64. We mix topics across distractors without copying other approved decisions. All public records within a project carry its name as a graph entity. Approved policies also have a graph-only alias. Some distractors carry other concept tags and pass the scope filter.

| Family | Query | Positive evidence |
| --- | --- | --- |
| `identifier` | Unique decision ticket | Approved note |
| `paraphrase` | A question that uses different wording | Approved note at grade 2, test note at grade 1 |
| `current_policy` | Project, approved policy and subject | Approved note |
| `quoted` | Part of the decision in quotation marks | Approved note at grade 2, test note at grade 1 |
| `graph_alias` | Alias explicitly supplied with the policy | Approved note |
| `partial_word` | Truncated project and subject | Approved note at grade 2, test note at grade 1 |
| `scoped` | Subject filtered by agent, topic, kind, date range and pinned state | Approved note |
| `multi_evidence` | Project and subject without filters | Both current supporting records, equal weight |

There are four projects for smoke and sixteen for standard and deep. The seed changes identifiers, distractor selection and insertion order. The semantics are hand-authored and reused across runs. Higher scores here alone cannot validate general language understanding. The alias question deliberately tests a metadata advantage. Compare against `bm25_entities` to isolate the simpler alternative of indexing tags as text. The public agenda tests a lexical trap. A record can contain the exact question without being an answer.

## Independent collection

Use `--cranfield PATH` with the original [University of Glasgow Cranfield archive](https://ir.dcs.gla.ac.uk/resources/test_collections/). See the [collection description](https://ir-datasets.com/cranfield.html) and [reference parser](https://github.com/allenai/ir_datasets/blob/master/ir_datasets/datasets/cranfield.py) for the distinction between ordinal query IDs and the identifiers in the source file. The archive must have SHA-256 `8c48a8412e4a7e6e0dd5af99c959f8d75fdf88135602adc1a56aa22770652d64`. Only three named members are read in memory.

- Load title and body text and avoid repeating a title already at the beginning of the body. Omit the two empty documents (471 and 995). The resulting index has **1,398 documents**. No graph entities, enrichment or user memories are supplied. Workbench still generates shared topic and agent nodes. The graph-only result is a control for missing document-specific metadata.
- Number queries by position starting at one. Use all 225 for standard and deep. Smoke samples ten. The harness uses **binary** relevance for positive source values 1 through 4. It gives no credit to −1 and unjudged pairs. Drop the one positive pair for absent document 995. This leaves 1,611 positive pairs. Every question retains at least one positive.
- The collection concerns technical literature. It supplies independent judgments, with different language, relevance density and author intent from an agent conversation. The chosen preprocessing and collection subset matter when comparing external numbers. No collection text or archive is distributed here.

## Architectures

| Strategy | What is measured |
| --- | --- |
| `hybrid` | The running [Workbench fusion algorithm](../docs/architecture.md#hybrid-reciprocal-rank-fusion-rrf-search). It combines calibrated evidence and weighted ranks and can internally fetch 160 candidates per channel for this request. |
| `keyword` | The actual PostgreSQL full-text and substring path. |
| `vector` | The actual embedding and cosine path with the application's own query plan. |
| `graph` | Lexical and embedding node seeds followed by one-hop expansion and memory lookup. |
| `bm25` | Independent SQLite FTS5 index, Porter stemming, disjunction of distinct Unicode word tokens, rank order with insertion order for ties. Query punctuation is removed. |
| `bm25_entities` | The same BM25 implementation with supplied entity names appended to each document. Available when the corpus supplies tags. |
| `ingest_recency` | Latest database creation times among eligible records, ignoring text. The synthetic corpus uses shuffled insertion order, so this is a weak control. |
| `rrf_text_vector`, `rrf_bm25_vector`, `rrf_entities_vector` | Equal-weight reciprocal rank fusion of the vector result with Workbench keyword, BM25 or tagged BM25 results. |
| `rrf_all` | Equal-weight fusion of Workbench keyword, vector and graph results. |

Replay sums `1 / (60 + rank)` over lists containing the document, starting at rank one. Ties use a deterministic digest of the opaque ID so that synthetic labels such as `k01` do not automatically outrank `k01-backup`. Each replay input sees only the top 40 returned by that strategy. Differences can reflect both candidate depth and fusion. Keyword and BM25 parse different query languages. The BM25 corpus excludes private records and applies other scope filters when accepting matches. The application applies its native filters. All returned IDs, including ranks beyond ten, are checked for scope and privacy. Duplicate hits, unknown IDs, unavailable embeddings and an empty unfiltered vector ranking invalidate the run.

## Measurement and uncertainty

The runner creates a fresh instance per collection, warms the embedding model with a private note, records ingest and residual drain times, verifies the memory and graph vectors, updates table statistics and warms each strategy. Each pass shuffles queries and shuffles strategy order within a query. This is single-client, warm search. REST timing includes a fresh HTTP connection, the embedding path where applicable, server work, transfer, decoding and ID validation. Local timing uses an in-process index. Replay reuses earlier calls and has no service latency. p50 and p95 are nearest ranks over timed calls. A small sample gives an unstable tail estimate.

- **nDCG@10** is the primary quality metric. Sum `(2^grade − 1) / log2(rank + 1)` over the first ten, then divide by the same score for the best possible ordering. Missing hits score zero.
- **MRR@10** averages the reciprocal rank of the first positive in ten, with zero on a miss. **Hit@1** counts a positive in first place. **Recall@10** divides hits by all judged positives. **Precision@10** divides hits by ten even when fewer are returned.
- Average repeats within each question, then weight questions equally. **mean_unique_top10** describes rank stability across repeats. One means each question produced the same ordered ten or shorter list every time.
- **Delta** subtracts the alternative's nDCG from hybrid on the same question. Positive favors hybrid. Wins, ties and losses use a `1e-10` tolerance. Resample entire projects, independent public queries or supplied groups with replacement 2,000 times. Each draw recomputes the question-weighted mean. The 2.5th and 97.5th percentiles give the exploratory interval. One group has no interval. These estimates describe query variation conditional on this corpus, model and host. They omit build variation and multiple-comparison adjustment.

## Your own judgments

Pass `--dataset /private/location/judged.json --suites custom`. Use a collection authorized for evaluation. Keep IDs and family names free of private text. The runner writes them to the results. A minimal shape follows.

```json
{
  "documents": [
    {"id": "d1", "text": "Keep return fares valid until the final train."},
    {"id": "d2", "text": "The platform closes after the last arrival."}
  ],
  "queries": [
    {"id": "q1", "text": "When does my ticket expire?", "gold": {"d1": 2},
     "group": "policy-a", "family": "paraphrase"}
  ]
}
```

Supply unique document IDs and unique query IDs. Each nonempty `gold` object maps eligible document IDs to integer relevance grades 1–5. Missing IDs receive no credit. `group` defaults to the query ID. `family` defaults to `custom` and must differ from `all`. Custom input supplies plain text to every strategy. Do not compare a one-question example as a statistically meaningful result.

For a confirmatory test, choose cases and a decision threshold before scoring. Hold out entire projects and future time windows. Have multiple people judge pooled results without knowing the strategy that retrieved them, resolve disagreements and check whether unjudged documents could change the ordering. Preserve the judgments for later versions. Use a new held-out set after tuning on these results.
