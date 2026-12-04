# Company agent observability

Company Settings → General → Agent observability configures one company-owned
OTLP destination for Paperclip-managed Codex, Claude Code and native OpenCode executions. Export
is disabled by default. Choose Braintrust (US) or a custom HTTP(S) OTLP base URL;
use your own collector when you need fan-out. Braintrust EU and self-hosted
installations can use Custom OTLP with their required routing/authentication
headers. The receiver must be reachable from every execution environment;
`localhost` refers to the execution host, including a remote sandbox.

This is separate from Paperclip's first-party Telemetry and its content-free
[infrastructure tracing](observability.md). Configuring it does not change either data path.

## Capture and supported runtimes

The qualified versions are Codex 0.170.0 and Claude Code through ACP bridge
0.73.0 with Agent SDK 0.3.328. Both logs and traces use HTTP/protobuf. Prompts,
assistant responses and tool content default on. Additional tool details are a
Claude Code and native OpenCode control; Codex has no equivalent switch. Codex requests up to 64 KiB
of tool output (or zero when disabled); native event availability, truncation
and response caps still apply. Claude Code applies its own native limits.
Metrics, raw API bodies and Codex Guardian assessments are disabled.

Native OpenCode 1.18.34 uses a runner-owned HTTP/JSON exporter. Each completed,
failed or cancelled turn produces a trace with Paperclip company, agent, run and
turn IDs. Authenticated Paperclip tool dispatch outcomes, native tool outcomes and
message-level token/cost receipts are child spans;
repeated usage updates replace the same message receipt. Missing prices remain
unknown. This projection excludes hidden reasoning, raw provider payloads and
system instructions. Prompt, response, tool-detail and tool-content switches
apply before export. Content is bounded to 8 KiB per field and 64 tools plus 64
usage records per turn; truncation is marked. With both tool-detail and tool-content
capture enabled, Paperclip tool spans include `braintrust.input` diagnostics
(`paperclip.opencode.tool-diagnostics.v1`): the upstream `tools/call` method,
argument JSON type and types for a fixed list of envelope fields. These are
shape diagnostics, not a copy of the arguments. Arbitrary field names, argument
values, nested payloads and full model request bodies are not captured.
Authenticated schema rejections also produce failed tool spans without invoking
the controller handler. Conflicting request IDs produce separate failed items,
so a rejection cannot overwrite a previous dispatch outcome.
Paperclip tool spans use authenticated dispatch IDs and the name `tool <name>`.
Provider SSE records for those declared tools use `opencode tool <name>` and
remain available when failure occurs before dispatch, such as an oversized
request. These are separate observations, not correlated calls. The
`paperclip.tool.source` attribute distinguishes dispatch and provider records.
Native tools retain their provider spans without submitted-argument diagnostics. OpenCode's performance-only OTLP sink stays separate.

### Joining native OpenCode traces to Paperclip issues

Set the issue's `recipeId` and positive integer `recipeVersion` together
before running it. They reference a versioned recipe external to Paperclip
(for Tuolomne, the git Cookbook). A run pins the pair at creation so editing
the issue does not rewrite past runs. Never use the recipe manifest version
string as an integer without a recorded mapping to the Cookbook artifact.

For an issue run with a persisted key and ordinal, the Runner sends the active
run's context at turn start, including when an idle provider is retained for
the next run. The OpenCode Company Observability exporter sets the issue key
as `langfuse.session.id` on each observation and includes `runNumber`,
`agentId`, `recipeId`, and `recipeVersion` as trace metadata. Recipe-less runs
omit recipe metadata. Company-only runs and historical runs without a key do
not claim an issue session. Observability remains opt-in; the legacy direct
OpenCode adapter does not use this exporter. An issue key is snapped on the
run: changing a company prefix does not move its earlier external traces.
Keep the company prefix fixed if the deployment expects one historical
Langfuse session per issue.

For a self-hosted Langfuse OTLP destination, use the base URL ending in
`/api/public/otel` and supply scoped credentials in the existing header
configuration. If the deployment requires observation-first ingestion, set
`x-langfuse-ingestion-version: 4` there. No stock OpenCode Langfuse plugin is
needed.

The opt-in qualification uses an isolated database, a real OpenCode agent and
the local Langfuse `paperclip` project. Build the worktree's daemon with
`cargo build --manifest-path packages/paperclip-runner/runner/Cargo.toml --locked -p paperclip-runner-core --bin paperclip-runnerd`.
Run the gate with the OpenCode CLI (`OPENCODE_BIN` or `opencode` on `PATH`),
an existing paid Go sign-in, and completion quota:
`env -u DATABASE_URL -u PAPERCLIP_TEST_POSTGRES_ADMIN_URL PAPERCLIP_LIVE_OPENCODE_RUN_JOIN=1 pnpm exec vitest run --disableConsoleIntercept server/src/services/native-runtime/open-code-run-join.live.test.ts`.
The test uses `paperclip/deepseek-v4.1-flash` through a disposable loopback
gateway. It reads the CLI sign-in into memory and stores a throwaway gateway
bearer only. No other provider is used as a fallback by this gate. It expects
ordinals 1 and 2 on one new issue, the same provider session and checkpoint
with an unchanged nonzero process generation, and two distinct traces in the
issue-key Langfuse session. Prompt and response capture are off.

