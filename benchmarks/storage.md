# File history benchmark

Compare storage models for a client that needs to publish a sequence of snapshots, recover any historical file and read byte ranges. Each strategy must reproduce the same originals after deletion, replacement and reversion. The benchmark records failures alongside resource use.

[Implementation](storage.py) · [Offline tests](test_storage.py) · [Workbench file API](../docs/reference.md#file-attachments)

## Questions to test

- How much upload traffic does an incremental push avoid when most paths stay unchanged? What happens when nearly every path changes?
- Does a whole-file content address still save space after tiny edits to large assets? Would a chunk index help?
- How much of a measured saving comes from deduplication, how much from compression, and how much metadata must the chosen layout maintain?
- Can every approach recover the same byte sequence across the full retained history? Does a partial read still work across a chunk boundary?

## Implementations

All seven strategies take compact JSON with an identical path list and bytes for a given push policy. Every version is written before the first historical read.

| Strategy | Ingestion and retained state | Read path |
| --- | --- | --- |
| `brain_full` | A new workspace on the isolated server. POST every active file with `incremental: false`. | GET a file from an explicit snapshot. Use HTTP Range for slices. |
| `brain_incremental` | A second workspace on the same server. POST changed files and explicit deleted paths. | Same Workbench HTTP endpoints. |
| `linked_files` | Materialize a directory per version. Hard-link unchanged files to their predecessor. Sync files and directories and publish with a rename. | Open a file by revision and path. Seek for ranges. |
| `sqlite_full` | Persist all active file bodies in each revision. | Look up a path and revision, using SQL substring for ranges. |
| `sqlite_cas` | Append path changes and deletion markers. Store whole files once by SHA-256. | Look up the latest change at or before the chosen revision and follow its object ID. |
| `sqlite_zlib` | Same as whole-file content addressing, with zlib compression of each object. | Inflate the entire object, even for a small slice. |
| `sqlite_chunk` | Split changed files into fixed 4 KiB blocks. Record an ordered list of block IDs and keep identical blocks once. | Fetch the consecutive blocks intersecting the range, then trim to the requested bytes. |

SQLite uses a separate file for each design, a rollback journal, synchronous FULL and one transaction per push. The directory design requires a Linux filesystem supporting hard links and directory sync. All temporary paths belong to the benchmark.

## Workload matrix

| Scale | Generated assets | Revisions | Bytes per asset |
| --- | ---: | ---: | ---: |
| Smoke | 4 | 4 | 8,192 |
| Standard | 10 | 6 | 16,384 |
| Deep | 24 | 12 | 32,768 |

Every initial version also contains an empty file and UTF-8 text with CRLF. A path with Unicode, a space, a plus and a hash is deleted in the second version, replaced in the third and reverted in the fourth. The five histories vary what happens to the other assets.

| Scenario | Mutation |
| --- | --- |
| `sparse` | Rewrite one randomly selected file per revision. |
| `rewrite` | Replace every ordinary asset with new pseudorandom bytes. |
| `duplicates` | Give many paths exactly the same payload and change their shared value each revision. |
| `compressible` | Repeat 32-byte patterns inside each file. This favors compression and fixed-block sharing. |
| `patch` | Flip one bit at a seeded byte position in each ordinary asset. |

The generator stores expected bytes independently in memory. It derives each upload from adjacent original states. The verifier shuffles the union of all paths at all revisions, checks missing versus empty, compares entire byte sequences and asks for up to two slices per nonempty file. One crosses a block boundary and one ends on the final byte. A missing file is successful only when the reference says it is absent. A wrong HTTP status other than a missing file aborts the run. Additional repeats resample a fixed subset size of four probes per revision from the whole history. They measure warm-path variation. To vary write workloads run the suite again with independent seeds.

## Read the result

- **Correctness** is the fraction of exact matches over full reads, absent-path checks and ranges including repeat probes. Review errors before ranking resource use. Details include the ordered probes, errors and timing samples grouped by operation.
- **Logical bytes** sum all active files across all revisions. **Unique bytes** sum distinct whole files once. **Dedup ratio** is the fraction of logical history avoided before explicit compression. A value of 0.70 means 70% avoided. **Stored payload bytes** use the encoded object sizes after an explicit codec, excluding object keys and manifests. PostgreSQL can also compress data internally.
- **Transfer bytes** include the exact compact JSON request bodies with base64 for binary data, excluding HTTP headers, responses, transport encryption and replication. The local baselines consume those same bodies in process. This isolates the cost of the sync protocol.
- **Allocated bytes** use two different scopes. Workbench reports the change in total PostgreSQL relation size for blobs, snapshots and current workspace files, including indexes and TOAST. Both API rows show the same shared delta. Count it once. Free pages may be reused, and graph tables and logs are outside the measurement. The independent local stores report 512-byte allocation units on disk, with one count per inode. Allocation comparisons depend on filesystem and database history.
- **Latency** uses a monotonic clock, from submission of an encoded body to acknowledgement, or from read request to returned bytes. It excludes fixture generation, body serialization, checking and accounting queries. Brain includes an HTTP connection, server processing, code indexing and a database commit. Background embeddings can continue after acknowledgement. SQLite and the directory tree have local persistence costs only. Timing is diagnostic across service boundaries. It cannot establish end-to-end superiority for a missing service layer.

For each revision the harness shuffles strategy order and alternates which Workbench workspace submits first. Workbench shares its object cache globally, so one workspace can reuse the other's blobs. The first large baseline can still bias absolute latency. Each strategy sees the same read order. No store gets an explicit cache flush. With few revisions, p95 can be the slowest single write. Record the backing filesystem, available memory and repeated runs before drawing production conclusions.

This suite targets single-writer immutable history. See [crash recovery](durability.md) for process loss after committing memory attachments. Concurrent conflict handling, encryption, multitenancy, cloud object store throughput and very large streamed media require separate experiments.
