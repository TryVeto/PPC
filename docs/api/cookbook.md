---
title: Cookbook
summary: Board-only recipe, revision, case, and bounded statistics reads
---

The Cookbook API serves the committed Git recipe catalog, the durable cases
captured from reviewed runs, and a bounded Langfuse statistics read for one
revision. It is read-only: it does not install or approve a recipe, edit a case,
change a task, or start an experiment.

All five routes are board-only and company-scoped. An agent credential, an
unauthenticated caller, or a board user without access to the company is
rejected before any Cookbook data is read.

```
GET /api/companies/{companyId}/cookbook/recipes
GET /api/companies/{companyId}/cookbook/recipes/{recipeId}
GET /api/companies/{companyId}/cookbook/recipes/{recipeId}/versions
GET /api/companies/{companyId}/cookbook/recipes/{recipeId}/cases
GET /api/companies/{companyId}/cookbook/recipes/{recipeId}/stats?version=N
```

Successful responses carry `Cache-Control: no-store`, because a case note is
operator-only.

## Configuration

Two operator settings gate the routes. Neither has an implicit default and
neither can be supplied by a request.

| Variable | Meaning |
| --- | --- |
| `PAPERCLIP_M2_COOKBOOK_COMPANY_ID` | The one company this instance serves Cookbook reads for. Unset, or a `companyId` that differs, answers `404`. |
| `PAPERCLIP_M2_COOKBOOK_REPOSITORY` | Absolute path to the Cookbook Git checkout. Unset answers `404`; non-absolute or unreadable answers `503`. |

The catalog reads one committed `HEAD` snapshot per request. Working-tree and
untracked files are never read, no request value becomes a filesystem path, and
Git runs with replacement refs disabled. An operator changes a recipe by
committing it; this API does not write to the checkout.

## Recipes

```
GET /api/companies/{companyId}/cookbook/recipes
```

Returns the recipes in the committed tree as a plain array, sorted by id:

```json
[
  {
    "id": "weekly-digest",
    "name": "Weekly digest",
    "description": "A short Friday summary for the operator.",
    "version": 4,
    "status": "active"
  }
]
```

`version` is the integer Paperclip pin, not a semantic version. `status` is one
of `active`, `draft`, `proposed`, or `archived`. A manifest that is not a whole
valid recipe is omitted rather than returned partially.

```
GET /api/companies/{companyId}/cookbook/recipes/{recipeId}
```

Returns one recipe in the same shape. A missing recipe is `404`.

## Revisions

```
GET /api/companies/{companyId}/cookbook/recipes/{recipeId}/versions
```

Returns the revisions registered in the committed manifest:

```json
[
  {
    "version": 3,
    "manifestVersion": "0.3.0",
    "gitCommit": "4f0c2a1",
    "status": "released",
    "designOnly": false
  }
]
```

`version` is the integer Paperclip revision. `manifestVersion` is the manifest's
own semantic version string and is not used to select a revision. `gitCommit`
is the recorded commit or `null`. `status` is `released` or `unreleased`. A
missing recipe is `404`.

## Cases

```
GET /api/companies/{companyId}/cookbook/recipes/{recipeId}/cases
```

Returns the newest 100 durable cases for the recipe in this company:

```json
[
  {
    "id": "…",
    "recipeId": "weekly-digest",
    "recipeVersion": 4,
    "runId": "…",
    "label": "PAP-123 · Run 4",
    "note": "The source list was complete.",
    "deliveryStatus": "delivered"
  }
]
```

A case is returned only while its task is still readable for this purpose: the
same company, board scope, open visibility, no recorded privacy root or parent,
and no project or an open same-company project. Personal conversations are not
cases. A hidden or ineligible task is omitted, and so is a deleted one. The projection contains no sanitized task
input, dataset name, output reference, lease, or invented held-out status.

`deliveryStatus` is `pending` when the case is saved but Langfuse delivery has
not been acknowledged, and `delivered` after acknowledgement. A pending case is
still a saved case and is not a reason to capture it again. `note` is present
only when the operator wrote one. A missing recipe is `404`.

## Statistics

```
GET /api/companies/{companyId}/cookbook/recipes/{recipeId}/stats
GET /api/companies/{companyId}/cookbook/recipes/{recipeId}/stats?version=4
```

`version` is optional. Omit it to select the recipe's current integer Paperclip
pin from one manifest read. Supply it to read one registered revision; a
supplied revision must be an integer from 1 to 2,147,483,647 and be registered
on the recipe.

```json
{
  "costPerAcceptedCents": 214,
  "accepted": 7,
  "firstPass": 0.57,
  "asOf": "2026-12-04T11:30:00.000Z",
  "source": "Langfuse",
  "window": { "runs": 30 }
}
```

The read samples at most the 30 most recent finished numbered runs pinned to
this exact recipe and version. Before each remote lookup it rechecks the run's
task eligibility with the same conservative privacy rule as the case read, and
it only consults the one configured Langfuse company, never another.

- `accepted` counts runs whose latest durable person verdict is `accepted` and
  was delivered on the verified trace.
- `firstPass` is accepted `Run 1` verdicts divided by all reviewed `Run 1`
  verdicts. It is `null` when no `Run 1` run has been reviewed.
- `costPerAcceptedCents` is total attributable priced Langfuse generation spend
  for every sampled run, including retries, converted to cents and divided by
  accepted runs. It is `null` when there are no accepted runs or when trace
  costs are missing or incomplete. Review time and review spend are never
  invented.
- `asOf` is when the read ran. `window.runs` is the number of sampled runs.
- `source` is always `Langfuse`.

A missing trace is unknown: it does not prove an outage, does not count as an
accept, and does not become zero. An unavailable provider answers a sanitized
`503`; the API never fabricates statistics. A supplied malformed or
out-of-range `version` is `400`. A missing recipe or a valid revision number
that is not registered on it is `404`.
