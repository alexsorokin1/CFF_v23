#!/usr/bin/env bash
set -euo pipefail

image=${1:?Provide an image tag}
source_dir=${2:?Provide the checkout to test}
test_container=''
smoke_container=''
cleanup() {
  if [[ -n "$smoke_container" ]]; then docker rm -fv "$smoke_container" >/dev/null 2>&1 || true; fi
  if [[ -n "$test_container" ]]; then docker rm -fv "$test_container" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT

test -f "$source_dir/server.test.js" || { echo 'This release has no server.test.js.' >&2; exit 1; }
test_container=$(docker create --env DATA_DIR=/tmp/cff-test-data "$image" node --test /app/server.test.js)
docker cp "$source_dir/server.test.js" "$test_container:/app/server.test.js"
docker start --attach "$test_container"
[[ $(docker inspect --format '{{.State.ExitCode}}' "$test_container") == 0 ]]

smoke_container=$(docker run -d --env GMAIL_SYNC_ENABLED=false "$image")
for (( attempt = 1; attempt <= 20; attempt++ )); do
  if docker exec "$smoke_container" node -e "fetch('http://127.0.0.1:3000/').then(async response => { if (!response.ok || !(await response.text()).includes('<title>CFF')) process.exitCode = 1; }).catch(() => { process.exitCode = 1; })"; then
    echo 'CFF smoke check passed.'
    exit 0
  fi
  sleep 1
done
docker logs --tail 30 "$smoke_container" >&2 || true
echo 'CFF did not serve its home page.' >&2
exit 1
