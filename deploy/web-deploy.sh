#!/usr/bin/env bash
set -euo pipefail

cd "${1:-/opt/odds-collector}"
umask 077
mkdir -p state
exec 9>state/web-deploy.lock
flock --nonblock 9 || exit 0

image=ghcr.io/smart-bet1/odds-collector
release_file=state/web-release.env
failed_file=state/web-failed-digest

compose_at() {
  local digest=$1
  shift
  ODDS_COLLECTOR_DIGEST="$digest" docker compose --env-file .env --env-file .env.web \
    -f deploy/compose.yaml -f deploy/compose.web.yaml "$@"
}

record_release() {
  local release="ODDS_COLLECTOR_DIGEST=$1"
  if [[ ! -f "$release_file" || $(<"$release_file") != "$release" ]]; then
    printf '%s\n' "$release" >"$release_file.next"
    mv "$release_file.next" "$release_file"
  fi
}

wait_for_worker() {
  local container=$1 started attempt
  [[ -n "$container" ]] || return 1
  started=$(docker inspect --format '{{.State.StartedAt}}' "$container") || return 1
  for ((attempt = 0; attempt < 20; attempt++)); do
    [[ $(docker inspect --format '{{.State.Running}} {{.State.StartedAt}}' "$container") == "true $started" ]] || return 1
    if docker logs --since "$started" "$container" 2>&1 | grep -F '"event":"web_worker_started"' >/dev/null; then
      return 0
    fi
    sleep 2
  done
  return 1
}

start_worker() {
  local digest=$1 container
  compose_at "$digest" up --detach --pull never web-worker || return 1
  container=$(compose_at "$digest" ps --all --quiet web-worker) || return 1
  wait_for_worker "$container"
}

digest=$(docker buildx imagetools inspect "$image:dev" --format '{{.Manifest.Digest}}')
if [[ ! "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  echo "web deploy: GHCR returned an invalid digest" >&2
  exit 1
fi

active=
container=$(compose_at "$digest" ps --all --quiet web-worker)
if [[ -n "$container" ]]; then
  current=$(docker inspect --format '{{.State.Running}} {{.Config.Image}}' "$container")
  if [[ "$current" == "true $image@"* ]]; then
    active=${current#"true $image@"}
  fi
fi
verified=
if [[ -f "$release_file" ]]; then
  release=$(<"$release_file")
  if [[ "$release" =~ ^ODDS_COLLECTOR_DIGEST=(sha256:[0-9a-f]{64})$ ]]; then
    verified=${BASH_REMATCH[1]}
  fi
fi

if [[ "$active" == "$digest" && "$verified" == "$digest" ]]; then
  exit 0
fi
if [[ -n "$active" && "$active" == "$verified" && -f "$failed_file" && $(<"$failed_file") == "$digest" ]]; then
  exit 0
fi

if [[ -z "$verified" && -n "$active" && "$active" != "$digest" ]] && wait_for_worker "$container"; then
  record_release "$active"
  verified=$active
fi

deploy_worker() {
  if [[ "$active" == "$digest" ]]; then
    wait_for_worker "$container"
    return
  fi
  start_worker "$digest"
}

if [[ "$active" != "$digest" ]]; then
  # Resolve and pull before changing the running container. A registry outage can wait for the next run.
  docker pull --quiet "$image@$digest"
fi
if deploy_worker; then
  record_release "$digest"
  echo "web deploy: running $image@$digest"
  exit 0
fi

echo "web deploy: worker failed to start on $digest" >&2
if [[ -n "$verified" && "$verified" != "$digest" ]] && start_worker "$verified"; then
  printf '%s\n' "$digest" >"$failed_file"
  echo "web deploy: restored $verified"
fi
exit 1
