#!/usr/bin/env bash
# One-shot rehearsal only. Never infer ownership from a name alone.
set -euo pipefail
[[ ${P:-} =~ ^opqa-[a-z0-9]+$ ]]
dir=$(cd "$(dirname "$0")" && pwd)
[[ $(docker network inspect -f '{{.Internal}} {{index .Labels "operator.test"}}' "$P") == "true $P" ]]
for role in cp a old gate s3 mongo redis; do
  expected=running
  if [[ $role == old ]]; then expected=created; fi
  [[ $(docker inspect -f '{{index .Config.Labels "operator.test"}} {{.HostConfig.NetworkMode}} {{.State.Status}} {{.HostConfig.RestartPolicy.Name}}' "$P-$role") == "$P $P $expected no" ]]
done
function check { docker exec -e FAIL_VERIFY "$P-gate" node /fixture/check.cjs "$1"; }
function catalog {
  docker exec "$P-mongo" mongosh --quiet --norc cluster --eval '
    const rows=db.snapshots.find().toArray(), s=rows[0];
    if(rows.length!==1 || s.status!=="ready" || !s.remoteArtifact?.sha256 ||
      s.persistVersion!==2 || s.tarballVersion!==2 || s.saveState!=="idle" ||
      s.archiveAttempt || s.pendingSave || s.saveStage || s.saveId || s.savingSandboxId ||
      s.metadata?.lastSaveError || db.sandboxes.countDocuments({status:{$nin:["stopped","expired","failed"]}})) quit(1);
    print(JSON.stringify([s.snapshotId,s.persistVersion,s.remoteArtifact]))'
}
function stopped {
  [[ $(docker inspect -f '{{.State.Status}} {{.State.ExitCode}}' "$P-$1") == "exited $2" ]]
}
check freeze
echo 'Traffic blocked'
check save
before=$(catalog)
echo 'Save confirmed'
docker stop -t 60 "$P-cp" >/dev/null
stopped cp 0
docker stop -t 60 "$P-a" >/dev/null
stopped a 143
[[ $(catalog) == "$before" ]]
[[ $(docker exec "$P-mongo" mongosh --quiet --norc cluster --eval 'print(db.operator_controller.countDocuments({}))') == 0 ]]
echo 'Controller and worker stopped'
docker start "$P-old" >/dev/null
docker exec -d "$P-old" node -e "$(cat "$dir/bridge.cjs")" unused "$P-s3"
check verify
stopped cp 0
stopped a 143
[[ $(catalog) == "$before" ]]
check commit
