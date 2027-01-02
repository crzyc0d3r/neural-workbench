# Follow a decision into the code

[Home](../README.md) · [Quick start](../README.md#quick-start) · [Workbench tour](workbench.md) · [Code graph guide](code-graph.md)

Atlas Transit is considering a price cap on longer journeys. The two-zone fare must stay at 550 cents. How would you hand that requirement to another agent, identify the code that implements it and find a test that protects it?

This exercise uses the [small Atlas Transit project](../examples/atlas-transit) in this repository. It creates a thread, a project and a workspace on **your selected Brain server**. It requires Node.js 22 or newer, a running Workbench and a shell. No npm install, paid model or connected mailbox is needed.

## 1. Keep the policy with the decision

If you followed the quick start, open your `fares` conversation. Otherwise, choose **New note**, use `fares` as the topic, enter *Keep the two-zone fare at 550 cents* and choose **Save Memory**. Find it in **Conversations**.

1. Choose **Attach file** and select [fare-policy.md](../examples/atlas-transit/fare-policy.md). Open it from the attachment list to check the original. The paperclip on an individual message links a file specifically to that turn.
2. In **Edit Handoff**, set the goal to *Check how a fare cap would affect longer trips.* Keep the two-zone price under decisions. Add *Trace calculateFare and run the journey tests* to the next steps. Save the handoff.
3. Choose another agent and **Copy Handoff Prompt**. You can inspect this prompt even without another client installed. When using an MCP client, check that the resumed thread contains the decision you just wrote.

A thread attachment keeps the policy with the discussion. In the next step you will also include the document in the project snapshot, so its Markdown links can help with impact analysis.

## 2. Create a workspace with a complete baseline

Run these commands from the repository root. The scripts default to `http://127.0.0.1:8787`. Check `BRAIN_URL` before continuing if you have used another installation. For secured access, supply `BRAIN_API_KEY` in a dedicated **client** shell. Keep it out of the shell you use to start Compose.

```sh
node scripts/check-brain.mjs
node --test examples/atlas-transit/tests/trip.test.js
node scripts/brain-sync.mjs project create --name "Atlas Transit" --slug atlas-transit
node scripts/brain-sync.mjs workspace init --project atlas-transit --name "Fare review" --path examples/atlas-transit
```

Both tests should pass. Copy the **`id` of the workspace** from the last command. To resume a previous exercise, use `node scripts/brain-sync.mjs workspace list --project atlas-transit` and check its name before uploading. Choose a new workspace if the old one contains work you want to keep.

In Bash or Zsh, replace the placeholder in the first line. PowerShell users can instead set `$WS = 'your-workspace-uuid'` and run the remaining commands.

```sh
WS='your-workspace-uuid'
node scripts/brain-sync.mjs push --workspace "$WS" --path examples/atlas-transit --all --dry-run
```

Expect **five files**. Check for `fare-policy.md`, `package.json`, two files under `src` and one under `tests`. Stop if you see anything unexpected. A full push replaces the stored file set and can include ignored files. Use it only on the small example directory here. An ordinary incremental push in a clean Git checkout would have no changes to send.

```sh
node scripts/brain-sync.mjs push --workspace "$WS" --path examples/atlas-transit --all --message "Baseline fares"
```

In **Projects**, choose **Atlas Transit** and **Fare review**. Expand **src** in **Files** and open **fares.js**. **Changes** shows the five new paths because this is the first snapshot.

![Atlas Transit folder tree and the calculation in src/fares.js](screens/workspaces.png)

## 3. Ask what a change would affect

Choose **Code graph**, search for `calculateFare`, select the symbol in `src/fares.js` and choose **Impact**. Or run the equivalent query.

```sh
node scripts/brain-sync.mjs impact --workspace "$WS" --file src/fares.js --symbol calculateFare --depth 5
```

On the unmodified example, the report shows **two direct references, one indirect reference and one test file**. Look at the links before deciding what to change.

| Path | Evidence | Next action |
| --- | --- | --- |
| [src/trip.js](../examples/atlas-transit/src/trip.js) | `planJourney` calls `calculateFare` and returns a value in cents. | Preserve the unit and check the caller. |
| [fare-policy.md](../examples/atlas-transit/fare-policy.md) | The policy links to the calculation. | Review the written requirement with the proposed cap. |
| [tests/trip.test.js](../examples/atlas-transit/tests/trip.test.js) | The test reaches the calculation through `planJourney`. | Run the two-zone check and add a case for journeys above the cap before shipping a new policy. |

![Impact report showing planJourney, the policy and the journey test](screens/fare-impact.png)

The test count refers to files, so one affected test file can contain several test cases. The risk rating describes the graph. It cannot tell you whether the new business rule is correct.

## 4. Preview a change without writing it

With `calculateFare` selected, open **Rename**, enter `estimateFare` and select **Preview edits**. The sample produces three JavaScript edits in two files. Inspect the declaration, the import and the call. The policy still mentions the old name, and the test uses the public `planJourney` function. This is why a list of affected files can be longer than a list of rename edits.

Choose **Cancel** to leave this exercise unchanged. Applying a reviewed rename would create a new snapshot on Brain and require admin access in secured mode. See [rename safety and scope](code-graph.md#rename-a-symbol).

## 5. Reproduce the result in another checkout

Point the second machine at the same server. Use an empty destination and the same workspace ID. A pull can replace files and apply deletions. The dry run reports what it would write.

```sh
node scripts/brain-sync.mjs pull --workspace "$WS" --path ../atlas-review --dry-run
node scripts/brain-sync.mjs pull --workspace "$WS" --path ../atlas-review
node --test ../atlas-review/tests/trip.test.js
```

The same two tests should pass. Return to the conversation and append the result. A useful handoff names the snapshot, the test command, the current two-zone price and the remaining decision about the cap. Leave out any claim that the new policy has already been implemented.

## Where to go next

- Watch the impact request in [Analytics → MCP traffic](workbench.md#10-analytics). The process keeps a rolling request history.
- Try [source extraction](code-graph.md#connect-documents-and-media) on a document, image or recording. Distinguish the extracted evidence from the original file.
- Run the [two-step workflow](workflows.md#build-a-two-step-report) to see how a saved query can become a report.
- These sample records persist across restarts. Keep them for further exercises or remove only the example project and conversation from your test instance when finished.
