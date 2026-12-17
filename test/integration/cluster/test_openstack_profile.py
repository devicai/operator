"""Host admission checks with recorded-style host data. No root or VM required."""
import json
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch


DEPLOY = Path(__file__).resolve().parents[3] / "deploy/openstack"
bootstrap = runpy.run_path(str(DEPLOY / "operator-enroll"))
check = bootstrap["check"]
probe = bootstrap["profile"]
Incompatible = bootstrap["Incompatible"]


class HostProfile(unittest.TestCase):
    def setUp(self):
        self.config = json.loads((DEPLOY / "template.json").read_text())
        self.docker = {"KernelVersion": "6.8.0-147-generic", "OSType": "linux",
                       "SecurityOptions": ["name=seccomp,profile=builtin", "name=apparmor"],
                       "Driver": "overlay2",
                       "Runtimes": {"sysbox-runc": {"path": "/usr/bin/sysbox-runc"}}}
        self.invocation = "a" * 32
        self.manager = "ActiveState=active\nMainPID=123\nInvocationID=" + self.invocation
        self.journal = 'level=info msg="Overlayfs on ID-mapped mounts supported by kernel: yes"'
        self.argv = b"/usr/bin/sysbox-mgr\0--syscont-mode=false\0--honor-caps\0"

    def command(self, *args):
        if args[0] == "docker":
            self.assertIn("--host=unix:///var/run/docker.sock", args)
            return json.dumps(self.docker)
        if args[:2] == ("systemctl", "show"):
            return self.manager
        if args[:2] == ("systemctl", "is-active"):
            return ""
        if args[0] == "journalctl":
            self.assertIn("--boot=0", args)
            self.assertIn("_SYSTEMD_INVOCATION_ID=" + self.invocation, args)
            return self.journal
        self.fail(args)

    def verify(self):
        with patch.dict(probe.__globals__, output=self.command), \
                patch.object(Path, "read_bytes", return_value=self.argv):
            return probe(self.config)

    def test_application_mode_and_newer_kernels(self):
        self.assertEqual(self.verify(), dict(kernel="6.8.0", runtime="sysbox-runc",
                                             driver="overlay2", idmappedOverlay=True))
        self.docker["KernelVersion"] = "6.14.2-cloud"
        self.assertEqual(self.verify()["kernel"], "6.14.2")

    def test_old_kernel_even_if_manager_claims_support(self):
        for kernel in ("5.15.0-174-generic", "6.7.12", "invalid"):
            self.docker["KernelVersion"] = kernel
            with self.assertRaisesRegex(Incompatible, "kernel"):
                self.verify()

    def test_docker_must_register_sysbox_and_use_overlay2(self):
        for field, value in (("Runtimes", {"runc": {}}),
                             ("Runtimes", {"sysbox-runc": {"path": "/usr/bin/runc"}}),
                             ("Driver", "vfs")):
            with patch.dict(self.docker, {field: value}), self.assertRaisesRegex(Incompatible, "docker"):
                self.verify()

    def test_missing_or_negative_overlay_evidence(self):
        for log in ("", "ID-mapped mounts supported by kernel: yes",
                    "Overlayfs on ID-mapped mounts supported by kernel: no"):
            self.journal = log
            with self.assertRaisesRegex(Incompatible, "idmapped-overlay"):
                self.verify()

    def test_disabled_manager_features_and_stale_service(self):
        baseline = self.argv
        for arg in (b"--disable-ovfs-on-idmapped-mount", b"--disable-idmapped-mount=true",
                    b"--disable-rootfs-cloning"):
            self.argv = baseline + arg + b"\0"
            with self.assertRaisesRegex(Incompatible, "sysbox"):
                self.verify()
        self.argv = baseline
        self.manager = self.manager.replace("=active", "=inactive")
        with self.assertRaisesRegex(Incompatible, "sysbox"):
            self.verify()

    def test_system_containers_and_overrides_are_rejected(self):
        for args in (b"", b"--honor-caps", b"--syscont-mode=false",
                     b"--syscont-mode=true\0--honor-caps",
                     b"--syscont-mode=false\0--honor-caps\0--honor-caps=false"):
            self.argv = b"sysbox-mgr\0" + args + b"\0"
            with self.assertRaisesRegex(Incompatible, "sysbox"):
                self.verify()

    def test_required_docker_security_options(self):
        for only in ("name=seccomp,profile=builtin", "name=apparmor"):
            self.docker["SecurityOptions"] = [only]
            with self.assertRaisesRegex(Incompatible, "docker"):
                self.verify()

    def test_wrong_template_or_alternate_socket(self):
        docker = self.config["runtime"]["docker"]
        for field, value in (("runtime", "runc"), ("socketPath", "/other.sock")):
            with patch.dict(docker, {field: value}), self.assertRaisesRegex(Incompatible, "worker-config"):
                self.verify()
        cache = self.config["cluster"]["restoreCache"]
        for field, value in (("maxEntries", False), ("maxEntries", 257), ("maxMib", 0)):
            with patch.dict(cache, {field: value}), self.assertRaisesRegex(Incompatible, "worker-config"):
                self.verify()
        del self.config["cluster"]["restoreCache"]
        with self.assertRaisesRegex(Incompatible, "worker-config"):
            self.verify()

    def test_failed_probe_is_redacted_and_fails_closed(self):
        with patch.dict(check.__globals__, output=lambda *a: subprocess.check_output(
                ["false"], stderr=subprocess.DEVNULL)):
            with self.assertRaisesRegex(Incompatible, "^probe$"):
                check(DEPLOY / "template.json")

    def test_bad_host_reports_failure_before_key_generation(self):
        main = bootstrap["main"]
        job = dict(url="https://controller.invalid/enroll", worker="qa")
        enroll = Mock()
        with patch.object(sys, "argv", ["operator-enroll", "/run/qa.json"]), \
                patch("os.umask"), patch.object(Path, "unlink") as unlink, \
                patch.object(Path, "exists", return_value=False), \
                patch.object(Path, "read_text", side_effect=[json.dumps(job), "server"]), \
                patch.dict(main.__globals__, check=Mock(side_effect=Incompatible("kernel")),
                           enroll=enroll), patch.object(subprocess, "run") as run:
            with self.assertRaisesRegex(Incompatible, "kernel"):
                main()
            unlink.assert_called_once()
            enroll.assert_called_once_with(job, "server", {"error": "kernel"})
            run.assert_not_called()

    def test_enrollment_preserves_profile_on_restart(self):
        main = bootstrap["main"]
        report = self.verify()
        job = dict(url="https://controller.invalid/enroll", worker="qa")
        enroll = Mock(return_value=dict(certificate="test-certificate", port=9443,
                                        pool="qa", capacity={"slots": 2}))
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            ticket = directory / "ticket"
            ticket.write_text(json.dumps(job))
            (directory / "template.json").write_text(json.dumps(self.config))
            (directory / "instance-id").write_text("server\n")

            def local_path(*parts):
                path = Path(*parts)
                if path == Path("/etc/operator"):
                    return directory
                if path == Path("/var/lib/cloud/data/instance-id"):
                    return directory / "instance-id"
                if path == Path("/proc/123/cmdline"):
                    return Mock(read_bytes=Mock(return_value=self.argv))
                self.assertFalse(path.is_absolute() and path != ticket and path.name != "sysbox-runc")
                return path

            with patch.object(sys, "argv", ["operator-enroll", str(ticket)]), \
                    patch("os.umask"), patch.object(subprocess, "run") as run, \
                    patch.object(subprocess, "check_output", return_value=b"public"), \
                    patch.dict(main.__globals__, Path=local_path, output=self.command, enroll=enroll):
                main()
                enroll.assert_called_once_with(job, "server", report, "public")
                self.assertFalse(ticket.exists())
                run.assert_called_with(["systemctl", "enable", "--now", "operator-worker.service"],
                                       check=True)
                config, checked = check(directory / "config.yml")
                self.assertEqual(config["cluster"]["id"], "qa")
                self.assertEqual(checked, report)

    def test_preflight_modes_do_not_enroll(self):
        main = bootstrap["main"]
        for option, name in (("--check", "template.json"), ("--check-config", "config.yml")):
            check_config = Mock(return_value=(self.config, self.verify()))
            enroll = Mock()
            with patch.object(sys, "argv", ["operator-enroll", option]), \
                    patch("os.umask"), patch("builtins.print"), \
                    patch.dict(main.__globals__, check=check_config, enroll=enroll):
                main()
                check_config.assert_called_once_with(Path("/etc/operator", name))
                enroll.assert_not_called()


if __name__ == "__main__":
    unittest.main()
