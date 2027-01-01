#!/usr/bin/env bash
# Requires an isolated Docker daemon with both Operator images prebuilt.
set -euo pipefail
: "${APP_IMAGE:?build the control plane}" "${OLD_IMAGE:?build the standalone revision}"
export P="opqa-$(openssl rand -hex 5)" QA_DIR="$(mktemp -d)" APP_IMAGE
F=$(cd "$(dirname "$0")" && pwd)
T=$(dirname "$F")
function cleanup {
  set +e
  while read -r guest; do
    [[ $guest =~ ^[A-Za-z0-9_-]{12}$ ]] || continue
    docker rm -fv "sandbox-$guest" >/dev/null
  done < <(docker exec "$P-gate" cat /tmp/guests 2>/dev/null)
  for role in gate old a cp s3 mongo redis; do
    if [[ $(docker inspect -f '{{index .Config.Labels "operator.test"}}' "$P-$role" 2>/dev/null) == "$P" ]]; then
      docker rm -fv "$P-$role" >/dev/null
    fi
  done
  while read -r id; do
    [[ -n $id ]] || continue
    owner=$(docker inspect -f '{{index .Config.Labels "devic-sandbox.worker"}}' "$id")
    if [[ $owner == "$P-a."* ]]; then docker rm -fv "$id" >/dev/null; fi
  done < <(docker ps -aq --filter "name=^/opw-$P-a[.]")
  while read -r net; do
    [[ -n $net ]] && docker network rm "$net" >/dev/null
  done < <(docker network ls -q --filter "name=^devic-opw-$P-a[.]")
  while read -r image; do
    owner=$(docker image inspect -f '{{index .Config.Labels "operator.restore.owner"}}' "$image")
    if [[ $owner == "$P-a."* ]]; then docker image rm --no-prune "$image" >/dev/null; fi
  done < <(docker image ls --quiet --filter label=operator.restore.owner)
  docker volume rm "$P-a-data" >/dev/null
  docker network rm "$P" >/dev/null
  rm -rf -- "$QA_DIR"
}
trap cleanup EXIT
bash "$T/setup.sh"
cd "$QA_DIR"
sed "s/\[$P-a, $P-b\]/[$P-a]/" cp.yml >single.yml
mv single.yml cp.yml
sed 's/MINIO_ROOT_USER/RUSTFS_ACCESS_KEY/;s/MINIO_ROOT_PASSWORD/RUSTFS_SECRET_KEY/' s3.env >rust.env
docker run -d --name "$P-s3" --network "$P" --label "operator.test=$P" --env-file rust.env rustfs/rustfs:latest >/dev/null
bash "$T/role.sh" cp
docker exec -d "$P-cp" node -e "$(cat "$F/bridge.cjs")" unused "$P-s3"
docker run -d --init --name "$P-a" --network "$P" --label "operator.test=$P" \
  -v /var/run/docker.sock:/var/run/docker.sock -v "$P-a-data:/data" \
  -v "$PWD/ca.pem:/app/ca.pem:ro" -v "$PWD/a.pem:/app/cert.pem:ro" \
  -v "$PWD/a.key:/app/tls.key:ro" -v "$PWD/a.yml:/app/config.yml:ro" "$APP_IMAGE" >/dev/null
awk '/^cluster:/{skip=1} /^database:/{skip=0} /^ingress:/{skip=1} /^snapshots:/{skip=0} !skip && !/placement:|prewarm:|minReplicas:/{print}' cp.yml >old.yml
docker create --name "$P-old" --network "$P" --label "operator.test=$P" --env-file cp.env --env-file s3.env \
  -v /var/run/docker.sock:/var/run/docker.sock -v "$PWD/old.yml:/app/config.yml:ro" "$OLD_IMAGE" >/dev/null
docker run -d --name "$P-gate" --network "$P" --label "operator.test=$P" -e P --env-file cp.env \
  -v "$F:/fixture:ro" node:22-slim node /fixture/gate.cjs >/dev/null
docker exec -i -e P -e QA_PHASE=seed "$P-cp" node - <"$F/seed.cjs"
if ! bash "$F/return.sh"; then
  docker exec "$P-gate" node /fixture/check.cjs state
  exit 1
fi
docker exec "$P-gate" node /fixture/check.cjs after
echo 'PASS restored v2 through the new route'
