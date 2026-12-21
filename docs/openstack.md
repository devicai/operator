# OpenStack workers for Operator

This experimental pool belongs to the existing [single control plane](control-plane.md). Static workers keep their identities and local snapshots. OpenStack hosts run the same Docker worker and accept portable S3 restores and new sandboxes. Omitting `cluster.openstack` leaves all provisioning routes and policies disabled.

For a native Hetzner account or a mixed pool, see [Hetzner Cloud workers](hetzner.md). The optional helper runs on the controller. Existing OpenStack installations retain their configuration.

## Scope of a pool

A pool has one default account and can use additional named accounts. Each OpenStack project has its own Keystone credentials, token cache and compute catalog. The controller shares worker, start and hourly limits across all targets, including optional Hetzner accounts. Workers enrolled with explicit certificates remain independent of cloud provisioning.

## Prepare a worker image

Create a private Linux image for the selected region and platform. Use a disposable builder with cloud-init configured for the OpenStack datasource. The image must already contain Docker, Sysbox, Python 3, OpenSSL, systemd with journald, the matching Operator image and the permitted sandbox images. Preloading these avoids registry pulls during a burst.

1. Copy [operator-enroll](../deploy/openstack/operator-enroll) to `/usr/local/sbin/operator-enroll` with mode 0755 and [operator-worker.service](../deploy/openstack/operator-worker.service) to `/etc/systemd/system/`. Keep the service disabled until enrollment.
2. Install [template.json](../deploy/openstack/template.json) as `/etc/operator/template.json`. Set the private controller DNS name covered by its server certificate. Keep `sysbox-runc` and configure the local restore cache to fit the machine. Apply the required hardening, image allowlist, optional browser image and traffic rules. Install the CA for the **controller server** at `/etc/operator/ca.pem`. Trust the private enrollment endpoint's HTTPS certificate in the OS trust store.
3. Set `OPERATOR_IMAGE` in `/etc/operator/image.env` to the preloaded Operator image pinned by digest. Create `/var/lib/operator` on the Docker data filesystem. Keep both directories root-owned and private. Leave worker keys, issued certificates, generated config, .operator-volume markers and cloud credentials out of the image. Clean cloud-init state before capturing the image. Verify new instances receive their own UUID in `/var/lib/cloud/data/instance-id`.
4. Configure a private network and a security group. Allow the worker to reach the enrollment HTTPS endpoint and the controller RPC port. A worker needs no inbound listener. Block access from sandbox networks to instance metadata, host management and the controller network. Validate those rules on the prepared image. Never expose the Docker socket to a sandbox.
5. Give the controller OpenSSL 3 or later and an isolated client certificate issuer. Mount its certificate and signing key read-only and add the issuer certificate to `cluster.ca` alongside any static worker trust roots. The issuer signs only EC P-256 worker public keys. Only the controller needs signing permission. Restrict HTTPS access to the enrollment path to the worker network and redact bootstrap and admin headers in proxy logs.

### Required host profile

The same checks apply to manual and automatic OpenStack workers. Operator requires a Linux kernel of at least 6.8, the local Docker socket at `/var/run/docker.sock`, the `overlay2` storage driver and the registered `sysbox-runc` executable. The kernel floor is an Operator policy. Pin tested package versions in your private image. The checks allow newer patch releases.

