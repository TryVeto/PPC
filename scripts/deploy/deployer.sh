#!/bin/bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/queue.sh"
source "$scripts/release.sh"
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.cargo/bin:$HOME/.local/bin:$PATH"

data=${PPC_DEPLOY_DATA_DIR:-"$HOME/Library/Application Support/PPC"}
releases="$data/deploy-releases"
pointer="$data/deploy-source"
local_url=http://127.0.0.1:3200
public_url=https://paperclip.tryveto.dev
service="gui/$(id -u)/com.tryveto.ppc"
auth_store="${PAPERCLIP_AUTH_STORE:-"$HOME/.paperclip/auth.json"}"
drain_started=
drain_pid=
drain_owner=
backup_file=
listener=
wrapper=
target=
restart_pid=
failure_reported=false
shutdown_timeout=${PPC_DEPLOY_SHUTDOWN_TIMEOUT_SECONDS:-165}
drain_ttl_ms=300000

log() { printf '%s %s\n' "$(timestamp)" "$*"; }
result() {
  log "$*"
  store last-result "$(timestamp) $*"
}
alert() { printf '%s %s\n' "$(timestamp)" "$*" >> "$queue/ALERT"; }
block() {
  failure_reported=true
  result "BLOCKED $*"
  alert "BLOCKED $*"
  exit 1
}

drain_api() {
  local header
  # Pass the credential on stdin rather than in command arguments or logs.
  header=$(jq -er --arg url "$local_url" '
    .credentials[$url].token | strings | select(length > 0) | "Authorization: Bearer \(.)"
  ' "$auth_store") || {
    log "Could not read the local CLI admin credential" >&2
    return 1
  }
  curl -fsS --noproxy '*' --max-time 15 -H @- "$@" \
    "$local_url/api/instance/task-drain${drain_query:-}" <<< "$header"
}

find_listener() {
  local pids status=0
  # lsof returns 1 when the port has no listener during an ordinary restart.
  pids=$(trap - ERR; lsof -nP -t -iTCP:3200 -sTCP:LISTEN) || status=$?
  if (( status > 1 )); then return "$status"; fi
  if [[ -n "$pids" ]]; then sort -u <<< "$pids"; fi
}

owns_drain() {
  [[ -n "$drain_owner" ]] && jq -e --arg started "$drain_started" --arg owner "$drain_owner" '
    .draining and .startedAt == $started and .ownerId == $owner
  ' >/dev/null
}

drain_has_cutover_time() {
  jq -e '(.expiresAt | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601) > (now + 30)' >/dev/null 2>&1
}

release_drain() {
  local status current
  [[ -n "$drain_owner" ]] || return 0
  current=$(find_listener) || return 1
  if [[ "$current" == "$drain_pid" ]]; then
    status=$(drain_api) || return 1
    if owns_drain <<< "$status"; then
      drain_query="?ownerId=$drain_owner" drain_api -X DELETE >/dev/null || return 1
    fi
  fi
  rm -f "$queue/drain" || return 1
  drain_started=
  drain_owner=
}

recover_orphaned_drain() {
  [[ -f "$queue/drain" ]] || return 0
  read -r drain_pid drain_started drain_owner < "$queue/drain" ||
    block "could not read saved task drain"
  # The previous worker is gone because we acquired the exclusive queue lock.
  # Legacy, unowned drains cannot be deleted with an ownership check.
  if [[ -z "$drain_owner" ]]; then
    drain_started=
    return 0
  fi
  [[ "$drain_owner" =~ ^[0-9a-f-]{36}$ ]] || block "invalid saved task drain owner"
  release_drain || block "could not clear the prior worker's task drain"
  log "Cleared the prior worker's task drain record"
}

