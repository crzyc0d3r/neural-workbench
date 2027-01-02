# Write visibility and agent handoffs

The [continuity workload](continuity.py) tests two different promises. Can writers get back to work before embeddings finish? Can a new agent recover the latest decisions from a compact thread state?

## What a write finishes

Each paired batch sends the same messages to fresh threads with the same degree of contention. In **serial** one client writes one thread. In **shared** multiple clients write one topic and thread. In **separate** every client writes a different topic and thread. Each client issues the next request as soon as the policy releases it. The order of contention scenarios is seeded and the order of policies reverses between repeats.

| Scale | Concurrent clients | Writes per batch | Neutral messages in a handoff |
| --- | ---: | ---: | ---: |
| smoke | 2 | 4 | 3 |
| standard | 4 | 12 | 8 |
| deep | 8 | 32 | 44 |

* **async_ack** releases the client after the memory POST returns. The database transaction commits before this response.
* **wait_visible** calls the same POST, then reads that thread until the matching memory reports a ready vector. This tests the cost of a client requiring ready embeddings, including transferring the whole thread and a 10 ms backoff between probes. It cannot estimate what model inference inside a database transaction would cost.

Compare **p50_ms** and **p95_ms** (nearest rank across releases) with **ack_p95_ms** (POST only). **throughput_s** divides successful requests by total wall time through the last release across batches. **ready_s** uses the longer interval through the first observed empty memory *and* graph queues. **drain_ms** averages that additional observation delay per batch. Both strategies use the same status poll with a 10 ms backoff. **pending_fraction** counts pending or processing memories at the first global status probe after release, divided by writes. A small batch can already have drained. Use an isolated instance and avoid unrelated writers. Mock embeddings check the harness only.

The raw batches include per-request durations, probe counts and server-side row age at the ready update. PostgreSQL timestamps approximate worker delay and include transaction time. Database validation runs after timing. It checks all returned IDs, content, source, thread, contiguous zero-based positions, order within each writer, presence of vectors and final readiness. Concurrent writers can legitimately interleave. A separate simultaneous REST and MCP redelivery tests exactly one insert and the same ID in every response. A private and public pair share a topic and keyword. Default resume must choose the public thread, and keyword recall must add the other only when private results are requested.

## What survives a context budget

Each synthetic thread has six decisions and two amendments from rotating agents. The fixture chooses final answers before submitting text. Amendments fall inside, across and outside a four-message window in successive standard repeats. **Maintained** writers supply the full current list on every decision. **Stale** writers stop after the initial six. **Delta** writers submit only the changed key even though the API replaces the whole list.

| Strategy | Context sent to the scorer |
| --- | --- |
| last_four | Latest four attributed messages from MCP resume |
| transcript | All attributed messages from the thread endpoint |
| handoff_fields | The saved decision list from MCP resume |
| handoff_plus_recent | That list followed by the four latest messages |
| markdown_brief | The full server-rendered handoff brief including provenance and graph links |
| event_reducer | A client reads the full transcript and keeps the latest explicit value of each key |

The same reader applies the last visible `SET key=value` for each key. These are literal decision records. No language model infers unstated answers. The 192-byte and 1,024-byte limits keep a contiguous suffix of complete UTF-8 lines, charging separators. Budget 0 means unlimited. This truncation rule can drop the front of long summaries. **mean_bytes** measures context passed to the reader, excluding HTTP envelopes and upstream processing. The reducer needs all historical text and the writers of complete fields must maintain that state themselves. Both incur work outside this budget.

**decision_recall** counts correct latest values across all requested keys. **stale_fraction** counts answered keys with superseded values on the same denominator. Missing answers contribute to neither. **exact_fraction** is the fraction of entire threads with all answers correct. Decisions in one thread are correlated. Treat threads as the unit of replication. Raw histories include gold values, missing and stale keys per strategy, source attribution checks and request durations. The fixtures measure retention under explicit update rules. They do not establish accuracy on unconstrained prose or the cost of generating a trustworthy summary.

Run the scorer tests without Docker using `python3 -B -m unittest benchmarks.test_continuity` from the repository root.
