---
title: M2 verdict and case contract
summary: Operator verdicts and explicit case capture on reviewed Paperclip runs
---

# M2 verdict and case contract

M2 records one person's decision about a finished run — accepted or sent back —
as a categorical score on that run's Langfuse trace. The verdict contributes to
the issue's sent-back count without changing its status, approval gates, or
review workflow.

The critic's numeric score is separate. A person verdict never changes or
replaces it.

## Status of each piece

| Piece | Where | Status |
| --- | --- | --- |
| `personVerdictInputSchema`, `PersonVerdictInput`, `PersonVerdictReceipt` | `packages/shared` | Ships in this revision |
| `personVerdictApi.record(runId, input)` | `ui/src/api` | Ships in this revision |
| `POST /api/heartbeat-runs/:runId/person-verdict` and delivery outbox | `server` | Saves in Paperclip; Langfuse delivery is asynchronous |
| `POST /api/heartbeat-runs/:runId/cases` and delivery outbox | `server` | Saves only on an explicit Add to cases action |
| Cached critic score and sent-back count | `packages/db`, `server` | Updated in the background; issue reads use Paperclip only |
| Cookbook recipe, revision, case, and stats reads | `server` | Board-only reads for the configured company |
| Wiring the operator actions in Inbox, Reviews, and Run View | build lane | Not part of the engine slice |

Per-run verdict reads are outside this slice. An endpoint only becomes
available on an instance after it runs the corresponding server revision.

## Operator action

When Sebastian accepts or sends work back in Inbox or Reviews, the build lane
calls this endpoint after the canonical review action has succeeded on that
exact run. It keeps the exact submission payload if Paperclip does not
acknowledge the save. A `pending` delivery is already saved and is not a
reason to ask the person to enter the note again.

Use the run attached to the work being reviewed. If the review doesn't identify
a run, don't pick the issue's most recent run: sending work back can start a new
run before the score request arrives.

The value is categorical: `accepted` or `sent_back`. Sent back needs a note that
says what to change. Accepted may carry one.

## Request

```
POST /api/heartbeat-runs/{runId}/person-verdict
Content-Type: application/json

{
  "value": "sent_back",
  "note": "Include the missing source reference.",
  "decidedAt": "2026-12-03T18:04:00.000Z"
}
```

- `value` is the only choice; no numeric or nullable variant.
- `note` is trimmed and must be 1–4000 UTF-16 code units when present. A blank note is
  not the same as no note.
- `decidedAt` is when the person decided, in ISO 8601 UTC. The build lane keeps
  it stable across retries, so the same decision produces the same score.
- Extra properties are rejected. The shared Zod schema is the source of truth.

The caller never supplies a trace id, session id, agent id, or company id. The
server derives them from the persisted run.

## Reviewed-run receipt

`202` after Paperclip has committed the verdict locally:

```ts
type PersonVerdictReceipt = {
  verdictId: string;
  issueKey: string;
  runNumber: number;
  deliveryStatus: "pending" | "delivered";
  scoreId: string | null;
  traceId: string | null;
};
```

The reviewed run's UUID is the `runId` in the request path; it is not repeated
in the receipt.

```json
{
  "verdictId": "…",
  "issueKey": "PAP-123",
  "runNumber": 4,
  "deliveryStatus": "pending",
  "scoreId": null,
  "traceId": null
}
```

`pending` means delivery has not been acknowledged, even when the worker has
already pinned a target. An identical submission after delivery returns
`delivered` with the same `verdictId` and the acknowledged score and trace IDs.
Langfuse readback may lag behind its delivery acknowledgment.

## Source of truth and delivery

`person_verdicts` (migration `0536`) is Paperclip's source of truth. The same
row holds immutable run identity, the normalized decision and note, retry state
and the chosen Langfuse target. The save commits with a note-free activity
entry; it does not open a network connection.

The background worker claims due rows with a recoverable lease and retries
with capped exponential backoff. It commits the chosen target before posting a
score and never repeats the lookup for that row once a target is pinned. A
lost acknowledgment repeats the same score id and timestamp on that trace.
Pause the worker for a drain, not by deleting pending verdicts.

