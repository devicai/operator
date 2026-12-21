#!/usr/bin/env bash
# Executed only by Packer on a new, empty Ubuntu builder.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
umask 022
cd /tmp/operator-image
[[ $EUID = 0 && $(dpkg --print-architecture) = amd64 ]]
# shellcheck source=/dev/null
. /etc/os-release
[[ $ID = ubuntu && $VERSION_ID = 24.04 ]]
for path in /etc/operator /var/lib/operator /var/lib/docker /var/lib/containerd /var/run/docker.sock; do
  [[ ! -e $path ]] || { echo "Expected a clean builder" >&2; exit 1; }
done

install -d -m 0700 /etc/operator /var/lib/operator
install -Dm755 operator-enroll /usr/local/sbin/operator-enroll
install -Dm644 operator-worker.service /etc/systemd/system/operator-worker.service
install -Dm644 10-application.conf /etc/systemd/system/sysbox-mgr.service.d/10-application.conf
python3 - <<'PY'
import json
from pathlib import Path
p = json.loads(Path("profile.json").read_text())
cfg = json.loads(Path("template.json").read_text())
cfg["cluster"]["host"] = p["host"]
Path("/etc/operator/template.json").write_text(json.dumps(cfg))
Path("/etc/operator/ca.pem").write_text(p["ca"].strip() + "\n")
PY
openssl x509 -in /etc/operator/ca.pem -noout -checkend 0
install -m 0644 /etc/operator/ca.pem /usr/local/share/ca-certificates/operator-controller.crt
update-ca-certificates

install -d -m 0755 /etc/apt/keyrings
curl -fsS --retry 3 https://download.docker.com/linux/ubuntu/gpg -o docker.asc
fingerprint=$(gpg --batch --with-colons --show-keys docker.asc | awk -F: '$1=="pub"{nextkey=1} $1=="fpr" && nextkey {print $10; nextkey=0}')
[[ $fingerprint = 9DC858229FC7DD38854AE2D88D81803C0EBFCD88 ]]
install -m 0644 docker.asc /etc/apt/keyrings/docker.asc
echo 'deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu noble stable' >/etc/apt/sources.list.d/docker.list
apt-get -o Acquire::Retries=3 update -qq
docker_version='5:27.5.1-1~ubuntu.24.04~noble'
apt-get -o DPkg::Lock::Timeout=900 install -qy --no-install-recommends --no-remove \
  docker-ce="$docker_version" docker-ce-cli="$docker_version" \
  containerd.io=1.7.29-1~ubuntu.24.04~noble rsync iptables jq lsb-release fuse3 libfuse2t64
systemctl enable --now docker

curl --proto '=https' --proto-redir '=https' -fsSL --retry 3 \
  https://github.com/nestybox/sysbox/releases/download/v0.7.2/sysbox-ce_0.7.2.linux_amd64.deb -o sysbox.deb
echo '50cde0e1124c2f028792ca66ab6b3949730ec38768dca1ef93d669802275ddd9  sysbox.deb' | sha256sum -c -
# Noble uses fuse3. Change only the dependency metadata and compare the payload.
dpkg-deb -R sysbox.deb package
sed -i '/^Depends:/ s/, fuse,/, fuse3,/' package/DEBIAN/control
grep -q '^Depends:.*, fuse3,' package/DEBIAN/control
dpkg-deb -Zgzip -z1 --build package guest.deb
dpkg-deb -x sysbox.deb original
dpkg-deb -x guest.deb rebuilt
diff -qr --no-dereference original rebuilt
# Cloud images may still be applying unattended updates after Docker is
# installed. Let apt wait for both dpkg locks. Never stop the updater.
# Noble's apt stages even a local archive through its acquisition code.
# --no-download skips that step and can leave dpkg with a relative filename.
apt-get -o DPkg::Lock::Timeout=900 install -qy --no-install-recommends --no-remove "$PWD/guest.deb"
dpkg -s sysbox-ce | grep -Fx 'Status: install ok installed'
[[ $(dpkg-query --show --showformat='${Version}' sysbox-ce) = "$(dpkg-deb --field guest.deb Version)" ]]
systemctl daemon-reload
systemctl restart docker
systemctl restart sysbox
systemctl disable operator-worker.service

worker=$(jq -er .worker profile.json)
node=$(jq -er .node profile.json)
if [[ $worker == sha256:* ]]; then
  printf '%s  operator.tar\n' "$(jq -er .archive_sha256 profile.json)" | sha256sum -c -
  docker load --input operator.tar
else
  docker pull --platform=linux/amd64 "$worker"
fi
[[ $(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$worker") = linux/amd64 ]]
docker pull --platform=linux/amd64 "$node"
docker tag "$node" node:24
[[ $(docker run --network=none --pull=never --rm --cap-drop=ALL --security-opt=no-new-privileges \
  --runtime=sysbox-runc --entrypoint=node "$node" --version) = v24.* ]]
printf 'OPERATOR_IMAGE=%s\n' "$worker" >/etc/operator/image.env
/usr/local/sbin/operator-enroll --check
OPERATOR_ALLOW_SYSFS_NAMES=$(jq -r .allow_sysfs_names profile.json) bash verify-sandbox "$node"

# Never seal a live identity, sandbox, derived image or Docker volume.
docker ps --all --quiet >containers
docker volume ls -q >volumes
[[ ! -s containers && ! -s volumes ]]
docker image inspect -f '{{.Id}}' "$node" "$worker" | sort -u >allowed
docker image ls --all --quiet --no-trunc | sort -u >actual
[[ $(wc -l <allowed) -eq 2 ]]
diff -q allowed actual
find /var/lib/operator -mindepth 1 -print -quit >data
[[ ! -s data ]]
find /etc/operator -mindepth 1 -maxdepth 1 -printf '%f\0' | LC_ALL=C sort -z >settings
printf '%s\0' ca.pem image.env template.json | cmp -s - settings
systemctl stop docker.socket docker.service containerd.service
rm -f /var/lib/docker/engine-id /etc/docker/key.json
apt-get clean
cloud-init clean --logs --machine-id --seed
rm -f /etc/ssh/ssh_host_* /root/.ssh/authorized_keys /home/ubuntu/.ssh/authorized_keys
cd /
rm -rf /tmp/operator-image
sync
