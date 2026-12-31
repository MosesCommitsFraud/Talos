#!/usr/bin/env bash
# Update a Talos that is built from this checkout:  bash scripts/update.sh
#
# An overlay that is started with -f but is not in COMPOSE_FILE in .env gets lost
# with the next plain `docker compose up`: the app comes back without plugins, for
# one. This adds the files the running containers were started with to that line
# (from then on plain `docker compose` knows them too) and restarts the app, the
# ingest worker and the plugin runner. Talos restarts the plugins itself.
set -euo pipefail

files_in_use() {
  # The app may have lost an overlay already; the services of that overlay still
  # carry it, so all running containers of the project count.
  local project
  project=$(docker inspect talos --format '{{index .Config.Labels "com.docker.compose.project"}}')
  docker ps --filter "label=com.docker.compose.project=$project" \
    --format '{{.Label "com.docker.compose.project.config_files"}}' | tr ',' '\n' | awk 'NF && !seen[$0]++'
}

env_value() { sed -n "s/^$1=//p" .env | tail -n 1 | tr -d "\"'\r"; }

main() {
  cd "$(dirname "$0")/.."
  if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
    echo "STOP: local changes in this checkout"; git status --short --untracked-files=no; exit 1
  fi
  local before
  before=$(git rev-parse HEAD)
  git pull --ff-only
  touch .env
  local have files f
  have=$(env_value COMPOSE_FILE)
  files=${have:-docker-compose.yml}
  while IFS= read -r f; do
    f=${f#"$PWD"/}
    if [ -f "$f" ] && [[ ":$files:" != *":$f:"* ]]; then files+=":$f"; fi
  done < <(files_in_use)
  # Device management only changes the app itself, so once it is gone no other
  # container still carries it. Its settings in .env say that it belongs here.
  f=docker-compose.device.yml
  if [[ ":$files:" != *":$f:"* ]] && [ -n "$(env_value DEVICE_ORIGIN)" ]; then
    local dir
    dir=$(env_value DEVICE_CONFIG_DIR)
    if [ -d "${dir:-/etc/talos/device}" ]; then files+=":$f"
    else echo "Note: device management stays off, ${dir:-/etc/talos/device} does not exist"; fi
  fi
  if [ "$files" != "$have" ]; then
    cp -p .env ".env.bak-$(date +%Y%m%d-%H%M%S)"
    sed -i '/^COMPOSE_FILE=/d' .env
    printf '\nCOMPOSE_FILE=%s\n' "$files" >> .env
  fi
  grep '^COMPOSE_FILE=' .env
  docker compose config -q

  local all services=(talos-app) s
  all=$(docker compose config --services)
  for s in rag-ingest-worker talos-plugin-runner; do
    if grep -qx "$s" <<< "$all"; then services+=("$s"); fi
  done
  # The plugin runner is part of the sandbox image.
  docker compose build talos-app talos-sandbox
  # It goes first: Talos asks it to restart the plugins.
  if [[ " ${services[*]} " == *" talos-plugin-runner "* ]]; then
    docker compose up -d --no-deps --force-recreate talos-plugin-runner
  fi
  docker compose up -d --no-deps "${services[@]}"
  # Caddy reads its mounted Caddyfile only when it starts.
  if grep -qx caddy <<< "$all" && ! git diff --quiet "$before" HEAD -- caddy/Caddyfile; then
    docker compose up -d --no-deps --force-recreate caddy
  fi
  docker compose ps "${services[@]}"
  grep -qx talos-plugin-runner <<< "$all" || echo "Note: plugins are off, docker-compose.plugins.yml is not in COMPOSE_FILE"
}

main "$@" </dev/null
