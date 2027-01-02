# Connector replay and record history

A connector can preserve every file it ever received and still give the wrong answer to “which file is current?” This suite measures both outcomes, alongside provenance, retry behavior and the cost of delivering records individually or in batches.

[Implementation](connectors.py) · [Local tests](test_connectors.py) · [Connector guide](../docs/connectors.md) · [Attachment API](../docs/reference.md#file-attachments)

## Delivery stream

Each group contains **18 deliveries, 16 distinct snapshots and 10 source identities**. An identity is the pair of a source and an upstream record ID. An independent stream of synthetic transport notices supplies the expected versions, text and raw file bytes. Files are 1,024 bytes with embedded NUL and non-UTF-8 bytes. The seed changes the bytes. Smoke runs one group, standard runs three and deep runs seven. More groups increase volume while keeping the same mix of cases.

| Case | Deliveries | What a reader should check |
| --- | --- | --- |
| Retry | The same record and attachment arrive three times. | The first successful delivery should be enough. |
| Edit | Revision 2 corrects the text in revision 1. | Is the original preserved? Can the reader see the correction? |
| Late delivery | Revisions arrive in order 1, 3, 2. | A current-state reader should return revision 3. |
| Collision | Two providers publish distinct records under the same external ID. | Owners, texts and files must stay separate. |
| Twins | Two IDs from one provider have identical text. | Can both records still be found? |
| Backfill | The producer resends the original text with a new file. | Can an importer add the file without duplicating the text? |
| Replace | The same filename gains different bytes. | Can a reader distinguish the new bytes from the historical original? |
| Rename | A file keeps its bytes and changes to a Unicode filename. | Is the current filename unambiguous? |

The harness submits one object at a time in `single`. In `batch` it splits the same stream at provider boundaries and every 200 items. Singleton chunks use a single object. It replays the entire sequence in order once per configured repeat, then sends only the old versions of the five edited records per group. The final probe can expose rollback even when complete replay converges. Replays are delivery attempts against the same persisted state.

## Competing designs

| Strategy | Persistence and read rule |
| --- | --- |
| `brain_custom` | Real custom JSON connectors map `data.id`, `data.title` and `data.text`. A stable external ID keeps the initial text. A retry can add a new filename or byte sequence to that same memory. The reader sees all files linked to it. |
| `brain_versioned` | The same API maps `data.version_id` as the ID. The sender supplies a composite key such as `late-0@3`. A client parses the persisted keys and selects the highest numeric revision per logical identity. |
| `sqlite_append` | Keep every delivery. Read the last arrival. |
| `sqlite_global_id` | Accept the first record for each external ID regardless of source. |
| `sqlite_body_hash` | Accept the first record per SHA-256 of body text, globally. Read the most recently inserted row for each surviving identity. |
| `sqlite_first` | Keep the first complete payload for each source and ID. |
| `sqlite_upsert` | Replace that payload whenever a different revision arrives. |
| `sqlite_max_version` | Replace the current row only for a higher source revision. |
| `sqlite_history` | Keep one row per source, ID and revision. Select the highest revision on read. |

The version-aware options require a reliable source revision and a reader that understands it. Workbench does not automatically infer a revision or supersede an earlier memory. The versioned comparison tests an integration convention on the existing endpoint. The lookup uses a scoped database audit over stored IDs. It says nothing about which version would rank first in semantic search.

Every Workbench combination uses fresh connector IDs. The verifier checks the source agent, configured name, source connector, stored external ID and record metadata, then lists and downloads the originals through REST. A synthetic unmapped field must stay out of the stored record. The SQLite alternatives use separate temporary files, synchronous FULL and one transaction per request. They store the supplied file data as JSON and decode it for verification.

## Understanding the columns

Quality fractions use a 0–1 scale. Counts and quality describe the state after initial delivery, before retries.

- `provenance` measures the fraction of expected source identities represented. `original_kept` requires a record under that identity with the original text and at least its initial files. It permits later additions.
- `latest_text` compares the selected text with the highest upstream revision. `latest_exact` also requires the exact set of filenames and bytes. One extra stale file fails the latter comparison.
- `history` measures the fraction of distinct source, ID, text and complete attachment combinations that can be recovered exactly. `file_recall` measures distinct source, ID, filename and byte combinations across all versions. Merging files onto one record can preserve every original while losing the association between a file and a particular revision.
- `rows_stored` and `files_stored` count logical rows and owned files. `replay_growth` measures the change in row count after complete replays. `replay_idempotent` compares persisted row IDs, origins, text, available versions and file names and bytes before and after complete replay. `stale_replay_idempotent` makes the same comparison across the final old-only delivery.
- `skips` and `replay_skips` count skipped **records** during initial and complete replay phases. A Workbench memory skip can still attach a previously unseen file. `requests` and `replay_requests` count calls, which can each contain many records.
- `write_ms` totals elapsed first-pass request time. `request_p95_ms` uses nearest rank. The JSON details retain individual timings, batch sizes and per-identity judgments. Two batches provide very little tail-latency evidence.

Latency includes payload construction and submission through acknowledgement. Workbench includes HTTP, run accounting, graph writes and database commits. Indexing can continue asynchronously. SQLite is an in-process policy comparison. Workbench shares its blob pool across trials, so later requests may reuse content. The two Workbench strategies swap order in the batch trial. Compare absolute times only in the context of each deployment.

## Independent checks on the real server

**Opt-in retention.** Custom JSON submissions explicitly include their attachments. The `retain_attachments` switch applies to saved provider syncs. A separate `email_mbox` connector syncs an inline multipart EML message with a stable Message-ID. The trial checks default retention off, opt-in on the existing message, exact replay, then disabling retention before changing the supplied binary. Expected file counts are 0, 1, 1 and 1. It checks that the original bytes stay unchanged, the same memory owns them, and encoded bytes do not leak into the memory text or metadata. `retention_ok` repeats that single result on Workbench rows. See `details.retention` for all four observations. No mailbox, provider endpoint or host file is accessed.

**Interrupted batches.** A missing mapped field in record two must reject both records before storage. A second request supplies malformed base64 in record two. Its file may be validated after record one has committed. The harness inspects committed rows after both failures, corrects the input, resends both records and checks exact recovery with the original committed IDs intact. `details.batch_failure` reports both HTTP statuses and the counts before and after retry. A successful recovery permits either atomic rejection or a persisted prefix on file decoding failure.

This workload assumes unique, monotonic revision labels for changed content and one writer per source. It does not model provider outages, simultaneous edits bearing the same revision, watermark pagination, deletions or authorization revocation.