## Which run can be scored

Only an existing, terminal, issue-bound run with a persisted join of
`{ id, companyId, issueKey, runNumber, agentId }`. The caller must be on the
same-company board with permission to read the run and mutate its bound issue.

The endpoint refuses, and writes nothing, when the run is not terminal or
issue-bound, the join is missing, the run belongs to another company, or the
caller lacks either permission.

## Trace lookup

The delivery worker reads the deployed Langfuse API to select a target:

```
GET /api/public/v2/observations?sessionId={issueKey}&fields=basic,metadata,trace_context
```

with filters for root observations and the persisted run and company IDs, and
cursor paging. Paperclip independently verifies the returned keys. Paging is
bounded; the lookup fails closed rather than guessing.

The target is the latest matching **root** observation by `startTime`, with a
stable tiebreak. A match requires all of:

- `sessionId` equals the persisted `issueKey` exactly;
- root metadata `runNumber` equals the persisted run number;
- root metadata `agentId` equals the persisted agent id;
- the M1 transport's flattened root attributes `attributes.paperclip.run.id`
  and `attributes.paperclip.company.id` equal the persisted run id and company
  id exactly.

Any mismatch means no trace, and no score. A child observation or another run's
trace is never a fallback.

### Read a trace from a run UUID without saving a verdict

1. On the Paperclip instance that ran the task, fetch
   `GET /api/heartbeat-runs/{runId}`. Take `id`, `companyId`, `issueId`,
   `issueKey`, `runNumber`, `agentId`, `recipeId`, and `recipeVersion` from
   that response. For the escrow qualification, check the pre-wake
   `GET /api/issues/{issueId}` and terminal run both show
   `escrow-prospect-pack`, integer `3`.
2. With the Langfuse project key, send the following URL-encoded parameters
   to `GET /api/public/v2/observations`. Replace the placeholders from the
   run response:

   ```text
   sessionId={issueKey}
   isRootObservation=true
   fields=basic,metadata,trace_context
   limit=100
   filter=[{"type":"stringObject","column":"metadata","key":"attributes.paperclip.run.id","operator":"=","value":"{runId}"},{"type":"stringObject","column":"metadata","key":"attributes.paperclip.company.id","operator":"=","value":"{companyId}"}]
   ```

3. Pass each returned cursor as `cursor` (the engine caps this at 20 pages
   and 2,000 observations) and independently recheck the complete join
   above. Pick the latest matching root by
   `startTime`, then descending observation ID, then descending trace ID.
   Use that root's `traceId`, not its observation ID. Check its recipe
   metadata against the run's pin for qualification. A healthy empty lookup
   immediately after termination can mean indexing is still pending. The dev
   checker retries the same query after 1, 2, 4, then up to 8 seconds between
   attempts, with a 120-second cap that includes requests. It never falls
   back to a different run in the session. Cookbook rechecks on the next
   request; issue-score sync keeps the existing score and rechecks on the
   next five-minute refresh. Neither production read waits for indexing.

Check attachments separately with `GET /api/issues/{issueId}/attachments`:
only rows whose `originatingRunId` equals the terminal run count as that run's
artifacts. Verify their bytes and hashes separately. Requested model is not
proof of the actual provider/model. Use observed provider or generation
evidence, and keep unknown usage and unpriced cost distinct from measured zero.

For the escrow recipe's `evidence.json`, use the terminal run UUID as
`runs[].receiptId`, the persisted ordinal as `runs[].runNumber`, and the exact
Langfuse root's `traceId`. Verify the issue pin before the wake separately.
Use `startedAt`, `finishedAt`, and `agentId` from the run, and retain
`cachedInputTokens` as well as uncached `inputTokens` when
`rawInputIncludesCached` is false. Do not turn a null `costUsd` or an unpriced
cost status into zero. Attachments are matched by `originatingRunId`; verify
the asset bytes against the returned hash outside the trace lookup. On a
new native OpenCode run with a managed provider route, read `observedModel`
and `observedProvider` from the exact root's Langfuse metadata. These are
reported by the provider response, not copied from the configured route.
If the vendor is absent, record it as unknown. Older traces are not backfilled.