cleanup() {
  local rc=$?
  trap - EXIT
  if [[ "$rc" != 0 && "$failure_reported" == false ]]; then
    result "BLOCKED deployer command failed with exit $rc"
    alert "BLOCKED deployer command failed with exit $rc"
  fi
  if [[ "$rc" != 0 && -n "$drain_started" ]] && ! release_drain; then
    alert "Could not release task drain. Inspect $queue/drain"
  fi
  if lock_is_live; then gate release "$$"; fi
  exit "$rc"
}
drain_status_valid() {
  jq -es '
    def count: type == "number" and . >= 0 and . == floor;
    length == 1 and (.[0] |
      type == "object" and (.draining | type == "boolean") and (.quiescent | type == "boolean")
      and (.activeRuns | count) and (.pendingWakes | count)
      and (.upgradeReadiness |
        (.draining | type == "boolean") and (.activeRuns | count)
        and (.pendingWakes | count) and (.truncated | type == "boolean")
        and (.handoff.unsavedWakes | count)))
  ' >/dev/null 2>&1
}

drain_is_empty() {
  jq -e '
    .quiescent == true and .activeRuns == 0 and .pendingWakes == 0 and
    (.upgradeReadiness | .draining == true and .activeRuns == 0 and .pendingWakes == 0
      and .handoff.unsavedWakes == 0 and .truncated == false)
  ' >/dev/null 2>&1
}

drain_needs_recovery() {
  # A preparation Paperclip marked restartable has yet to dispatch an agent.
  # Its recovery worker needs ordinary admission open. Still require zero
  # persisted runs and the database check before the eventual SIGTERM.
  jq -e '
    .quiescent == true and .activeRuns == 0 and .pendingWakes == 0 and
    (.upgradeReadiness | .activeRuns > 0 and .truncated == false
      and .pendingWakes == 0 and .handoff.unsavedWakes == 0
      and .handoff.restartableRuns == .activeRuns)
  ' >/dev/null 2>&1
}

wait_for_idle() {
  local status remaining owned foreign_owned check_error last= last_logged=0
  local errors_since= waiting_since= error_alerted= wait_alerted=
  if [[ -z "$drain_owner" ]]; then recover_orphaned_drain; fi
  drain_pid=$listener
  while true; do
    [[ "$(find_listener)" == "$listener" ]] || block "listener changed during drain"
    check_error=
    if status=$(drain_query='?upgradeReadiness=1' drain_api); then
      if ! drain_status_valid <<< "$status"; then check_error="returned invalid data"; fi
    else
      check_error="failed (exit $?)"
    fi
    if [[ -n "$check_error" ]]; then
      log "Live run check $check_error. Retrying"
      : "${errors_since:=$SECONDS}"
      if [[ -z "$error_alerted" ]] && (( SECONDS - errors_since >= 1200 )); then
        alert "ALERT PPC live run checks have failed for 20 minutes. Last check $check_error"
        error_alerted=1
      fi
    else
      if [[ -n "$errors_since" ]]; then
        log "Live run check recovered after $((SECONDS - errors_since)) seconds"
      fi
      errors_since=
      error_alerted=
      owned=false
      foreign_owned=false
      if owns_drain <<< "$status"; then
        owned=true
      elif jq -e '.draining and (.ownerId | type == "string")' <<< "$status" >/dev/null; then
        foreign_owned=true
      elif ! jq -e '.draining == false' <<< "$status" >/dev/null; then
        block "another task drain is active"
      fi
      if [[ "$foreign_owned" == true ]]; then
        remaining="Waiting for another owned task drain to be released or expire"
      elif drain_needs_recovery <<< "$status"; then
        if [[ "$owned" == true ]]; then
          release_drain || block "could not release task drain for preparation recovery"
        fi
        remaining="Waiting for Paperclip to recover restartable preparations with admission open"
      elif [[ "$owned" == false ]]; then
        status=$(drain_api -X POST -H 'Content-Type: application/json' \
          -d "{\"ttlMs\":$drain_ttl_ms,\"purpose\":\"idle\"}") ||
          block "could not close new run admission"
        drain_started=$(jq -er '.startedAt | strings' <<< "$status") || block "task drain returned no start time"
        drain_owner=$(jq -er '.ownerId | strings | select(test("^[0-9a-f-]{36}$"))' <<< "$status") ||
          block "task drain returned no owner"
        store drain "$listener $drain_started $drain_owner"
        log "Closed run admission on PID $listener"
        continue
      elif drain_is_empty <<< "$status"; then
        if ! drain_has_cutover_time <<< "$status"; then
          release_drain || block "could not replace a task drain close to expiry"
          continue
        fi
        log "Task drain has zero active runs and pending wakes"
        return
      else
        remaining="Waiting for $(jq -c '{activeRuns, pendingWakes, persistedRuns: .upgradeReadiness.activeRuns, persistedWakes: .upgradeReadiness.pendingWakes, unsavedWakes: .upgradeReadiness.handoff.unsavedWakes, truncated: .upgradeReadiness.truncated}' <<< "$status")"
      fi
      if [[ "$remaining" != "$last" ]] || (( SECONDS - last_logged >= 60 )); then
        log "$remaining"
        last=$remaining
        last_logged=$SECONDS
      fi
      : "${waiting_since:=$SECONDS}"
    fi
    if [[ -n "$waiting_since" && -z "$wait_alerted" ]] && (( SECONDS - waiting_since >= 3600 )); then
      alert "ALERT PPC has waited 60 minutes for live runs and wake work to drain"
      wait_alerted=1
    fi
    sleep 5
  done
}

