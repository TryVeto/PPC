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
  # Use a test clock that advances only in the mocked sleep.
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

# Bash 3.2 inherits ERR with errtrace even for an assignment with a status handler.
(
  set -E
  lsof() { return 1; }
  trap 'touch "$scratch/unexpected-probe-error"' ERR
  output=$(find_listener)
  [[ -z "$output" ]]
  test ! -e "$scratch/unexpected-probe-error"
  lsof() { printf '%s\n' 123 123 456; }
  output=$(find_listener)
  [[ "$output" == $'123\n456' ]]
)
(
  lsof() { return 2; }
  if identify_server; then
    echo "Listener lookup failed open" >&2
    exit 2
  fi
  exit 3
) > "$scratch/listener.log" && exit 1
grep -q 'BLOCKED could not inspect port 3200' "$scratch/listener.log"
echo "deploy queue listener discovery checks passed"

(
  listener=123
  wrapper=456
  shutdown_timeout=90
  # Use a test clock that advances only in the mocked sleep.
  unset SECONDS
  SECONDS=0
  step=0
  kill() { [[ "$1" == -0 && "$2" == "$listener" && "$step" -lt 3 ]]; }
  deploy_node() {
    [[ "$*" == "$scripts/shutdown-safety.ts 123 test-identity" ]] || exit 99
    case "$step" in
      1) echo "2 heartbeat runs still running"; return 1 ;;
      2) echo "234 567" ;;
      *) exit 99 ;;
    esac
  }
  sleep() {
    step=$((step + 1))
    case "$step" in
      1) SECONDS=90 ;;
      2) SECONDS=100 ;;
      3) SECONDS=101 ;;
      *) exit 99 ;;
    esac
  }
  wait_for_shutdown test-identity > "$scratch/shutdown.log"
  grep -q '2 heartbeat runs still running. Continuing to wait' "$queue/ALERT"
  grep -q 'Shutdown safety net fired for listener 123. Terminated PostgreSQL backend PIDs: 234 567' "$queue/ALERT"
  grep -q 'exited after 101 seconds' "$scratch/shutdown.log"
)
echo "deploy queue shutdown wait and safety alert checks passed"
