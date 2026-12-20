#!/usr/bin/env bash
# Disposable, private Docker network. Only worker containers get the host socket.
set -euo pipefail
umask 077
: "${P:?set a unique, lowercase QA prefix}" "${QA_DIR:?use a private temporary directory}" "${APP_IMAGE:?build Operator first}"
cd "$QA_DIR"
test ! -e ca.key
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=qa-operator -keyout ca.key -out ca.pem 2>/dev/null
for role in cp a b outsider; do
  n="$P-$role"
  openssl req -new -newkey rsa:2048 -nodes -subj "/CN=$n" -keyout "$role.key" -out "$role.csr" 2>/dev/null
  echo "subjectAltName=DNS:$n" >"$role.ext"
  openssl x509 -req -in "$role.csr" -CA ca.pem -CAkey ca.key -CAcreateserial -days 1 -extfile "$role.ext" -out "$role.pem" 2>/dev/null
done
printf 'SANDBOX_API_KEY=%s\nINGRESS_SECRET=%s\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" >cp.env
printf 'MINIO_ROOT_USER=%s\nMINIO_ROOT_PASSWORD=%s\n' "$(openssl rand -hex 12)" "$(openssl rand -hex 32)" >s3.env
case "$(docker info --format '{{.Architecture}}')" in
  x86_64) arch=x64;;
  aarch64|arm64) arch=arm64;;
  *) exit 2;;
esac
docker network create --internal --label "operator.test=$P" "$P" >/dev/null
docker run -d --name "$P-mongo" --network "$P" --label "operator.test=$P" --memory=512m --cpus=1 mongo:7 >/dev/null
docker run -d --name "$P-redis" --network "$P" --label "operator.test=$P" --memory=128m --cpus=1 redis:7-alpine >/dev/null
for role in cp a b outsider;do
cat >"$role.yml" <<YAML
server:
  port: 3200
runtime:
  type: docker
  docker:
    runtime: runc
    images:
      allowlist: [node]
mcp:
  enabled: false
cluster:
  ca: /app/ca.pem
  cert: /app/cert.pem
  key: /app/tls.key
  port: 9443
YAML
if [[ "$role" == cp ]];then
cat >>cp.yml <<YAML
  role: control-plane
  restorePolicy: ${QA_RESTORE_POLICY:-always}
  listen: 0.0.0.0
  platform: linux/$arch
  workers: [$P-a, $P-b]
database:
  provider: mongodb
  uri: mongodb://$P-mongo:27017/cluster
redis:
  url: redis://$P-redis:6379
auth:
  enabled: true
  strategy: api-key
  apiKeys:
    - name: backend
      key: \${SANDBOX_API_KEY}
ingress:
  enabled: true
  access: signed
  wildcardDomain: qa.invalid
  signingSecret: \${INGRESS_SECRET}
  autoRestart: true
snapshots:
  prewarm: true
  minReplicas: 0
  placement: balanced
  compression: gzip
  s3:
    enabled: true
    bucket: operator-qa
    endpoint: http://127.0.0.1:9000
    forcePathStyle: true
    accessKeyId: \${MINIO_ROOT_USER}
    secretAccessKey: \${MINIO_ROOT_PASSWORD}
YAML
else
cat >>"$role.yml" <<YAML
  role: worker
  host: $P-cp
  volume: /data
  id: $P-$role
  capacity: {cpus: 2, memoryMib: 768, diskMib: 2048, slots: 2}
YAML
# Mixed fleet: B still uses the original archive-only path.
if [[ "$role" == a ]]; then
 echo '  restoreCache: {maxMib: 2048, maxEntries: 4}' >> "$role.yml"
fi
fi
done
