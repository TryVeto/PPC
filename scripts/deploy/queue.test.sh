#!/bin/bash
set -euo pipefail
source "$(dirname "$0")/queue.sh"

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
export PPC_DEPLOY_QUEUE_DIR="$scratch/queue"
queue=$PPC_DEPLOY_QUEUE_DIR
lock="$queue/worker.lock"
export PATH="$scratch/bin:$PATH"
mkdir "$scratch/bin"
# Record launch requests without touching any real screen session.
cat > "$scratch/bin/screen" <<'MOCK'
#!/bin/bash
printf '%s\n' "$*" >> "$PPC_DEPLOY_QUEUE_DIR/test-screen"
MOCK
chmod +x "$scratch/bin/screen"

init_queue
gate acquire "$$"
sha=0123456789012345678901234567890123456789
"$scripts/enqueue.sh" "$sha" 'job "one"' &
one=$!
"$scripts/enqueue.sh" "$sha" 'job two' &
two=$!
wait "$one"
wait "$two"
[[ "$(pending | wc -l | tr -d ' ')" == 1 ]]
jq -e --arg sha "$sha" '
  .sha == $sha and (.job == "job \"one\"" or .job == "job two")
  and (.time | fromdateiso8601 | numbers)
' "$queue/requests/$sha.json" >/dev/null
[[ ! -e "$queue/test-screen" ]]
if gate acquire "$$"; then echo "Acquired an owned lock" >&2; exit 1; fi
if gate idle "$$"; then echo "Released a worker with pending requests" >&2; exit 1; fi

# Simulate a dead (or reused) PID without starting a process or sleeping.
printf '%s %s\n' "$$" 'stale process start time' > "$lock/owner"
gate acquire "$$"
lock_is_live
touch "$queue/done/$sha.json"
gate idle "$$"
[[ ! -e "$lock" && -z "$(pending)" ]]

"$scripts/enqueue.sh" "$sha" 'repeated after deployment'
[[ ! -e "$queue/test-screen" && -z "$(pending)" ]]
"$scripts/enqueue.sh" fedcba9876543210fedcba9876543210fedcba98 'new job'
[[ "$(wc -l < "$queue/test-screen" | tr -d ' ')" == 1 ]]
echo "deploy queue enqueue and lock checks passed"

# The worker must never classify transport errors, malformed or partial data as drained.
source "$scripts/deployer.sh"
for response in 'err' '{}' '{"activeRuns":0}'; do
  if drain_status_valid <<< "$response" || drain_is_empty <<< "$response"; then
    echo "An invalid response passed the task drain check" >&2
    exit 1
  fi
done
idle='{"draining":true,"quiescent":true,"activeRuns":0,"pendingWakes":0,
  "upgradeReadiness":{"draining":true,"activeRuns":0,"pendingWakes":0,
    "handoff":{"unsavedWakes":0},"truncated":false}}'
drain_status_valid <<< "$idle"
drain_is_empty <<< "$idle"
if jq '.upgradeReadiness.activeRuns=1' <<< "$idle" | drain_is_empty; then
  echo "A persisted live run passed the task drain check" >&2
  exit 1
fi
restartable=$(jq '.upgradeReadiness.activeRuns=1 | .upgradeReadiness.handoff.restartableRuns=1' <<< "$idle")
drain_needs_recovery <<< "$restartable"
if drain_is_empty <<< "$restartable" ||
   jq '.activeRuns=1 | .quiescent=false' <<< "$restartable" | drain_needs_recovery; then
  echo "Preparation recovery accepted an unsafe drain state" >&2
  exit 1
fi
echo "deploy queue drain response checks passed"

