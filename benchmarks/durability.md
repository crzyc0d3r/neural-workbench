# Crash recovery after acknowledged writes

Would a service restart lose a decision that an agent has already seen confirmed? Can another agent immediately retrieve the final handoff and file? Does replay duplicate a turn or revert that decision? This trial compares three processes given the same write stream. A durable embedded database can match a service with a separate database on every shared correctness check.

| Strategy | Acknowledgement boundary | What survives the kill |
| --- | --- | --- |
| `brain` | Successful REST store response with one new memory ID | PostgreSQL and its files continue running. The benchmark lab kills and restarts only its Workbench app. |
| `sqlite_wal` | Child process returns the new ID after a transaction commits with WAL and `synchronous=FULL` | A new child opens the same temporary database, including its write-ahead log. |
| `sqlite_memory` | Identical child protocol and transaction, with an in-memory database | The new child starts empty. This negative control demonstrates what a replay could hide. |

The Python SQLite build needs FTS5. Both SQLite services store a single active thread, its latest handoff, an indexed text record and a binary attachment in one transaction per turn. Each has its own child process and database. The parent holds the expected responses and original inputs, never a connection to the embedded store.

[Implementation](durability.py) · [Offline tests](test_durability.py) · [File history comparison](storage.md)

## Trial design

The smoke run uses three turns and one crash, standard uses twelve turns and one crash, and deep uses two trials of 32 turns with distinct thread IDs, tokens and external IDs. Crash counts are independent of timing repeats. Every turn rotates the source agent and replaces all four handoff fields. Each carries a deterministic 2,048-byte binary attachment. A new external ID identifies each note.

1. Wait for earlier Workbench indexing to finish before generating traffic. Submit each turn sequentially and retain its acknowledged ID outside the service.
2. Request a hard kill immediately after the final acknowledgement, without a graceful shutdown, checkpoint or indexing barrier. Restart and wait for application health or the child’s ready signal.
3. Read the transcript, resume the handoff, search for the last turn’s unique keyword and read every attachment before submitting any retries. Workbench uses REST for the transcript, keyword search and raw downloads, plus MCP `memory_resume`. SQLite uses queries and FTS5.
4. Allow Workbench to drain its asynchronous queue. Check the count of ready, non-null vectors in just this thread through a separate SQL probe. SQLite has no embedding worker.
5. Resend the original requests in order and then resend the oldest one once more. Recheck the original identities, ordered content, handoff, files and keyword visibility. A retry of an old write must preserve the latest decision.

## Reading results

- Compare `retained` and `files_retained` with `acknowledged`. Matching a message requires its original ID, exact text and agent. File checks cover the owning memory ID, filename and SHA-256 digest. Missing or extra attachments fail the file check. `ordered` checks the complete ordered transcript and `exact` adds file fidelity.
- `handoff_ok` requires exact agreement on the last current goal, decisions, open steps and summary. `keyword_ok` requires the original final ID as the sole result. Both checks are independent of `exact`.
- `replay_idempotent` also requires every retry to return the original ID and signal a skip. Inspect `replay_skips`, `after_replay_count` and the per-trial details to diagnose failures. A volatile store can regain the right count with new IDs after losing every original.
- `initial_ready` counts ready statuses at the first transcript read. `ready_after_drain` requires actual vectors as well. A full first count is possible. The workload does not force an embedding job to be in flight at kill time.
- `restart_ms` spans the kill request through readiness. `verification_ms` measures the first read pass. `crash_to_drain_ms` includes both plus the Workbench queue wait, excluding the SQL audit. The details include raw per-write `ack_ms` samples. The service uses HTTP, container lifecycle and health polling. SQLite uses local pipes and a Python process. Treat these times as observations for each deployment arrangement.

The failure boundary is loss of an application process. Database-server crashes, host resets, power loss, storage corruption, concurrent retries and unacknowledged requests require separate experiments. With only one or two crashes per run, this is a deterministic regression check and gives no statistical estimate of a rare loss rate.