## Score write

```
POST /api/public/scores
```

- Send a single-element batch. Langfuse v4 returns `202` with
  `{ "message": "Accepted" }` on acceptance.
  `207` is a rejected write for this one-score batch.
- name `paperclip.person_verdict`, data type `CATEGORICAL`, string value
  `accepted` or `sent_back`;
- `comment` carries the note;
- `metadata.source` is `person`. The REST top-level `source` stays `API`
  because `person` is not an accepted enum there;
- only `traceId` is set — no session score;
- the id is deterministic over the exact submission: run id, actor,
  `decidedAt`, value, note, and trace id. Repeating a retry reuses the same
  score id and timestamp;
- when the target observation carries an environment, the score preserves it.

Each transport step has a bounded deadline and body size. Requests disallow
redirects. Provider bodies and credentials never appear in delivery logs.

## Server configuration

Delivery is configured for one company in the server environment (never from
the browser, never committed). Saving verdicts does not require these values.

| Variable | Value |
| --- | --- |
| `PAPERCLIP_M2_LANGFUSE_COMPANY_ID` | The company whose verdicts may be written |
| `PAPERCLIP_M2_LANGFUSE_URL` | Origin only: HTTPS, or HTTP on loopback |
| `PAPERCLIP_M2_LANGFUSE_PUBLIC_KEY` | Langfuse project public key |
| `PAPERCLIP_M2_LANGFUSE_SECRET_KEY` | Langfuse project secret key |

Set all four for delivery through the deployment's server secret
store, for example:

```sh
PAPERCLIP_M2_LANGFUSE_COMPANY_ID=<company-id>
PAPERCLIP_M2_LANGFUSE_URL=http://127.0.0.1:3300
PAPERCLIP_M2_LANGFUSE_PUBLIC_KEY=pk-lf-…
PAPERCLIP_M2_LANGFUSE_SECRET_KEY=sk-lf-…
```

The UI client holds no keys. Check connectivity from the Paperclip server host
before enabling delivery.

### Old-Macbook private forward

Old-Macbook runs `com.tryveto.ppc-langfuse-forward` as user `seb`. SSH binds
`127.0.0.1:3300` on Old-Macbook and connects to `127.0.0.1:3300` on
Little-Macbook. It uses the existing SSH key, a dedicated pinned host-key file,
`KeepAlive`, a 15-second launchd throttle and SSH keep-alives (20 seconds,
three missed replies). There is no Cloudflare path or LAN listener for Langfuse.

Run these on Old-Macbook as `seb`:

```sh
label=com.tryveto.ppc-langfuse-forward
domain="gui/$(id -u)"
plist="$HOME/Library/LaunchAgents/$label.plist"
launchctl print "$domain/$label"
curl -fsS http://127.0.0.1:3300/api/public/health
tail -40 "$HOME/Library/Logs/PPC/langfuse-ssh.stderr.log"
```

- Stop for this login: `launchctl bootout "$domain/$label"`.
- Restart after stopping: `launchctl bootstrap "$domain" "$plist"`.
- Remove: stop it first, then remove just `"$plist"` and
  `~/.ssh/ppc-langfuse-little-known-hosts`. Keep the SSH identity and logs.

### Daytime credential cleanup

On Old-Macbook, an ad hoc `psql` preflight read the production connection URI
from instance config and passed it in `PGDATABASE`. The default socket's
PostgreSQL logged it as a rejected database name, exposing part of the
production database password. The production listener was verified on
`127.0.0.1:54429` only. Do not pass a URI in `PGDATABASE`; pass connection
fields separately and keep the password out of arguments and output.

- **PostgreSQL log:** `/Users/seb/Library/Application Support/Postgres/var-15/postgresql.log`,
  observed lines 432973–432974 (`2026-12-03 17:29:54.457 EST` and
  `2026-12-04 01:07:19.935 EST`). In the daytime window, rotate the log through
  PostgreSQL's supported procedure and verify it reopened a new file before
  redacting the two timestamped `FATAL` records from the closed copy. Do not
  edit or replace an open log. Verify zero matches by count only; never print
  the affected lines.