Enable Docker, `sysbox-mgr.service` and `sysbox-fs.service` at boot. Keep ID-mapped mounts, OverlayFS on those mounts and rootfs cloning enabled. The bootstrap checks the manager arguments for [`--disable-idmapped-mount`](https://github.com/nestybox/sysbox/blob/master/docs/user-guide/configuration.md#disabling-id-mapped-mounts-on-sysbox), `--disable-ovfs-on-idmapped-mount` and `--disable-rootfs-cloning`. The current manager invocation must log `Overlayfs on ID-mapped mounts supported by kernel: yes`. A missing or rotated journal entry fails the check. Preserve that entry for the lifetime of the service.

Use application-container mode. In a Sysbox 0.7.0 test the default system container retained capabilities in its own user namespace and reported `unconfined` even with Docker's `--cap-drop ALL` and `--security-opt apparmor=docker-default`. The bootstrap requires explicit `--syscont-mode=false` and `--honor-caps`, plus Docker support for AppArmor and seccomp. This profile targets applications that do not need nested Docker or systemd.

On a **disposable, empty Ubuntu builder** with the packaged Sysbox service, review the [tested unit override](../deploy/openstack/10-application.conf). It replaces the manager command. Preserve any other required site-specific options. Never restart Sysbox on a shared daemon with active workloads. From the repository root, install the override and probe the host before capturing its image.

```sh
sudo install -D -m 0644 deploy/openstack/10-application.conf /etc/systemd/system/sysbox-mgr.service.d/10-application.conf
sudo systemctl daemon-reload
sudo systemctl restart sysbox
sudo /usr/local/sbin/operator-enroll --check
# Exercise a trusted, preloaded Debian-based Node.js image on this builder.
sudo deploy/openstack/verify-sandbox node:24
```

The second command uses the local Docker socket and does not pull an image. It runs the base image, checks the sandbox controls, writes a marker, commits the container and checks two independent launches of the derived image. It removes its temporary container and derived image on exit. Use a disposable builder with no tenants and inspect the exit status before sealing the image.

The probe reads the template and the running host without contacting the controller or creating a key. Verify the effective controls in a disposable sandbox before importing any application data. Require a remapped root UID, zero effective capabilities, `NoNewPrivs: 1`, `Seccomp: 2` and `docker-default (enforce)` in `/proc/self/attr/current`. Test with the target workload and base image. Check that the selected Glance image's minimum disk size fits each intended flavor. A compressed image made on a large builder can still require the builder's full disk capacity.

Run the [commit and restore checks](control-plane.md#validate-the-sysbox-worker-image) on a disposable copy. Measure the first S3 restore and a second independent restore of the same generation. Check `metadata.restoreTiming` for a cache hit on the second run. Host compatibility alone cannot predict startup latency.

The controller verifies the active Nova server, ownership metadata, one-time ticket and `server.image.id` against the configured Glance UUID before signing a worker certificate. Booting from a volume without a Glance image ID is unsupported. The host report comes from the trusted bootstrap program. Restrict who can publish images, change the boot configuration and access instance metadata. This check provides no independent hardware attestation.

An authenticated failure, a missing profile or an unexpected image returns HTTP 422 and schedules verified removal before placement. A VM unable to report follows the boot timeout. Restarting the worker service runs `operator-enroll --check-config` on its generated configuration. The controller checks the runtime and restore cache on every mTLS heartbeat. Inspect `profile`, `reason`, `blocked` and `heartbeat.draining` via `GET /cluster/openstack`.

**Upgrading an existing pool.** Prepare the new image and drain the old workers before changing the controller and image UUID. An already admitted worker with a missing profile or an incompatible heartbeat stops receiving new placements. Existing sessions can finish while it stays connected. It continues to count against the budget until explicitly drained and removed. Static workers and standalone deployments are unaffected.

## Enable manual provisioning

Start with the [control plane example](control-plane.md#configuration) and configured S3 storage. Add the block below inside `cluster` alongside `workers`. The prices and capacity are illustrative. Set actual project, region, flavor ID, image UUID, subnet network UUID, security group, DNS and costs before launch. The capacity must leave headroom for the OS, caches and Docker. Five slots permit five simultaneous requests only if their CPU, memory and disk reservations also fit.

```yaml
openstack:
  deployment: operator-lab
  authUrl: https://auth.cloud.ovh.net/v3
  projectId: "${OS_PROJECT_ID}"
  region: "${OS_REGION_NAME}"
  flavorId: "${OPERATOR_FLAVOR_ID}"
  imageId: "${OPERATOR_IMAGE_ID}"
  networkId: "${OPERATOR_NETWORK_ID}"
  securityGroup: operator-workers
  enrollmentUrl: https://controller.internal.example/api/v1/cluster/openstack/enroll
  issuerCert: /run/operator/worker-issuer.pem
  issuerKey: /run/operator/worker-issuer.key
  capacity: { cpus: 5, memoryMib: 6144, diskMib: 16384, slots: 5 }
  hourlyEur: 0.10
  maxHourlyEur: 0.20
  maxWorkers: 2
  maxStartsPerHour: 3
  bootSeconds: 600
  auto: false
  minWorkers: 0
  minimumLifetimeSeconds: 900
  cooldownSeconds: 300
```

Supply `OPERATOR_OPENSTACK_ADMIN_KEY` as an independent, random secret of at least 32 characters. For Keystone v3 use `OS_APPLICATION_CREDENTIAL_ID` and `OS_APPLICATION_CREDENTIAL_SECRET` where supported. The password flow accepts `OS_USERNAME`, `OS_PASSWORD` and `OS_USER_DOMAIN_NAME` (default `Default`) with the configured project ID. Give the identity permission to list, inspect, create and delete the pool's servers in an isolated project. Operator uses the public compute endpoint for the exact region and checks the token's project. Keep the project quota as an independent spending control.

With `auto: false` only an explicit administrative request creates a machine. Each creation can incur charges. Use the existing API key and a second header named `X-Operator-Admin` over HTTPS. The following paths use the default `/api/v1` prefix.

| Request | Behaviour |
| --- | --- |
| `GET /cluster/openstack` | Current machines, last 20 terminal operations, heartbeat, reasons for holds, limits and estimated costs |
| `POST /cluster/openstack/workers` | One manual machine. Send a unique `Idempotency-Key` of 12–128 letters, digits, underscores or hyphens. Reuse it for retries. Poll the returned worker ID until ready. |
| `POST /cluster/openstack/workers/{id}/drain` | Stop assigning a ready worker. Keep existing sessions until they finish. Poll through deletion to `removed`. |
| `POST /cluster/openstack/enroll` | Internal bootstrap only. A single-use credential replaces API authentication for this endpoint. |

Manual machines remain until drained. An HTTP 202 response acknowledges the operation. Inspect its state, including `rejected` for a definitive provider rejection. A lost Nova response leaves a `requested` record, counted against limits. Reconciliation looks for a unique server with the recorded name, deployment, worker and random nonce. A permanently ambiguous operation requires checking the project and the durable record with the controller fenced. Never retry under a new ID while the first outcome is unknown.

## Order regions and machine types

Copy [control-plane.example.yml](../deploy/openstack/control-plane.example.yml) to the controller's `config.yml` or copy its `cluster.openstack` block into an existing controller configuration. Set the environment variables for the project, credentials, networks, images, API, database, Redis, S3 and private endpoints. Keep `auto: false` for manual provisioning. Set `auto: true` to allow billable demand-driven launches.

By default the first eligible entry in `cluster.openstack.priorities` wins. Moving an entry changes the order for new launches after a controller restart. Enable `rankByCost` to sort eligible machines by their projected bill. The example tries D2-8 in GRA11, SBG5 and RBX-A, then C3-4 and C3-8 in GRA11. Remove any region without a prepared image, connectivity or permission to process the workload. Check regional availability and rates before use.

- Use 1–100 distinct combinations of `cloud`, `region` and `flavorId`. Each OpenStack entry includes its own image UUID, network UUID, security group, usable capacity and hourly rate. The [Hetzner configuration](hetzner.md#configuration) uses native decimal IDs. The optional `flavorName` is a display label. Nova receives `flavorId`. Check the image's minimum disk requirement against each flavor.
- The previous single-machine YAML still works. Use either the flat machine fields or the list. Drain active workers created by a pre-priorities controller before switching to a list. They lack a stored machine profile. New records keep their chosen region, image, capacity and rate even across configuration changes. A changed list stops pending retries of the previous policy.
- Existing sessions, static pins and ready workers retain normal placement precedence. For a new VM, Operator skips options that cannot fit the demand or remaining budget, or whose region has no public compute endpoint in the authenticated catalog. Skips consume no starts. The controller reserves budget for the remaining minimum at the cheapest configured rate.
- Each provider create attempt counts toward the deployment's rolling `maxStartsPerHour`, including rejected and failed builds. Leave enough starts to reach the last choice. `maxWorkers` and `maxHourlyEur` apply across all regions. Time spent booting and waiting for removal counts in the estimate.

### Use a second OpenStack project

Keep the root `authUrl`, `projectId` and `OS_*` environment variables for the default account. Merge the following fields into `cluster.openstack` in the [example](../deploy/openstack/control-plane.example.yml), replacing the example priorities. Treat the numbers as test inputs. Both networks must reach the same private enrollment endpoint and controller. Check data residency and image trust for every project before allowing cross-cloud placement.

```yaml
clouds:
  - name: reserve
    authUrl: "${RESERVE_AUTH_URL}"
    projectId: "${RESERVE_PROJECT_ID}"
minimumLifetimeSeconds: 3600
cooldownSeconds: 300
rankByCost:
  workSeconds: 3600
priorities:
  - region: GRA11
    flavorId: "${GRA11_C3_4_ID}"
    imageId: "${GRA11_IMAGE_ID}"
    networkId: "${GRA11_NETWORK_ID}"
    securityGroup: operator-workers
    capacity: { cpus: 2, memoryMib: 3072, diskMib: 16384, slots: 2 }
    hourlyEur: 0.04
    billing: { bootSeconds: 60, minimumSeconds: 3600, incrementSeconds: 3600 }
  - cloud: reserve
    region: "${RESERVE_REGION}"
    flavorId: "${RESERVE_FLAVOR_ID}"
    imageId: "${RESERVE_IMAGE_ID}"
    networkId: "${RESERVE_NETWORK_ID}"
    securityGroup: operator-workers
    capacity: { cpus: 2, memoryMib: 3072, diskMib: 16384, slots: 2 }
    hourlyEur: 0.05
    billing: { bootSeconds: 60, minimumSeconds: 60, incrementSeconds: 60, fixedEur: 0.002 }
```

Omit `cloud` to select `default`. Use a unique lowercase name beginning with a letter, followed by up to 30 lowercase letters, digits or underscores. The controller reads the corresponding uppercased prefix. For `reserve`, set `OPERATOR_OS_RESERVE_APPLICATION_CREDENTIAL_ID` and `OPERATOR_OS_RESERVE_APPLICATION_CREDENTIAL_SECRET`, or `OPERATOR_OS_RESERVE_USERNAME`, `OPERATOR_OS_RESERVE_PASSWORD` and optionally `OPERATOR_OS_RESERVE_USER_DOMAIN_NAME`. An incomplete account fails startup. The controller never fills gaps with default credentials.

Drain legacy workers without a stored cloud identity before adding another account. For new workers, each attempt records the provider, cloud, project, account fingerprint, regional target and server ID when known. OpenStack binds credentials to the Keystone URL and project, allowing rotation within that project. Drain Hetzner workers before rotating their project token. Remove launch targets first and keep their account definitions until all associated machines are retired. If a cloud disappears or its identity changes, restore its original mapping before restarting. A changed target list stops pending retries. Drain all named accounts before rolling back to a controller that only supports the default project.

### Compare estimated cost

`rankByCost.workSeconds` is the useful work expected on one new VM. Omit `rankByCost` to preserve YAML priority. When enabled, each target needs `billing.bootSeconds`, `minimumSeconds` and `incrementSeconds`. The latter two describe the provider's minimum and billing interval. The per-launch `fixedEur` defaults to zero. This boot estimate is independent of the pool's boot timeout.

1. Add estimated boot time to the larger of the minimum lifetime and useful time plus cooldown. Cooldown can overlap the minimum lifetime.
2. Apply the billing minimum, round up to a whole billing interval, multiply billed hours by `hourlyEur` and add `fixedEur`. Equal estimates retain YAML order.
3. Keep the existing capacity checks, shared gross hourly budget and launch limits. The hourly budget limits running rates. It cannot cap the final invoice or one-time charges.

For the example above, both machines run for an estimated 66 minutes. The default project bills two hours at €0.04, giving €0.08. The reserve project bills 66 minutes at €0.05 per hour plus €0.002, giving €0.057. The reserve machine wins if eligible.

The administrative status endpoint exposes `selection`, effective priorities, `cloud` and the per-attempt `projectedEur` when ranking is enabled. The existing `estimatedEur` remains an elapsed-time meter. The controller uses configured prices. It does not retrieve spot prices, account credits or transfer charges. Update the YAML and restart to apply revised prices. A manual worker can outlive the projection until an explicit drain.

### When a launch fails

| Outcome | Controller action |
| --- | --- |
| Nova rejects creation with HTTP 400, 404, 409 or 422 | Try the next eligible entry at reconciliation. |
| Verified Nova server reaches `ERROR` before enrollment | Check ownership, request deletion and wait for confirmed absence before retrying. |
| Timeout or lost POST response, invalid response or provider 5xx | Hold the reservation and look for the matching server in its original cloud, project and region. No second POST while the outcome is uncertain. |
| HTTP 401, 403, 413 or 429, failed host checks, unexpected image or boot deadline exceeded | Stop this launch. Clean up verified unadmitted VMs. Check configuration and limits before requesting another launch. |

Poll `GET /cluster/openstack` with both administrative headers. During `retrying`, the worker keeps its ID and idempotency key. Each attempt gets a new nonce and one-use enrollment ticket. The controller rechecks limits and outstanding demand before proceeding. The response includes the ordered `priorities`, each worker's one-based `priority`, region, flavor, capacity, `previousAttempts` and any `fallbackStopped` reason. Top-level `region` and `hourlyEurPerFullSlot` refer to the first option in effective order. Use the per-worker fields for actual selections. Allow for several sequential builds when setting client and wake-up deadlines.

## Automatic mode

Set `auto: true` to respond to demand. `minWorkers` counts ready managed workers including manual ones. Use `workers: []` to run entirely from the OpenStack pool with S3. Keep permanent workers for local snapshots and proactive prewarming.

- A fresh create or portable restore first tries normal placement. Existing owners, static volume pins, admission errors and requests too large for every eligible flavor do not request new machines. The global memory limit still applies.
- Eligible misses coalesce. Operator starts one automatic host at a time and waits at least 15 seconds between new automatic launch requests. Retries within a request run on subsequent reconciliation ticks. Additional pressure is checked again after enrollment. Allowlist entries, heartbeat capacity, disk space and reservations still decide placement.
- Set `Prefer: wait=60` on sandbox creation or snapshot restore to wait for capacity. Up to 128 HTTP requests may wait in this process for up to 600 seconds. Set client and proxy deadlines to include both admission and actual startup. Without a wait, or on timeout, handle `503 WORKER_CAPACITY_PENDING` with `Retry-After: 5`. The request creates no sandbox before admission. The wait is transient. A control-plane restart requires a client retry.
- A dormant URL keeps its Redis wake-up claim and retries automatically. The default claim and waiting-page timeouts include the boot budget. Review any explicit overrides. A public URL with auto-restart can drive billable demand. Prefer signed ingress and enforce rate limits.
- A worker key is generated locally. Cloud-init receives a short-lived random ticket, worker ID and HTTPS endpoint. The control plane checks the server UUID and metadata against Nova, consumes the ticket and binds the certificate fingerprint. A valid mTLS heartbeat is required before placement. Worker certificates last 30 days. Drain and replace long-lived machines before expiry. There is no automatic certificate renewal.
- The default minimum lifetime is 15 minutes from the time an automatic worker joins. The five-minute idle cooldown can overlap this interval. A worker idle since minute 5 can begin draining at minute 15. If it becomes idle at minute 13, it can begin draining at minute 18. Explicit settings take precedence.
- Draining blocks new reservations. Operator waits for MongoDB ownership, recovery and pending saves to clear, then requires a matching live worker to confirm no containers or restore stages remain. Stopped containers can wait for the existing orphan sweep. A disconnected worker that had joined stays reserved for recovery. Never infer an empty disk from a missing heartbeat.
- During boot, the controller checks Nova for asynchronous build failures. A verified `ERROR` before enrollment triggers cleanup with reason `Nova build failed`. A missing server or an API error alone cannot trigger early cleanup. The failed attempt still counts toward `maxStartsPerHour`.
- A host that missed the boot deadline before admission can be removed without a worker acknowledgment. Every deletion requires matching provider identity and metadata. The host counts against limits until the provider confirms absence. Automatic scale-in applies only to automatically created workers. Drain manually before disabling the pool, changing profile or replacing the controller database.

The configured EUR rates are estimates. Status meters elapsed time from request through confirmed removal, including boot and cooldown. `hourlyEurPerFullSlot` divides the configured hourly rate by slots at full occupancy. Include any fixed IP and storage costs in the configured rate. The elapsed-time meter excludes billing increments, transfer, discounts and S3 requests. This version creates ordinary Nova servers using the configured regional priorities. It does not bid for spot capacity or handle provider eviction notifications.

## Verify locally

Build with Node 24 and run the following on an isolated Docker host with Python 3, OpenSSL, mongod and redis-server available. Cache `node:24-bookworm-slim` and `node:22-alpine` first or set `QA_OPERATOR_NODE` and `QA_IMAGE` to compatible local images.

```sh
yarn build
python3 -B test/integration/cluster/test_openstack_profile.py
node --test test/integration/cluster/openstack-priorities.cjs
node test/integration/cluster/openstack.cjs
QA_AUTO_RETIRE=1 node test/integration/cluster/openstack.cjs
```

The tests use the real API, TLS worker, Docker sandbox, Redis and MongoDB. They emulate Keystone, Nova, S3 and the host probes. The local test worker checks that Operator requested Sysbox and runs containers with local `runc`. The priority tests use a temporary MongoDB to check regional routing, deletion barriers, controller restarts, ambiguity and limits. The Docker runs exercise the flat configuration with manual retirement and two simulated Keystone accounts with cost ranking and automatic retirement. Before production, verify the prepared image, actual Sysbox behavior, project permissions, network rules, cloud-init, a portable restore and billed deletion on a single isolated host.
