#!/usr/bin/env bash
# Requires the built Operator image, Docker, Bash, openssl and a disposable QA host.
set -euo pipefail
export APP_IMAGE=${APP_IMAGE:?Set APP_IMAGE to the built Operator image}
export P="optest-$(openssl rand -hex 4)"
QA_DIR=$(mktemp -d)
export QA_DIR
export QA_IMAGE=${QA_IMAGE:-node:24}
D=$(cd "$(dirname "$0")" && pwd)
echo "QA project $P"
function cleanup {
  set +e
  for role in a b cp;do
    docker unpause "$P-$role" >/dev/null 2>&1
  done
  for role in a b volume s3 cp redis mongo;do
    if [[ $(docker inspect -f '{{index .Config.Labels "operator.test"}}' "$P-$role" 2>/dev/null) == "$P" ]];then
      docker rm -fv "$P-$role" >/dev/null
    fi
  done
  for worker in "$P-a" "$P-b";do
    while read -r id;do
      [[ -n "$id" ]] || continue
      owner=$(docker inspect -f '{{index .Config.Labels "devic-sandbox.worker"}}' "$id")
      if [[ "$owner" == "$worker".* ]];then
        docker rm -fv "$id" >/dev/null
      fi
    done < <(docker ps -aq --filter "name=^/opw-$worker[.]")
    while read -r net;do
      [[ -n "$net" ]] && docker network rm "$net" >/dev/null
    done < <(docker network ls -q --filter "name=^devic-opw-$worker[.]")
  done
  while read -r image;do
    [[ -n "$image" ]] || continue
    owner=$(docker image inspect -f '{{index .Config.Labels "operator.restore.owner"}}' "$image")
    if [[ "$owner" == "$P-a."* || "$owner" == "$P-b."* ]];then
      docker image rm --no-prune "$image" >/dev/null
    fi
  done < <(docker image ls --quiet --filter label=operator.restore.owner)
  docker network rm "$P" >/dev/null 2>&1
  for v in a-data b-data a-replacement-data;do docker volume rm "$P-$v" >/dev/null 2>&1;done
  rm -rf -- "$QA_DIR"
}
trap cleanup EXIT
bash "$D/setup.sh"
bash "$D/role.sh" cp
S3_IMAGE=chrislusf/seaweedfs@sha256:49312939c00c01e5ee6afbd7d728b18027821d3764c35a797a72acd4fdf3296a
# Synthetic credentials only. The object store shares the controller's loopback.
docker exec "$P-cp" node -e 'console.log(JSON.stringify({identities:[{name:"qa",credentials:[{accessKey:process.env.MINIO_ROOT_USER,secretKey:process.env.MINIO_ROOT_PASSWORD}],actions:["Admin","Read","Write","List","Tagging"]}]}))' > "$QA_DIR/s3.json"
chmod 0444 "$QA_DIR/s3.json"
docker run -d --name "$P-s3" --network "container:$P-cp" --label "operator.test=$P" --memory=768m --cpus=1 -v "$QA_DIR/s3.json:/etc/seaweedfs/s3.json:ro" "$S3_IMAGE" server -s3 -s3.config=/etc/seaweedfs/s3.json -s3.port=9000 -dir=/data -ip=127.0.0.1 -ip.bind=127.0.0.1 -volume.port=8081 -volume.max=32 -master.volumeSizeLimitMB=60 >/dev/null
function phase {
  docker exec -i -e P="$P" -e QA_IMAGE="$QA_IMAGE" -e QA_PHASE="$1" "$P-cp" node - <"$D/exercise.cjs"
}
for i in {1..70};do
  if docker exec "$P-cp" node -e 'Promise.all([3200,9000].map(p=>fetch("http://127.0.0.1:"+p+"/"))).catch(()=>process.exit(1))' >/dev/null 2>&1;then break;fi
  sleep 1
done
phase bucket
# A second control process cannot run startup recovery against the same database.
docker exec "$P-cp" node -e 'require("./dist/cluster/lock").claimController(require("./dist/config/config.loader").loadConfig().database.uri).then(()=>process.exit(1),()=>console.log("PASS duplicate controller refused"))'
docker run --rm --network "$P" -e P="$P" -v "$QA_DIR/ca.pem:/ca:ro" -v "$QA_DIR/outsider.pem:/cert:ro" -v "$QA_DIR/outsider.key:/key:ro" "$APP_IMAGE" node -e '
const read=require("fs").readFileSync,host=process.env.P+"-cp";
let connected=false;
const s=require("tls").connect({host,servername:host,port:9443,ALPNProtocols:["operator/1"],ca:read("/ca"),cert:read("/cert"),key:read("/key")},()=>{connected=true});
s.on("data",()=>process.exit(1));s.on("error",()=>{});s.on("close",()=>{if(!connected)process.exit(1);console.log("PASS unknown worker identity refused");process.exit(0)});setTimeout(()=>process.exit(1),4000);'
bash "$D/role.sh" a
bash "$D/role.sh" b
if [[ ${QA_RESTORE_POLICY:-always} == adaptive ]]; then
  phase adaptive
fi
phase setup
docker rm -f "$P-a" >/dev/null
phase offline
REPLACEMENT=1 bash "$D/role.sh" a
phase replacement
docker rm -f "$P-a" >/dev/null
bash "$D/role.sh" a
phase recover
phase partition
docker pause "$P-cp" >/dev/null
sleep 19
test "$(docker ps --filter status=paused --filter "name=^/opw-$P-a[.]" --format '{{.ID}}' | wc -l | tr -d ' ')" = 1
docker unpause "$P-cp" >/dev/null
echo 'PASS heartbeat timeout pauses the test workload'
sleep 5
phase resume
echo 'PASS isolated cluster E2E'