# Run the actual wait loop. A failed request can still write a valid-looking
# zero, and a malformed response can contain a valid zero after garbage.
(
  listener=123
  store drain "$listener test-drain"
  drained=$(jq -c '.startedAt = "test-drain"' <<< "$idle")
  step=0
  find_listener() { echo "$listener"; }
  drain_api() {
    [[ "$#" == 0 && "${drain_query:-}" == '?upgradeReadiness=1' ]] || return 99
    case "$step" in
      0) printf '%s\n' "$drained"; return 22 ;;
      1|2) printf 'null\n%s\n' "$drained" ;;
      3|4|5) jq -c '.upgradeReadiness.activeRuns = 1' <<< "$drained" ;;
      6) printf '%s\n' "$drained" ;;
      *) return 99 ;;
    esac
  }
  sleep() {
    case "$step" in
      0) SECONDS=1200 ;;
      1) grep -q '20 minutes' "$queue/ALERT"; SECONDS=1205 ;;
      2) SECONDS=1210 ;;
      3) SECONDS=4815 ;;
      4|5) SECONDS=$((SECONDS + 5)) ;;
      *) exit 1 ;;
    esac
    step=$((step + 1))
  }
  unset SECONDS
  SECONDS=0
  wait_for_idle > "$scratch/drain.log"
  [[ "$step" == 6 ]]
  [[ "$(grep -Ec '^[0-9TZ:-]+ Live run check .* Retrying' "$scratch/drain.log")" == 3 ]]
  [[ "$(grep -c '^.* Waiting for ' "$scratch/drain.log")" == 2 ]]
  [[ "$(grep -c '20 minutes' "$queue/ALERT")" == 1 ]]
  [[ "$(grep -c '60 minutes' "$queue/ALERT")" == 1 ]]
  grep -q '60 minutes' < <("$scripts/status.sh")
)
echo "deploy queue retries failed probes and reports long waits"

# Use real macOS awk with deterministic pgrep and sleep responses.
(
  pgrep() {
    if [[ "$*" != "-fl tsc" ]]; then return 2; fi
    if [[ ! -e "$scratch/compiler-waited" ]]; then
      echo "1234 /opt/homebrew/bin/node --max-old-space-size=4096 /repo/typescript/bin/tsc -p ."
    else
      echo "4321 /bin/bash /tmp/job/typecheck.sh mentioning tsc"
    fi
  }
  sleep() { touch "$scratch/compiler-waited"; }
  wait_for_tsc
  test -f "$scratch/compiler-waited"
  pgrep() { return 2; }
  if wait_for_tsc; then echo "Compiler probe failed open" >&2; exit 1; fi
)
echo "deploy queue compiler wait checks passed"

# A source export must resolve the exact Sentry optional peer from its own
# server directory before it is eligible for cutover.
(
  checkout="$scratch/release-source"
  releases="$scratch/releases"
  mkdir -p "$checkout"/{packages/paperclip-runner/dist/bin,server/src,scripts,ui/dist} "$releases"
  cp "$scripts/../../server/src/peer-version-check.ts" "$checkout/server/src/"
  printf '%s\n' '{"type":"module","peerDependencies":{"@sentry/node":"10.1.2"},"peerDependenciesMeta":{"@sentry/node":{"optional":true}}}' > "$checkout/server/package.json"
  printf '%s\n' '<!doctype html>' > "$checkout/ui/dist/index.html"
  touch "$checkout/scripts/ensure-plugin-build-deps.mjs" "$checkout/packages/paperclip-runner/dist/bin/paperclip-runnerd"
  chmod +x "$checkout/packages/paperclip-runner/dist/bin/paperclip-runnerd"
  git -C "$checkout" init -q
  git -C "$checkout" add .
  git -C "$checkout" -c user.name=Fixture -c user.email=fixture@example.test commit -qm fixture
  sha=$(git -C "$checkout" rev-parse HEAD)
  pnpm() { [[ "$1" == install ]]; }
  wait_for_tsc() { :; }
  npm() {
    local prefix=$3 package
    [[ "$1" == install && "$2" == --prefix && "${!#}" == @sentry/node@10.1.2 ]] || return 97
    package="$prefix/node_modules/@sentry/node"
    mkdir -p "$package"
    printf '{"name":"@sentry/node","version":"%s","main":"index.js"}\n' "${fixture_sentry_version:-10.1.2}" > "$package/package.json"
    printf '%s\n' 'module.exports = {};' > "$package/index.js"
  }
  prepare_release "$sha" "$checkout" "$sha"
  test -f "$releases/$sha/.deploy-ready"
  if ! (cd "$releases/$sha/server" && node --input-type=module -e 'await import("@sentry/node")'); then
    echo "Release was marked ready without the server Sentry SDK" >&2
    exit 1
  fi
  (
    npm() { echo "A prepared release must reuse its qualified SDK" >&2; return 97; }
    prepare_release "$sha" "$checkout" "$sha"
  )
  git -C "$checkout" -c user.name=Fixture -c user.email=fixture@example.test commit -qm 'wrong SDK fixture' --allow-empty
  wrong_sha=$(git -C "$checkout" rev-parse HEAD)
  fixture_sentry_version=10.1.3
  if prepare_release "$wrong_sha" "$checkout" "$sha" > "$scratch/sentry-wrong-version.log" 2>&1; then
    echo "Release accepted a mismatched Sentry SDK" >&2
    exit 1
  fi
  test ! -f "$releases/$wrong_sha/.deploy-ready"
  grep -q 'Invalid Sentry SDK' "$scratch/sentry-wrong-version.log"
)
echo "deploy release Sentry dependency checks passed"

