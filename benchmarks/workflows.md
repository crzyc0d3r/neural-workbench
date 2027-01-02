# Workflow scheduling

The [workflow experiment](workflows.py) asks when a graph of independently runnable steps improves elapsed time over a chain. Both variants run through the same live scheduler. This controls for the database, status events and request handling. The experiment isolates the effect of expressing independent work in the graph.

## Workloads

Every pair starts with one template and ends with a join that reads **every worker output by key** in generation order. The fan-out graph gives each worker a dependency on the first template. The chain adds an edge from each worker to its successor. Those extra edges also add upstream data to the stored input. The jobs themselves, database queries, initial template, join and expected answers are identical within each pair.

| Scenario | Per-worker operation | What a gain or loss can reveal |
| --- | --- | --- |
| transform | Interpolate a common input and an independent parcel number | Cost of scheduling and persisting very cheap steps |
| aggregate | Sum a generated integer series of about 150,000 rows in PostgreSQL | Cost of scheduling concurrent computation and of database contention |
| wait | Sum about 1,000 rows with one 25 ms PostgreSQL delay | Opportunity to overlap predictable waiting time |
| one_step | Render just the initial template | Approximate common overhead for a minimal end-to-end run |

The SQL cases use read-only queries on generated data in the disposable database. The delay is synthetic. No external API, agent CLI or model is invoked. The smoke scale uses three workers. Standard adds eight and deep adds sixteen. These widths cover both sides of the current [four-permit limit](../backend/src/taskgraph.rs). The harness shuffles scenarios by seed, swaps which strategy runs first on successive repeats, and never runs two workflows simultaneously. Graph creation finishes before timing starts.

## Reading a result

* **p50_ms** and **p95_ms** are nearest ranks from just before submitting the run through observing a terminal status. The client waits 5 ms between polls, so small differences can reflect polling jitter. **server_p50_ms** uses the persisted creation and finish timestamps. Keep the one-step reference visible. Subtracting it implies a constant overhead that this experiment cannot guarantee.
* **peak_scheduled** counts overlapping worker node intervals including time waiting for an execution permit. **peak_parallel** counts actual overlapping SQL statement intervals from PostgreSQL timestamps and is absent for template-only steps. Peak overlap is a maximum over repeats. Overlap can include time waiting on the database and does not imply simultaneous CPU use.
* **exact_fraction** requires completion, the expected set of steps, correct intermediate values, a correctly assembled join, and the same final output in the run record. The reference values use the arithmetic series formula or Python string construction. **order_errors** counts nodes whose timestamps violate their dependencies.
* Raw samples include durations, results, expected output and polling counts. The paired **chain_over_fan_out** ratio exceeds one when fan-out finishes faster. The harness withholds the ratio for invalid pairs. Small samples describe a particular run. Read the per-repeat spread before drawing conclusions.

Three additional runs test control flow separately. An invalid JSON template must fail, leave an independent sibling completed, and skip its child and a downstream join with the reason `upstream_failed`. Two diamond graphs take opposite router branches. In each the inactive side must report `branch_not_taken` while the active step and join still complete. Inspect `details.controls` for the observed states and `details.checks` for the combined integrity checks.

Run the scorer tests without Docker using `python3 -B -m unittest benchmarks.test_workflows` from the repository root.
