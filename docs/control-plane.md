# Distributed Operator

**Experimental.** The binary supports three roles. Omit `cluster` or specify `cluster.role: standalone` to keep the single-host service. Use one `control-plane` process and one or more `worker` processes for distributed Docker execution. Use a dedicated MongoDB database, Redis namespace and object prefix. Never point a standalone process at a cluster database. The startup recovery code belongs exclusively to its single writer.

## Link access

Placement is independent of link access. A sandbox can run without a snapshot and use the usual public endpoint when ingress is enabled. The controller applies [the same access policy](../README.md#signed-sandbox-links) before waking a snapshot or opening a worker tunnel. Keep any application-specific sign-in, user permissions and credentials in the consuming service. Workers need none of those credentials.

## Additional capacity

See [OpenStack workers](openstack.md) to add temporary machines to a static cluster or start with an empty S3-backed pool. The static certificate and volume rules below continue to apply to permanent workers.

## Configuration

Start with the same build and image allowlist on each machine. The examples below show the relevant entries in separate config files. Give the controller its own API and ingress credentials and TLS server certificate. Mount the worker CA, certificate and private key read-only on each host. Each worker certificate needs an exact DNS SAN matching its allowlisted ID, such as `worker-a`. The server certificate must cover the configured controller hostname. Use a private CA dedicated to Operator. Each instance only needs its own private key.

```yaml
# Controller
server:
  port: 3200
cluster:
  role: control-plane
  listen: 0.0.0.0
  port: 9443
  pool: default
  platform: linux/x64
  workers: [worker-a, worker-b]
  diskMibPerSandbox: 512
  ca: /run/operator/ca.pem
  cert: /run/operator/controller.pem
  key: /run/operator/controller.key
database:
  provider: mongodb
  uri: ${OPERATOR_MONGODB_URI}
redis:
  url: ${OPERATOR_REDIS_URL}
runtime:
  type: docker
  docker:
    images:
      allowlist: [node]
auth:
  enabled: true
  strategy: api-key
  apiKeys:
    - name: backend
      key: ${SANDBOX_API_KEY}
snapshots:
  compression: gzip
  s3:
    enabled: true
    bucket: ${OPERATOR_S3_BUCKET}
    prefix: operator-cluster
    endpoint: ${OPERATOR_S3_ENDPOINT}
    region: us-east-1
    forcePathStyle: true
    accessKeyId: ${OPERATOR_S3_ACCESS_KEY_ID}
    secretAccessKey: ${OPERATOR_S3_SECRET_ACCESS_KEY}
```

Keep port 9443 on the private network. The public API and [signed ingress](security-and-storage.md) run only on the controller. Do not mount the Docker socket there. Give the controller temporary space for concurrent captures, downloads and ZIP transfers. Mount the Docker socket and one persistent, exclusive directory at `/data` on each worker. Docker defaults to `sysbox-runc` unless configured otherwise. Disable hot pooling, the standalone snapshots.imageCache, live commits and direct port publishing in both roles. Configure any outbound traffic policy separately on each worker.

```yaml
# Worker A. Change id and certificate files on B.
cluster:
  role: worker
  host: controller.internal.example
  port: 9443
  id: worker-a
  pool: default
  volume: /data
  ca: /run/operator/ca.pem
  cert: /run/operator/worker-a.pem
  key: /run/operator/worker-a.key
  capacity:
    cpus: 4
    memoryMib: 8192
    diskMib: 40960
    slots: 8
runtime:
  type: docker
  docker:
    images:
      allowlist: [node]
```

Workers make outbound TLS 1.3 connections and serve typed, multiplexed HTTP/2 operations on that connection. A worker runs no Nest API, database clients or startup sweeps. It checks the worker and volume encoded in each allocation against local Docker labels. HTTP and WebSocket previews use the sandbox's assigned port through the same connection. Keep the controller and worker builds and container images consistent. Pin base images to identical digests on all compatible hosts.

## Optional worker restore cache

A worker can keep derived Docker images for portable S3 snapshots. Enable it on each participating worker. Omitting this section retains archive-only restores. The controller detects support in the worker heartbeat.

```yaml
cluster:
  # Add alongside the existing worker identity and capacity settings.
  restoreCache:
    maxMib: 4096
    maxEntries: 16
```

The scheduler first checks the pool, platform, worker, disk, drain state and reservations. If configured, [preferredWorkers](local-first.md) gives eligible static hosts first choice. Within a tier, an eligible worker reporting this generation wins over a cold worker. Projected utilization and worker ID break ties. Local pins, browser snapshots and linked ownership retain their usual rules. The controller never sends S3 credentials to a worker.

By default, the first eligible restore on each worker extracts a verified archive into a temporary allocation without network access or caller environment variables, commits that filesystem and recreates the requested sandbox with its own environment and network policy. A hit skips the S3 read and extraction. Every restore still runs the configured startup command. A snapshot of a warm sandbox uses the original baseline. The key includes the snapshot, generation, archive SHA-256, workdir, scope, codec, base reference and deletion list. The worker also validates the immutable base ID and its volume identity. Browser sandboxes and bases declaring Docker volumes bypass the cache.

Treat each Docker daemon as trusted storage for the cached files. The cache keeps one image instead of retaining a second compressed archive. On admission it tries to evict the least recently used images first. Docker can prevent removal of in-use images. Leave additional free space for staging, active layers and concurrent restores. Lowering a limit or disabling caching does not securely erase old data. On retirement remove only the images labeled `operator.restore.owner=<worker>.<volume>` after their sandboxes have been removed.

### On-demand restore policies

Configure the control plane once for all eligible portable snapshots. Each request still gets a fresh container unless it attaches to an existing linked owner. The options below do not reserve idle containers or enable replication.

```yaml
cluster:
  # Add these fields to the existing control-plane block.
  restorePolicy: adaptive
  preferLowLatency: true
```

| Policy | On a worker cache miss |
| --- | --- |
| `always` (default) | Build the image on the first eligible request using the isolated temporary allocation. |
| `adaptive` | Restore the verified archive directly on first use. A second request within an hour of a successful restore can build the image. Subsequent requests can hit that image. |
| `direct` | Restore the verified archive without building a new image during the request. Existing images on upgraded workers remain usable. |

Demand is tracked in the controller across workers for up to 4,096 generation keys. The key includes the snapshot ID, persisted version, base image and archive fingerprint. A new version starts with independent history. A controller restart clears demand history and leaves worker images intact. Concurrent first requests may both restore directly. Workers without a cache continue to use verified archives. Keep proactive replication disabled if all cache activity should be demand-driven.

Upgraded workers report a confirmed miss over the existing authenticated HTTP/2 link. The controller can then start acquiring the verified object during container creation. Extraction waits for verification. A cache hit needs no S3 download. Older workers use the previous protocol. In direct mode the controller bypasses their cache. With adaptive mode and an old worker, a first request can use an advertised hit but a stale advertisement can still lead to an image build.

With `preferLowLatency` (default false), equally loaded eligible workers with equal cache affinity are ranked by recent launch time on cache-keyed snapshot requests. Pins, memory, CPU, disk, draining and reservations remain authoritative. Peers without enough measurements are sampled first on ties. The controller measures the create RPC for successful restores, excluding temporary builds. The authenticated worker inventory includes `launchMs` after three samples, using a moving average with weight 0.25 for each new sample. Estimates expire after five minutes without a new sample or on reconnection.

### Direct S3 downloads on a cache miss

Enable this separately from `restorePolicy`. The latter decides whether to build a derived image. Direct download changes where a committed archive is read during an on-demand restore.

On the controller, merge these settings into the existing S3 configuration:

```yaml
snapshots:
  s3:
    enabled: true
    bucket: example-private
    endpoint: https://objects.example.org
    region: example
    prefix: snapshots
    forcePathStyle: true
    directWorkerDownload: true
```

On each participating Linux worker, add this block to `cluster` (for managed workers, in the enrollment template):

```yaml
cluster:
  directS3:
    baseUrl: https://objects.example.org/example-private/snapshots/
    maxMib: 2048
    maxExpandedMib: 16384
```

Use the **actual HTTPS bucket URL** and optional key prefix with a trailing slash. A virtual-hosted bucket uses `https://example-private.objects.example.org/snapshots/`. Match the signed origin, port and path for every existing object in the pool. Workers reject redirects and mismatched destinations. Restrict host egress to trusted storage endpoints. The management process needs network access to S3 even when sandbox networking is disabled.

The controller keeps S3 credentials. A cache hit needs no signature or object request. After a confirmed miss, the controller rechecks the committed version and linked owner, signs a GET valid for 120 seconds and sends it in the mTLS RPC body. Treat the URL as a bearer secret until expiry. Never log request bodies, full URLs or HTTPS debug traces. A 401 or 403 permits one new signature after revalidation. A failed transfer or checksum fails the restore without retrying through the controller.

Workers advertising `parallelS3Version: 1` reserve the read before reporting a cache miss over the existing HTTP/2 link. The controller starts signing on that signal and sends `direct-prefetch` while Docker launches the container. The worker keeps verified bytes private until `direct-apply` supplies the target for the same reservation, container and mTLS session. Either operation can finish first. A failed create, removal, disconnect or timeout cancels a pending read and releases its scratch space. A failed image commit uses a fresh grant for the replacement container. Restores also work if the informational response is missing. In that case the final create response confirms the miss.

Older direct-download peers continue to use sequential reads, and no additional setting is required for parallel reads. During a rolling upgrade the controller sends the new reservation field only to peers advertising support.

The worker associates the digest, size and codec with the allocation, container and control session. It stages the compressed object on its private volume, rejects size and SHA-256 mismatches before extraction and decompresses Zstandard locally. The staging limit is shared across concurrent downloads, with a further 64 MiB free-space margin. Size it for peak concurrent demand. The worker limits Zstandard output with `maxExpandedMib` (default 16384). The download timeout is four minutes with a 30-second socket inactivity limit. Keep the existing sandbox disk limits for extraction. Separate concurrent cold allocations may each download the same generation.

Each direct restore or prefetch RPC has a 300 s deadline. The worker sends
one HTTP/2 informational response (102) after verifying the file and checking
its destination. This allows 180 s for extraction while preserving the original
deadline for fast downloads and capping the RPC at 420 s. Older workers keep
the 300 s deadline. A disconnect cancels streaming to Docker. The staging
limit, URL lifetime, browser wait and any client or proxy timeouts are
independent. The restored sandbox gets its full TTL on entering `running`,
before its start command and route publication.

Roll out worker configuration first. Until both roles opt in the existing transfer path remains active. Workers without this capability, local pins, forced reads during a save, prewarming, exports and saves keep their existing paths. Disable `directWorkerDownload` on the controller to roll back. An invalid configured destination fails closed on a direct read.

For a direct transfer, `metadata.restoreTiming.transport` is `worker-s3`. `workerDownloadBytes` counts verified compressed bytes and `workerDownloadMs` includes local staging and verification. `acquireMs` includes signing and coordination. `replayMs` excludes this acquisition time. The first restore can include an image commit. Check `cache` for `built`, `hit` or `bypass` on each new sandbox.

On a parallel miss, `workerOverlapMs` measures how much of the worker download and verification happened before the new container was bound to its reservation. `workerWaitForTargetMs` measures time the verified file spent waiting for the extraction target, including control RPC latency. Both are worker-local intervals. Do not add these fields to the total or interpret overlap as measured time saved. The end-to-end comparison must use the API response times.

### Opening a link during a cold restore

The ingress returns a short, uncached HTTP 503 waiting page while it restores
the snapshot. Keep the HTML body and the `Retry-After` header intact at the
reverse proxy. Forward the original Host and allow uncached requests to
`/__devic/status`. The browser polls this path and reloads the same URL
when the application starts listening. The application request timeout is
independent of the total wait. API clients calling restore synchronously
still need a suitable request deadline.

For a cluster where a cold restore can take six minutes, these are example
settings for a lab with an available worker. Merge them into the existing
ingress configuration.

```yaml
ingress:
  autoRestartTimeoutSeconds: 600
  autoRestartClaimSeconds: 720
  tokenTtlSeconds: 900
```

- The page normally waits 120 s. Provisioning a worker can add time to the
  default. Allow time for file transfer, extraction, image creation and the
  application startup. An explicit value overrides the provisioning allowance.
- The Redis claim normally lasts 300 s plus the provisioning allowance. Set
  it above the longest restore so another visit cannot start a second attempt.
  A longer lease delays recovery if the controller dies.
- Signed links and their cookies share an expiry, 300 s from issuance by
  default. Increasing this setting extends the bearer access window for all
  signed links issued by that instance. Choose it separately from the page
  timeout. Account for the age of the link when opened, any pending save,
  worker provisioning and the time needed to use the app. Where a longer
  access window is unacceptable, issue a fresh link through the trusted app.

A 401 or persistent 403 during polling prompts the visitor to reopen the sandbox
with a fresh link. A single 403 can occur during route publication and gets
one retry within the original time limit. The page retries temporary network failures within its existing
budget. A reported wait for a save or a worker can refresh that budget.

### Restore measurements

For a new sandbox, inspect `metadata.restoreTiming` on the restore response. All durations use milliseconds. Overlapping intervals should not be added.

| Field | Interval |
| --- | --- |
| `preflightMs`, `reserveMs` | Initial checks, then placement, ownership and cache admission before create |
| `createMs`, `workerMs` | Runtime create and, when distributed, its worker RPC |
| `admissionMs`, `networkMs`, `containerMs`, `startMs`, `setupMs` | Docker preparation, private network, container creation, start and workdir setup when supported |
| `missSignalMs`, `acquireMs`, `replayMs`, `extractMs` | Time to a cache miss since placement began, archive acquisition, replay including transfer and worker-side extraction when available |
| `commitMs`, `launchMs` | Image sealing and final launch for staged builds |
| `registerMs`, `totalMs` | Registry operation and the original interval from placement through registration |
| `startCommandMs`, `publishMs`, `readyMs` | Launching the start command, attempting publication, and elapsed service time from initial checks through that attempt |

The `cache` value is `hit`, `built`, `fallback` or `bypass`. A successful first REST command also records `metadata.firstCommandMs` on the sandbox. Measure HTTP application readiness separately. An asynchronous start command can still be initializing after publication.

The worker checks the workdir setup command and verifies that the cached container is still running before reporting a successful launch. On failure it withdraws the image from placement, attempts a non-forced removal and falls back to the verified archive. An image still in use counts against the worker's cache limits. These startup checks do not replace application readiness checks.

### Validate the Sysbox worker image

Before enabling the cache on a new host type, exercise a full commit and restore. Verify the base executable, an application file, and a second independent restore from the same generation. Check the effective UID mapping, capabilities, no-new-privileges, seccomp and AppArmor inside a running sandbox. A successful Docker commit alone does not establish that the image can boot.

The following workaround applies to static workers only. [OpenStack workers](openstack.md#required-host-profile) require ID-mapped OverlayFS and rootfs cloning enabled.

On Ubuntu 22.04 with kernel 5.15, Docker 29.4, overlay2 and Sysbox 0.7.2, a test host without shiftfs or ID-mapped overlay mounts produced a derived image with zero-filled base executables. On that host, disabling Sysbox rootfs cloning restored correct commits at the cost of slower container creation. The tested Sysbox manager options were `--disable-shiftfs --disable-inner-image-preload --disable-rootfs-cloning --syscont-mode=false --honor-caps`. This profile targets ordinary application containers. Workloads that need systemd or nested Docker require separate validation. Test the runtime on a dedicated worker before changing a shared daemon.

### Prewarm portable restore images

Enable this on the control plane with S3 enabled and `cluster.restoreCache` configured on participating workers. Keep the same base images (ideally immutable digests) present on each host. Omitting `prewarm` preserves on-demand behavior.

```yaml
snapshots:
  # Merge with the existing s3 section on the controller.
  prewarm: true
  minReplicas: 2
  placement: balanced
```

With prewarming enabled the default is one replica. Use a default of zero to opt in individual snapshots. Set `minReplicas` when creating a snapshot with `POST /api/v1/snapshots` or change it with `PATCH /api/v1/snapshots/{id}`. An integer from 0 to the number of registered workers (at most 256) overrides the default. Zero disables proactive builds for that snapshot. Send null to inherit the default again. Reducing the target leaves existing images available until eviction. On-demand caching is independent.

Authenticated `GET /api/v1/snapshots/{id}/prewarm` uses the caller's snapshot scope. It returns `{"enabled":false}` when disabled. Example with two configured workers:

```json
{
  "enabled": true, "version": 3, "minReplicas": 2, "ready": 1,
  "workers": [{"id":"east","state":"ready"},{"id":"west","state":"preparing"}]
}
```

The controller reconciles at startup, on enrollment and disconnect, after a capture, linked save, ZIP import or policy change, and every 15 seconds after a scan. Workers advertise the cached generation in their heartbeat. A newly published archive gets a different key. Old generations cannot satisfy the new target. If a job sees a newer generation before committing it discards its staging allocation. A change during the Docker commit can leave an unused image until eviction. Only the current generation counts.

The target is best effort. A worker can report `ready` while its user slots are full. Normal placement still enforces all reservations and host constraints. Other states are `missing`, `busy`, `offline`, `draining`, `retrying`, `unsupported` (no proactive cache support) or `ineligible` (e.g. pinned or browser snapshot). Keep base digests stable. External pruning can leave stale status until inventory refresh. The worker checks the actual image before every restore. New requests may take the cold path or receive the usual capacity response while images are being prepared.

One controller pass processes one snapshot at a time, prioritizing higher explicit replica counts and recent updates. It chooses up to two eligible workers per batch by projected utilization. A batch shares one verified archive read. Each temporary allocation consumes one slot, one CPU, 256 MiB and the configured sandbox disk reservation. It runs without a network or user environment, never claims a linked writer and never executes the snapshot start command. The worker commits the restored filesystem without launching a final container. No user sandbox is registered. Failed builds back off for a minute per worker and generation. Earlier targets are protected against eviction by lower-priority builds in the same pass. Allow spare capacity and local cache space for staging. The target counts distinct worker identities, which may share a physical host. These disposable images are not backups.

## API and placement

Use the usual authenticated endpoints. `GET /api/v1/health/workers` lists connected workers, reservations, configured capacity, drain state and free space. The selected ID appears in `sandbox.metadata.workerId`. CPU, RAM, slots and a disk reservation must fit. Among workers with equal cache preference, placement minimizes the highest projected utilization and breaks ties by worker ID. The worker serializes resource admissions and rechecks Docker inventory. Disk reservations guide scheduling. Configure separate storage quotas if hard disk limits are needed.

The optional `storage` field on `POST /api/v1/snapshots` accepts `s3` or `local`. With S3 enabled, captures default to S3. Without it, captures default to the source worker. For example, send `{"sandboxId":"…","storage":"local","scope":"full"}` to keep a snapshot on its current worker even with S3 enabled. ZIP imports use the configured default. A local ZIP import chooses an eligible worker.

The controller owns metadata, the S3 client and the single-writer claim for linked restores. A portable snapshot can restore on another worker once its linked owner has stopped, or as an independent fork. A local snapshot records `remoteArtifact.pin.workerId`, the volume ID in `.operator-volume`, a generation key, length and SHA-256. The worker publishes the verified artifact atomically. The controller checks it again before extraction. Preserve the marker along with all artifacts when recovering the original volume. An offline, replaced or exhausted pinned worker returns HTTP 503. It never silently moves to another host. Linked saves keep the chosen storage mode. For either mode, back up MongoDB alongside the snapshot data.

## Capture integrity and rollback

Upgrade workers first, then the controller. Check `GET /api/v1/health/workers` for `captureVersion: 2`. An older controller ignores the extra headers and still needs upgrading. An updated controller treats older workers as draining and refuses a capture without a valid manifest. Existing snapshots remain readable. Preserve the linked owner and its disk if a capture fails.

The worker measures the archive as it writes its private temporary file. After a successful capture it sends the attempt ID, exact byte count and SHA-256 with the HTTP/2 response. The controller checks all three before storage. For zstd the first digest covers the uncompressed tar. The controller computes a second digest over the compressed file. An interrupted or invalid transfer fails before the upload and leaves the current generation in place.

Before writing an immutable key, Operator records the proposed generation in MongoDB. For S3 it performs an independent streaming GET after upload, including for multipart uploads. Budget one extra object read per capture. Pinned writes verify the bytes on the target volume. Publication checks the attempt, original version and owner in one conditional MongoDB write. An interrupted attempt is reconciled at controller startup under the existing exclusive controller lock. An unverified object is never promoted. If the disk disappears before transfer, work since the last durable save may be lost.

For new distributed and S3 saves, `recoveryGeneration` holds a previous generation and its restore metadata. Operator prefers a generation that was successfully extracted from storage. Repeated saves without a replay preserve the recovery copy. Account for the active and recovery objects plus one hour of displaced generations and any pending writes. The cleanup task skips objects still being read. Deleting a snapshot also removes its retained objects. Standalone file-only storage keeps its existing behavior.

To roll back, first close the linked writer and wait for any active save. Check the current `persistVersion` and `recoveryGeneration` on the snapshot. Send an authenticated `POST /api/v1/snapshots/{id}/rollback` with a body such as `{"expectedVersion":4}`. Operator verifies the retained object, publishes it as version 5 and retains the displaced version. A stale version, concurrent save, active writer or missing recovery generation returns 409. This operation preserves the snapshot ID and routing.

Run `node test/integration/cluster/integrity.cjs` with Node 24, MongoDB's `mongod`, OpenSSL and tar installed. The test starts an isolated MongoDB, an HTTP/2 worker fixture with mutual TLS and an in-memory S3 endpoint. It covers abrupt process death, altered and incomplete transfers, invalid manifests, controller restart, rollback, stale writes and delayed collection.

## Failure behavior and limits

- Workers reconnect automatically. The controller polls every two seconds and retires a stale connection within ten seconds. A running worker that loses the controller for 15 seconds attempts to pause its own containers. An authorized operation can resume them on reconnection. A dead worker process cannot fence a live Docker daemon. An offline linked writer keeps its claim until recovery. Do not promote another writer on heartbeat loss.
- Each worker gets one session. Set `draining: true` and restart the worker to stop new placements there. No automatic migration runs. Stop or checkpoint applications before maintenance.
- The controller acquires a unique record in `operator_controller` before starting recovery. SIGTERM or SIGINT closes the app and releases that generation. An abrupt exit leaves a claim. First isolate and confirm the previous writer has stopped, reconcile pending writes and take a backup. Only then may an administrator clear that specific stale generation and start a replacement. There is no automatic controller failover.
- One controller mediates all archive data. Transfers stream through private temporary files. File reads through the text API are limited to 100 MiB, and JSON command results to 16 MiB. Use streaming downloads or the terminal for larger output. For interrupted multipart uploads, configure a lifecycle rule limited to incomplete multipart uploads under the deployment prefix.
- Run the reproducible integration suite on a disposable Docker host with `APP_IMAGE=operator:test bash test/integration/cluster/run.sh` after building that tag and making `node:24` available. It uses two real worker processes with separate volumes on the same daemon, a private CA, MongoDB, Redis and an isolated SeaweedFS S3 endpoint. It covers placement, disconnected and replaced disks, a paused controller, signed previews, terminal, save/restore across workers, and cleanup. It does not simulate two physical server failures.

## Running components

```mermaid
flowchart LR
  Client -->|API, signed HTTPS, WSS| CP[Operator control plane]
  CP -->|ownership and reservations| DB[(MongoDB replica set)]
  CP -->|short-lived routes and progress| Redis[(Redis)]
  WA[Operator worker A] <-->|outbound mTLS session| CP
  WB[Operator worker B] <-->|outbound mTLS session| CP
  WA --> DA[Local runtime and pinned volume A]
  WB --> DBB[Local runtime and pinned volume B]
  CP -->|archives| S3[(Private object store)]
  WB --> VB[(Pinned volume B)]
```

## Longer-term design goals

The following sections describe the intended high-availability design. The single-controller release above covers a subset. Its actual configuration, placement rules and failure behavior are documented above.

Ship the same binary with three roles. Standalone keeps the current behavior. A control plane runs the public API, authorization, ingress, scheduler, quotas, TTL decisions and durable reconciliation. A worker runs the runtime provider, local network policy, cache, disk checks and execution streams. Workers have no public listeners, database credentials, ingress signing secrets or general bucket access. The control plane has no Docker socket. Keep local sandbox bridge addresses on their own workers.

A worker enrolls with a unique, revocable certificate bound to its stable worker ID and pool. Each boot gets a new incarnation ID. A multiplexed outbound mTLS connection carries heartbeats, typed commands and bounded streams. API keys stay at the control plane. A job identifies the tenant, sandbox, request ID, worker incarnation, generation, expiry, image digest, network policy digest and resource limits. A worker rejects assignments outside its pool or limits. Never accept a raw Docker configuration or a host path from a client.

## Target storage and placement contract

| Snapshot field | Portable | Pinned |
| --- | --- | --- |
| `storage.mode` | `s3` | `local` |
| Durable locator | Bucket alias, immutable object key, checksum and bytes | Stable worker ID, volume UUID, relative artifact ID and checksum |
| Eligible workers | Healthy compatible workers with capacity and access to the bucket region | Only the recorded worker reporting that exact volume and artifact |
| Owner unavailable | After fencing, restore the latest committed version on another eligible worker | Queue until the deadline, then return `409 PINNED_HOST_UNAVAILABLE` |
| Cache policy | Prefer a verified matching image where capacity permits | Build and evict locally, preserving the underlying archive |

The control plane resolves the default storage mode from tenant policy when creating a snapshot. Persist the choice on the snapshot. Reject local creation on an ephemeral worker. A local fork also runs on the recorded worker. Promotion to portable storage is an explicit operation with no active writer. Upload, verify by reading the object, conditionally switch the locator and retain the original through a grace period. A backup alone never changes affinity. If the volume is lost, explicitly restore a backup to a replacement volume, verify the digest and rebind with an audit record.

Keep a versioned manifest alongside every artifact. Include tenant, snapshot ID, version, base image digest, platform, runtime compatibility, scope, codec, workdir, delete list, network policy and startup metadata. Store secret references separately. A tarball alone cannot recreate a full filesystem diff. Recheck image admission and enforce current tenant policy on every restore. Cache keys include tenant, snapshot, version, manifest digest, base digest and platform. Track image availability per worker instead of the current single `imageRef` on a snapshot.

## Placement and ownership

1. Authenticate and resolve the tenant before looking up a snapshot. Deduplicate retries by tenant and idempotency key. A linked restore reuses the current healthy owner. A fork has its own sandbox ID and cannot publish a save to the original snapshot.
2. Take a consistent read of ready workers. Exclude stale heartbeats, draining hosts, wrong runtime, architecture, placement pool or security features. Enforce the pinned worker and volume as mandatory predicates. Require sufficient free CPU, memory, working disk, temporary download space and network slots after existing reservations and a host reserve. Use reserved limits and observed pressure together.
3. Rank remaining workers by their highest projected utilization across CPU, memory and disk. Prefer a verified local image when the utilization difference is small. Break ties deterministically. See [the executable example](placement.test.mjs) and run `node --test docs/placement.test.mjs`.
4. In a MongoDB transaction, conditionally reserve the selected host's capacity using its revision and boot ID, advance the sandbox generation, record a pending job and claim the snapshot writer with its expected version. Enforce tenant quota in the same transaction. On contention re-read and retry with bounded backoff. A durable outbox delivers the job at least once. The worker deduplicates by job ID and generation, rechecks disk and never silently weakens policy.
5. The worker checks its cache. On a miss it receives a short-lived GET for just that generation, verifies size and SHA-256, applies the archive and deletion list, then runs the start command. A pinned worker reads its own volume. A readiness acknowledgement with matching incarnation and generation promotes the reservation to running. Publish `(workerId, incarnation, sandboxId, generation, port)` only then.
6. Ingress checks the source, signature, resource identity and expiration before wake or forwarding. Tunnel requests and WebSockets to the owning worker. The worker looks up the current local sandbox and declared port. Never route a visitor-supplied host or a Redis-supplied arbitrary IP through the tunnel. Terminate streams on lease loss. Terminal, file and browser operations require separate API authorization.

## Failure and durability rules

- Send heartbeats every five seconds with observed allocations, pressure and available volumes. Exclude stale workers after three missed beats. Leases expire after 30 seconds. Workers stop accepting commands and freeze or stop workloads before their lease deadline, allowing for clock uncertainty. The controller removes routes on expiry. A lost heartbeat alone never proves that an old writer stopped. Require acknowledged fencing or independent host isolation before reassigning a linked writer. If isolation is uncertain, queue the request.
- Saves write a fresh object with a scoped PUT, or fsync a local temporary file, atomically rename and fsync its parent directory. Verify the object's digest and length before a transaction conditionally advances the manifest. Match tenant, snapshot version, owner, lease generation and incarnation. Reject stale acknowledgements. A retry of an already committed save returns that result. Keep the previous generation available until reader leases expire. Reclaim abandoned uploads and unreferenced objects after a grace period, excluding all active readers and writers.
- A failed save keeps the last good version and marks the live session for recovery. A portable replacement can recover only committed data. For pinned storage, never substitute a blank sandbox on a different worker. Preserve job state on control-plane restart. Reconcile only expired jobs, and scope every local sweeper to its worker and incarnation. Redis is disposable. Rebuild routes from confirmed live owners.
- Drain a worker by refusing new placements, finishing in-flight saves and migrating portable workloads through a verified checkpoint. For local snapshots wait for maintenance or require explicit migration. Track queue age, failed capacity claims, denied policy checks, cache hit rate, transfer bytes, p50/p95 save and restore duration, checksum failures and pinned-host wait time.

## Rollout and acceptance

First move standalone recovery to per-generation leases and test duplicate deliveries, crash after upload, lost acknowledgements and delayed writers. Next run one worker through the private transport with scheduler decisions in shadow mode. Introduce a second worker for portable forks. Verify cache misses, resource pressure, drain, worker partitions and S3 outages. Enable linked ownership only after proving fencing with two competing restores. Finally test local volume replacement, offline pinning and explicit promotion. Keep standalone as a separate deployment until the migration is complete. Never run the current global startup sweeper against a clustered database.
