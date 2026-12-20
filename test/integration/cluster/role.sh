#!/usr/bin/env bash
set -euo pipefail
cd "$QA_DIR"
role=$1
case "$role" in
 cp) set -- --env-file cp.env --env-file s3.env;;
 a|b|outsider) set -- -v /var/run/docker.sock:/var/run/docker.sock -v "$P-$role${REPLACEMENT:+-replacement}-data:/data";;
 *) exit 2;;
esac
docker run -d --name "$P-$role" --network "$P" --label "operator.test=$P" --memory=700m --cpus=1 "$@" \
  -v "$PWD/ca.pem:/app/ca.pem:ro" -v "$PWD/$role.pem:/app/cert.pem:ro" -v "$PWD/$role.key:/app/tls.key:ro" \
  -v "$PWD/$role.yml:/app/config.yml:ro" "$APP_IMAGE" >/dev/null