probe() {
  curl -fsS --max-time 5 -H 'Cache-Control: no-cache' "$1/api/health"
}

healthy() {
  local url=$1 sha=$2
  probe "$url" | jq -e --arg sha "$sha" '
    .status == "ok" and .bootstrapStatus == "ready" and .commit == $sha
  ' >/dev/null
}

wait_for_listener() {
  local started=$SECONDS pid
  # A cold source-mode boot can take time before binding the socket. If it is
  # still booting, let it reach the listener before starting the health window.
  log "Waiting for the launchd listener"
  while (( SECONDS - started < 300 )); do
    if [[ -n "$(find_listener)" ]]; then return 0; fi
    if (( SECONDS - started >= 20 )); then
      pid=$(cat "$data/ppc.pid" 2>/dev/null) || return 0
      [[ "$pid" =~ ^[1-9][0-9]*$ ]] && kill -0 "$pid" 2>/dev/null || return 0
    fi
    sleep 3
  done
  return 0
}

verify_release() {
  local sha=$1 previous=$2 next until
  wait_for_listener
  until=$((SECONDS + 120))
  log "Checking local and public health for $sha"
  while (( SECONDS < until )); do
    if healthy "$local_url" "$sha" 2>/dev/null && healthy "$public_url" "$sha" 2>/dev/null &&
       curl -fsS --max-time 5 -o /dev/null "$public_url/" 2>/dev/null; then
      if [[ -z "$previous" ]]; then return; fi
      next=$(find_listener) || return 1
      if jq -e --arg old "$previous" --arg new "$next" '
        (.previousServerPid | tostring) == $old and (.newServerPid | tostring) == $new
        and .previousServerPid != .newServerPid and .drainRequired == true
        and .lostRunIds == [] and .skippedRunIds == []
      ' "$data/instances/default/hot-restart-report.json" >/dev/null 2>&1; then
        log "Verified drained restart PID $previous -> $next with zero lost runs"
        return
      fi
    fi
    sleep 3
  done
  return 1
}

identify_server() {
  local cwd
  listener=$(find_listener) || block "could not inspect port 3200"
  wrapper=$(cat "$data/ppc.pid" 2>/dev/null) || wrapper=
  if [[ -z "$listener" ]]; then
    if [[ "$wrapper" =~ ^[1-9][0-9]*$ ]] && kill -0 "$wrapper" 2>/dev/null; then
      block "PPC wrapper is alive without a listener. Cannot prove an idle shutdown"
    fi
    return 0
  fi
  [[ "$listener" =~ ^[1-9][0-9]*$ && "$wrapper" =~ ^[1-9][0-9]*$ &&
     "$(ps -p "$listener" -o ppid= | tr -d ' ')" == "$wrapper" ]] ||
    block "port 3200 is not owned by the expected PPC wrapper"
  cwd=$(lsof -a -p "$listener" -d cwd -Fn | sed -n 's/^n//p') ||
    block "could not verify the PPC listener's source directory"
  [[ "$cwd" == "$checkout" || "$cwd" == "$releases/"* ]] ||
    block "PPC listener is executing from an unexpected directory"
}

