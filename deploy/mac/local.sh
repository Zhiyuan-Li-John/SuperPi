#!/bin/sh
# Always target the local Colima daemon and use the developer's dedicated env file.
set -eu
cd "$(dirname "$0")/../.."
env_file="$HOME/.config/super-pi/env"
test -r "$env_file" || { echo "Missing $env_file" >&2; exit 1; }
export MAC_POD_IMAGE="${MAC_POD_IMAGE:-super-pi:$(git rev-parse --short HEAD)}"
export MAC_EXEC_IMAGE="${MAC_EXEC_IMAGE:-super-pi-exec:$(cat deploy/exec/* | cksum | cut -d' ' -f1)}"
local_docker() { docker --context colima "$@"; }
local_compose() {
  local_docker compose --project-name super-pi-mac --env-file "$env_file" \
    -f compose.yaml -f deploy/mac/compose.yaml "$@"
}
case "${1:-up}" in
  build)
    # Send only the sources required by each image, excluding local credentials.
    version=$(cat device/*.go device/go.mod device/go.sum device/build.sh | cksum | cut -d' ' -f1)
    git archive HEAD Dockerfile package.json package-lock.json src web prompts skills device |
      local_docker build --label "org.opencontainers.image.revision=$(git rev-parse HEAD)" --build-arg DEVICE_VERSION="$version" -t "$MAC_POD_IMAGE" -
    local_docker build -t "$MAC_EXEC_IMAGE" deploy/exec
    ;;
  backup) local_compose run --no-deps --rm -T backup;;
  up)
    local_docker image inspect "$MAC_POD_IMAGE" "$MAC_EXEC_IMAGE" >/dev/null
    local_compose run --no-deps --rm -T keys
    local_compose up --no-build -d --wait --wait-timeout 90
    echo 'http://127.0.0.1:18080'
    ;;
  ps|stop|start|restart|logs|exec|config) local_compose "$@";;
  *) echo "Usage: $0 [build|up|backup|ps|stop|start|restart|logs|exec|config]" >&2; exit 2;;
esac
