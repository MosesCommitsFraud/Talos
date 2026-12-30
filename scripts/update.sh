#!/usr/bin/env bash
# Update a Talos that is built from this checkout:  bash scripts/update.sh
#
# Plain `docker compose up` reads only docker-compose.yml and so recreates the app
# without its overlays: no plugins, no SQL sandbox, no monitoring. This finds the
# files in use, writes them to .env as COMPOSE_FILE (from then on plain
# `docker compose` knows them too), and restarts the app, the ingest worker and
# the plugin runner. Talos restarts the plugins itself when it starts.
set -euo pipefail

files_in_use() {
  # The app may have lost its overlays already; the containers started with them
  # still carry the full list, so the longest one in the project counts.
  local project
  project=$(docker inspect talos --format '{{index .Config.Labels "com.docker.compose.project"}}')
  docker ps -a --filter "label=com.docker.compose.project=$project" \
    --format '{{.Label "com.docker.compose.project.config_files"}}' |
    awk -F, 'NF > n { n = NF; best = $0 } END { print best }'
}

main() {
  cd "$(dirname "$0")/.."
  if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
    echo "STOP: local changes in this checkout"; git status --short --untracked-files=no; exit 1
  fi
  git pull --ff-only
  touch .env
  if ! grep -q '^COMPOSE_FILE=.' .env; then
    local list=() names=() f
    IFS=, read -ra list <<< "$(files_in_use)"
    for f in "${list[@]}"; do
      [ -f "$f" ] || { echo "STOP: compose file $f is gone"; exit 1; }
      names+=("${f#"$PWD"/}")
    done
    [ ${#names[@]} -gt 0 ] || { echo "STOP: no compose files found, set COMPOSE_FILE in .env"; exit 1; }
    cp -p .env ".env.bak-$(date +%Y%m%d-%H%M%S)"
    printf '\nCOMPOSE_FILE=%s\n' "$(IFS=:; echo "${names[*]}")" >> .env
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
  docker compose ps "${services[@]}"
  grep -qx talos-plugin-runner <<< "$all" || echo "Note: plugins are off, docker-compose.plugins.yml is not in COMPOSE_FILE"
}

main "$@" </dev/null