arm_restart() {
  local sha=$1 rc
  identify_server
  if [[ -z "$listener" ]]; then return; fi
  while true; do
    wait_for_idle
    if (
      cd "$releases/$sha" || exit 1
      unset DATABASE_URL PAPERCLIP_API_KEY PAPERCLIP_RUN_ID
      PAPERCLIP_HOME="$data" PAPERCLIP_CONFIG="$data/instances/default/config.json" \
        PAPERCLIP_INSTANCE_ID=default PAPERCLIP_API_URL="$local_url" \
        PPC_DEPLOYER=1 node cli/node_modules/tsx/dist/cli.mjs \
        scripts/request-hot-restart.ts --server-pid "$listener" --drain-required
    ); then
      break
    else
      rc=$?
      [[ "$rc" == 75 ]] || block "could not write drained hot-restart intent"
      sleep 5
    fi
  done
}

process_start() {
  # A zombie has already exited. Start time protects against PID reuse after
  # the retiring listener has stopped listening and lsof can no longer find it.
  LC_ALL=C ps -p "$1" -o stat= -o lstart= | awk '$1 !~ /^Z/ { $1=""; sub(/^ +/, ""); print }'
}

same_process() {
  local started
  started=$(process_start "$1") && [[ -n "$started" && "$started" == "$2" ]]
}

force_shutdown() {
  local listener_start=$1 wrapper_start=$2 children rc=0 child
  if same_process "$listener" "$listener_start"; then
    children=$(pgrep -P "$listener") || rc=$?
    (( rc <= 1 )) || block "could not list children of retiring PPC listener $listener"
    for child in $children; do
      if same_process "$listener" "$listener_start" &&
         [[ "$(ps -p "$child" -o ppid= | tr -d ' ')" == "$listener" ]]; then
        kill -KILL "$child" 2>/dev/null || true
      fi
    done
    if same_process "$listener" "$listener_start"; then kill -KILL "$listener" 2>/dev/null || true; fi
  fi
  if same_process "$wrapper" "$wrapper_start"; then kill -KILL "$wrapper" 2>/dev/null || true; fi
}

wait_for_shutdown() {
  local listener_start=$1 wrapper_start=$2 started=$SECONDS kill_sent_at=
  log "Waiting for listener $listener and wrapper $wrapper to exit"
  while same_process "$listener" "$listener_start" || same_process "$wrapper" "$wrapper_start"; do
    if [[ -n "$kill_sent_at" ]]; then
      (( SECONDS - kill_sent_at < 5 )) || block "retiring PPC processes did not exit after SIGKILL"
    elif (( SECONDS - started >= shutdown_timeout )); then
      log "Shutdown timed out after ${shutdown_timeout}s; sending SIGKILL to remaining PPC processes"
      alert "Shutdown timed out for listener $listener and wrapper $wrapper; sending SIGKILL"
      force_shutdown "$listener_start" "$wrapper_start"
      kill_sent_at=$SECONDS
    fi
    sleep 1
  done
  log "Listener $listener and wrapper $wrapper exited after $((SECONDS - started)) seconds"
}

