# Follow a decision into the code

[Home](../README.md) · [Quick start](../README.md#quick-start) · [Workbench tour](workbench.md) · [Code graph guide](code-graph.md)

Atlas Transit charges 275 cents per zone. A rider crossing two zones pays 550 cents. Someone proposes a price cap for longer trips. How do you give another agent the decision, the code it affects and a way to check the price?

By the end, you will have a conversation with the original fare policy, a versioned copy of the [five example files](../examples/atlas-transit) and an impact report you can reproduce in a separate directory. The exercise leaves the fare calculation unchanged. You can stop after [step 1](#1-keep-the-policy-with-the-decision) for a browser-only introduction.

## Before you start

- Open the [Workbench](http://127.0.0.1:8787/) on a test installation you control. If needed, follow the [quick start](../README.md#quick-start). The example writes real records on the selected server. Use the fictional files here.
- For steps 2–5, open a shell at the repository root and run `node --version`. Use Node.js 22 or later. The scripts need no package installation, model API key or connected agent.
- Keep three identifiers handy. The **thread ID** selects the conversation, the **workspace ID** selects a machine's file history and the **snapshot ID** fixes the exact revision to review. The steps below show where each one comes from.

## 1. Keep the policy with the decision

Open the `fares` conversation from the quick start. Starting fresh? Choose **New note**, enter `fares` under **Topic** and `Atlas fare review` under **Conversation Title**, then select the source agent. Enter *Keep the two-zone fare at 550 cents.* and choose **Save Memory**. Open **Conversations**. You can also find the message in **Search** using **Keyword FTS** and `550`, then choose **Open Thread**.

1. In **Attachments**, choose **Attach file**, select [fare-policy.md](../examples/atlas-transit/fare-policy.md) from the checkout and confirm **Attach file**. Open the file from the list. The separate paperclip beside a message links a file just to that turn.
2. Choose **Edit Handoff**. Fill in the four fields below. Press **Enter** or **+** after each decision and next step so it appears in the list. Choose **Save**.
3. Select a target agent and choose **Switch Agent**. The brief should show your **Thread ID**, price and open question. Save that ID. No agent runs automatically. If you have another connected client, ask it to [resume this thread by ID](mcp-protocol.md#example-handoff) and confirm the price.

| Handoff field | Example |
| --- | --- |
| Current Goal | Assess a fare cap on longer trips. |
| Summary | The policy covers one to six zones at 275 cents per zone. A cap is under discussion. |
| Key Decisions | Preserve the 550-cent two-zone fare. |
| Open Next Steps | Trace calculateFare and run the journey tests. |

Both **Switch Agent** and **Copy Handoff Prompt** attempt to copy the brief to your clipboard. On a real thread, check the [handoff privacy guidance](workbench.md#3-conversations) first.

The attachment travels with the conversation. To trace the policy's Markdown links to source files, include the same document in the workspace below.

## 2. Create a workspace with a complete baseline

The scripts default to `http://127.0.0.1:8787`. Confirm that `BRAIN_URL` points to the same installation as your browser. For another server use its **base URL**, without `/mcp`. In secured mode, supply a client key with MCP and API access through `BRAIN_API_KEY` in a dedicated client shell. [Keep the key separate from the Compose shell](deployment-security.md).

```sh
node scripts/check-brain.mjs
node --test examples/atlas-transit/tests/trip.test.js
```

Expect the discovery check to report **14 MCP tools** and **7 code graph modes**, followed by two passing Node tests. The tests cover a two-zone trip and rejection of a zero-zone trip. If either check fails, resolve it before uploading anything.

For a new exercise, create the project and register the machine workspace.

```sh
node scripts/brain-sync.mjs project create --name "Atlas Transit" --slug atlas-transit
node scripts/brain-sync.mjs workspace init --project atlas-transit --name "Fare review" --path examples/atlas-transit
```

Copy the **`id` from the workspace response**, the second command. If Atlas Transit already exists, use `node scripts/brain-sync.mjs workspace list --project atlas-transit` to find your previous workspace. If it already has the baseline, reuse its `last_snapshot_id` and continue to step 3. For a fresh start, initialize a new workspace under a distinct name.

In Bash or Zsh, replace the placeholder in the first line. In PowerShell set `$WS = 'your-workspace-uuid'` instead. Preview the files first.

```sh
WS='your-workspace-uuid'
node scripts/brain-sync.mjs push --workspace "$WS" --path examples/atlas-transit --all --dry-run
```

Check that `incremental` is `false` and the list contains **only** `fare-policy.md`, `package.json`, `src/fares.js`, `src/trip.js` and `tests/trip.test.js`. Inside a Git checkout, `brain-sync.mjs push` normally sends working-tree changes and would miss the unchanged example files. Here `--all` sends a complete baseline. It can include ignored files and removes stored paths absent from the upload. Use the example directory and an empty workspace.

```sh
node scripts/brain-sync.mjs push --workspace "$WS" --path examples/atlas-transit --all --message "Baseline fares"
```

Look for `files_synced` equal to `5`. Copy the full **`snapshot.id`** from the response. Set `SNAP` to that UUID in this shell. In PowerShell use `$SNAP = 'your-snapshot-uuid'`.

```sh
SNAP='your-snapshot-uuid'
```

In **Projects**, choose **Atlas Transit** and **Fare review**. Expand **src** in **Files** and open **fares.js**. The calculation multiplies the zone count by 275. **Changes** shows five additions on the first snapshot.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="screens/workspaces.png">
  <img src="screens/light/workspaces.png" width="100%" alt="Atlas Transit folder tree and the calculation in src/fares.js">
</picture>

## 3. Ask what a change would affect

Choose **Code graph**, search for `calculateFare`, select the symbol in `src/fares.js` and choose **Impact**. Or run the equivalent query.

```sh
node scripts/brain-sync.mjs impact --workspace "$WS" --file src/fares.js --symbol calculateFare --depth 5
```

The query uses the **latest** workspace graph. Compare the UUID on the first output line with `SNAP`. If another push changed it, check **Changes** before relying on this report. Here is the expected result on the unmodified example.

```text
2 direct · 1 indirect · 3 affected files · 1 test file
  [1] src/trip.js:3 planJourney
  [1] fare-policy.md
  [2] tests/trip.test.js
```

| Path | Evidence | Next action |
| --- | --- | --- |
| [src/trip.js](../examples/atlas-transit/src/trip.js) | `planJourney` calls `calculateFare` directly and returns `fareCents`. | Check the caller and preserve the unit. |
| [fare-policy.md](../examples/atlas-transit/fare-policy.md) | The policy links directly to the calculation. | Compare the proposed cap with the written requirement. |
| [tests/trip.test.js](../examples/atlas-transit/tests/trip.test.js) | The test reaches the calculation indirectly through `planJourney`. | Run both cases. Add a long-trip case once someone specifies a cap. |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="screens/fare-impact.png">
  <img src="screens/light/fare-impact.png" width="100%" alt="Impact report showing planJourney, the policy and the journey test">
</picture>

One test **file** contains two test **cases**. The graph identifies candidates to review. Its risk rating cannot tell you whether a business rule is correct. In larger projects, [aliases and callbacks can hide dependencies](../benchmarks/baseline.md#impact-analysis). Investigate partial results and run the relevant test suite even if a symbol has no reported callers.

## 4. Preview a change without writing it

With `calculateFare` selected, open **Rename**, enter `estimateFare` and select **Preview edits**. The sample produces three JavaScript edits in two files. Inspect the declaration, the import and the call. The policy still mentions the old name, and the test uses the public `planJourney` function. This explains why the impact report can include more files than a rename preview.

Choose **Cancel**. Applying a reviewed rename creates a new snapshot on Brain and requires admin access in secured mode. It leaves your checkout unchanged. See [rename safety and scope](code-graph.md#rename-a-symbol).

## 5. Reproduce the result in another checkout

Use a second machine or a separate directory on this one. On a new machine, start in a checkout of Neural Workbench, connect to the same server and set `WS` and `SNAP` to the saved UUIDs. Here `--snapshot` keeps the review on the original version even after someone pushes a new one.

### Recover just the policy

Use a new output filename. The preview reports the original size, snapshot and SHA-256. The actual download verifies the bytes and refuses to overwrite an existing file by default.

```sh
node scripts/brain-sync.mjs blob get --workspace "$WS" --path fare-policy.md --out ../fare-policy-review.md --snapshot "$SNAP" --dry-run
node scripts/brain-sync.mjs blob get --workspace "$WS" --path fare-policy.md --out ../fare-policy-review.md --snapshot "$SNAP"
```

Check that `blob_hash` matches the preview and the recovered document specifies 550 cents. This reads the versioned project copy. The original conversation attachment is still available in **Conversations**.

### Verify the complete snapshot

Choose an empty or new destination. A pull can overwrite files and apply deletions. Review the preview for five files and no deletions before continuing.

```sh
node scripts/brain-sync.mjs pull --workspace "$WS" --snapshot "$SNAP" --path ../atlas-review --dry-run
```

```sh
node scripts/brain-sync.mjs pull --workspace "$WS" --snapshot "$SNAP" --path ../atlas-review
node --test ../atlas-review/tests/trip.test.js
```

Expect `files_written` equal to `5` and both tests passing. Return to the original thread, use **Append Manual Turn** to record the result and choose **Append Turn**. Update the handoff summary with your workspace and snapshot UUIDs. Keep the 550-cent decision. Replace the completed next step with *Get the proposed cap and define the expected price for a six-zone trip.*

A teammate should now be able to identify the governing policy, pull exactly the revision you tested and distinguish what passed from what still needs a decision.

## Where to go next

- If the project tree is empty, compare the machine and workspace ID, check `files_synced` in the push response and refresh Projects. [Troubleshoot analysis](code-graph.md#troubleshoot-analysis) if the tree is present but links are missing.
- Rerun the impact command while watching [Analytics → MCP traffic](workbench.md#10-analytics). Find the `code_graph_query` call. The server keeps a rolling request history.
- Try [source extraction](code-graph.md#connect-documents-and-media) on a document, image or recording, or [build a two-step workflow](workflows.md#build-a-two-step-report).
- Sample records persist across restarts. Keep them for further exercises or remove only the example records from your test installation. Deleting a project removes all its workspaces and snapshots. Deleting a thread removes its memories and attachments.