- **Deploy transcript:** the second record also appeared in Desktop Commander
  output for PID 75989 in the M2 verdict deploy session. Request redaction of
  that output and any retained copy through the transcript owner's controls.
  The preflight read the value at runtime; it was not in the command text.

Do not scrub logs or rotate the password overnight. Sebastian will schedule
daytime credential rotation and coordinate the log and transcript cleanup.

## Review-only follow-up

A successful original assignment on a recipe-pinned review task can finish
without a run-authored issue comment. Paperclip's default legacy policy then
queues one status-only `missing_issue_comment` wake so the agent can supply
prose. For a recipe whose workflow supplies a review handoff separately,
that extra prose turn is unnecessary.

Two server values opt one company's recipe out of that follow-up:

| Variable | Value |
| --- | --- |
| `PAPERCLIP_M2_REVIEW_ONLY_COMPANY_ID` | The company whose pinned review runs skip the follow-up |
| `PAPERCLIP_M2_REVIEW_ONLY_RECIPE_ID` | The exact recipe id those runs must carry |

The default is off. Both values must be non-blank and match the persisted run
exactly. They are read from the server environment, never the browser, and this
policy adds no database or API shape change.

When both match, the run also needs a persisted positive `recipeVersion` and
`runNumber`, `scopeKind = issue`, the same `issueId` as the run context,
`status = succeeded`, `invocationSource = assignment`, `wakeReason =
issue_assigned`, and no `retryOfRunId`. Preparation retries can keep the
original assignment wake context, so lineage disqualifies them.

The live task must be in the same company, at board scope, and `in_review`.
It must also have one of these durable human handoffs:

- its persisted execution state is a valid `pending` stage of type `review`
  or `approval` with a valid stage id and a `user` current participant;
- this exact run left an undismissed `pending` `request_confirmation`
  interaction with `effectiveResolverPolicy = human_only`, matched on company,
  issue and `sourceRunId`.

Only then does Paperclip mark the comment policy `not_applicable` and queue no
follow-up. Plain `in_review` progress with no human decision point, an
`in_progress` task, and a run that left no disposition keep the ordinary
comment and recovery behavior. A comment the run already posted still wins,
and the retry-exhaustion and requirement checks still run first.

ESC-1's connectivity Run 1 is exactly the excluded case: it produced no pack
and left no human confirmation, so its 95 ms `missing_issue_comment` wake is
unchanged by this setting.

Unchanged by the setting:

- the run's terminal result, the issue's status and its execution lock;
- explicit send-back, Retry/Resume, failure recovery, and every other wake
  reason;
- unconfigured or mismatched companies and recipes, and unpinned work.

Skipping the follow-up does not verify the pack itself. The recipe still
owns its review handoff. The policy never records a person verdict, moves
an approval gate, or marks the pack accepted.

The focused tests live with the heartbeat process-recovery suite:

```sh
env -u DATABASE_URL -u PAPERCLIP_TEST_DATABASE_URL -u PAPERCLIP_TEST_POSTGRES_ADMIN_URL \
  pnpm exec vitest run server/src/__tests__/heartbeat-process-recovery-part-*.test.ts \
  -t 'M2 explicit review'
```

## Unavailable, no join, and retries

- **400:** invalid request body. Fix the input before retrying.
- **403/404:** write access denied, or the run is missing or not visible.
- **409:** the run is not finished and issue-bound, or it has no numbered join.
- If Langfuse is down, a trace is not indexed yet, or delivery is not
  configured, the verdict stays in Paperclip. A trace lookup never picks a
  different run as a fallback.

When retrying a Paperclip save, reuse the run id, actor, `decidedAt`, value and
note. This keeps the same `verdictId`. Do not resend with a new timestamp.

## What this slice does not change

- No issue status transition and no approval-gate action. The endpoint is
  called after the person's review action, not instead of it.
