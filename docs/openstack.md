# OpenStack workers for Operator

This experimental pool belongs to the existing [single control plane](control-plane.md). Static workers keep their identities and local snapshots. OpenStack hosts run the same Docker worker and accept portable S3 restores and new sandboxes. Omitting `cluster.openstack` leaves all provisioning routes and policies disabled.

## Prepare a worker image

Create a private Linux image for the selected region and platform. Use a disposable builder with cloud-init configured for the OpenStack datasource. The image must already contain Docker, the configured isolation runtime, Python 3, OpenSSL, systemd, the matching Operator image and the permitted sandbox images. Preloading these avoids registry pulls during a burst.

1. Copy [operator-enroll](../deploy/openstack/operator-enroll) to `/usr/local/sbin/operator-enroll` with mode 0755 and [operator-worker.service](../deploy/openstack/operator-worker.service) to `/etc/systemd/system/`. Keep the service disabled until enrollment.
2. Install [template.json](../deploy/openstack/template.json) as `/etc/operator/template.json`. Set the private controller DNS name covered by its server certificate. Match the static workers' Docker runtime, hardening, image allowlist, optional browser image and traffic rules. Install the CA for the **controller server** at `/etc/operator/ca.pem`. Trust the private enrollment endpoint's HTTPS certificate in the OS trust store.
3. Set `OPERATOR_IMAGE` in `/etc/operator/image.env` to the preloaded Operator image pinned by digest. Create `/var/lib/operator` on the Docker data filesystem. Keep both directories root-owned and private. Leave worker keys, issued certificates, generated config, .operator-volume markers and cloud credentials out of the image. Clean cloud-init state before capturing the image. Verify new instances receive their own UUID in `/var/lib/cloud/data/instance-id`.
4. Configure a private network and a security group. Allow the worker to reach the enrollment HTTPS endpoint and the controller RPC port. A worker needs no inbound listener. Block access from sandbox networks to instance metadata, host management and the controller network. Validate those rules on the prepared image. Never expose the Docker socket to a sandbox.
5. Give the controller OpenSSL 3 or later and an isolated client certificate issuer. Mount its certificate and signing key read-only and add the issuer certificate to `cluster.ca` alongside any static worker trust roots. The issuer signs only EC P-256 worker public keys. Only the controller needs signing permission. Restrict HTTPS access to the enrollment path to the worker network and redact bootstrap and admin headers in proxy logs.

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

## Automatic mode

Set `auto: true` to respond to demand. `minWorkers` counts ready managed workers including manual ones. Use `workers: []` to run entirely from the OpenStack pool with S3. Keep permanent workers for local snapshots and proactive prewarming.

- A fresh create or portable restore first tries normal placement. Existing owners, static volume pins, admission errors and requests too large for the flavor do not request new machines. The global memory limit still applies.
- Eligible misses coalesce. Operator starts one automatic host at a time and waits at least 15 seconds between automatic attempts. Additional pressure is checked again after enrollment. Allowlist entries, heartbeat capacity, disk space and reservations still decide placement.
- Set `Prefer: wait=60` on sandbox creation or snapshot restore to wait for capacity. Up to 128 HTTP requests may wait in this process for up to 600 seconds. Set client and proxy deadlines to include both admission and actual startup. Without a wait, or on timeout, handle `503 WORKER_CAPACITY_PENDING` with `Retry-After: 5`. The request creates no sandbox before admission. The wait is transient. A control-plane restart requires a client retry.
- A dormant URL keeps its Redis wake-up claim and retries automatically. The default claim and waiting-page timeouts include the boot budget. Review any explicit overrides. A public URL with auto-restart can drive billable demand. Prefer signed ingress and enforce rate limits.
- A worker key is generated locally. Cloud-init receives a short-lived random ticket, worker ID and HTTPS endpoint. The control plane checks the server UUID and metadata against Nova, consumes the ticket and binds the certificate fingerprint. A valid mTLS heartbeat is required before placement. Worker certificates last 30 days. Drain and replace long-lived machines before expiry. There is no automatic certificate renewal.
- The default minimum lifetime is 15 minutes from the time an automatic worker joins. The five-minute idle cooldown can overlap this interval. A worker idle since minute 5 can begin draining at minute 15. If it becomes idle at minute 13, it can begin draining at minute 18. Explicit settings take precedence.
- Draining blocks new reservations. Operator waits for MongoDB ownership, recovery and pending saves to clear, then requires a matching live worker to confirm no containers or restore stages remain. Stopped containers can wait for the existing orphan sweep. A disconnected worker that had joined stays reserved for recovery. Never infer an empty disk from a missing heartbeat.
- During boot, the controller checks Nova for asynchronous build failures. A verified `ERROR` before enrollment triggers cleanup with reason `Nova build failed`. A missing server or an API error alone cannot trigger early cleanup. The failed attempt still counts toward `maxStartsPerHour`.
- A host that missed the boot deadline before admission can be removed without a worker acknowledgment. Every deletion requires matching Nova identity and metadata. The host counts against limits until Nova confirms absence. Automatic scale-in applies only to automatically created workers. Drain manually before disabling the pool, changing profile or replacing the controller database.

The configured EUR rates are estimates. Status meters elapsed time from request through confirmed removal, including boot and cooldown. `hourlyEurPerFullSlot` divides the configured hourly rate by slots at full occupancy. Include any fixed IP and storage costs in the configured rate. Billing granularity, data transfer, provider discounts and S3 requests are outside these estimates. This version creates ordinary Nova servers through a single configured flavor and region. It does not bid for spot capacity or handle provider eviction notifications.

## Verify locally

Build with Node 24 and run the following on an isolated Docker host with OpenSSL, mongod and redis-server available. Cache `node:24-bookworm-slim` and `node:22-alpine` first or set `QA_OPERATOR_NODE` and `QA_IMAGE` to compatible local images.

```sh
yarn build
node test/integration/cluster/openstack.cjs
QA_AUTO_RETIRE=1 node test/integration/cluster/openstack.cjs
```

The tests use the real API, TLS worker, Docker sandbox, Redis and MongoDB. They emulate Keystone, Nova and S3. They exercise manual and automatic retirement separately. They do not run cloud-init or a paid VM. Before production, verify the prepared image, project permissions, actual network rules, cloud-init, a portable restore and billed deletion on a single isolated host.
