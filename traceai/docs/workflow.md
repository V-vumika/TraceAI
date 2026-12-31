# Workflows — User Journeys & System Flows

**Product:** AI Workflow Automation & Observability Platform (working title — name TBD)
**Companion docs:** `prd.md` (what and why), `architecture.md` (how it's built)

This document describes **how things flow**: what users do step by step, and what the system does internally — run and step lifecycles, the scheduling algorithm, retries and crash recovery, waits, tracing, alerts, replay, evals, and the development workflow.

---

Open `/` for the public overview. **Workflows** and **Open workflows** lead to `/workflows`. Sign in first if prompted. The workspace sidebar links to Runs, Dashboard, Database (datasets and evaluations), and the workflow demo.

## Part A — User Journeys

### A1. Onboarding

1. Sign up with your name, email and password. Log in with the same account. The first visit to Workflows creates a workspace you own.
2. Open **Templates** on the Workflows page. Under **Start from a template**, select **Ticket triage** to preview its nodes and connections. Choose **Use Ticket triage** to open an editable draft. Choose **New workflow** in the header for a blank draft. All three starters use a mock model, so no API key or seeded demo account is required. [Template picker](./first-run/starters.png)
3. On the canvas choose **Test run**. Keep the example ticket or edit the sample JSON. The URL carries the starter slug only. Opening a draft directly without the template parameter starts the dialog with `{}`. [Sample input](./first-run/sample.png)
4. Choose **Start test run**. Follow the run until it shows **Succeeded**, then inspect the completed branch. The other branch is skipped. The draft stays unpublished. [Successful run](./first-run/success.png)

**Task 162 acceptance (PRD 8.5, B-12):** The target is under five minutes from signup. A Playwright check in Chrome against the local Next.js development server, Fastify API, PostgreSQL, Redis and worker used a fresh email and no seed. Timing started before opening /signup and stopped at the visible Succeeded heading, including signup, login, workspace creation, screenshots and navigation. Signup finished at 5.5 s, the empty workspace appeared at 7.2 s, all four edges were visible at 8.9 s, the prefilled dialog opened at 9.1 s and the run succeeded at 14.3 s. The development server was warm. A previous cold-page pass took 95.7 s. One earlier signup failed on a local PostgreSQL connection timeout. Treat these automated timings as a check of the path. Human reading time varies.

If local `/workflows` shows “An unexpected error occurred.” and `GET /workspaces` returns 500, check PostgreSQL even when the API health check passes. From `traceai/`, run `docker compose up -d postgres redis` with Docker Desktop running. Wait for `docker compose exec -T postgres pg_isready -U traceai -d traceai` to report “accepting connections”, then reload the page.

### A2. Build a Workflow

1. User opens the canvas (blank or template).
2. Drags a **Trigger** node (Manual / Webhook / Schedule) onto the canvas.
3. Drags further nodes from the library (LLM, Condition, HTTP, …) and connects them with edges.
   Drag from the output dot on the right to the next node's input dot or the card itself. For a Condition, start from the **true** or **false** output. Wait for **Saved** before reloading the draft.
4. Clicks a node → the **config panel** opens (form generated from the node's schema).
5. Fills fields; uses `{{ }}` expressions with autocomplete to reference upstream outputs, e.g. `{{nodes.classify.output.label}}`, `{{trigger.body.email}}`.
6. Selects a credential for nodes that need one (LLM, HTTP with auth, Slack, Email).
7. **Autosave** writes the draft every few seconds (debounced).
8. **Validation** runs continuously; problems appear as red badges on nodes:
   - required field empty
   - reference to a node that isn't upstream
   - credential missing
   - illegal cycle (cycles only allowed through Loop nodes)
   - disconnected node

### A3. Test Run from the Editor

1. Click **Test run**, enter sample JSON, and select **Start test run**. The input starts as `{}`. Objects, arrays, strings, numbers, booleans, and `null` are accepted.
2. The editor sends the graph on the canvas, including pending autosave edits, to `POST /api/v1/workflows/:workflowId/test-runs`. Invalid JSON stays in the dialog for correction. The API validates and compiles the graph before creating a run.
3. The API saves a copy of the draft and starts the run with the sample as the trigger's input and output. The draft copy stays with the run for debugging. Published versions, webhook settings, and schedules stay as they were.
4. The editor opens the **Test run** page. Node badges show live states. Select a node to see its saved input, output, logs, and error.
5. Return to the editor to change the draft and test again. Test runs use the configured executors, which can call external services. Pinned input, automatic error-panel opening, LLM cost details, and step replay are planned.

### A4. Publish

1. In the editor, click **Publish**, then **Publish version**. The editor sends the current canvas to `POST /api/v1/workflows/:workflowId/publish`, including edits waiting for autosave. API callers can omit the body to publish the saved draft.
2. The API validates and compiles the graph, including node settings, expression syntax and upstream references, and selected OpenAI credentials. If validation fails, the dialog shows the problems and affected nodes. Fix the draft and try again.
3. On success, the editor shows the new version number. New webhook deliveries use that version, and schedule changes take effect with the publish. Existing runs keep their original version. Later edits stay in the draft until the next publish.

With a publish gate enabled, the dialog shows evaluation progress and links to the report. A blocked publish keeps the current production version in place. See [Publish Gate Flow](#b16-publish-gate-flow).

#### Restore an earlier draft

1. Open **Version history** in the editor. Published versions appear newest first, with their publication dates. An unpublished workflow shows an empty list.
2. Select **Restore** on a version and confirm **Restore as draft**. This replaces the current draft, including edits waiting to autosave. The editor waits for any save already in progress before it restores the version.
3. The canvas loads the restored graph. Edit it or use **Test run** as usual. To use it in production, publish it as a new version. Existing runs keep their original graph and active schedules keep using the published version.

#### Compare published versions

Use `GET /api/v1/workflows/:workflowId/versions` to get two version IDs from the same workflow. Call `GET /api/v1/versions/:a/diff/:b` with a user access token, using `a` as the starting version and `b` as the version to compare. The response lists added and removed nodes and connections, plus the two saved records for each changed node or connection. A comparison of a version with itself returns empty change lists.

### A5. Trigger Runs in Production

| Trigger | How a run starts |
|---------|------------------|
| Manual | "Run" button or `POST /api/v1/workflows/:id/runs` |
| Webhook | `POST /hooks/:webhookToken` with a JSON body returns `202 { runId }`. Synchronous responses via a "Respond to Webhook" node are planned. |
| Schedule | The scheduler starts runs from the published Schedule Trigger's cron expression and time zone. |
| API | `POST /api/v1/workflows/:workflowId/runs` with a workspace API key and a published version ID |

To set up a webhook:

1. Replace the default **Manual Trigger** with a **Webhook Trigger**, save the workflow, and publish it. An authenticated workspace owner or member can publish and manage the URL.
2. Send `POST /api/v1/workflows/:workflowId/triggers` with `{"type":"webhook"}`. The response returns `201` and a `webhookPath`. Append the path to the API base URL. Treat it as a secret. Calling the setup route again replaces the old path.
3. Send a `POST` to the webhook URL with `Content-Type: application/json` and a body up to 1 MiB. TraceAI uses the entire body as the run input and trigger output. The run is pinned to the latest published version when the request is accepted.

Unknown and replaced tokens return `404`. An unpublished workflow or a published graph without a single Webhook Trigger returns `422`. A workflow accepts up to 60 deliveries per minute and returns `429` with `Retry-After` above that limit. Accepted runs keep their run ID if Redis dispatch fails. The scheduler can recover queued steps from PostgreSQL.

#### Schedule a workflow

1. Replace the default **Manual Trigger** with a **Schedule Trigger**. Enter a five-field cron expression and an IANA time zone. For example, `0 9 * * 1-5` in `Asia/Kolkata` runs at 9 a.m. Monday through Friday.
2. Save and publish the draft. The publish response includes `nextFireAt` in UTC. Republish with **Enabled** off to pause it. The response returns `nextFireAt: null` for a paused schedule.
3. Start the scheduler with `pnpm --filter @traceai/scheduler start` and the worker with `pnpm --filter @traceai/worker start`. The scheduler checks for due schedules about every five seconds. Each run receives `{ scheduledAt, timezone }` and uses the version attached to the schedule.

The cron settings use local clock time. A daily 2:30 a.m. schedule runs at 3:30 a.m. when the spring clock change skips that hour. The scheduler calculates the next occurrence from the stored fire time to handle delayed polls during the repeated fall hour. [cron-parser time zone options](https://github.com/harrisiirak/cron-parser#options)

Republishing with the same timing keeps the next occurrence and updates the version. After downtime, the scheduler fires one overdue occurrence and advances to a future time. Creating the run and advancing the schedule happen in one PostgreSQL transaction. The scheduler locks the due row before firing, then enqueues ready steps after commit. The reconciler can recover them if Redis is unavailable.

#### Use a workspace API key

1. As a signed-in workspace owner, send `POST /api/v1/workspaces/:workspaceId/api-keys` with `{"name":"Backend integration"}`. The `201` response contains `{ apiKey, key }`. Save `key` when you receive it. TraceAI stores its SHA-256 digest and returns metadata from the list route.
2. Send `Authorization: Bearer <key>` to `POST /api/v1/workflows/:workflowId/runs` with `{ versionId, input }`. Use a published version with a Manual Trigger. A successful request returns `202 { runId }`.
3. Use the same header on `GET /api/v1/runs/:runId` to get the status and step outputs. The key grants access to these two run endpoints for its workspace.

Owners can list key metadata with `GET /api/v1/workspaces/:workspaceId/api-keys` and revoke a key with `DELETE /api/v1/api-keys/:keyId`. The delete returns `204`, and future requests with that key return `401`. A valid key receives `404` for a run or workflow in another workspace.

### A6. Monitor

1. **Runs explorer:** open Runs from Workflows and choose a workspace. Use the workflow, status, date, duration, estimated USD cost, and Error text filters, then select Apply filters. Error text finds a phrase such as `HTTP 503` or `timed out` in saved trace error messages, ignoring case. Dates use your local calendar and include the through date. Use Previous and Next to move through the results. Applying or clearing filters or switching workspaces returns you to page one. Select a run ID to open its live status, step details, and trace. Version and trigger filters are planned.
2. **Dashboard** opens from Workflows. Choose a workspace, workflow, run mode, and time range. The charts show runs, success rate, p50/p95/p99 run latency, estimated cost, and input and output tokens. Use **Group by** on estimated cost to switch between time, workflow, and model. Select **View data** below a chart to open its value table. The time axis and the displayed end of the time window use UTC. Changing the workflow, run mode, or time range updates the window, and **Refresh** reloads the active metrics. If the workflow list fails to load, select **Retry workflows**. Scroll to **Node rankings** to load the ten nodes with the most failed steps, highest p95 step latency, or highest estimated LLM cost. Each table uses the same filters and shows the node ID and workflow.
3. **Alerts:** user creates a rule, e.g. *"error rate > 10% over 15 min for workflow X → Slack #alerts"*.

### A7. Debug a Failed Run (the core loop)

Open a failed run to center its failed step on the canvas and open the inspector. The inspector shows the attempt, error, saved input, and configuration from the version that ran. Use **Inspect failed step** to return to it after closing the inspector or looking at another node. Older runs without a canvas still open the failed step's details when a failed step was recorded.

When the inspector or **Span details** recognizes invalid JSON, HTTP 401, HTTP 429, or a timeout, it shows a short explanation and a next step above the recorded error. You can still read the recorded error to see the details.

For an LLM step, **Prompt** shows the recorded prompt from that attempt's model call. Prompts are available when content capture was enabled and the matching trace has arrived. Use **Retry prompt** if the content is late or temporarily unavailable.

Scroll to **Trace** for the full run. **Waterfall** places bars on one timeline so you can see when spans started and overlapped. **Tree** groups each span under its parent and lets you fold or reopen branches. Both views show the span duration and status. If the trace is empty while spans are still arriving, select **Refresh trace**.

Click a span name in either view to open **Span details**. For an LLM call, the panel shows the provider, model, token counts, estimated cost, and any recorded error. The worker stores new prompt and response text when `TRACE_CAPTURE_LLM_CONTENT=true`. Restart the worker after changing the setting, then run a workflow again. If stored text is temporarily unavailable, select **Retry content**.

To move from the canvas to the trace, select a node and choose **View span** in the node inspector. The trace selects that step's span and opens its parent branches in Tree view. To go back, choose **View node** in Span details. LLM and HTTP call spans link to the node that ran their parent step. **View span** appears when the step's span is available. Use **Refresh trace** if the run is still sending spans.

To test a change on one step, open its inspector and choose **Replay step**. Add a prompt override for an LLM step, or choose **Use recorded prompt** to copy the captured text into the editor. In **Configuration overrides (JSON)**, enter only the fields you want to change. Leave both fields blank to keep the saved config. **Safe mode** starts on and uses mock responses for HTTP and model calls. Select **Start replay**, then **Open replay run** to compare the original and replay outputs. The replay column updates as the step finishes.

Choose **Replay from here** in the same panel to run the selected step and continue downstream. The new run reuses saved inputs from earlier steps and from any independent branch that feeds a downstream join. Safe mode covers every step that executes. Open the replay run to follow the new branch choices on the canvas.

When a replay with configuration changes succeeds, choose **Apply change to draft** from the comparison. This copies the saved prompt and configuration overrides onto the matching node in the current draft. Choose **Open draft** to continue editing. Publishing the draft is a separate action.

To start a fresh execution of the whole workflow, send `POST /api/v1/runs/{runId}/rerun` with a user access token. Send an empty request or `{}` to use the original version and input. Send `{"versionId":"<published version UUID>"}` to use another published version of the same workflow with that input. The API returns `202 { runId }` with the new ID. Open `/runs/{newRunId}` to follow its progress. A rerun uses the workflow's configured executors and can repeat external calls.

```
Alert in Slack / failed run in the explorer
  → Open run → failed step centered and inspector opened
  → Read the error, saved input, configuration, and recorded prompt
  → Diagnose (e.g., the LLM returned invalid JSON)
  → Click "Replay step"
       → edit prompt / config in the replay panel
       → safe mode ON by default (side-effect nodes mocked)
       → replay executes the single step with the ORIGINAL input snapshot
  → Compare: original output vs replay output, side by side
  → Satisfied → "Apply change to draft"
  → Optional: "Replay from here" → re-runs downstream steps from this point
  → Click "Add to dataset" in the failed step inspector to save a regression case
  → Run eval → publish new version
```

**Target:** under 60 seconds from opening the failed run to a successful replay.

### A8. Build a Dataset

The dataset API lets workspace owners and members create a dataset and manage its items. Use `POST /api/v1/workspaces/{workspaceId}/datasets` with a name and optional description or target workflow. Add an item with `POST /api/v1/datasets/{datasetId}/items` using JSON input, an optional expected output, and optional tags. You can list, edit, or delete datasets and items through the same API. A dataset deletion removes its items too. See [API design](./architecture.md#9-api-design) for endpoint shapes.

1. Open a finished run and click **Add to dataset** in the run header, or open a failed step and click it in the inspector.
2. Choose a dataset in the same workspace. If there are none, create one in the dialog and then save the item.
3. Click **Add item** to save the recorded input, any actual output, and the source reference. Choose **Use the recorded output as the expected output** only if that result is what you want future runs to match. A failed step that never produced an output can still be saved with its input.

Open **Workflows → Datasets** to create or select a dataset. Use **Add item** to enter an input, or **Edit** on a saved item to change its input, expectation, and tags. Input and expected output accept JSON values. Turn off **Set expected output** to clear the expectation, or enter JSON `null` to make `null` the expected result. Enter tags as a JSON array of strings such as `["regression"]`.

To import several items, choose **Import CSV or JSON**. A UTF-8 CSV file needs a header row. A JSON file needs an array of objects. Map the input field and optionally map the expected output and tags. The importer reads CSV cells as JSON when possible and keeps other cells as text. An empty optional CSV cell leaves that value unset. A mapped tags field must be an array of strings. Review the preview and confirm the import. Each upload accepts up to 500 rows and 1 MiB, and a rejected row prevents the batch from being saved.

### A9. Evaluate and Gate

1. User opens a dataset → **New eval**.
2. Picks a target: a workflow version (full run per item) or a single node (node-level eval).
3. Picks scorers: exact match, contains, regex, JSON-schema valid, numeric threshold, LLM-as-judge (rubric prompt + judge model).
4. Eval runs (items processed in parallel with a concurrency limit; side effects mocked).
5. Open the dataset's **Evaluations** list and select a run. The report shows per-item output and scores, mean score, pass rate, workflow cost, and median runtime.
6. In the same **Evaluations** list, choose a **Baseline** and a **Candidate**, then select **Compare evaluations**. The page shows both summaries and labels the item changes.
7. A workspace owner can save a dataset, scorer set, and rule using the [publish gate settings API](#b16-publish-gate-flow).

### A10. Respond to an Alert

```
Alert fires → Slack message: rule name, current value vs threshold, window,
              link to the filtered runs list
  → User opens failing runs → A7 debug loop
  → Metric recovers → alert auto-resolves → "resolved" message posted
```

---

## Part B — System Flows

### B1. Run Lifecycle (state machine)

```mermaid
stateDiagram-v2
    [*] --> queued: run created
    queued --> running: first step picked up
    queued --> cancelled: user cancels
    queued --> timed_out: run exceeded max duration
    running --> waiting: all active steps are waiting (delay / approval)
    waiting --> running: wait resolved
    running --> succeeded: all terminal steps done, no unhandled failure
    running --> failed: a step failed with no retries left and continueOnError = false
    running --> cancelled: user cancels
    waiting --> cancelled: user cancels
    running --> timed_out: run exceeded max duration
    waiting --> timed_out: run exceeded max duration
    succeeded --> [*]
    failed --> [*]
    cancelled --> [*]
    timed_out --> [*]
```

**Run statuses:** `queued`, `running`, `waiting`, `succeeded`, `failed`, `cancelled`, `timed_out`.

### B2. Step Lifecycle (state machine)

```mermaid
stateDiagram-v2
    [*] --> pending: run created (all nodes)
    pending --> queued: all dependencies satisfied
    pending --> skipped: upstream branch not taken
    queued --> running: worker claims job
    running --> succeeded: executor returned output
    running --> retrying: retryable error, attempts left
    retrying --> running: worker claims the due retry
    running --> failed: non-retryable error or attempts exhausted
    running --> waiting: delay / approval node
    waiting --> running: worker claims the due Delay resume
    waiting --> succeeded: wait resolved (time elapsed / approved)
    waiting --> failed: approval rejected (if configured as failure)
    pending --> cancelled: run cancelled
    queued --> cancelled: run cancelled
    retrying --> cancelled: run cancelled
    running --> cancelled: executor observes cancellation or run times out
    waiting --> cancelled: run cancelled
    succeeded --> [*]
    failed --> [*]
    skipped --> [*]
    cancelled --> [*]
```

**Step statuses:** `pending`, `queued`, `running`, `retrying`, `waiting`, `succeeded`, `failed`, `skipped`, `cancelled`.

**Rule:** every state transition is a single conditional `UPDATE ... WHERE status = <expected>` in PostgreSQL. If the expected status doesn't match, the transition is rejected. This prevents double-processing.

`transitionRun` and `transitionStep` in `packages/db` reject invalid state changes and return the updated row when the expected state matches. A stale update or a missing row returns `undefined`. Status, timestamps, and supplied result fields are saved together. The worker uses these helpers to claim a step and start its run in the same transaction as the graph load.

### B3. Run Creation Flow

```mermaid
sequenceDiagram
    participant C as Client / Trigger
    participant API as API Service
    participant PG as PostgreSQL
    participant Q as Redis (BullMQ)

    C->>API: Start run (workflowId, input)
    API->>API: Auth, rate limit, resolve published version
    API->>PG: BEGIN
    API->>PG: INSERT run (status=queued, input, version_id)
    Note over PG: PostgreSQL generates trace_id from the run UUID
    API->>PG: INSERT step_runs for every node (status=pending)
    API->>PG: Mark trigger step succeeded (output = input)
    API->>PG: Compute ready nodes (dependencies satisfied) → status=queued
    API->>PG: COMMIT
    API->>Q: Enqueue step jobs (jobId = runId:nodeId:iteration:attempt)
    API-->>C: 202 { runId }
```

A trigger-only workflow finishes as `succeeded` in this transaction. It produces no step jobs.

> If enqueuing fails after COMMIT, the **reconciler** (B7) finds `queued` steps with no job and enqueues them. Postgres is the source of truth; Redis is only the delivery mechanism.

### B4. Step Execution Flow (worker)

The worker uses the pinned workflow definition and completed steps from the same iteration. It stores the selected input, resolves config expressions, and runs the node before advancing the workflow.

- **LLM** sends the resolved prompt to the mock or OpenAI provider and returns the response text. The optional `TRACEAI_OPENAI_API_KEY` lives in the local worker environment and is shared by that worker's workspaces. Safe mode uses the mock provider.
- **Condition** evaluates a boolean and passes its input through. Saved edges with `sourceHandle` set to `true` or `false` follow the chosen branch. Edges without a handle stay active for older graphs.
- **HTTP** connects only to public addresses. For hostnames, any blocked answer in the connection-time DNS result rejects the request. Redirects return an error. Successful requests return `{ status, headers, body }` and parse JSON by content type. Safe mode returns a local fixture without networking. See [HTTP safety](./architecture.md#76-http-node-safety-ssrf).
- **Merge** uses eligible inputs only. `all` returns an object keyed by parent node ID. `any` returns the eligible output with the earliest recorded finish time when the worker claims it.
- **JavaScript** runs in a fresh isolate in a child process. It receives JSON input and returns a synchronous JSON value. JavaScript source is passed as code, so `{{ }}` text inside it stays literal. See [sandbox limits](./architecture.md#75-sandbox).

```mermaid
sequenceDiagram
    participant Q as BullMQ
    participant W as Worker
    participant PG as PostgreSQL
    participant X as Node Executor
    participant OT as OTel Exporter
    participant PS as Redis Pub/Sub

    Q->>W: Job {runId, nodeId, iteration, attempt}
    W->>PG: Lock active run and claim the matching queued step or due retry
    alt step unavailable or run is inactive
        W->>Q: ack job, do nothing
    else claimed
        W->>PG: Load run, version graph, upstream outputs
        W->>W: Resolve {{expressions}} → input snapshot
        W->>PG: Save input snapshot
        W->>W: Decrypt credentials (in memory only)
        W->>OT: Start span (step)
        W->>X: execute(input, config, ctx) with timeout
        X-->>W: output | error
        W->>OT: End span (+ child spans for LLM/HTTP)
        W->>PG: Lock run and save the result with any child or retry scheduling (B5 and B6)
        W->>Q: Publish jobs after commit
        W->>PS: Publish step/run status events (live UI)
    end
```

Each execution attempt gets a fresh deadline from the published node's `timeoutSeconds` setting (1–3,600 seconds, default 60). The clock starts when executor work begins, after the worker prepares the input and resolves expressions. HTTP requests and LLM calls receive the same `AbortSignal` through response handling. The JavaScript child process stops on cancellation or when the node deadline or ten-second wall-clock cap is reached. Its isolate also has a five-second evaluation limit. The worker discards late results, records a retryable `timeout` error for time limits, and applies the retry budget in B6. [Node.js AbortSignal](https://nodejs.org/api/globals.html#class-abortsignal) · [Node.js child processes](https://nodejs.org/api/child_process.html#child_processexecfilefile-args-options-callback)

**Run deadline.** Include `maxDurationMs` in the body of `POST /api/v1/workflows/:workflowId/runs` to set a run-wide limit of 1 to 2,147,483,647 milliseconds. Omitting the field leaves the run without a time limit. The budget starts at run creation and includes queueing, retries, and Delay waits. The worker checks the PostgreSQL deadline before claiming work and before accepting a result. It passes the remaining budget to active executors through an abort signal. A run that reaches its deadline becomes `timed_out`, cancels its open steps, and stops scheduling work.

### B5. Scheduling Algorithm ("advance")

`advance()` locks the run before saving a result and checking children in the same iteration. PostgreSQL stores the selected branch in `step_runs.branch` alongside the step output. When a result names a branch, only edges with that `sourceHandle` or without a handle stay active. The stored choice lets later completions recheck a child with multiple parents.

- **Merge `all` (default) and ordinary nodes** queue when at least one active input is satisfied and every other input is satisfied or skipped.
- **Merge `any`** queues as soon as any active input is satisfied. Later completions leave an already queued merge alone.
- A pending node is skipped when every input comes from an untaken edge or a skipped parent. This check continues through downstream nodes in the same transaction.

The worker publishes ready jobs after commit. If publishing fails, the steps stay queued in PostgreSQL for the reconciler (B7).

```text
function advance(runId, completedNodeId):
    lock run row (SELECT ... FOR UPDATE)            // serialize advances per run
    save the step result if the step is still running
    if the result was stale or the run is inactive: return []
    if any step failed without continueOnError:
        mark run failed and cancel pending, queued, retrying, and waiting steps
        return []

    affected = children of completedNodeId
    for child in affected, in topological order:
        if child.status != pending: continue
        inputs = parent states with untaken edges treated as skipped
        if every input is skipped:
            mark child skipped and add its children to the affected set
        elif at least one input is satisfied and (mode is any or every input is satisfied or skipped):
            mark child queued and collect its job

    if every step in every iteration is terminal:
        mark run succeeded and record finished_at

    return stepsToEnqueue    // enqueued AFTER commit
```

**Failure handling:**
- `continueOnError` defaults to `false`. An unhandled failure records the run's finish time and cancels its pending, queued, retrying, and waiting steps. In-flight steps can still save their results. The run stays closed to further scheduling.
- A successful step satisfies its selected outgoing edges. A failure with `continueOnError = true` stays `failed`, stores `{ error }` as its output, and satisfies its outgoing edges. This lets downstream steps read the error while the run continues.

### B6. Retry Flow

The worker records `StepError.retryable` when a step fails. Node timeouts, temporary HTTP connection failures, provider overload, and HTTP 408, 425, 429, and 5xx are retryable. Invalid settings or expressions, other HTTP client errors, missing HTTP hosts, HTTP certificate failures, malformed responses, sandbox errors, cancellations, and unknown failures are non-retryable. HTTP and OpenAI response errors keep the status and raw `Retry-After` value in `error.details`.

`calculateRetryDelayMs` in `packages/engine/src/retry.ts` uses a 1,000 ms base for the first failure and doubles it after each subsequent failure, up to 30,000 ms. It picks a delay at random from the upper half of that range so retries remain spread out at the cap. For retryable HTTP and provider errors, a valid `Retry-After` value in seconds or as an HTTP date sets a minimum wait and can exceed the local cap. Invalid, out-of-range, or past values leave the local delay in effect. [HTTP date formats](https://www.rfc-editor.org/rfc/rfc9110.html#section-5.6.7) · [Retry-After](https://www.rfc-editor.org/rfc/rfc9110.html#section-10.2.3)

The `step_runs` row starts at attempt `1`. `maxRetries` counts additional attempts. On a retryable failure with attempts left, the worker saves the next attempt, `retry_at`, and the error in PostgreSQL, then publishes a delayed BullMQ job after commit. The worker checks the attempt number and due time before claiming the retry. Children stay pending where this step is still a required dependency. A successful retry clears the previous error. If publishing fails, the reconciler recovers the retry when it is due.

If a requested retry time exceeds BullMQ's timestamp range, the worker applies the final failure rules in B5.

```text
on executor error:
    classify error:
        retryable     = transient network errors, timeouts, HTTP 408/425/429/5xx, provider overload
        non-retryable = validation errors, HTTP 4xx (except above), auth errors, sandbox errors, cancellations
    if run is running and retryable and attempt <= node.settings.maxRetries:
        delay = calculateRetryDelayMs(error, attempt)
        UPDATE matching running attempt SET status=retrying, attempt=attempt+1, retry_at=now+delay, error=...
        COMMIT, then enqueue the new attempt with the time remaining until retry_at
        retrying → running when the matching job is due and claimed
    else:
        UPDATE step SET status=failed, error=...
        advance(run)
```

The planned tracing records each attempt in its own span with the `attempt` attribute.

### B7. Crash Recovery

Each successful claim writes a unique `lease_id` and sets `lease_expires_at` to 60 seconds from the PostgreSQL clock. The worker renews the same lease every 20 seconds while the attempt is active. Input and completion writes require the matching unexpired lease. A retry or terminal transition clears it. If a renewal fails or the worker loses ownership, it aborts the executor and discards its result.

**Workspace capacity.** Set `WORKSPACE_STEP_CONCURRENCY` to the same positive integer on all workers. The default is 20 active steps per workspace across all its runs and workflows. If the workspace is full or Redis cannot confirm the permit, the worker rolls back the claim and delays the same BullMQ job for about one second. The step keeps its attempt number and saved retry or resume time. If Redis loses a reply, the worker tries to release the token in case Redis reserved it. The worker renews a permit every 20 seconds and releases it when the claim ends. A crashed worker's permit expires after 60 seconds. [BullMQ delayed-job pattern](https://docs.bullmq.io/patterns/process-step-jobs)

Three layers:

1. **BullMQ stalled-job detection:** each worker holds a lock on its active job and renews it periodically. If the worker dies, the lock expires and BullMQ moves the job back to waiting → another worker picks it up.
2. **Claim check:** the worker claims a queued first attempt or a due retry. An expired `running` row stays in PostgreSQL until the reconciler resets it. A new lease ID keeps a previous owner from writing after the same attempt is claimed again.
3. **Reconciler (elected scheduler, every 30 seconds):**
   - Re-publishes missing jobs for steps queued for at least 60 seconds, due retries, and due Delay rows. It can also requeue a retained failed or completed BullMQ job when PostgreSQL still requires delivery.
   - Clears expired step leases and restores the same attempt to its claimable state. Job IDs deduplicate delivery, and PostgreSQL guards claims and completions.
   - Closes overdue runs that have no active worker, including queued and waiting runs, using the same deadline check as the worker. The run status and cancellation of open steps commit together.

**HTTP idempotency.** The worker derives a key from the run, node, and iteration and reuses it across retries and crash recovery. HTTP nodes send it as `Idempotency-Key` on POST, PUT, PATCH, and DELETE. The **Idempotency Key** field accepts a literal or a template such as `order-{{ input.orderId }}`. Use a value that stays the same when the same request is retried. A nonempty field takes precedence over a key in the Headers JSON. With the field empty, a key in the Headers JSON takes precedence over the generated key. GET sends a key only when one is explicitly configured.

A crash after an external call can cause the request to run again. Reusing the key lets APIs that support idempotency recognize the same operation. Duplicate handling depends on the receiving API. [Stripe idempotent requests](https://docs.stripe.com/api/idempotent_requests)

**Scheduler leadership:** start the service with `pnpm --filter @traceai/scheduler start`. It uses `DATABASE_URL` for PostgreSQL and `REDIS_URL` or `REDIS_HOST` and `REDIS_PORT` for Redis. Each instance tries to acquire `leader:scheduler` and renews its 15-second lease every five seconds while it leads. The elected scheduler runs one reconciliation pass at a time and stops taking on work when its lease ends. Shutdown tries to release the lease so a standby can acquire it.

### B8. Durable Waits

**Delay node:**

Set `seconds` from 0 to 86,400 (default 5) or enter `until` as an ISO 8601 timestamp with a timezone. A nonblank `until` takes precedence. Zero seconds or a timestamp already due passes the input through immediately.

1. The worker saves the input and `resume_at` in PostgreSQL, sets the step to `waiting`, and clears its lease. The run also enters `waiting` when no steps are queued, running, or retrying.
2. After commit, the worker publishes a delayed BullMQ resume job and can take other work. The scheduler recovers missing wake-ups once they are due, including timestamps beyond BullMQ's delayed-job range.
3. A worker claims the due step under a fresh lease, returns the saved input as its output, and advances its children. The resume job has a distinct ID and uses the same step attempt. [BullMQ delayed jobs](https://docs.bullmq.io/guide/jobs/delayed)

**Human Approval node:**
```
step → waiting; approval record created with a signed token
notify via UI inbox + optional email/Slack with Approve / Reject links
POST /api/v1/approvals/:token { decision, comment }
  → approved: step succeeded (output = { approved: true, by, comment })
  → rejected: step succeeded with { approved: false } or failed (configurable)
  → advance()
optional timeout: reconciler marks expired approvals per config (fail / auto-approve / auto-reject)
```

### B9. Loops (For Each)

```
Loop node receives array input (N items)
  → creates N iterations of its sub-graph: step_runs keyed by (node_id, iteration)
  → enqueues the first nodes of up to `concurrency` iterations
  → when an iteration finishes, the next iteration starts
  → when all N finish: loop step succeeded, output = array of iteration outputs (ordered)
  → item failure behaviour: fail loop | skip item | collect errors (configurable)
```

### B10. Cancellation

Workspace owners and members can call `POST /api/v1/runs/:runId/cancel`. The response is HTTP 200 with `{ runId, status }`. A terminal run returns its current status. An unknown run or a run outside the caller's workspace returns HTTP 404.

1. The API locks the run and commits its `cancelled` status and finish time. Pending, queued, retrying, and waiting steps are cancelled in the same transaction. Jobs already in the queue cannot claim work from the cancelled run.
2. After commit, the API sets `cancel:{runId}` in Redis with a one-hour lifetime. A repeated cancellation can set the flag again. If Redis is unavailable, the API logs the failure and returns the committed status. [Redis SET](https://redis.io/docs/latest/commands/set/)
3. Active workers check the flag on claim and about once per second and abort cancellable work through the executor signal. When a step finishes, the worker saves its result or error, marks it cancelled, and clears its lease. PostgreSQL blocks new work even when Redis is unavailable.
4. The reconciler closes any step left running by a crashed worker after its lease expires. Live UI status events are tracked separately.

### B11. Live UI Updates

```
API, worker, or scheduler commits a run or step status change
  → publishes step.updated and run.updated events to Redis channel run:{runId}
  → API WebSocket gateway checks the access JWT and run workspace
  → forwards the run's status events to its subscribed clients
```

The publisher sends status metadata after PostgreSQL commits. Step events include `runId`, `stepId`, `nodeId`, `iteration`, `status`, `attempt`, and `durationMs`. Run events include `runId`, `status`, and `finishedAt`. Step duration is calculated from the saved start and finish times when both exist. The payloads omit inputs, outputs, and errors.

The gateway accepts connections at `/api/v1/runs/live`. Use a current access JWT and send a `subscribe` message with the run ID. The gateway shares the Redis subscription across clients watching the same run. Send `unsubscribe` or close the socket to stop watching. [WebSocket handshake and messages](./architecture.md#92-websocket-protocol)

Open `/runs/<runId>` in the web app while signed in to view a run and its step statuses. The page loads saved state over REST first. After the socket acknowledges its subscription, a second REST read picks up changes made during the handshake.

The read-only canvas shows the graph from the version used by the run. Each node badge uses the status from that node's latest recorded iteration. A node without a step record shows `idle`. Runs without a saved graph layout show the step list.

Select a node to inspect the latest iteration, or select an individual step from the list when a graph layout is unavailable. The inspector reads the selected step's saved input, output, log lines, and error. Log lines appear when the worker commits an outcome. While a retry is queued, the inspector shows the previous attempt's logs until the worker claims the next one. Older steps with no stored logs show an empty log state.

When run or step events arrive, the client refreshes the saved snapshot. A burst of events during a read triggers one follow-up read. On disconnect, the page keeps the last snapshot visible and retries with a fresh REST read before resubscribing. A stale socket's outstanding reads are aborted, and an access error stops retries. [Redis Pub/Sub delivery](https://redis.io/docs/latest/develop/pubsub/#delivery-semantics)

### B12. Tracing & Ingestion Pipeline

The API, scheduler, and worker export spans in the background when an OTLP endpoint is configured. Start the local receiver with `pnpm --filter @traceai/ingest start`. Its default endpoint is `http://127.0.0.1:4318/v1/traces`. Configure a shared `INGEST_INTERNAL_TOKEN` for internal exports or use a workspace API key from an external SDK. See [Observability Design](./architecture.md#8-observability-design) for receiver settings.

For an LLM call, the worker starts a span with the requested model. When the provider returns, the worker adds the response model, token counts, and finish reason when available. If OpenAI omits usage, the step result still uses zero counts and the span leaves token counts empty.

```mermaid
flowchart LR
    W[Workers<br/>OTel SDK] -- OTLP/HTTP batches --> I[Ingest Service]
    EXT[External SDKs<br/>TS / Python] -- OTLP/HTTP --> I
    I -->|XADD batch or object reference| RS[(Redis Streams<br/>spans buffer)]
    I -->|redacted batches over 32 KiB| S3[(Object Storage)]
    RS --> TW[Trace Writer<br/>consumer group]
    TW -->|batch insert<br/>every 1s or 10k rows| CH[(ClickHouse<br/>spans table)]
    TW -->|load offloaded batches| S3
    CH --> MV[Materialized views<br/>per-minute aggregates]
    MV --> API[API: dashboards,<br/>alerts]
    CH --> TV[API: trace viewer]
```

**Steps:**
1. PostgreSQL stores the trace ID when a run is created. The service that commits the final run status records `workflow.run`. The worker saves each recorded `workflow.step` span ID using the active lease, then records `gen_ai.chat` or `http.client` under that step when it makes those calls. The run UUID keeps attempts on the same trace across workers.
2. A batch span processor queues completed spans and exports them asynchronously over OTLP/HTTP. The queue is bounded. A metric for dropped spans is planned.
3. Ingest authenticates the request, decodes JSON or protobuf, validates the batch, applies redaction, and adds the estimate `(input tokens × input rate + output tokens × output rate) / 1,000,000` to priced spans. It uploads batches above 32 KiB to object storage, adds the batch or its reference to `spans:stream`, and returns OTLP success after Redis accepts it. A full stream returns 429 and the exporter can retry after five seconds. Start local storage with `docker compose up -d redis minio`. For custom masks, set `INGEST_REDACTION_RULES='{"patterns":["case-[0-9]{6}"]}'` and restart ingest.
4. Start Redis and ClickHouse with `docker compose up -d redis clickhouse`, then run `pnpm --filter @traceai/ingest start:writer` in a separate terminal. The writer shares ingest's PostgreSQL, Redis, and object-storage settings. Set `CLICKHOUSE_USER` and `CLICKHOUSE_PASSWORD` to the Compose credentials. The writer loads queued batches, inserts rows into the [ClickHouse spans table](./architecture.md#51-spans-table), and acknowledges completed entries. Five failed attempts move an entry to `spans:dlq`.
5. ClickHouse updates the [minute metrics](./architecture.md#52-minute-metrics) as spans arrive. Run spans supply run totals and latency. Step and LLM spans supply call totals, errors, latency, and reported usage and cost.
6. A signed-in workspace member calls the [metrics endpoint](./architecture.md#9-api-design). The API checks workspace access in PostgreSQL and reads grouped metrics from ClickHouse. For p50, p95, and p99 latency, ClickHouse combines the duration summaries for the requested period before returning the percentile for each group.

#### Verify a workflow trace locally

1. Start the API, worker, ingest, and trace writer. Set `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:4318/v1/traces` on the API and worker, and use the same `INGEST_INTERNAL_TOKEN` on the exporters and ingest.
2. Publish and run a workflow with a Manual Trigger connected to an LLM node using the Mock provider. When the run succeeds, get `run.traceId` and `steps[].spanId` from `GET /api/v1/runs/{runId}`.
3. Query ClickHouse with the workflow's workspace ID and the run's trace ID. In PowerShell, set `$workspaceId` and `$traceId` to those values first.

```powershell
@'
SELECT name, node_id, span_id, parent_span_id, status,
       gen_ai_model, input_tokens, output_tokens, cost_usd
FROM traceai.spans
WHERE workspace_id = {workspace:UUID} AND trace_id = {trace:String}
ORDER BY start_time, span_id
'@ | docker compose exec -T clickhouse clickhouse-client --user traceai --password traceai --param_workspace=$workspaceId --param_trace=$traceId
```

Expect a `workflow.run` root, a `workflow.step` child with the LLM step's saved span ID, and a `gen_ai.chat` child under that step. The API completes the Manual Trigger during run creation, so its step has an empty span ID. The mock call records its model, token counts, and zero cost. If the rows have just been exported, give ingest and the writer a few seconds to finish and run the query again. Use your local ClickHouse credentials if they differ from the examples.

With a workspace member's user access token, call `GET /api/v1/runs/{runId}/trace` for the same run. The response lists chronologically ordered span summaries. Use `parentSpanId` to follow the links from the workflow span to the step and its LLM call. If `spans` is empty for a new run, wait briefly and try again after the writer processes the export.

Open the same run in the web app and find **Trace** below the run status. Compare the bars in **Waterfall** with the parent and child spans in **Tree**. Collapse the workflow branch to hide the step and its LLM call, then expand it to show them again.

Select `gen_ai.chat` to check that the mock call shows input and output token counts and a zero estimated cost. To test prompt and response capture, enable `TRACE_CAPTURE_LLM_CONTENT` on the worker and create a new run with a sample prompt. A sample email address in the prompt should appear as `[REDACTED]` with the default ingest masks.

### B13. Alert Evaluation Flow

In Task 122, workspace owners can save rules through the alert rules API. Members can read the saved rules and event history. A saved rule starts in the `ok` state and can be disabled without deleting it. See the [alert routes and settings](./architecture.md#9-api-design).

For example, send this JSON to `POST /api/v1/workspaces/:workspaceId/alert-rules` to save a workspace-wide rule for an error rate above 10% over 15 minutes.

```json
{
  "name": "High error rate",
  "metric": "error_rate",
  "operator": ">",
  "threshold": 0.1,
  "windowMinutes": 15
}
```

The elected scheduler checks enabled rules every 60 seconds. Start it with `pnpm --filter @traceai/scheduler start`. It reads ClickHouse using `CLICKHOUSE_URL` or `CLICKHOUSE_HOST` and `CLICKHOUSE_HTTP_PORT`, plus `CLICKHOUSE_USER` and `CLICKHOUSE_PASSWORD`.

```
Scheduler reads the rule's workspace or workflow metrics over the configured window
  threshold breached → set firing and record one event for the breach
  still breached → keep the same firing event
  threshold recovered → set resolved and close the event
  next healthy evaluation → return to ok
```

Each window ends at the latest completed UTC minute. The evaluator reads production run and LLM rollups. Error rate and p95 latency need at least one run. A window with zero failures or LLM calls reports a count or cost of zero. A window with LLM calls but no recorded prices keeps the current cost alert state. An unavailable measurement keeps the current state. On a ClickHouse error, the rule keeps its previous state and evaluation timestamp, and the scheduler continues with other rules.

PostgreSQL saves each state change with its event. The scheduler checks for rule edits and newer evaluations under a row lock before saving.

To deliver Slack alerts, save an incoming webhook URL as the value of a workspace credential with type `slack`. Add `{ "type": "slack", "webhookCredentialId": "<credential-id>" }` to the rule's `channels`. Run `pnpm db:migrate` and start the scheduler and worker. Set the worker's `MASTER_KEY` to the key used by the API and `WEB_ORIGIN` to the web app's address. [Slack incoming webhooks](https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks/)

The worker sends one firing message per breach and Slack credential. A new firing message waits until `cooldownMinutes` has passed since the last acknowledged firing for that rule and credential. If the breach clears during the wait, the worker skips it. Recovery messages for acknowledged firing alerts are eligible as soon as recovery is recorded, even during cooldown. Each message shows the observed value, threshold, and window. The link opens the Runs page for that workspace and window. Workflow rules also scope the link to that workflow. Error-rate and failed-run alerts preselect failed runs. Users who sign in from the link return to the same filtered page.

Deliveries retry after network and server failures. For Slack rate limits, the worker waits at least as long as Slack's `Retry-After` header. The database prevents duplicate claims within an active lease. A crash after Slack accepts a message and before the worker records it can lead to redelivery. Delivery tracking starts with new breaches after this migration. [Slack rate limits](https://docs.slack.dev/apis/web-api/rate-limits/)

### B14. Step Replay Flow

```mermaid
sequenceDiagram
    participant U as User
    participant API as API
    participant PG as PostgreSQL
    participant Q as BullMQ
    participant W as Worker

    U->>API: POST /api/v1/steps/:stepId/replay with optional configOverrides and safeMode
    API->>PG: Check workspace access and load the saved step and version
    API->>PG: Save the replay run and one queued step with the original input
    API->>Q: Enqueue the step after the commit
    API-->>U: 202 with the new run ID
    Q->>W: Execute the saved node with the stored overrides and safety setting
    W->>PG: Save step output and finish the replay run
    U->>API: GET /api/v1/runs/:runId for status and output
```

Safe mode defaults to on. The worker calls the registered `mock()` handler for a side-effect node. HTTP validates its request config and returns a local `{ status: 200, headers: {}, body: null }` response without resolving the host or opening a connection. LLM uses the mock provider without looking up credentials. Logic and sandboxed JavaScript nodes still run normally. The worker reads the saved options on every attempt. If queue dispatch fails, the scheduler can recover the queued step.

The worker integration test calls the replay API and passes the queued job to the worker. A plain HTTP POST and an HTTPS POST containing an email payload both complete in safe mode with zero outbound transport calls. An explicit `safeMode: false` replay reaches the test HTTPS transport with the expected email payload.

The replay step starts with a copy of the saved input, which it keeps across attempts. JSON `null` is a valid input. If a new step fails before it saves an input, the replay API returns `422` with a message explaining what is missing. Steps saved before input capture tracking was added keep their previous replay behavior.

The replay run page shows the original step's output beside the replay output. On narrow screens, the two outputs stack. A replay that fails before writing output shows its recorded error when available.

Applying a successful replay merges its saved overrides into the current draft node. If the draft node is gone or has a different type, the replay page shows a conflict.

**Replay from here** pins the source workflow version and queues the selected step with its saved input. It copies the earlier step results needed by the downstream graph, including saved branch decisions, and starts downstream steps as pending. The scheduler routes those steps using the new results. If a required earlier step has no reusable result, the API returns `422` before creating the run.

### B15. Eval Run Flow

Start an evaluation with `POST /api/v1/datasets/{datasetId}/evals`. Send `target.versionId` and optionally `target.nodeId`. Set `concurrency` to 1–20 to control how many items run at once. The API returns the queued eval and item count. Use `GET /api/v1/evals/{evalRunId}` to check its status and find the linked workflow runs.

```
POST /api/v1/datasets/:id/evals { target: {versionId, nodeId?}, scorers?, concurrency? }
  → Save the queued evaluation and copy the dataset inputs and expectations
  → The scheduler starts a workflow run for each available slot
  → The worker uses the saved input and the pinned version in safe mode
  → The scheduler saves each finished item's output, scores, pass status, cost, and latency and frees its slot
  → After every item finishes, the evaluation succeeds if all item runs succeeded
```

A node eval runs the selected node with the dataset item as input and an empty upstream context. Deleting an item removes its result row. Any execution already started for that item still occupies a slot until it ends. A failed, cancelled, or timed-out item makes the evaluation fail after the remaining items finish.

Start another dataset evaluation to rerun its items. The regular run rerun endpoint returns `422` for an evaluation run to preserve safe mode and the evaluation's concurrency limit.

The evaluation API accepts an optional `scorers` array. Each entry uses a `type` and an optional `config` object. Invalid settings reject the request before the evaluation is queued.

| Type | Example `config` | What passes |
|---|---|---|
| `exact` | `{}` | The output equals the item's expected JSON value. Object key order does not matter. Array order does. |
| `contains` | `{"value":"billing"}` | Text contains the case-sensitive substring, or an array contains an equal JSON element. Omitting `value` uses the item's expectation. |
| `regex` | `{"pattern":"^ticket-[0-9]+$","flags":"i"}` | Text matches the RE2 pattern. Optional flags are `i` for case-insensitive matching, `m` for multiline anchors, and `s` for matching across newlines. |
| `json_schema` | `{"schema":{"type":"object","required":["category"]}}` | The output satisfies an inline Draft 7 JSON Schema. Schemas can be objects or booleans. |
| `numeric` | `{"operator":">=","threshold":0.8}` | A finite numeric output passes the threshold comparison. Operators are `<`, `<=`, `=`, `>=`, and `>`. |
| `llm_judge` | `{"model":"your-judge-model","rubric":"Grade clarity and accuracy.","passThreshold":0.7}` | The judge's score meets the threshold. The default threshold is `0.5`. |

A missing output fails a check. JSON `null` can pass when the rule accepts it. Regex patterns accept up to 1,024 characters. The JSON Schema check supports inline schemas up to 32 KiB with a depth limit of 24 and a limit of 1,024 JSON values. Schema references and asynchronous validation are disabled. `format` annotations are accepted without format checks. Outputs that exceed the schema check's limits receive a failed score with a reason.

The deterministic checks save `1` for passing and `0` for failing. Check `results` in the evaluation status response to see each item's score entries, `passed`, `costUsd`, and `latencyMs`. A successful item with no scorers is ungraded and has a `null` pass flag. Eval-mode execution records zero provider cost because the worker mocks billable calls. Latency measures the workflow run through finish, including time spent waiting after the run starts.

Open a dataset and choose a run under **Evaluations** to see its report. Queued and running reports refresh automatically. Pass rate counts graded items, and cost and median runtime use the available workflow measurements. The totals cover the whole evaluation on every page. Expand **View input and output** to see an item's saved values, or use **View workflow run** to inspect its trace and steps.

Choose the earlier run as **Baseline** and the run you want to assess as **Candidate**. Use **Load more evaluations** to find older runs. The comparison shows both runs' pass rate, mean score, cost, and median runtime. Item labels show whether the candidate improved, regressed, or kept the same grade. Pass/fail changes take priority over score changes. Items with missing grades or different saved inputs, expected outputs, or scorer settings show **Not comparable** and explain why. Expand **View inputs and outputs** to inspect both saved results alongside their scores and reasons.

To enable the model judge, set `TRACEAI_EVAL_JUDGE_OPENAI_API_KEY` in the scheduler environment and choose a model that supports structured JSON output. This scheduler-wide credential is used only for evaluations with an explicit `llm_judge` scorer. The request sends the rubric, item input, output, and expected output when available to OpenAI. Choose the judge only for data you intend to send to that provider. The grade's reason is saved as `reasoning` in the result. Missing output, provider errors, expired attempts, and invalid replies yield a score of `0` with a failure reason. Judge requests have a 20-second budget per item and a 32 KiB evidence limit. The stored execution cost and latency measure the safe-mode workflow run.

### B16. Publish Gate Flow

Use `GET /api/v1/workflows/:workflowId/publish-gate` with a workspace member's access token to read `{ publishGate }`. The value is `null` if the workflow has no settings. A workspace owner can send `PUT` to the same path to create or replace settings. The dataset must be in the workflow's workspace, and the gate needs one to twenty valid evaluation scorers.

```json
{
  "datasetId": "11111111-1111-4111-8111-111111111111",
  "scorers": [{ "type": "exact" }],
  "rule": { "type": "absolute", "min_pass_rate": 0.9 },
  "enabled": true
}
```

Use `{"type":"relative","max_drop":0.05}` to save a rule for comparison with the published version. Both rule values are fractions from 0 to 1. `enabled` defaults to `true`. Send the full settings with `enabled: false` to keep the configuration disabled. Send `DELETE` to the same path to remove the settings. A dataset used in any saved gate must be replaced in that gate or released by removing the gate before you delete the dataset.

```
User clicks Publish
  → strict validation
  → if a gate is enabled, queue a safe-mode evaluation of the candidate snapshot
  → show progress and a link to the evaluation report
  → pass: number the evaluated version and update the live schedule
  → fail: keep the current published version and show the reason and report link
```

An absolute rule requires a minimum pass rate. A relative rule limits the drop from the current published version. For example, `max_drop: 0.05` allows a five percentage-point drop. A relative gate needs a published version, so use an absolute gate for the first publish. If the published version has no completed evaluation with the same dataset snapshots and scorers, the gate runs a baseline evaluation. Failed grades count against the pass rate. Missing grades or changed settings or data block the attempt.

API clients start publishing with `POST /api/v1/workflows/:workflowId/publish` and can supply `draftGraph` for the current canvas. When the response is `202`, save `evalRunId` and send `{ "evalRunId": "…" }` to the same endpoint after the `Retry-After` delay. Repeat until the API returns `201` for a publication, `422` for a blocked evaluation, or `409` for a stale attempt. The editor makes these follow-up requests while it remains open. The response includes `reportUrl` for pending and rejected evaluations so clients can open the saved report.

### B17. Read the Workspace Audit Log

Call `GET /api/v1/workspaces/:workspaceId/audit-logs` with a workspace owner's access token. The response includes `entries` and `nextCursor`, with the newest entry IDs first. Set `limit` from 1 to 100, then pass `nextCursor` as `before` to get older entries. A `null` cursor means there are no more entries.

Look up `workflow.published` by its version ID. Gate evaluation starts and rejections use the evaluation ID, which opens the report at `/evals/:id`. Key revocations and credential deletions keep the target ID in the log after the record is removed. Workspace creation records the initial owner membership. Entries begin when the audit migration is applied and these API actions run.

---

## Seed the local demo

Use a migrated, disposable PostgreSQL database. Set `DATABASE_URL` and the same `MASTER_KEY` as the API and worker in the root `.env`. For a fresh installation, generate a key once with `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"` and keep it private. Preserve the existing key on an installed system.

1. Run `pnpm db:migrate` and then `pnpm seed` from the project root. The package command `pnpm --filter @traceai/db seed` also works.
2. To sign in locally as `demo@traceai.dev`, set a private `TRACEAI_DEMO_PASSWORD` (8–128 characters) before seeding. Leaving it blank creates a disabled login. Setting it later enables the original disabled demo account. Rerunning the seed preserves an active password.
3. Open **TraceAI Demo Workspace** and choose a [starter workflow](#starter-workflows). All three are drafts. Test a draft with the JSON below. Publishing the daily report enables its schedule.
4. **Demo mock LLM** is an encrypted placeholder in Credentials. Mock steps run locally without fetching a key. **Q&A guide checks** targets the Q&A bot and contains three expected replies for replay, publishing and an unknown question. Publish the Q&A draft before choosing a version for an evaluation.

The command runs in one transaction and reuses the demo owner's existing workspace. It preserves edited drafts, credentials and dataset contents. A workspace name alone never grants access. Use an empty migrated test database for `TRACEAI_SEED_TEST_DATABASE_URL` and run `pnpm exec vitest run packages/db/src/demo-seed.integration.test.ts` to verify the seed inside a rolled-back transaction.

## Starter workflows

Task 160 provides three editable examples in [workflowTemplates](../packages/nodes/src/templates.ts). Each entry has a stable slug, name, description, sampleInput and graph. Copy the graph into a new workflow draft and use its sampleInput as the test input. The editor test run uses the supplied input, even for webhook and schedule triggers. The last node previews a mock reply. No provider key or outbound action is required.

| Slug | Example JSON input | What to inspect in the run |
| --- | --- | --- |
| ticket-triage | `{"ticket":"Checkout crashes on mobile"}` | The bug branch prepares an engineering draft. Try "Please refund this invoice" to see the billing reply. |
| qa-bot | `{"question":"How do I replay a run?"}` | The built-in guide covers publishing, replay and webhooks. Unknown topics ask a teammate and show no citation. |
| daily-report | `{"teams":[{"opened":1,"closed":3}]}` | The backlog changes by -2. With no teams field, the scheduled example uses 17 opened and 16 closed. |

The first two graphs accept webhook payloads once published and configured. The Q&A result is visible on the run. Webhook delivery returns a run ID. The daily schedule fires at 09:00 UTC after publication. Edit the JavaScript nodes to change the keyword rules, local guide or example data. Keep the mock provider for offline previews. Run [the demo seed](#seed-the-local-demo) to create these drafts in PostgreSQL.

## Part C — End-to-End Example: Support Ticket Triage

**Graph:**
```
[Webhook] → [Classifier: billing | bug | feature | other]
              → [Switch]
                  ├─ bug     → [Extractor: title, steps, severity] → [HTTP: create GitHub issue] → [Slack: notify #eng]
                  ├─ billing → [LLM: draft reply] → [Human Approval] → [Send Email]
                  └─ other   → [Slack: notify #support]
```

**A run where the bug branch fails, then gets fixed:**

| # | What happens | Engine | Observability |
|---|--------------|--------|---------------|
| 1 | Webhook receives a ticket | Run `queued`; trigger step `succeeded`; Classifier `queued` | Root span opened |
| 2 | Classifier runs → `bug` | Step `succeeded`; Switch `queued` | `gen_ai` span: model, 412 in / 6 out tokens, cost |
| 3 | Switch routes to `bug` | billing and other branches `skipped` | Step span |
| 4 | Extractor returns malformed JSON | Schema validation error → non-retryable → `failed`; run `failed` | Span status ERROR, response captured |
| 5 | Alert: error rate > 10% | — | Slack alert with link |
| 6 | Dev opens the run → Extractor highlighted | — | Trace waterfall shows the failure |
| 7 | Dev edits the prompt (adds JSON example), replays the step in safe mode | Replay run, 1 step | New trace, linked to the original |
| 8 | Output valid → apply to draft → save ticket to the "triage-regressions" dataset | — | — |
| 9 | Eval: v5 (fixed) vs v4 → pass rate 72% → 94% | Eval runs | Eval report |
| 10 | Publish with the gate → passes | v5 published | Audit log |

---

## Part D — Development Workflow

### D1. Branching & Commits
- `main` is always deployable.
- Feature branches: `feat/<area>-<short-desc>`, `fix/...`, `chore/...`.
- Conventional commits: `feat(engine): add merge any-mode`.
- Pull requests are required to merge into `main` (even when working solo — this keeps CI history clean).

### D2. CI Pipeline (GitHub Actions)

```
on: pull_request, push to main
jobs:
  1. install     → pnpm install (cached), turbo cache
  2. lint        → eslint, prettier check
  3. typecheck   → tsc --noEmit across workspaces
  4. unit        → vitest (engine scheduling, expression resolver, scorers, redaction)
  5. integration → docker compose services (Postgres, Redis, ClickHouse) → API + worker integration tests
  6. e2e         → Playwright: build workflow → test run → debug → replay
  7. security    → npm audit / osv-scanner, Trivy image scan
  8. build       → Docker images for web, api, worker, scheduler, ingest
  9. deploy      → (main only) push images → deploy to staging → smoke test → production
```

### D3. Testing Strategy
- **Unit tests** in `apps/worker/src/advance.test.ts` cover scheduling branches, merge modes, skips, iteration isolation, failures, and duplicate completions. Other unit-test areas include retry classification, expression resolution, and redaction rules.
- **Property test** in the same file uses fast-check to run 150 small acyclic graphs with seed `63`. It varies completion order and checks that each eligible step is queued once, duplicate completions produce no jobs, and the run finishes exactly once. Run it with `pnpm --filter @traceai/worker test`.
- **Property-based:** random DAGs plus random failures → invariants hold (every node ends terminal; no step completes twice; run status consistent).
- **Integration:** each node executor against mocked external APIs (msw / nock).
- **E2E:** core user journeys A2–A9 in Playwright.
- **Load:** k6 scenarios (run creation rate, concurrent runs, webhook burst).
- **Saved evidence:** [Week 8 results and hardware](./benchmarks/README.md) includes the failed arrival thresholds, partial steady run, crash recovery samples and span measurements. Use the [reproduction commands](./benchmarks/README.md#reproduce-the-measurements) for isolated runs or offline checks.
- **Chaos:** the local harness replaces randomly selected workers during 1,000 or more runs and checks for lost or duplicated steps.
- **Ingestion benchmark:** [Task 158 span benchmark](#span-benchmark) measures OTLP ingestion and reads at 1M and 10M rows. The PRD also calls for a separate 50M scale test.

#### Span benchmark

Run from the repository root with a local ClickHouse server and an empty, dedicated Redis instance. The benchmark uses a random ClickHouse database and drops only that database in its final cleanup. Redis keeps the writer group, so use a fresh disposable instance for each invocation. Avoid running other benchmarks at the same time.

PowerShell example with an existing ClickHouse instance and the project's local defaults. Set CLICKHOUSE_URL, CLICKHOUSE_USER and CLICKHOUSE_PASSWORD for other local credentials. Each invocation needs an unused port and container name.

```powershell
docker run --rm -d --name traceai-span-test -p 127.0.0.1:61548:6379 redis:7-alpine redis-server --appendonly no --maxmemory 96mb --maxmemory-policy noeviction
$env:TRACEAI_BENCH_REDIS_URL = 'redis://127.0.0.1:61548/15'
pnpm bench:ingest
docker stop traceai-span-test
```

For a quick check use `pnpm bench:ingest --smoke` instead. That sends 1,000 spans and measures 10,000 and 100,000 rows. The full command sends 100,000 spans as ten concurrent requests of 100 spans per round. Each trace has one root and nine children. The acceptance clock includes request generation and loopback HTTP. The persistence clock also includes the time to empty the stream, polled every 50 ms. The reported peak is the highest stream length sampled between rounds. Check the dead-letter count and exact stored row total before using the rates.

The benchmark then clears its trial tables and generates ten-span workflow traces directly in ClickHouse in batches of 50,000. These inserts are excluded from ingestion speed. Each checkpoint verifies the table size, warms each reader once and times 20 trace lookups across the dataset and 20 hourly run-count queries for the past 24 hours. Each trace must return ten spans. The hourly counts must total one run per ten rows. Latency includes the local ClickHouse HTTP round trip and API reader parsing. The nearest-rank p99 is the slowest of 20 samples.

**Task 158 local measurements** on Windows, AMD Ryzen 3 2200U, 3,732 MiB host RAM and Node 24.14.0. The 100,000-span trial accepted 4,405 spans/s and persisted 2,179 spans/s over 45.903 seconds. The highest sampled backlog was 776 batches. Drain took 23,203 ms. The PRD target of 10,000 spans/s sustained was missed. These rates include the generator sharing one Node process with ingest and the writer. The fixture uses a local key resolver and inline payloads, so PostgreSQL authentication and object storage are excluded.

| Rows | Query | p50 ms | p95 ms | p99 ms |
|---:|---|---:|---:|---:|
| 1,000,000 | Trace | 58.71 | 133.85 | 235.83 |
| 1,000,000 | Hourly run count | 30.24 | 38.36 | 46.66 |
| 10,000,000 | Trace | 79.77 | 136.59 | 146.17 |
| 10,000,000 | Hourly run count | 42.37 | 76.64 | 80.52 |

The separate smoke check had a 7,750.86 ms maximum for the hourly query at 100,000 rows. Small local samples can vary widely. These figures cover individual reads with background merges enabled. They do not measure a full page load.

#### Local API-to-worker smoke check

Task 64 verified the Fastify API, PostgreSQL, BullMQ on Redis, and the worker with a five-node workflow.

1. Start PostgreSQL and Redis with `docker compose up -d postgres redis` and apply the migrations with `pnpm db:migrate`. Start the API with `pnpm --filter @traceai/api dev`. Point the API and worker at the same local database and Redis instance.
2. Sign up and log in through `/auth/signup` and `/auth/login`. Use the bearer token to create a workspace and a workflow.
3. Use a Manual Trigger followed by a Condition with `{{ input.approved }}`. Connect the `true` branch to an `accepted` JavaScript step that returns `{ total: input.amount * 2 }` and the `false` branch to a `declined` step that returns `{ total: 0 }`. Connect both steps to a Merge in `all` mode. Save the draft, then publish via `POST /api/v1/workflows/:workflowId/publish`.
4. Send `POST /api/v1/workflows/:workflowId/runs` with the returned `versionId` and an input such as `{ "approved": true, "amount": 21 }`. Repeat with `approved: false`. Each request returns `202` with a `runId`. With the worker stopped, PostgreSQL records the run and BullMQ holds the Condition job.
5. Start the worker with `pnpm --filter @traceai/worker start`. Look up both run IDs in `workflow_runs` and `step_runs`. Both runs finish as `succeeded`. The untaken branch is `skipped` and has no queue job. The Merge step saves `{ "accepted": { "total": 42 } }` for `true` and `{ "declined": { "total": 0 } }` for `false`.

#### Ten-node mock workflow baseline

Start the API and a worker on the same migrated PostgreSQL database and Redis queue. Use a disposable database and an empty Redis database for the benchmark. Run `pnpm bench:mock-workflow` from the repository root. Set `TRACEAI_BENCH_API_URL` to the API origin if it differs from `http://127.0.0.1:4000`.

The command creates a test workspace, publishes one workflow, and submits 200 runs with up to ten concurrent requests. The workflow runs two mock LLM steps in parallel after a Manual Trigger, merges both outputs, then follows six Condition nodes. Each run uses its own ticket input. The command checks the published version, first-attempt success of all ten steps, both mock replies, and the final merged output.

The local baseline ran on Windows x64 with Node.js 24.14.0, four logical processors, and one worker processing one job at a time. All 200 runs and 2,000 steps succeeded, all 400 mock replies matched, and all 1,800 worker jobs completed. Submission through result verification took 448.59 seconds.

#### k6 load scenarios

Use an isolated, migrated local PostgreSQL database and an empty Redis database. Start the API and scheduler with those settings. From the repository root start each benchmark worker with `pnpm --filter @traceai/worker exec node --import tsx --import ../../bench/k6/mock-latency.cjs src/main.ts`. The preload sets mock chat latency to 200 ms. Keep it limited to disposable workers.

Run each command separately with k6. Set `TRACEAI_BENCH_API_URL` to the local API origin if it differs from http://127.0.0.1:4000. Each setup creates a fresh account, workspace and published workflow. Use disposable storage because fixtures and queued work persist.

- `k6 run bench/k6/runs_burst.js` schedules 1,000 requests over one minute. Each run starts a manual trigger and nine serial mock nodes.
- `k6 run bench/k6/webhook_spike.js` climbs from zero to 500 requests/sec in one second, holds for five seconds and returns to zero in one second. Expect 60 accepted runs and HTTP 429 with Retry-After for the rest. The workflow limit stays enabled.

For a small check add `-e TRACEAI_K6_SMOKE=1` after `run`. With Docker Desktop substitute `docker run --rm --mount "type=bind,source=$PWD/bench/k6,target=/bench,readonly" grafana/k6:1.0.0 run -e TRACEAI_BENCH_API_URL=http://host.docker.internal:4000 -e TRACEAI_K6_SMOKE=1 /bench/runs_burst.js` and change the filename for webhooks. Avoid HTTP debug logs because webhook paths carry secrets. Use the scenario tag to exclude setup traffic. The checks cover admission and dropped iterations. Use the measurement instructions below for workflow completion.

##### Measure a k6 batch (Task 157)

Use one dedicated worker and a fresh workflow per scenario. Keep the API, Docker and PostgreSQL clocks synchronized to UTC. From PowerShell, capture the worker before sending traffic and after all accepted work finishes. Use the same DATABASE_URL as the API. Set the metrics port to match your worker.

```powershell
$metrics = 'http://127.0.0.1:9401/metrics'
(Invoke-WebRequest -UseBasicParsing $metrics).Content | Set-Content -Encoding ascii before.prom
k6 run bench/k6/runs_burst.js
# Keep the k6 threshold result. Wait for all accepted runs to finish.
(Invoke-WebRequest -UseBasicParsing $metrics).Content | Set-Content -Encoding ascii after.prom
pnpm bench:load-report WORKFLOW_ID ACCEPTED_RUNS LOAD_END_ISO before.prom after.prom
```

Use the published workflow ID, accepted_runs count and end timestamp printed by k6. Repeat with webhook_spike.js and new snapshots. If the queue is still busy, append the UTC timestamp of the second scrape as the last argument. The bounded report exits 1 for unfinished runs and leaves run latency and drain time null. A failed k6 threshold remains a failed load test even when every accepted workflow finishes.

The accepted and throttled API trends exclude setup. Run latency covers creation through completion in PostgreSQL. Worker steps/sec divides completed queued steps by seconds from first run creation to last finish or cutoff. The API completes the trigger inline. Peak queued steps counts overlapping queue-to-start intervals. Queue wait includes only finished work. Drain measures time from k6 teardown to the last finish. Scheduling is the worker histogram delta from executor return through follow-up enqueue. Upper bounds use the first cumulative bucket covering each percentile. Null means no observations or an unbounded bucket. Keep other workloads off the worker. A restart invalidates the sample.

**Windows local results, one worker, 200 ms mock delay** (PRD ?8.2). Both full profiles failed their arrival thresholds. The first steady graph also failed at the second mock because its input lacked the ticket. The corrected graph uses the ticket only at the first mock. Results below use the corrected graph.

| Scenario | Accepted / dropped | Accepted API p95 | Run p50 / p95 / p99 | Worker steps/sec | Peak queued | Scheduling p95 |
|---|---:|---:|---|---:|---:|---|
| Steady smoke | 6 / 0 | 338 ms | 36.972 / 37.217 / 37.239 s | 1.37 | 6 | >500 to 1,000 ms |
| Steady, 1,000/min requested | 554 / 447 | 11.36 s | 554 unfinished at 221 s | 1.42 | 554 | >500 to 1,000 ms |
| Webhook, 500 RPS requested | 60 / 2,814 | 8.81 s | 16.069 / 25.584 / 29.215 s | 1.89 | 59 | No follow-up jobs |

Steady load reached the 40-VU cap. Of 314 follow-up enqueues, 129 took at most 50 ms. The PRD p95 target below 50 ms was missed. The smoke batch used a fresh worker with zero prior samples and produced 48 follow-ups. The webhook API also throttled 125 requests (p95 5.65 s). All 60 accepted runs completed. Queue wait p95 was 25.058 s and the last workflow finished 28.749 s after load ended. The mock results do not test the separate three-worker no-op throughput target.

#### Worker crash benchmark

Set `DATABASE_URL` to a local, migrated test database without workflows and `REDIS_URL` to an empty local Redis database with a nonzero index. Run `pnpm bench:worker-crashes` from the repository root. The runner starts a local API, the scheduler, and three workers for 1,000 runs of a four-node workflow with two parallel mock calls and a merge. Set `TRACEAI_CHAOS_RUNS` to an integer of at least 1,000 for larger batches, or set `TRACEAI_CHAOS_WORKERS=2` to reduce memory use. The separate `pnpm bench:mock-workflow` baseline still runs the ten-node workflow 200 times.

After the API accepts the first run, the runner waits a randomly chosen 5–15 seconds, selects one of its workers at random, terminates it with `SIGKILL`, and starts a replacement. It draws a new interval after each replacement. The scheduler keeps running to recover interrupted work. The command reports each termination and leaves the PostgreSQL test records available for inspection. [Node.js child process signals](https://nodejs.org/api/child_process.html#subprocesskillsignal)

The crash workload starts its initial workers one at a time and makes up to two API requests concurrently. It checks PostgreSQL for finished runs every ten seconds and reads the step results for those runs through the API. It uses a workspace API key for run requests and result checks, so the benchmark can run past the editor token's lifetime. The submission and verification deadline is 45 minutes per 1,000 runs. The isolated services use ephemeral metrics ports and disable telemetry export.

Before the workload starts, the runner installs a PostgreSQL trigger that records each successful step write by run, node, and iteration. The benchmark parent hosts one mock service for the batch. Workers send the step key (run, node and iteration) and request through the child process channel. The service shares pending replies and replays successful replies for matching requests. It rejects a changed request under the same key. Each fresh provider execution increments Redis, including a retry after a provider failure. The classifier and summarizer use distinct prompts and every run has a unique ticket. The runner saves those counters in PostgreSQL after the workers stop. [PostgreSQL trigger behavior](https://www.postgresql.org/docs/current/trigger-definition.html)

##### Check a saved crash batch

The crash benchmark checks its results automatically. To repeat the check, set `DATABASE_URL` to the same completed benchmark database and run `pnpm bench:check-crashes` from the repository root. For larger batches, set `TRACEAI_CHAOS_RUNS` to the original requested count. The check reads one PostgreSQL snapshot and needs only the saved database. Batches created before Task 153 lack the mock call history required for a full check.

For 1,000 runs, expect 1,000 successful runs with finish times, 4,000 matching step success writes, and 2,000 mock calls. All four nodes in this workflow must finish on the first attempt. The command exits with a failure and lists the affected checks if any totals or individual step keys disagree. A mock call recorded before a worker dies still counts if a replacement calls the mock again.

The scheduler moves a waiting job to the front when PostgreSQL confirms that its running lease expired. Missing or finished jobs also get front placement when recovered from an expired lease. Normal queue scans preserve FIFO order. An active BullMQ job still needs stalled-job detection.

The report counts lost and duplicate successful steps by run, node and iteration. Repeated mock calls have a separate count. Each interrupted step contributes one sample per crash, from the kill request to its first successful write under a later claim. This includes the lease wait and queue delay. Idle kills add no samples. An unresolved interruption fails the check and is excluded from timing. PostgreSQL interpolates the median (p50) and 95th percentile (p95) and rounds to milliseconds. Empty samples give null percentiles. Older batches without claim tracking return `recovery: null`.

Task 154 ran 1,000 workflows on Windows with two workers and 120 forced worker replacements. All 4,000 steps succeeded once, with zero lost or duplicate completions. All 143 interrupted steps recovered. Median recovery was 488,493 ms and p95 was 736,228 ms. The scheduler temporarily lost its Redis lease during the run. Both the live and saved checks failed because 2,000 distinct mock requests produced 2,009 calls.

Task 155 passed both the live and offline checks with two workers and 132 forced replacements. All 1,000 workflows succeeded in 1,394.76 seconds. PostgreSQL recorded 4,000 successes with zero lost or duplicate completions. All 117 interrupted steps recovered. Median recovery took 63,121 ms and p95 took 116,474 ms. The provider executed exactly 2,000 calls. Redis lease and event timeouts occurred during the run.

To test the checker itself, set `TRACEAI_CHAOS_TEST_DATABASE_URL` to a separate, empty, migrated local test database. Run `pnpm exec vitest run bench/chaos/crash-invariants.integration.test.mjs`. The test verifies a healthy batch and changes one record at a time to check the failure cases. PostgreSQL rolls back the test data and trigger at the end.

The task 86 run on Windows recorded 53 terminations and replacements at ten-second intervals. All 200 runs, 2,000 steps, and 400 mock replies passed. Submission through result verification took 530.55 seconds. A stalled BullMQ job recovered, and the scheduler regained its Redis lease after briefly losing leadership.

The task 87 run reached 61 worker replacements before the workload timed out. The scheduler and workers resumed the same batch with crash injection stopped. The checker found 200 terminal runs and 2,000 committed success writes with zero duplicates. All runs succeeded, and the database confirmed 400 expected mock replies and 200 final outputs.

After the task 88 fixes, the command passed in one invocation. It verified 200 successful runs, 2,000 success writes, zero duplicates, and 400 mock replies after 43 worker replacements. Submission through result verification took 431.06 seconds. The scheduler regained its Redis lease and the stalled job recovered during the benchmark.

Task 152 passed on Windows with two local workers and 123 forced terminations and replacements. The sampled delays ranged from 5,027 to 14,954 ms. All 1,000 runs succeeded in 1,224.28 seconds, including submission and API verification. The runner checked 2,000 mock replies and every merged output. PostgreSQL recorded 4,000 matching successful step writes and zero duplicate successes. Redis commands timed out temporarily, BullMQ flagged five stalled jobs, and the scheduler regained leadership during the run.

Task 153 tested the checker with a healthy batch and 17 deliberately broken cases. During a new batch with 199 worker replacements, all 1,000 runs succeeded and each of the 4,000 steps recorded one success. The first counter export failed. After fixing the export, we saved the original Redis counts and ran `pnpm bench:check-crashes`. It failed as expected because 11 prompts were counted twice (2,011 calls for 2,000 prompts).

#### 30-day Dashboard benchmark

Start local ClickHouse with `docker compose up -d clickhouse`, then run `pnpm bench:dashboard` from the project directory. Set `CLICKHOUSE_URL`, `CLICKHOUSE_USER`, and `CLICKHOUSE_PASSWORD` if your local settings differ from the Compose defaults. If you specify a different ClickHouse user without a password, the benchmark sends an empty password. The ClickHouse account needs permission to create and remove the benchmark database and manage its test view.

Compose limits the ClickHouse container to 1.5 GiB and sets a default server budget of 1.25 GiB. ClickHouse corrects its memory accounting every 100 ms. It samples system metrics every 10 seconds and flushes the two metric logs every minute to reduce background merges. The benchmark prints the effective budget. Set `CLICKHOUSE_MAX_SERVER_MEMORY_USAGE` in bytes to adjust the server budget within the container limit. Run `docker compose up -d --no-deps clickhouse` to apply the configuration. [Compose memory limits](https://docs.docker.com/reference/compose-file/services/#mem_limit) · [ClickHouse memory worker settings](https://clickhouse.com/docs/reference/settings/server-settings/settings/memory-worker) · [ClickHouse system metrics](https://clickhouse.com/blog/common-issues-you-can-solve-using-advanced-monitoring-dashboards)

The benchmark uses the app migrations and loads 1,555,200 synthetic spans into a separate database by default. Set `TRACEAI_BENCH_RUNS_PER_MINUTE` to change the data volume while keeping the full 30-day window. One run per minute generates 388,800 spans. Setup waits for ClickHouse, pauses merges on the fixture tables, and loads at most 10,000 spans per insert with 250 ms between inserts. It compacts the spans, refreshes the node cost snapshot, and then compacts the run, step, and node cost rollups. The benchmark waits for the isolated Fastify app's daily run-latency metrics request to return HTTP 200 with data. Each view then warms up with eleven parallel Dashboard requests and starts timing when all eleven succeed. The all-workflows and single-workflow views, including the workflow and model cost groupings, each get twenty measured loads. Every timed request must return data, and each query must have a 95th-percentile response time below 1,000 ms. The benchmark attempts to remove the fixture database when it finishes or handles an error.

### D4. Release & Environments

#### Single VPS with Caddy (Task 165)

Use a dedicated Linux VPS with Docker Engine, Compose v2 and OpenSSL. Work in `traceai/` on the server. Point both your web hostname and its `api.` subdomain to this server. For example, use `demo.example.org` and `api.demo.example.org`. Allow inbound TCP 80 and 443 for Caddy and restrict SSH to the operator. Keep the demo private to testers until Task 166.

In Bash, replace the sample hostname. Run this once for a new installation. Store an encrypted backup of the file separately. Losing the master key prevents access to stored credentials.

```bash
(
  set -eu
  umask 077
  set -C
  {
    echo 'DOMAIN=demo.example.org'
    for name in POSTGRES_PASSWORD CLICKHOUSE_PASSWORD MINIO_ROOT_PASSWORD JWT_ACCESS_SECRET JWT_REFRESH_SECRET INGEST_INTERNAL_TOKEN
    do
      echo "$name=$(openssl rand -hex 32)"
    done
    echo "MASTER_KEY=$(openssl rand -base64 32)"
  } > deploy/.env
)
```

Keep the same secrets on upgrades. The web build embeds the API hostname, so rebuild when the domain changes. Validate the file before starting. The migration service runs once before the backend starts.

```bash
dc() { docker compose --env-file deploy/.env -f deploy/compose.yml "$@"; }
dc config --quiet
dc build migrate web
dc up -d
dc ps -a
dc logs --tail=30 migrate caddy
```

Expect migration exit 0 and a healthy API. ClickHouse runs the SQL directory only when its volume is new. For upgrades, back up the databases and apply any new ClickHouse migrations in filename order before switching workloads. Keep the previous release and matching backups available for rollback. Use `dc down` to stop the stack while retaining volumes.

After DNS and certificate issuance, set the hostname below to the same value as above.

```bash
domain=demo.example.org
curl -fsS "https://api.$domain/health"
curl -fsS -o /dev/null "https://$domain/login"
```

Open the web address, sign up, log in and test Ticket triage. Confirm live progress, a successful run and a readable trace. Reload to check session refresh. Check `dc logs --tail=50 api worker scheduler ingest writer` if a run stalls or spans are missing. Record the deployed revision, URLs and smoke results before marking Task 165 complete.

| Env | Purpose | Data |
|-----|---------|------|
| local | Docker Compose full stack | seed data, mock LLM |
| staging | auto-deploy from `main` | test workspace |
| production | manual promote after smoke tests | real |

Database migrations run as a separate step before app rollout; they must be backward compatible (expand → migrate → contract).

For the local credential keyring, set `MASTER_KEY` in the local `.env` to a standard base64 string encoding 32 random bytes. Generate a key with `node -p "require('node:crypto').randomBytes(32).toString('base64')"`. Run `pnpm db:migrate` before using the credential API. Keep the version 1 master key available while stored envelopes reference it.

An owner creates a credential by posting `{ name, type, value }` to `/api/v1/workspaces/:workspaceId/credentials`. Owners can patch the name, replace the value, or delete the credential at `/api/v1/credentials/:credentialId`. Both owners and members can list or read metadata. Creating or replacing a value returns HTTP 503 when encryption is unavailable. Credential values and encrypted fields are excluded from every response.

To use a stored key, set the LLM provider to `openai` and enter the ID of an `openai` credential from the same workspace. The API and worker use the same `MASTER_KEY`. If a selected credential is missing, belongs to another workspace, or cannot be decrypted, the step fails before calling OpenAI. Leaving the field blank uses the existing local `TRACEAI_OPENAI_API_KEY` setting. Safe-mode LLM execution uses the mock provider and skips credential lookup.

#### Scraping platform metrics

With the services running, scrape `GET /metrics` on these ports.

| Service | Default local target | Port setting |
|---------|----------------------|--------------|
| Worker | `127.0.0.1:9401` | `WORKER_METRICS_PORT` |
| Scheduler | `127.0.0.1:9402` | `SCHEDULER_METRICS_PORT` |
| Ingest receiver | `127.0.0.1:9403` | `INGEST_METRICS_PORT` |
| Trace writer | `127.0.0.1:9404` | `TRACE_WRITER_METRICS_PORT` |

For a local check, run `(Invoke-WebRequest http://127.0.0.1:9401/metrics).Content`. The trace writer runs separately with `pnpm --filter @traceai/ingest start:writer`. Set `METRICS_HOST` to a private bind address when the scraper runs on another host. The endpoints use no credentials, so keep access on the private monitoring network.

Queue depth and trace stream lag describe shared Redis state. Use the maximum across replicas for those gauges. A `NaN` reading means Redis could not supply the sample. Counters and histograms track each process's work.

#### Viewing platform health in Grafana

1. From the directory containing `docker-compose.yml`, run `pnpm dev` with the local data services running. Start the trace writer in a separate terminal with `pnpm --filter @traceai/ingest start:writer`.
2. Start the optional monitoring services from the project directory with `docker compose --profile monitoring up -d prometheus grafana`.
3. Open [TraceAI Platform Health](http://127.0.0.1:3001/d/traceai-platform/traceai-platform-health). Grafana may take a few minutes to prepare its database on the first start. Sign in as `admin`. The initial password is `admin` unless you set `GRAFANA_ADMIN_PASSWORD` before creating the Grafana volume.
4. Check [Prometheus Targets](http://127.0.0.1:9090/targets) if an endpoint shows **Down**. The default scrape config reaches host services using Docker Desktop's `host.docker.internal`. If you use other addresses or change metrics ports, update `infra/prometheus/prometheus.yml` and restart Prometheus. Keep metrics listeners on a private address reachable by the scraper.

The profile limits Prometheus to 128 MiB and Grafana to 512 MiB. Prometheus scrapes every 15 seconds and retains one day of data. Rate and latency charts need multiple scrapes and relevant activity. Run a local workflow to populate step metrics. Repairs and dead-letter series appear after the first such event. To stop only monitoring, run `docker compose --profile monitoring stop grafana prometheus`.

### D5. Definition of Done (per feature)
- Requirement IDs from the PRD are referenced in the PR.
- Tests added (unit + integration where relevant).
- Traces/metrics emitted for new execution paths.
- Docs updated (this file or `architecture.md` when flows change).
- Demo GIF/screenshot attached to the PR for UI changes.