- No change to Inbox or Reviews workflow, and no new page.
- `0536` adds the outbox table. Deploy with a verified backup and a drain.
- Recording or delivering a verdict does not write a critic score.
- Recipe-change experiments are outside the Cookbook read slice.

## Issue summary sync

Paperclip issue rows never call Langfuse. They serve a cached `score`
and its source timestamp, `scoreAsOf`. `scoreSyncedAt` records when Paperclip
cached the current value. If Langfuse is down or the latest finished run has no
score yet, the row keeps the previous value and its timestamps. Before any score
is known, these fields are null.

A score read sends the issue key to Langfuse as the session ID. The worker
looks up scores only for a task in the configured company that meets all
these checks:

- board scope;
- `open` visibility;
- no recorded privacy root and no recorded privacy parent;
- no project, or an open project in the same company.

Board scope alone is not visibility: an open task inside a private project, or
a private task on the board, is ineligible. The same predicate selects
candidates, gates the claim and the publish CAS, and is probed again after the
claim. A privacy transition between the claim and that probe prevents the
provider read entirely.

An open task with a recorded privacy parent or privacy root is ineligible.
The worker does not traverse those edges to admit tasks. That would require
separate privacy qualification.

It uses each issue's latest finished, numbered run, even before a person has
reviewed it. A new run in progress does not mask the last finished one. It
checks the trace against that exact run before accepting a numeric critic score
on the 0–10 scale, whether scored on the trace or an evaluator observation on
that trace. Set `PAPERCLIP_M2_LANGFUSE_CRITIC_SCORE_NAME` to the critic's exact
emitted name; the default is `paperclip.critic`. Categorical person verdicts and
similarly named scores are not critic evidence.

Local sent-back count repair runs first on every sweep, before any eligibility
check, so it keeps counting verdicts for ineligible tasks too. Only the provider
read is subject to the provider pause: after that read fails, the worker waits
one minute before another remote read, and local count repair continues during
that pause. A local database error while publishing a score is not a provider
failure. It does not start the pause and surfaces to the delivery coordinator
as a local error.

`sentBackCount` comes from durable Paperclip verdicts and includes pending
delivery. Retrying a verdict does not increase the count again.
`unreadCount` is `0` or `1` for the signed-in board viewer under Paperclip's
existing unread rules. Do not share or persist it as a company-wide issue
property. `includeReadState=true` requests it on list rows.

Migration `0538` adds the cached issue fields. The worker does not move an
issue or advance its ordinary `updatedAt` just because measurement data was
checked or refreshed.

The sync and outage tests use disposable Paperclip data and a fake provider:

```sh
pnpm exec vitest run server/src/services/m2-langfuse-issue-score.test.ts \
  server/src/services/m2-issue-sync.test.ts \
  server/src/services/m2-person-verdict-outbox.test.ts \
  server/src/__tests__/issues-user-context.test.ts \
  server/src/__tests__/issues-assignee-unread.test.ts
```

## Add to cases

On an explicit **Add to cases** action, POST `{ note?: string }` to
`/api/heartbeat-runs/{runId}/cases`. The `runId` must be the one reviewed,
even if sending it back already started a new run. Recording a verdict alone
does not add a case. Do not have the curator automate this action.

Paperclip saves one case per company and run. The first capture is immutable:
retrying with the same note or no note returns the same case. A different
note returns `409`. The input is the credential-redacted title and description
captured in that run's assignment snapshot. Paperclip
also saves a protected run URL as an output reference and the optional
operator note. It does not copy the output, transcript, raw prompt, or related
comments. Private tasks, tasks that inherit privacy, and personal conversations
are not exported.

The `202` receipt is valid as soon as the transaction commits. `pending`
means the case is saved locally and delivery has not been acknowledged.
When delivery succeeds, the case appears in the configured Langfuse
project in `paperclip-cases/<recipeId>`, with its pinned integer recipe version.
Provision that dataset before using delivery; the worker never creates or
changes dataset definitions. If Langfuse or the dataset is unavailable,
the row stays pending and retries with capped backoff. Delivery runs for the
company configured for Langfuse verdicts; captures in other companies stay
local. The operator note is case metadata, not a ground-truth expected output.

