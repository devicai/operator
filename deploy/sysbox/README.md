# Verify the network devices exposed by Sysbox

[Sysbox issue 1041](https://github.com/nestybox/sysbox/issues/1041) describes a mismatch between the network namespace of a container and the devices listed in sysfs. This can reveal interface metadata even on a container with Docker networking disabled. Check both device lists and effective connectivity separately.

## Check a candidate host

Use a disposable Linux host with Sysbox, AppArmor, Docker and a trusted, locally cached Debian-based Node.js image. The test starts two short-lived containers without extra privileges, one with networking disabled and one on the Docker bridge. It compares the namespace device list from procfs with both sysfs views and checks the matching hardware addresses. It reads no remote services. The test expects the normal Docker loopback and veth topology.

```sh
# Standalone or worker with runtime.docker.hardening.sysboxApplicationMode enabled
deploy/sysbox/verify-network node:24 sysbox-runc application

# Worker with the system-wide application profile already installed
deploy/sysbox/verify-network node:24 sysbox-runc global
```

Use the command matching your profile. Verify the Docker context before running it. The second argument is the Docker runtime name. On a new worker image, also run the [application profile checks](../../docs/openstack.md#required-host-profile). Reject an image if a check fails. Exercise the same checks after an upgrade.

## Build the optional backport

The build targets Sysbox CE 0.7.2 and produces two executables for the same host. Leave the 0.7.2 manager in place.

* `sysbox-runc` follows the approach discussed in [sysbox-runc PR 129](https://github.com/nestybox/sysbox-runc/pull/129). The mount helper joins the destination network namespace specifically for sysfs. It retains the existing mount and PID namespace handling.
* `sysbox-fs` respects a read-only `/sys` when mounting its own temporary sysfs view inside the sandbox namespaces. On a Linux 6.8 test host the kernel rejected a writable mount with `EPERM` after the runtime change. The interface names were correct, but reading the links under `/sys/class/net` failed. Checking only the names would miss this failure.

The changes preserve the container capabilities, user namespace, network policy and Sysbox virtual filesystem filters. The filesystem daemon returns an error if it cannot determine the mount flags. It retains the upstream behavior for a writable sysfs.

This is a downstream build. The build pins the Go image, verifies source archives for the [Sysbox v0.7.2](https://github.com/nestybox/sysbox/tree/v0.7.2) submodules including FUSE, generates IPC messages and compiles with the upstream runtime features including seccomp, AppArmor and ID-mapped mounts. Build dependencies come from distribution repositories. Record the SHA-256 of both outputs per platform and review dependency updates.

```sh
out=$(mktemp -d)
docker build --platform linux/amd64 --output "type=local,dest=$out" deploy/sysbox
sha256sum "$out/sysbox-runc" "$out/sysbox-fs"
"$out/sysbox-runc" --version
"$out/sysbox-fs" --version
```

Both version strings include `+operator.netns.1`. The build exports files only. It leaves the host runtime untouched. The Operator API and worker images do not install the binaries. Prefer an official release once it passes these checks.

## Test and roll out separately

1. Preserve both installed executables, checksums, service units and Docker configuration. Start with a baseline on a disposable builder. Record the kernel, Sysbox profile and test image. Use identical inputs for the candidate.
2. With no Sysbox containers running, stop the test services, stage the reviewed pair as root-owned executable files, then start the services. Check the manager and filesystem daemon. Verify the running service uses the candidate path. A second Docker runtime name separates the runtimes but still shares the filesystem daemon.
3. Run both the network verification and the snapshot checks before admitting traffic. The Operator live test with `OPERATOR_QA_SYSBOX_APPLICATION=1` uses the Docker runtime named `sysbox-runc` on a dedicated test daemon. It exercises creation, linked restores, writeback, recovery and offline restores. The verification commands are manual checks for a builder or maintenance window. Enrollment alone does not run the container probes.
4. Before upgrading a host, drain admissions and reservations and complete outstanding saves. Verify snapshot versions and keep recoverable disks. Recreate prewarmed containers to get new mounts. Verify checksums and repeat the probes with the intended service configuration before returning the host to rotation.
5. On failure, isolate the host, stop the drained services and restore both executables and the saved configuration together. Existing containers retain their original mounts until recreated. A rollback to a version with inconsistent sysfs reintroduces interface visibility. Keep affected hosts out of rotation until verification passes.
