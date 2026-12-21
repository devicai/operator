"""Validate the real Packer plugins without a cloud account or an image build."""
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import threading
import unittest
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[3]


class Keystone(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        if self.path != "/v3/auth/tokens":
            self.send_error(404)
            return
        self.server.calls += 1
        self.send_response(201)
        self.send_header("Content-Type", "application/json")
        self.send_header("X-Subject-Token", uuid4().hex)
        self.end_headers()
        self.wfile.write(json.dumps({"token": {
            "catalog": [], "expires_at": "2099-01-01T00:00:00Z",
            "project": {"id": uuid4().hex},
        }}).encode())


class PackerConfig(unittest.TestCase):
    def setUp(self):
        home = TemporaryDirectory()
        self.addCleanup(home.cleanup)
        server = HTTPServer(("127.0.0.1", 0), Keystone)
        server.calls = 0
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.server = server
        # Do not let plugin validation read real credentials or cloud profiles.
        self.env = {
            "PATH": os.environ["PATH"], "HOME": home.name, "CHECKPOINT_DISABLE": "1",
            "PACKER_PLUGIN_PATH": os.environ.get("PACKER_PLUGIN_PATH", str(
                Path.home() / ".config/packer/plugins")),
            "OS_USERNAME": "test", "OS_PASSWORD": uuid4().hex,
            "OS_DOMAIN_NAME": "Default", "OS_PROJECT_ID": uuid4().hex,
            "OS_AUTH_URL": f"http://127.0.0.1:{server.server_port}/v3",
            "HCLOUD_TOKEN": uuid4().hex * 2,
        }

    def validate(self, provider, ok=True, **changes):
        settings = dict(
            provider=provider, cloud="trial", region="GRA11", machine="c3-4", release="test",
            source_image=str(uuid4()), network=str(uuid4()), firewall="test",
            controller_host="controller.example.invalid",
            controller_ca_pem="-----BEGIN CERTIFICATE-----\nYQ==\n-----END CERTIFICATE-----",
            operator_image="registry.invalid/operator@sha256:" + "a" * 64,
            node_image="node@sha256:" + "b" * 64,
        )
        settings.update(changes)
        result = subprocess.run(
            ["packer", "validate", "deploy/packer"], cwd=ROOT, timeout=25,
            env={**self.env, **{"PKR_VAR_" + k: v for k, v in settings.items()}},
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        self.assertEqual(ok, result.returncode == 0, result.stdout)

    def test_selects_exactly_one_target(self):
        self.validate("hcloud", region="fsn1", machine="cx33", network="none", source_image="ubuntu-24.04")
        self.assertEqual(0, self.server.calls)
        self.validate("openstack")
        self.assertEqual(1, self.server.calls)

    def test_local_export(self):
        image = "sha256:" + "d" * 64
        archive = Path(self.env["HOME"]) / "operator.tar"
        self.validate("hcloud", False, operator_image=image)
        self.validate("hcloud", False, operator_image=image, operator_archive=str(archive))
        archive.write_bytes(b"fixture")
        self.validate("hcloud", False, operator_image=image, operator_archive=str(archive))
        self.validate("hcloud", operator_image=image, operator_archive=str(archive),
                      operator_archive_sha256="b" * 64)
        self.validate("hcloud", False, operator_image=image, operator_archive=str(archive.parent))

    def test_invalid_inputs(self):
        self.validate("unsupported", False)
        self.validate("hcloud", False, controller_ca_pem="-----BEGIN PRIVATE KEY-----")
        self.validate("hcloud", False, operator_image="operator:latest")
        self.validate("hcloud", False, node_image="tenant-cache@sha256:" + "b" * 64)
        self.validate("hcloud", False, firewall="")
        self.validate("openstack", False, network="none")
        self.assertEqual(0, self.server.calls)


class NetworkProbe(unittest.TestCase):
    def test_namespace_rules(self):
        # Exercise the actual in-sandbox shell fragment on synthetic proc/sys files.
        probe = (ROOT / "deploy/openstack/verify-sandbox").read_text()
        checks = probe.split("<<'CHECKS'\n", 1)[1].split("\nCHECKS", 1)[0]
        network = checks[checks.index('test "$(awk'):checks.index("grep -Eq '^CapEff")]
        network = network.replace("/proc/net/", "./proc/").replace("/sys/class/net", "./net")

        with TemporaryDirectory() as tmp:
            d = Path(tmp)
            (d / "proc").mkdir()
            (d / "net/lo").mkdir(parents=True)
            (d / "proc/dev").write_text("interface\nstats\n lo: 0\n")
            (d / "proc/route").write_text("header\n")

            def passes(opt_in=False):
                return subprocess.run(
                    ["sh", "-ec", network], cwd=d, stderr=subprocess.PIPE,
                    env={"PATH": os.environ["PATH"],
                         "OPERATOR_ALLOW_SYSFS_NAMES": str(opt_in).lower()},
                ).returncode == 0

            self.assertTrue(passes())
            (d / "net/other").mkdir()
            self.assertFalse(passes())
            self.assertTrue(passes(True))
            (d / "proc/route").write_text("header\nother\n")
            self.assertFalse(passes(True))
            (d / "proc/route").write_text("header\n")
            (d / "proc/dev").write_text("interface\nstats\n lo: 0\n other: 0\n")
            self.assertFalse(passes(True))


class SysboxInstaller(unittest.TestCase):
    def test_local_package_staging_and_version_check(self):
        source = (ROOT / "deploy/packer/install.sh").read_text()
        start = source.index("apt-get ", source.index("diff -qr --no-dereference original rebuilt"))
        fragment = source[start:source.index("systemctl daemon-reload", start)]
        # Exercise only the local installation phase. Never invoke the host package manager.
        commands = r"""
set -euo pipefail
apt-get() {
    [[ " $* " == *" DPkg::Lock::Timeout=900 "* ]]
    [[ " $* " == *" --no-remove "* ]]
    [[ " $* " != *" --no-download "* ]]
    [[ "${!#}" == "$PWD/guest.deb" ]]
    touch staged
}
dpkg() { test -f staged && echo "Status: install ok installed"; }
dpkg-query() { echo "$INSTALLED"; }
dpkg-deb() { echo "0.7.2.linux"; }
"""
        for version, expected in [("0.7.2.linux", True), ("0.7.1.linux", False)]:
            with self.subTest(version=version), TemporaryDirectory(prefix="image build ") as tmp:
                result = subprocess.run(
                    ["bash", "-c", commands + fragment], cwd=tmp,
                    env={"PATH": os.environ["PATH"], "INSTALLED": version},
                    capture_output=True, timeout=5,
                )
                self.assertEqual(result.returncode == 0, expected, result.stderr)


if __name__ == "__main__":
    unittest.main()