create_deploy_backup() {
  local sha=$1 source_sha=$2 directory bytes config="$data/instances/default/config.json"
  local -a archives
  backup_file=
  [[ -s "$config" ]] || return 1
  mkdir -p "$data/deploy-backups" || return 1
  directory=$(mktemp -d "$data/deploy-backups/$sha.XXXXXX") || return 1
  if ! (
    cd "$releases/$source_sha" || exit 1
    unset DATABASE_URL PAPERCLIP_API_KEY PAPERCLIP_RUN_ID
    PAPERCLIP_HOME="$data" PAPERCLIP_INSTANCE_ID=default \
      node cli/node_modules/tsx/dist/cli.mjs cli/src/index.ts db:backup \
      --config "$config" --dir "$directory"
  ); then
    return 1
  fi
  archives=("$directory"/*.sql.gz)
  [[ ${#archives[@]} == 1 && -f "${archives[0]}" && ! -L "${archives[0]}" ]] || return 1
  bytes=$(gzip -dc "${archives[0]}" | wc -c) || return 1
  (( bytes > 0 )) || return 1
  sync || return 1
  backup_file=${archives[0]}
  log "Verified database backup for $sha at $backup_file"
}

start_release() {
  local sha=$1 backup_sha=${2:-$1} marker listener_start wrapper_start status
  [[ "$backup_file" == "$data/deploy-backups/$backup_sha."*/*.sql.gz && -s "$backup_file" ]] ||
    block "a fresh verified database backup is required before starting $sha"
  [[ -f "$releases/$sha/.deploy-ready" && "$(cat "$releases/$sha/.paperclip-build-commit")" == "$sha" ]] ||
    block "prepared release does not identify as $sha"
  restart_pid=$listener
  if [[ -n "$listener" ]]; then
    listener_start=$(process_start "$listener") && [[ -n "$listener_start" ]] ||
      block "could not identify retiring PPC listener"
    wrapper_start=$(process_start "$wrapper") && [[ -n "$wrapper_start" ]] ||
      block "could not identify retiring PPC wrapper"
    [[ "$(find_listener)" == "$listener" &&
       "$(ps -p "$listener" -o ppid= | tr -d ' ')" == "$wrapper" ]] ||
      block "listener or wrapper changed before SIGTERM"
    status=$(drain_query='?upgradeReadiness=1' drain_api) &&
      drain_status_valid <<< "$status" && owns_drain <<< "$status" &&
      drain_is_empty <<< "$status" &&
      drain_has_cutover_time <<< "$status" ||
      block "task drain is no longer safe for cutover"
    log "Sending SIGTERM to PPC listener $listener"
    kill -TERM "$listener" || block "SIGTERM failed for PPC listener $listener"
    wait_for_shutdown "$listener_start" "$wrapper_start"
    release_drain || block "could not clear saved drain state"
  fi
  marker=$(mktemp "$data/.deploy-source.XXXXXX") || block "could not prepare release pointer"
  printf '%s\n' "$releases/$sha" > "$marker" || block "could not write release pointer"
  mv -f "$marker" "$pointer" || block "could not publish release pointer"
  log "Starting PPC at $sha through launchd. Startup applies pending migrations"
  launchctl kickstart "$service"
}

check_checkout() {
  [[ "$(git -C "$checkout" branch --show-current)" == master ]] || block "PPC checkout is not on master"
  git -C "$checkout" merge-base --is-ancestor HEAD "$target" ||
    block "PPC master cannot fast-forward to $target"
}