For known native task envelopes, OpenCode selects the task identifier, title and
prompt before the 8 KiB limit. A valid leading fresh-session handoff packet is
omitted from this excerpt so earlier history cannot hide the current request.
Continuation excerpts put pending user messages before recovery guidance.
Plain text and unknown envelope formats retain their existing text projection.
History omission also sets the turn's truncation flag; the flag can also mean a
text or row limit was reached.

When prompt capture is enabled, `paperclip.observability.input.events` gives a
relative URL on the originating Paperclip instance:
`/api/heartbeat-runs/<run-id>/events`. Sign in to that instance, read pages using
`afterSeq` and `limit`, and find the `turn.submitted` event for the trace's
`paperclip.turn.id`. Its `payload.prpEvent.payload.text` holds the retained
submission, including history, subject to existing redaction and retention.
The URL does not grant access. Run telemetry permission, company membership and
task privacy checks still apply. The reference is absent when prompt capture is
disabled. Tool argument values remain excluded from company traces.

The exporter sends once at turn completion with a three-second deadline, at most
four requests in flight and no idle polling or persistent queue. Closing drains
pending requests and marks an unfinished turn failed. Export failures emit a
sanitized diagnostic and do not change task outcomes. Abrupt process termination
can lose an unexported turn. Recovered in-flight turns without a new submission
are not replayed just to produce an observability record.

The native runner and legacy local adapters receive transient launch material.
Native Codex writes a private managed config.toml; legacy exec uses a unique
invocation profile, preserving a selected source profile. Its profile injection
requires the qualified executable version. Codex ACPX writes its isolated home.
The legacy ACPX adapter keeps export configuration in a private home per agent
and settings compatibility key, and shares conversation files with its stable managed home;
export changes do not change its logical conversation fingerprint.
Codex receives authentication through `OTEL_EXPORTER_OTLP_LOGS_HEADERS` and
`OTEL_EXPORTER_OTLP_TRACES_HEADERS` in its process environment. Its managed
configuration and invocation profiles contain empty header maps, so exporting
does not save the ingestion credential in those files. The bundled Rust OTLP
exporter percent-decodes environment header values; launch material encodes
them once to preserve literal percent sequences. Credentials remain literal
values in the company secret; config-file environment interpolation is not used.
A caller-owned/preconfigured Codex home cannot be automatically configured in
this version: its files remain untouched and execution emits a diagnostic.
Legacy OpenCode, other harnesses, personal Codex desktop sessions and hosted claude_managed are
outside this feature.

## Changes and process lifetime

Paperclip reads settings once when an execution begins preparation. That
snapshot governs instruction reservation, compatibility and launch. Already
preparing or running work retains its configuration. A changed settings
revision or resolved credential version retires an idle incompatible warm
process using existing ownership checks. Conversation compatibility is
separate, so a safe replacement can resume the saved conversation. Recovery
never replays an uncertain turn merely to apply new export settings.

Missing, disabled, invalid or unavailable configuration runs without company
export and reports a sanitized availability diagnostic where relevant. Native
export rejection/timeouts do not determine task success; exporter deadlines
are three seconds. OpenCode starts its bounded asynchronous request when the terminal event is
observed; event delivery and task settlement do not wait for the receiver.

## Credentials and access

Only board users with Manage connections permission can read or change this
configuration. Agents cannot retrieve it through the settings API. The destination stores no credential
values. Authentication headers live in one encrypted Paperclip-managed company
secret, bound to the system consumer company-observability. Updates rotate that
secret; removal uses the secret service to retire it. Braintrust project
routing is derived from the current project ID, independently of the API key.

Reads return configured status and header names. Blank existing custom header
values retain the saved secret at the same HTTP origin; a change of scheme, host,
or port requires every retained header value to be entered again. New/renamed headers require values. Removing a
row removes that header. API-key replacement is explicit, and Cancel clears
entered secrets. Revisions prevent another administrator's edit being silently
overwritten. Credential values are excluded from task environment manifests,
run/config snapshots, argv, activity records, recovery configuration and query
cache data. OpenCode keeps exporter credentials in the runner wrapper and excludes them
from its child environment and config. Codex and Claude Code receive headers through their
process environment, which their tools can inherit or inspect.
This feature does not isolate export credentials from agent code. Use a credential
limited to telemetry ingestion for the selected destination; do not supply a broad
organization administration key. A user-operated collector can hold upstream
credentials when a deployment requires a separate trust boundary.

## Connection tests

Saving never contacts the destination. Test saved settings sends one synthetic
root span and a correlated log with a unique marker from the control plane,
even when agent export is disabled. The receiver receives no production task
content. Both requests share a ten-second deadline, cannot redirect, and use
the deployment's guarded HTTP policy with DNS pinning and response-size limits.
Receipts contain sanitized HTTP/signal results and no receiver body text.
A receipt is retained only for the revision that was tested.

“Test payload accepted” means the server's synthetic payload was accepted. It
does not prove agent export, remote network reachability, downstream indexing,
or that a provider UI rendered the records. Harness exporters use their own
network clients under the execution environment's policy; the server's DNS
pinning applies only to the explicit control-plane test. Verify real tasks and
the destination's records before relying on a deployment.

## Verification

The focused suites cover schema bounds, concurrent saves, secret/header
lifecycle, authorization, protobuf transport and rejection, private-network
policy, timeout, revision fencing, environment projections, private native
configuration, warm compatibility, and UI conflict/company-switch behavior.
Storybook IDs agent-observability-01-settings, agent-observability-02-states and
agent-observability-03-journey use fake credentials and production components.
Real local/remote native export evidence must be reported separately from
these automated and synthetic checks.
