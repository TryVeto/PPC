---
title: M2 verdict contract
summary: Operator accept and send-back verdicts on a run's persisted Langfuse trace
---

# M2 verdict contract

M2 records one person's decision about a finished run — accepted or sent back —
as a categorical score on that run's Langfuse trace. The score is evidence for
learning, not a control signal: it never changes an issue, an approval gate, or
a review workflow.

The critic's numeric score is separate. Nothing in this contract reads,
averages, or writes it.

## Status of each piece

| Piece | Where | Status |
| --- | --- | --- |
| `personVerdictInputSchema`, `PersonVerdictInput`, `PersonVerdictReceipt` | `packages/shared` | Ships in this revision |
| `personVerdictApi.record(runId, input)` | `ui/src/api` | Ships in this revision |
| `POST /api/heartbeat-runs/:runId/person-verdict` and the Langfuse writer | `server` | Implemented and verified locally; requires deployment and configuration |
| Calling the client after an Inbox or Reviews decision | build lane | Not in this revision |

This slice has no route to read verdicts back and no page that submits one. Do
not treat the path here as an available engine endpoint until the server slice
is deployed.

## Operator action

When Sebastian accepts or sends work back in Inbox or Reviews, the build lane
calls this endpoint after the canonical review action has succeeded on that
exact run. It keeps the exact submission payload for retries and surfaces a
score failure; a score failure does not undo the person's decision.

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

## Success

`201` with the receipt:

```json
{
  "scoreId": "…",
  "traceId": "…",
  "issueKey": "PAP-123",
  "runNumber": 4
}
```

Langfuse has accepted the score for ingestion when the receipt returns.
Its read API and trace page can lag behind that acknowledgment.

## Which run can be scored

Only an existing, terminal, issue-bound run with a persisted join of
`{ id, companyId, issueKey, runNumber, agentId }`. The caller must be on the
same-company board with permission to read the run and mutate its bound issue.

The endpoint refuses, and writes nothing, when the run is not terminal or
issue-bound, the join is missing, the run belongs to another company, or the
caller lacks either permission.

## Trace lookup

The server reads the deployed Langfuse API, not a Paperclip table:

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

The entire lookup and write share one 10-second deadline, and each response body
has a size limit. Requests disallow redirects. Provider bodies and credentials
never appear in errors or logs.

## Server configuration

Opt-in per company, read from the server environment (never from the browser,
never committed):

| Variable | Value |
| --- | --- |
| `PAPERCLIP_M2_LANGFUSE_COMPANY_ID` | The company whose verdicts may be written |
| `PAPERCLIP_M2_LANGFUSE_URL` | Origin only: HTTPS, or HTTP on loopback |
| `PAPERCLIP_M2_LANGFUSE_PUBLIC_KEY` | Langfuse project public key |
| `PAPERCLIP_M2_LANGFUSE_SECRET_KEY` | Langfuse project secret key |

All four must be set together. Set them through the deployment's server secret
store, for example:

```sh
PAPERCLIP_M2_LANGFUSE_COMPANY_ID=<company-id>
PAPERCLIP_M2_LANGFUSE_URL=https://langfuse.example.com
PAPERCLIP_M2_LANGFUSE_PUBLIC_KEY=pk-lf-…
PAPERCLIP_M2_LANGFUSE_SECRET_KEY=sk-lf-…
```

Leave them unset anywhere the feature should stay off, including the board UI
process. The UI client holds no keys.
Check connectivity from the Paperclip server host before enabling it. A URL
bound to loopback on a different machine is not reachable without forwarding.

## Unavailable, no join, and retries

- **400:** invalid request body. Fix the input before retrying.
- **403/404:** write access denied, or the run is missing or not visible.
- **409:** the run is not finished and issue-bound, or it has no numbered
  join or matching indexed root. Retry a delayed trace lookup without changing
  the payload; never pick a fallback trace.
- **503:** no verdict connection is configured for the run's company, or the
  trace lookup reached its scan limit.
- **502/504:** Langfuse rejected the request, returned invalid data, could not
  be reached, or exceeded the deadline. The failure is sanitized.

Retry only the same payload: same run id, actor, `decidedAt`, value, and note.
That is safe because the score id is deterministic and the timestamp is fixed.
If the trace lookup returns the same target, retries return the same receipt.
Do not regenerate `decidedAt` to force a second score.

## What this slice does not change

- No issue status transition and no approval-gate action. The endpoint is
  called after the person's review action, not instead of it.
- No change to Inbox or Reviews workflow, and no new page.
- No database migration. The run join already exists.
- No critic score is read, averaged, or altered.
- Cases, issue summary sync, Cookbook reads, and recipe-change experiments are
  later M2 slices. Do not call or render them as available yet.

## Local verification

Run the route and transport tests without external services:

```sh
pnpm exec vitest run server/src/services/m2-langfuse-verdict.test.ts server/src/__tests__/heartbeat-run-privacy-routes.test.ts
```

The opt-in live test creates only synthetic traces and scores in the local
`paperclip` Langfuse project. It reads credentials in memory, uses no Paperclip
production API, and reads back both human verdicts and a separate critic score.

```sh
PAPERCLIP_LIVE_M2_VERDICT=1 pnpm exec vitest run server/src/services/m2-langfuse-verdict.live.test.ts
```
