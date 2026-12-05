#!/bin/bash
set -euo pipefail
source "$(dirname "$0")/deployer.sh"
scratch=$(mktemp -d "${TMPDIR:-/tmp}/ppc-queue.XXXXXX")
trap 'rm -rf "$scratch"' EXIT
idle='{"expiresAt":"2099-01-01T00:00:00.000Z","draining":true,"quiescent":true,"activeRuns":0,"pendingWakes":0,
  "upgradeReadiness":{"draining":true,"activeRuns":0,"pendingWakes":0,
    "handoff":{"unsavedWakes":0},"truncated":false}}'

# Exercise the worker entry points without any production dependencies.
check_exact_request() (
  queue="$scratch/pin"
  init_queue
  requested=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
  newer=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
  jq -n --arg sha "$requested" '{sha:$sha,time:"2026-12-04T00:00:00Z"}' > "$queue/requests/$requested.json"
  launcher="$scratch/launcher"
  printf '#!/bin/bash\n# /deploy-source\n' > "$launcher"
  chmod +x "$launcher"
  releases="$scratch/pin-releases"
  mkdir -p "$releases/$requested"
  touch "$releases/$requested/.deploy-ready"
  store last-good "$requested"
  git() {
    case "$3 $4" in
      'fetch origin'|'merge-base --is-ancestor') return 0 ;;
      'rev-parse refs/remotes/origin/master') echo "$newer" ;;
      "rev-parse --verify") echo "${5:0:40}" ;;
      *) return 99 ;;
    esac
  }
  check_checkout() { :; }
  prepare_release() { [[ "$1" == "$requested" ]]; }
  healthy() { [[ "$2" == "$requested" ]]; }
  deploy_batch
  test -e "$queue/done/$requested.json"
)

check_orphan_recovery() (
  queue="$scratch/orphan"
  init_queue
  listener=123
  prior_owner=aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa
  next_owner=bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb
  store drain "$listener first-drain $prior_owner"
  find_listener() { echo "$listener"; }
  drain_api() {
    case "$*" in
      '-X DELETE')
        [[ "${drain_query:-}" == "?ownerId=$prior_owner" ]] || return 99
        touch "$queue/cleared"
        ;;
      '-X POST '*) jq -n --arg owner "$next_owner" '{startedAt:"second-drain",ownerId:$owner}' ;;
      '')
        if [[ ! -e "$queue/cleared" ]]; then
          jq --arg owner "$prior_owner" '.startedAt="first-drain" | .ownerId=$owner' <<< "$idle"
        elif [[ -z "$drain_started" ]]; then
          jq '.draining=false' <<< "$idle"
        else
          jq --arg owner "$next_owner" '.startedAt="second-drain" | .ownerId=$owner' <<< "$idle"
        fi ;;
      *) return 99 ;;
    esac
  }
  sleep() { exit 99; }
  wait_for_idle
  test -f "$queue/cleared"
  [[ "$drain_started" == second-drain ]]
)

check_missing_backup() (
  queue="$scratch/backup"
  data="$scratch/backup-data"
  releases="$data/deploy-releases"
  pointer="$data/deploy-source"
  target=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
  init_queue
  mkdir -p "$releases/$target"
  touch "$releases/$target/.deploy-ready"
  printf '%s\n' "$target" > "$releases/$target/.paperclip-build-commit"
  launchctl() { touch "$queue/launched"; }
  if (start_release "$target"); then
    echo "Cutover accepted a missing deployment backup" >&2
    return 1
  fi
  test ! -e "$queue/launched" && test ! -e "$pointer"
)

check_backup_archive() (
  queue="$scratch/archive-queue"
  data="$scratch/archive-data"
  releases="$data/deploy-releases"
  pointer="$data/deploy-source"
  target=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
  init_queue
  mkdir -p "$releases/$target" "$data/instances/default"
  printf '%s\n' '{"database":{"mode":"embedded-postgres"}}' > "$data/instances/default/config.json"
  touch "$releases/$target/.deploy-ready"
  printf '%s\n' "$target" > "$releases/$target/.paperclip-build-commit"
  node() {
    [[ "$PWD" == "$releases/$target" && "$3" == db:backup && "$6" == --dir ]] || return 99
    case "$archive" in
      missing) : ;;
      corrupt) printf 'invalid gzip' > "$7/dump.sql.gz" ;;
      empty) gzip -c </dev/null > "$7/dump.sql.gz" ;;
      valid) printf 'SELECT 1;\n' | gzip -c > "$7/dump.sql.gz" ;;
    esac
  }
  sync() { :; }
  launchctl() { touch "$queue/launched"; }
  for archive in missing corrupt empty; do
    if create_deploy_backup "$target" "$target"; then
      echo "Accepted a $archive archive" >&2
      return 1
    fi
    [[ -z "$backup_file" ]]
  done
  archive=valid
  create_deploy_backup "$target" "$target"
  if (start_release "$target" bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb); then
    echo "Cutover accepted a backup from a different deployment" >&2
    return 1
  fi
  [[ ! -e "$pointer" ]]
  start_release "$target"
  [[ -f "$queue/launched" && "$(cat "$pointer")" == "$releases/$target" ]]
)

failures=0
for check in check_exact_request check_orphan_recovery check_missing_backup check_backup_archive; do
  set +e
  (set -e; "$check")
  status=$?
  set -e
  if [[ "$status" == 0 ]]; then
    echo "$check passed"
  else
    echo "$check failed" >&2
    failures=$((failures + 1))
  fi
done
[[ "$failures" == 0 ]]