Migration `0537` adds the case outbox. Deploy with a verified backup and a
drain, just as with the verdict outbox.

Run the cases checks with a disposable test database and a fake Langfuse
endpoint. These commands do not write to the production project:

```sh
pnpm exec vitest run packages/shared/src/validators/recipe-case.test.ts \
  server/src/services/m2-langfuse-case.test.ts \
  server/src/services/m2-recipe-case-outbox.test.ts \
  server/src/__tests__/heartbeat-run-privacy-routes.test.ts
pnpm --filter @paperclipai/db check:migrations
```

## Cookbook reads

The [Cookbook API](../api/cookbook.md) reads committed Git recipe metadata,
locally captured cases, and bounded Langfuse statistics for a recipe revision.
The recipe's `version` is its integer Paperclip pin; the revisions list also
returns the manifest's semantic version as `manifestVersion`.
It does not install or approve recipes, edit cases, or run experiments.
Git is the working catalog for this slice; approved recipes moving to Langfuse
Skill Management is a separate cutover. A case can be read while its delivery
is pending without consulting Langfuse.

## Process-loss fixture

This is an opt-in macOS qualification for the M1 build lane. Run it from the
PPC checkout using the repository's pinned OpenCode, native Runner, and
`/usr/bin/sandbox-exec`. Do not point it at an existing OpenCode service, a
deployed Paperclip, or a paid provider.

```sh
node scripts/agent-preflight.mjs
env -u DATABASE_URL -u PAPERCLIP_TEST_DATABASE_URL -u PAPERCLIP_TEST_POSTGRES_ADMIN_URL \
  PAPERCLIP_LIVE_OPENCODE_PROCESS_LOSS=1 \
  pnpm exec vitest run server/src/services/native-runtime/opencode-process-loss.live.test.ts
```

The fixture uses a disposable Paperclip database and a fake provider on
`127.0.0.1` with no upstream or real model credentials. Seatbelt prevents
the Runner and its children from connecting off-host. The test holds a model
request open, verifies that the run is persisted, kills only that run's
OpenCode process, then reads Paperclip's persisted recovery result.
Set `PAPERCLIP_LIVE_EVIDENCE_PATH` to a new path to save the synthetic
result as JSON. The fixture refuses to overwrite an existing result.

The fixture pins the current behavior: OpenCode `1.18.34` receives one
nonce-bearing model request. When its process exits, the run fails with
`adapter_failed` and `opencode_server_exited`. Native finalization stays
`committed` with no native failure code. The issue becomes blocked, its
execution lock clears, and Paperclip records an active
`native_continuation_requires_reconciliation` recovery action. No automatic
retry is scheduled, and no successor starts during the test's observation
window. This does not qualify an operator Retry or a successful second run.

## Local verification

Run the route and transport tests without external services:

```sh
pnpm exec vitest run server/src/services/m2-langfuse-verdict.test.ts server/src/services/m2-person-verdict-outbox.test.ts server/src/__tests__/heartbeat-run-privacy-routes.test.ts
```

The opt-in live test creates only synthetic traces and scores in the local
`paperclip` Langfuse project. It reads credentials in memory, uses no Paperclip
production API, and reads back both human verdicts and a separate critic score.

```sh
PAPERCLIP_LIVE_M2_VERDICT=1 pnpm exec vitest run server/src/services/m2-langfuse-verdict.live.test.ts
```

The separate two-Mac proof briefly stops the actual Old-Macbook SSH forward,
submits to a disposable Paperclip database, then restores the forward and reads
back a single synthetic score. It restores the forward on EOF or error. Do
not use this check during another deploy or outage drill.

```sh
env -u DATABASE_URL -u PAPERCLIP_TEST_DATABASE_URL -u PAPERCLIP_TEST_POSTGRES_ADMIN_URL \
  PAPERCLIP_LIVE_M2_FORWARD_OUTAGE=1 \
  pnpm exec vitest run server/src/services/m2-verdict-forward-outage.live.test.ts
```