# A normal cold start has no listener yet and must never invoke the ERR trap.
(
  set -E
  lsof() { return 1; }
  trap 'touch "$scratch/unexpected-probe-error"' ERR
  output=$(find_listener)
  [[ -z "$output" ]]
  test ! -e "$scratch/unexpected-probe-error"
  lsof() { printf '%s\n' 123 123 456; }
  [[ "$(find_listener)" == $'123\n456' ]]
)
echo "deploy queue listener discovery checks passed"

# The timeout must kill children first, then the listener and its wrapper.
# The listener has already closed its socket, so use the recorded identities.
(
  listener=123
  wrapper=456
  shutdown_timeout=3
  unset SECONDS
  SECONDS=0
  process_start() { [[ ! -e "$scratch/killed-$1" ]] && printf 'start-%s\n' "$1"; }
  pgrep() { [[ "$*" == "-P 123" ]] && printf '234\n567\n'; }
  ps() {
    case "$2" in
      234) printf ' 123\n' ;;
      567) printf ' 1\n' ;; # Reparented before the signal.
      *) return 99 ;;
    esac
  }
  kill() {
    [[ "$1" == -KILL && "$SECONDS" == 3 ]] || exit 99
    printf '%s\n' "$2" >> "$scratch/kills"
    touch "$scratch/killed-$2"
  }
  sleep() { SECONDS=$((SECONDS + 1)); }
  wait_for_shutdown start-123 start-456 > "$scratch/shutdown.log"
  diff -u <(printf '234\n123\n456\n') "$scratch/kills"
  grep -q 'Shutdown timed out for listener 123 and wrapper 456' "$queue/ALERT"
  grep -q 'exited after 4 seconds' "$scratch/shutdown.log"
)

# A reused listener PID is not the old process; a stuck wrapper still times out.
(
  listener=123
  wrapper=456
  shutdown_timeout=1
  unset SECONDS
  SECONDS=0
  process_start() { printf 'new-%s\n' "$1"; }
  pgrep() { exit 99; }
  kill() {
    [[ "$*" == "-KILL 456" ]] || exit 99
    printf '%s\n' "$2" >> "$scratch/wrapper-kills"
    # Simulate a signal that did not stop its target.
    return 1
  }
  sleep() { SECONDS=$((SECONDS + 1)); }
  wait_for_shutdown old-123 new-456
) > "$scratch/wrapper-shutdown.log" && exit 1
[[ "$(cat "$scratch/wrapper-kills")" == 456 ]]
grep -q 'BLOCKED retiring PPC processes did not exit after SIGKILL' "$scratch/wrapper-shutdown.log"
echo "deploy queue bounded shutdown checks passed"

# The drained hot-restart request runs from the prepared release, which has its
# own dependencies, never from the deploy checkout (which may have none).
(
  releases="$scratch/releases"
  checkout="$scratch/checkout-without-deps"
  sha=0123456789012345678901234567890123456789
  mkdir -p "$releases/$sha" "$checkout"
  identify_server() { listener=123; }
  wait_for_idle() { :; }
  node() { printf '%s|%s\n' "$PWD" "$*" > "$scratch/hot-restart-call"; }
  if (arm_restart "$sha") 2>/dev/null; then
    echo "Armed a restart from a release that is not prepared" >&2
    exit 1
  fi
  touch "$releases/$sha/.deploy-ready"
  arm_restart "$sha"
  [[ "$(cat "$scratch/hot-restart-call")" == "$releases/$sha|cli/node_modules/tsx/dist/cli.mjs scripts/request-hot-restart.ts --server-pid 123 --drain-required" ]]
)
echo "deploy queue arms the hot restart from the prepared release"
