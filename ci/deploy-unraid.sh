#!/usr/bin/env bash
set -euo pipefail

target=${1:?Choose lab or production}
image=${2:?Provide the built image tag}
[[ "$image" =~ ^cff:git-[0-9a-f]{12}$ ]] || { echo 'Invalid release image tag.' >&2; exit 2; }

case "$target" in
  lab) container=cff-lab; port=38428; app_dir=/mnt/user/appdata/cff-lab ;;
  production) container=cff; port=38427; app_dir=/mnt/user/appdata/cff ;;
  *) echo 'Choose lab or production.' >&2; exit 2 ;;
esac
data_dir="$app_dir/data"
if [[ "$target" == production && ! -d "$data_dir" ]]; then
  echo "Expected existing production data at $data_dir. Deploy to lab first." >&2
  exit 1
fi
mkdir -p "$data_dir"
image_id=$(docker image inspect --format '{{.Id}}' "$image")
lock="/var/lock/$container-deploy"
mkdir "$lock" || { echo "Another deployment may be running: $lock" >&2; exit 1; }

old_id=''
old_running=false
new_id=''
switched=false
previous_name="$container-before-$$"
cleanup() {
  local rc=$?
  trap - EXIT
  if [[ "$switched" == true ]]; then
    if [[ -n "$old_id" ]]; then docker rm "$old_id" >/dev/null || true; fi
  else
    if [[ -n "$new_id" ]]; then docker rm -f "$new_id" >/dev/null || true; fi
    if [[ -n "$old_id" ]]; then
      if [[ $(docker inspect --format '{{.Name}}' "$old_id") != "/$container" ]]; then
        docker rename "$old_id" "$container" || echo "Restore the previous container manually: $previous_name" >&2
      fi
      if [[ "$old_running" == true ]]; then docker start "$old_id" >/dev/null || true; fi
      echo 'Deployment failed. Check the previous container and the logs above.' >&2
    fi
  fi
  rmdir "$lock" || true
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

args=(--name "$container" --restart unless-stopped --publish "$port:3000" --env CURRENCY=ILS --volume "$data_dir:/data")
if [[ "$target" == production && -s "$app_dir/.gemini.env" ]]; then
  args+=(--env-file "$app_dir/.gemini.env")
fi
if docker container inspect "$container" >/dev/null 2>&1; then
  old_id=$(docker inspect --format '{{.Id}}' "$container")
  old_running=$(docker inspect --format '{{.State.Running}}' "$old_id")
  if [[ "$old_running" == true ]]; then docker stop "$old_id" >/dev/null; fi
  docker rename "$old_id" "$previous_name"
fi

new_id=$(docker create --pull=never "${args[@]}" "$image")
docker start "$new_id" >/dev/null
for (( attempt = 1; attempt <= 30; attempt++ )); do
  if [[ $(docker inspect --format '{{.Image}}' "$new_id") == "$image_id" ]] &&
     home_page=$(curl --fail --silent --max-time 2 "http://127.0.0.1:$port/") &&
     [[ "$home_page" == *'<title>CFF'* ]]; then
    switched=true
    echo "Deployed $image to $target on port $port."
    exit 0
  fi
  sleep 1
done
docker logs --tail 30 "$new_id" >&2 || true
exit 1
