# Which files and tests does a change affect?

[Workbench overview](../README.md) · [How impact analysis works](../docs/code-graph.md) · [Generator and scoring](code_graph.py) · [Independent executable check](test_code_graph.py)

The question is whether an engineer can select the right files to inspect and the right tests to run after changing one function. A strategy can identify every relevant test while also sending the engineer to many unrelated ones. Compare missed tests and unnecessary reviews separately.

## Workload

Each run creates two isolated workspaces, Python and JavaScript. The program is a transit pricing library. Public functions return integer amounts. Positive consumers add one to the sum of their inputs. Increasing the base price from 275 to 276 changes every true dependent's return value. The test modules are executable probes. A test is affected if it would observe a different result at its entry point or would fail to import after a deletion.

The generator records the affected paths when constructing each case, independently of the search methods. No method receives the expected paths. Each case also includes an unrelated test. Random, seed-derived suffixes keep cases independent in a shared workspace. The generator shuffles paths and query order and varies chain length and branch count.

| Scenario | What changes | What can go wrong |
| --- | --- | --- |
| Direct | A test calls the function itself. | Even a direct caller disappears. |
| Chain | Four to nine successive wrappers sit before the test. | Short searches miss the test. |
| Diamond | Rail and bus prices feed the same planner. | A path appears twice or one branch disappears. |
| Fan-out | Five to twelve routes each have a consumer and test. | A display limit hides dependents. |
| Alias | An import renames the pricing function. | A literal call search loses the binding. |
| Callback | A caller stores the imported function in a local variable before invoking it. | The call uses a different name. |
| Homonym | An unrelated legacy module defines a function with the same name. | A name-only method selects legacy tests. |
| Sibling | The same file also exports a currency function to unrelated clients. | File-level propagation overestimates impact. |
| Unused | Only a different module's same-name function is called. | No file should change. Any suggestion is a false alarm. |
| Deletion | A snapshot removes the entire pricing module. Its importers are still present. | An index over current files loses historical references. |

Smoke uses one version of each scenario per language, standard uses three and deep uses eight. This gives 20, 60 and 160 change targets respectively. Repeated timings do not create additional accuracy samples. Most variants share the same construction, so the effective number of independent patterns is much smaller than the target count.

## Competing approaches

| Strategy in results | Information available | How it selects files |
| --- | --- | --- |
| `text` | Current source files and the original symbol name | Scan for whole-word occurrences, including comments and imports. A direct match does not trigger a second search. |
| `imports` | File paths and a precomputed reverse import graph | Follow all importers transitively from the target file. |
| `bindings` | A precomputed graph of imports and direct calls | Resolve named import aliases and trace calls backward, distinguishing different exports. Python uses its standard AST. A small JavaScript recognizer supports the generated grammar. |
| `brain-symbol` | A synced workspace, path and symbol | Use MCP `code_graph_query` in `impact` mode with the file and symbol specified. |
| `brain-file` | The same workspace and proposed changed path | Use `changes` mode with `changed_paths`. This more conservative question can reach unrelated exports in the same file. |
| `brain-delta` | Parent and current snapshot | Use `changes` mode with `base_id` after each actual removal. Compare to the first three strategies on deletion cases only. |

The local indexes are built from source before deletion, preserving relationships an engineer could have cached from the previous revision. Every deletion is evaluated against its own immediately preceding snapshot. The removed file is absent from the text scan. Historical snapshots and locally cached indexes receive equivalent baseline inputs. A stale response, an unexpected deletion, a failed request, or a change of results between repetitions fails the run. An unresolved symbol yields an empty prediction.

Both live impact queries request 12 hops and 150 nodes. These limits cover the generated positive paths. An incomplete result remains in the score and is flagged under `truncated`. Test predictions for Workbench come from its own affected-test list. All local methods identify tests by the fixture convention `test_*`.

## Reading results

A row groups a single strategy, scenario and language. Every path counts at most once per target. Files include tests but exclude the change target. The separate test score is a second view, so adding file and test counts together would double-count tests.

- **Precision** measures how often a suggested file actually changes behavior.
- **Recall** measures how many true dependents the strategy finds.
- **F1** equals `2 TP / (2 TP + FP + FN)`. Counts are summed across targets before division. When both sets are empty, all three metrics are one. When only one set is empty, all three are zero by convention. Inspect the unused case separately for false alarms.
- **Latency** uses nearest-rank p50 and p95 of client wall time. Each method receives one untimed warm-up per target. Timed methods run in shuffled order. Percentiles from very few samples are descriptive only.

The result's `details` array preserves each target, expected and predicted files and tests, flags and individual timings in milliseconds. `setup` records corpus hashes and sizes, combined local index construction time, and Workbench push time. The push includes transport, parsing and persistent snapshot creation. The local indexes are volatile and share a single pass. MCP timings include an HTTP round trip, database access, graph construction, traversal and decoding. In-process alternatives operate on data already in memory. These costs describe the observed client experience under those conditions. They cannot isolate the cost of an algorithm or predict production throughput.

## Check the labels independently

Run the following from the repository root with Python 3.11+ and Node.js 22+. Node enables the JavaScript audit. The Python checks run without Node.

```sh
python3 -m unittest benchmarks.test_code_graph -v
```

For a fixed audit seed, the test writes only generated fixtures to temporary directories and executes them in fresh language runtimes. It changes one price or removes one file at a time, reevaluates **every** module entry point and compares actual differences to the recorded labels. The check also verifies broken imports resolve to the intended deleted path. Test code never executes a user's workspace.

## Limits on conclusions

These are small, deterministic, side-effect-free programs. They specifically exercise naming and dependency patterns. They do not model every JavaScript or Python construct, build system, dynamic plugin, language server, test suite or repository size. The binding baseline knows the fixture grammar. The mutation check validates one fixed seed, while other seeds use the same generator. A perfect score here would justify trying a strategy against held-out repositories with real change histories. It cannot establish that every production dependency will be found. Never discard tests based only on these scores.