select_requested_commit() {
  local request sha time selected_time=
  target=
  while IFS= read -r request; do
    sha=${request##*/}
    sha=${sha%.json}
    [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || block "invalid queued SHA filename"
    time=$(jq -er --arg sha "$sha" '
      select(.sha == $sha) | .time | fromdateiso8601 | todateiso8601
    ' "$request") || block "queue record does not match $sha"
    if [[ -z "$target" || "$time" < "$selected_time" ]]; then
      target=$sha
      selected_time=$time
    fi
  done < <(pending)
}

deploy_batch() {
  local good live ff
  backup_file=
  select_requested_commit
  [[ -n "$target" ]] || return 0
  log "Fetching origin/master to verify queued commit $target"
  git -C "$checkout" fetch origin refs/heads/master:refs/remotes/origin/master ||
    block "cannot fetch origin/master"
  [[ "$(git -C "$checkout" rev-parse --verify "$target^{commit}")" == "$target" ]] &&
    git -C "$checkout" merge-base --is-ancestor "$target" refs/remotes/origin/master ||
    block "queued SHA $target is not a commit on origin/master"
  store current "$target"
  check_checkout

  [[ -x "$launcher" ]] && grep -qF '/deploy-source' "$launcher" ||
    block "ppc launcher does not read $pointer; see doc/deploy-queue.md"
  if [[ ! -s "$queue/last-good" ]]; then
    live=$(probe "$local_url" | jq -er 'select(.status == "ok" and .bootstrapStatus == "ready") | .commit')
    [[ "$live" =~ ^[0-9a-f]{40}$ && "$live" == "$(cat "$checkout/.paperclip-build-commit")" &&
       "$live" == "$(git -C "$checkout" rev-parse HEAD)" ]] ||
      block "cannot seed last good from the current PPC build"
    healthy "$public_url" "$live" || block "public health does not confirm the current PPC build"
    log "Preparing initial rollback release $live"
    prepare_release "$live" "$checkout" "$live" || block "initial rollback build failed for $live"
    store last-good "$live"
  fi
  good=$(cat "$queue/last-good")
  [[ "$good" =~ ^[0-9a-f]{40}$ && -f "$releases/$good/.deploy-ready" ]] ||
    block "last-good release $good is missing or invalid"

  log "Preparing $target from last good $good"
  prepare_release "$target" "$releases/$good" "$good" || block "build failed for $target"
  if [[ "$target" == "$good" ]] && healthy "$local_url" "$target" && healthy "$public_url" "$target"; then
    touch "$queue/done/$target.json"
    result "HEALTHY $target already running"
    return
  fi

  identify_server
  if [[ -n "$listener" ]]; then wait_for_idle; fi
  create_deploy_backup "$target" "$good" || block "could not create and verify a fresh database backup for $target"
  check_checkout
  log "Fast-forwarding PPC master to $target"
  if ! ff=$(git -C "$checkout" -c merge.autostash=false merge --ff-only "$target" 2>&1); then
    log "$ff"
    block "git refused to fast-forward PPC master: $(head -n 1 <<< "$ff")"
  fi
  log "$ff"
  arm_restart "$target"
  start_release "$target" || log "Launch attempt failed for $target"
  if verify_release "$target" "$restart_pid"; then
    store last-good "$target"
    touch "$queue/done/$target.json"
    result "HEALTHY $target"
    return
  fi

  touch "$queue/bad/$target"
  alert "UNHEALTHY $target. Rolling back to $good"
  log "Rolling back $target to verified build $good"
  # The immutable last-good build was prepared before cutover and already has
  # its own dependencies and build outputs. Reuse it even if master is dirty.
  arm_restart "$good"
  start_release "$good" "$target" || block "rollback launch failed for $good"
  verify_release "$good" "$restart_pid" || block "rollback health failed for $good"
  result "ROLLED-BACK $target to $good"
  exit 0
}

main() {
  init_queue
  gate acquire "$$" || exit 0
  exec >> "$queue/deployer.log" 2>&1
  trap cleanup EXIT
  trap 'block "deployer interrupted"' HUP INT TERM
  trap 'block "unexpected command failure at line $LINENO"' ERR

  [[ "$shutdown_timeout" =~ ^[1-9][0-9]{0,4}$ ]] ||
    block "PPC_DEPLOY_SHUTDOWN_TIMEOUT_SECONDS must be a positive integer of at most five digits"
  recover_orphaned_drain
  launcher=$(command -v ppc) || block "ppc launcher is missing"
  mkdir -p "$releases"
  log "Deployer started (PID $$)"
  while true; do
    # Recheck the queue while releasing ownership so enqueue cannot miss the exit.
    if gate idle "$$"; then
      log "Queue empty"
      exit 0
    fi
    deploy_batch
  done
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then main; fi
