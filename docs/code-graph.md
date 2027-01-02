# Working with the code graph

[Home](../README.md) · [Workbench](workbench.md) · [MCP options](mcp-protocol.md#code-analysis) · [REST endpoints](reference.md#projects-workspaces-and-code)

Use **Projects → Code graph** to answer questions about a specific checkout. Try the [Atlas Transit tutorial](tutorial.md) with the [included project](../examples/atlas-transit). For example, before changing a fare calculator, find the handlers and tests that call it. After the edit, compare snapshots to check for removed symbols with remaining callers. A design document can link to the same function, giving the reviewer a way to find its business rules.

## Build a usable index

Choose the project and machine in **Projects**. The graph uses the files in that workspace's latest snapshot and its indexed sources. Registering a local path doesn't upload the directory. A second checkout has a separate graph, even if both workspaces belong to the same project.

Run the examples from the Workbench repository or the extracted [agent kit](agents.md). The commands below assume a local Git checkout in `../atlas`. Set `BRAIN_URL` to the server's base URL and, in secured mode, set `BRAIN_API_KEY` in your shell. If the project already exists, skip creation and find the workspace UUID with `node scripts/brain-sync.mjs workspace list`.

```sh
node scripts/brain-sync.mjs project create --name Atlas --slug atlas
node scripts/brain-sync.mjs workspace init --project atlas --name "Atlas laptop" --path ../atlas
```

Assign the new workspace UUID to `WS`. For a complete first snapshot use a directory containing **only files you intend to share**. Review the paths, byte sizes and binary flags before sending anything.

```sh
WS='replace-with-workspace-uuid'
node scripts/brain-sync.mjs push --workspace "$WS" --path ../atlas --all --dry-run
```

**A full push replaces the active file set.** It can include Git-ignored files such as credentials. The scanner skips [specific directory names](../scripts/brain-sync.mjs) and refuses symlinks. If the preview includes private files, prepare a [clean export of the intended tree](agents.md#build-a-workspace-from-a-checkout) and preview that directory instead. After review, repeat the command without `--dry-run`. Outside Git, a push is always a full replacement.

Inside Git, omitting `--all` sends working-tree changes and deletions. A clean checkout contributes no files in this mode. If you switched branches or committed between pushes, check **Files** against the current checkout before relying on the index. A fresh reviewed full snapshot can cover missing committed changes.

The [static parser](../backend/src/code_parser.rs) recognizes JavaScript, TypeScript, Python, Go, Rust and SQL declarations. SQL has no call-site pass. Binary files, unsupported languages and files larger than 2 MiB can still appear in the file tree without a symbol index. Individual stored files can be up to 64 MiB. The entire encoded push must also fit the server's request limit.

## Explore a workspace

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="screens/code-graph.png">
  <img src="screens/light/code-graph.png" width="100%" alt="Workspace code graph with files, links and the inspection panel">
</picture>

| Question | Where to look | How to interpret it |
| --- | --- | --- |
| Where should I start? | **Overview → Most connected files** or **Communities** | A hub has many links. Communities group related files. The groups can change after a push. |
| Which declaration is this? | Search, select the file or symbol, then **Context** | Review the path, line and immediate incoming and outgoing links. Open the source line to verify a match. |
| What uses this? | **Impact** | Follow incoming relationships from the selected file or symbol. |
| What does it rely on? | **Dependencies** | Follow outgoing relationships. Choosing a file keeps this traversal at file level. |
| How do two nodes connect? | **Trace** and a destination | Find a shortest directed path within the depth limit. Try reversing the endpoints if the direction is unclear. |
| How might a request travel? | **Flows** or a selected node's **Call flows** | Walk representative static calls from inferred entry points or the chosen node. The view marks merges, cycles and depth limits. |
| What did this edit affect? | **Snapshot impact** | Compare the latest snapshot with its parent or a selected earlier snapshot. The first snapshot counts all files as additions. |

The graph infers some calls from names and imports. Dynamic dispatch, runtime registration, external code and unresolved aliases can leave gaps. Check the evidence on each edge and validate important paths in tests.

## Find the impact of a change

1. **Before editing**, search for a symbol such as `calculateFare` in the intended file and choose **Impact**. Direct dependents are one edge away. Indirect dependents are two or more hops away. Use the depth selector to explore 1–12 hops, starting at three.
2. **After a push**, open **Changes**, select an earlier **From** snapshot, leave **To** on the latest, and choose **Analyze impact**. This action requires a nonempty comparison ending at the current head. Snapshot impact compares content hashes, then traces dependents of the changed files against the current graph.
3. Check **Changed symbols**, **Upstream entry points** and **Affected tests** when present. For example, if an API handler still calls a removed calculator, inspect the call site and include a request-level test as well as a calculator test.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="screens/code-impact.png">
  <img src="screens/light/code-impact.png" width="100%" alt="Why this rating and the affected files and tests for a change">
</picture>

Open **Why this rating?** for the evidence. The [rating rules](../backend/src/code_intelligence.rs) run in this order.

| Rating | Evidence |
| --- | --- |
| Unknown | No starting node matched. Check the workspace, relative path and latest push. |
| High | A reference to removed code remains, at least five direct dependents exist, or the traversal reaches at least ten affected files. |
| Medium | At least one direct dependent, more nodes beyond the chosen depth, unmatched paths or a partial scan. |
| Low | The search matched a starting point and found none of the conditions above. This applies only to indexed relationships. |

**Affected tests** suggests files by path and symbol name. Run them yourself. Direct and indirect counts measure distinct dependent nodes. Several callers can share one file. Counts are computed before the display limit. **Show more** expands a partial graph to 150 nodes. **Export this analysis as JSON** saves the current response, including its snapshot IDs, evidence and completeness indicators.

For automated review, inspect `truncated`, `impact.depth_limited`, `impact.unmatched_paths`, `stats.ambiguous_calls`, `stats.skipped_files` and `skipped_diffs`. Symbol comparisons share a 24 MiB budget across changed source pairs, smallest first. Larger changes still receive file-level analysis. Responses include up to 100 suggested test files, 20 upstream entry points and 150 changed symbols.

### Choose a test set

Treat a symbol query as a starting point. Compare it with a second query in **Changes** mode using the affected file path. Review tests returned only by the file query. Inspect import aliases, callbacks and callers of sibling exports. When those two results disagree, include the disputed paths in the review and run the wider suite before merging.

In the [measured example](../benchmarks/baseline.md#impact-analysis), symbol impact selected 78 of 90 affected tests and missed aliases and callbacks. File impact selected all 90 plus six unrelated tests. The benchmark uses generated Python and JavaScript programs. An empty list in a real project still needs an independent check.

## Check local Git changes

Use the same workspace and local root you indexed. The examples show separate ways to select a change.

```sh
node scripts/brain-sync.mjs impact --workspace "$WS" --path ../atlas
node scripts/brain-sync.mjs impact --workspace "$WS" --path ../atlas --staged
node scripts/brain-sync.mjs impact --workspace "$WS" --path ../atlas --since main --json
node scripts/brain-sync.mjs impact --workspace "$WS" --file src/fares.js --symbol calculateFare --depth 5
node scripts/brain-sync.mjs impact --workspace "$WS" --snapshot
```

The first command sends changed paths relative to the selected directory, including untracked files and both sides of moves. It sends no file contents. Brain projects up to 5,000 paths onto the synced graph and reports unindexed paths. Push the updated code to discover new calls.

Use `--staged` for the Git index and `--since` to change the Git revision used for comparison. For a stored comparison, `--snapshot <base-id>` accepts a Brain snapshot UUID and `--snapshot` alone selects the parent. If a symbol name is ambiguous, add `--file` or use `--node` with its graph UUID.

An agent can perform the same path-only check with [`code_graph_query`](mcp-protocol.md#code-analysis). For a stored comparison replace `changed_paths` with `base_id` or omit both fields for the parent.

```json
{"workspace_id":"<workspace UUID>","mode":"changes","changed_paths":["src/fares.js","tests/trip.test.js"],"depth":5}
```

## Rename a symbol

1. Search for a JavaScript, TypeScript or Python symbol and check its file and declaration line.
2. Choose **Rename**, enter a new identifier, and select **Preview edits**. Review each file and any warnings. The preview shows before and after lines, falling back to individual edits for lines over 400 characters.
3. Choose **Apply rename** to create one workspace snapshot. In secured mode, this step requires admin access. If the head changed after preview, the server rejects the stale request. Preview again and review the new edits.
4. Review **Changes** and **Analyze impact**. Applying updates Brain only. Use the new snapshot UUID as `SNAPSHOT` below to preview a pull into an empty directory. After inspection, repeat without `--dry-run`, compare the files with your checkout and run the affected tests. Pull can overwrite local files and apply deletions.

```sh
node scripts/brain-sync.mjs pull --workspace "$WS" --snapshot "$SNAPSHOT" --path ../atlas-review --dry-run
```

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="screens/code-rename.png">
  <img src="screens/light/code-rename.png" width="100%" alt="Rename preview with a declaration, imported references and call sites">
</picture>

The index accepts identifiers up to 128 ASCII characters. Use letters, digits or underscores, with no leading digit. JavaScript and TypeScript can also use `$`. Choose a different name if the worker reports a collision or a reserved word.

TypeScript's language service resolves JavaScript and TypeScript bindings in a virtual file tree. The Python worker uses the standard library AST and scoped imports. Neither worker runs the synced project. Review dynamic lookup, string-based exports, dependencies outside the snapshot and ambiguous references separately. Other languages still support graph inspection. The workers reject oversized input above 4,096 files or 16 MiB per language family and plans over 10,000 edits.

If the [TypeScript worker](../backend/src/rename.cjs) cannot follow an alias, check the synced `tsconfig.json` or `jsconfig.json` and the imported file. The [Python worker](../backend/src/rename.py) may ask for explicit imports or manual review of special methods and dynamic assignments. Resolve those cases in the checkout, push the changes and preview again.

For MCP, pass a symbol graph ID from `code_graph_query` to `code_rename`. The default operation is a preview.

```json
{"workspace_id":"<workspace UUID>","node_id":"<symbol UUID>","new_name":"estimateFare"}
```

Only after explicit approval, apply a reviewed preview using the same arguments with `"apply":true` and `"expected_snapshot_id":"<preview snapshot_id>"`. The return value includes `new_snapshot_id`.

## Connect documents and media

Choose the storage behavior first.

- **Keep the original and index it.** Upload the file under **Projects → Files** or use [`blob put`](agents.md#working-with-files), then choose **Index synced file** in **Files**. A changed or deleted file makes the previous extraction stale. Brain keeps the stale text for review and excludes its links until you index the current file.
- **Keep extracted text only.** Choose **Code graph → Sources → Add source**. Upload files or choose **Paste text or transcript** and give the source a relative path with a supported extension. This library belongs to the workspace and is separate from snapshot history.
- **Scan existing prose automatically.** The graph also reads up to 128 synced prose files in path order with a 4 MiB scan budget. Explicitly index important documents if the automatic scan misses them.

| Input | What Brain reads |
| --- | --- |
| Markdown, text, reStructuredText, AsciiDoc, SRT and VTT | Text, headings, links, code names and phrases such as `Planner depends on Router` |
| PDF | Text from up to 128 pages, with OCR for up to 12 pages that have no text |
| PNG, JPEG, WebP and TIFF | English OCR, plus an optional locally configured visual description |
| WAV, MP3, M4A, OGG and FLAC | Local speech recognition for up to 15 minutes |
| MP4, MOV, MKV and WebM | Embedded subtitles when readable, otherwise speech recognition from the audio track |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="screens/graph-sources.png">
  <img src="screens/light/graph-sources.png" width="100%" alt="A source inspector with exact line references and links to symbols">
</picture>

Open a source, then click a line number to review its extracted text. Click an endpoint to open that node in the graph. **Extracted** identifies explicit structure, **resolved** links a reference to a known name or path, and **inferred** marks a proposed relationship. Check OCR, speech and model-generated descriptions against the original before relying on them.

An agent can call `code_get_source` with only `workspace_id` to list explicit sources and extraction capabilities. Call it again with the same `workspace_id` and the asset's `id` to inspect text, provenance and evidence. For a synced original, use [`code_get_file` byte pages](mcp-protocol.md#reading-file-bytes) with the workspace path.

For extraction alone, use the following command. The destination defaults to the file name. Use `--as` to set a relative path.

```sh
node scripts/brain-sync.mjs source --workspace "$WS" --file ../atlas/plan.pdf --as docs/plan.pdf
```

A new source at an existing path replaces that extraction. Removing a source leaves any synced file intact. Each workspace can hold 128 explicit sources and 8 MiB of extracted text. Each upload accepts up to 24 MiB of binary data or 256 KiB of UTF-8 text, subject to the server's HTTP request limit. Extracted output may be truncated to 256 KiB. A large recording can be stored successfully and still exceed the extraction budget. Split it or supply a transcript.

## Runtime setup

The Docker image includes Node, TypeScript, Python, Poppler, Tesseract, FFmpeg and a local [whisper.cpp](https://github.com/ggml-org/whisper.cpp) CLI with the tiny English model. To use a compatible multilingual model, place a ggml model in the mounted models directory and set `BRAIN_WHISPER_MODEL` to its container path.

For a native Linux build, install frontend dependencies with pnpm, use Node 22 and Python 3, and install `util-linux`, `poppler-utils`, `tesseract-ocr`, `tesseract-ocr-eng` and `ffmpeg`. Set `BRAIN_WHISPER_MODEL` and, if necessary, `BRAIN_WHISPER_CLI` for speech recognition. A standalone server can use `BRAIN_TYPESCRIPT_LIB` to locate the installed TypeScript compiler. The source library reports available extractors.

Optional vision is off by default. Set `BRAIN_VISION_MODEL` to an installed local Ollama vision model to send images to the configured Ollama host. `BRAIN_VISION_URL` defaults to `http://127.0.0.1:11434` for native builds and `http://host.docker.internal:11434` in Compose. Use a trusted HTTP base address without credentials, a custom path or query parameters. The server accepts loopback or private IP addresses, `localhost` and `host.docker.internal`. It appends `/api/generate` itself. Vision availability in the UI indicates configuration. The extraction method on each source shows which tools produced text. A failed vision request can fall back to OCR.

## Troubleshoot analysis

| Symptom | Next check |
| --- | --- |
| Empty graph or missing callers | Verify the workspace and snapshot ID. Check that both caller and callee are present in **Files**. If you only pushed changes, add a reviewed baseline. |
| A link looks wrong | Open the evidence line and inspect aliases and similarly named declarations. Compare with **Context**. A phrase in a document is weaker evidence than an explicit import. |
| Missing or partial extraction | Check the capabilities shown under **Sources**. The binary extraction timeout is three minutes. Try a shorter file or paste a transcript. When a batch partially succeeds, retry only the files that failed. |
| Rename unavailable | Select a current JavaScript, TypeScript or Python declaration. Check worker availability, syntax errors and family size. If the workspace changed, request another preview. |
| A client lacks `code_rename` or `code_get_source` | [Check discovery and refresh the client](agents.md#refresh-installed-agents). Confirm the agent is connected to the intended Brain server. |
