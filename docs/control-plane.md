# Distributed Operator design

**Status** — proposal with an executable placement example. Today one Operator process owns a database, its runtime, its routes and its background jobs. S3 makes an archive portable, but starting multiple instances against the same database is unsafe. In particular, boot recovery in `SnapshotsService.onModuleInit` currently resets all unfinished captures. Replace that logic before adding a second writer.

## Responsibilities

```mermaid
flowchart LR
  Client -->|API, signed HTTPS, WSS| CP[Operator control plane]
  CP -->|ownership and reservations| DB[(MongoDB replica set)]
  CP -->|short-lived routes and progress| Redis[(Redis)]
  WA[Operator worker A] <-->|outbound mTLS session| CP
  WB[Operator worker B] <-->|outbound mTLS session| CP
  WA --> DA[Local runtime and pinned volume A]
  WB --> DBB[Local runtime and pinned volume B]
  WA -->|scoped object transfers| S3[(Private object store)]
  WB -->|scoped object transfers| S3
```

Ship the same binary with three roles. Standalone keeps the current behavior. A control plane runs the public API, authorization, ingress, scheduler, quotas, TTL decisions and durable reconciliation. A worker runs the runtime provider, local network policy, cache, disk checks and execution streams. Workers have no public listeners, database credentials, ingress signing secrets or general bucket access. The control plane has no Docker socket. Keep local sandbox bridge addresses on their own workers.

A worker enrolls with a unique, revocable certificate bound to its stable worker ID and pool. Each boot gets a new incarnation ID. A multiplexed outbound mTLS connection carries heartbeats, typed commands and bounded streams. API keys stay at the control plane. A job identifies the tenant, sandbox, request ID, worker incarnation, generation, expiry, image digest, network policy digest and resource limits. A worker rejects assignments outside its pool or limits. Never accept a raw Docker configuration or a host path from a client.

## Storage and placement contract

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
