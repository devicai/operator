# Offline snapshot migration

Use this tool with a **frozen copy** of a standalone archive directory and its MongoDB catalog. It also exports the latest committed S3 generations into a fresh standalone installation after users have made changes. Each run builds a new snapshot catalog. Keep the source, recovery generations and a complete database backup until the destination has been tested. MongoDB remains essential for permissions, metadata and environment variables.

Only the snapshots collection is transferred. Provision the rest of the service separately. The tool does not move running containers, credentials for infrastructure, Redis, worker leases, historical revisions, other collections or image layers. It never switches traffic. Never run two writers against the same snapshot objects.

## Before copying

1. Drain sessions and background captures, stop the writer and take a consistent backup. For a rehearsal use a separate immutable copy. Isolate the destination database, volumes, network, Docker cleanup jobs and API. Do not start the destination before publication. Disable auto-start traffic, scheduled tasks and external integrations during a rehearsal.
2. Use Node 24, install the locked dependencies and run `yarn build`. Keep the working directory and scratch storage private. Allow space for the largest compressed file on the machine running the tool and the complete catalog on standalone storage. Use a case-sensitive filesystem.
3. Preload and check the same trusted images on each Docker worker. Get their full Docker image IDs with `docker image inspect --format '{{.Id}}' IMAGE`. An OCI index digest can differ from a Docker image ID. For locally built images, transfer a trusted Docker export and check the loaded ID. Keep the tag used by the catalog, including the configured browser image.
4. Configure `runtime.docker.images.pinnedIds` with every exact snapshot base reference as a key and its full Docker ID as the value. Supply the same map to the migrator and the destination workers. A configured base must already be present with the approved ID. Docker starts it by ID. The image allowlist is still enforced. Unmapped references keep the existing Docker behavior outside migration.
5. Give the CLI a private Operator YAML file via `MIGRATION_CONFIG`. It needs the pins and `snapshots.s3` enabled in **both** directions. Use a dedicated private bucket and prefix per destination, server-side encryption, TLS and credentials supplied through environment references. The prefix may contain letters, numbers, underscores, dashes and internal slashes. Grant read and upload access for the forward copy and read access for the reverse copy. The CLI has no need to delete existing objects. Account for object storage, uploads, verification reads and network charges.
6. Disable standalone image caching, live commits and hot pool on distributed roles. Set `snapshots.s3.requireRemote: true` on the controller to reject new explicit worker-local placements. Existing pinned artifacts require a separate export. On a rollback start standalone with S3 disabled.

## Environment

| Variable | Meaning |
| --- | --- |
| MIGRATION_SOURCE_URI | Read-only Mongo URI with explicit database name for snapshots and sandboxes |
| MIGRATION_TARGET_URI | Mongo URI with a different, empty database name, restricted to the new database. Needs list, create, index, read, write and rename within it |
| MIGRATION_ARCHIVES | Absolute local path of the source snapshot directory on upload, or a new, nonexistent output directory on download |
| MIGRATION_RUNTIME_DIR | Absolute path where the destination Operator sees its snapshot volume, for example `/root/.devic-sandbox/snapshots` |
| MIGRATION_CONFIG | Path to the private YAML described above |

## Prepare and publish

```sh
node dist/migration/cli.js to-s3 plan
node dist/migration/cli.js to-s3 stage "$PLAN"
node dist/migration/cli.js to-s3 apply "$PLAN"
```

Review the counts and set `PLAN` to the `plan` fingerprint from the JSON report. Planning reads the source and checks the target without writing. For uploads it also reads every archive, checks the codec, tar stream, file identity, size and any stored SHA-256. Download planning validates the catalog and object pointers. Full object reads happen on apply. By default any failed snapshot blocks the run. To explicitly leave out an independently reviewed number of historical failures, pass the same `--skip-failed=N` on every invocation. Nonterminal records, unresolved owners and incomplete saves block migration.

Staging is optional. It uploads unique objects, verifies every new upload by a full GET and keeps receipts in the private `operator_migration` collection without publishing a catalog. Keep exclusive control of this collection and the destination prefix. For an incremental transfer, stage a frozen copy first. After draining writers, replace the copy with a fresh consistent export at the same path and database name. Repeat `plan` and use the new fingerprint for `apply`. A removed snapshot has no row in the new catalog. Changed versions receive new keys. Retain the source backup and review unused staged objects separately. Never apply a blanket expiration policy to an active prefix.

### Reusing a verified upload

The migrator always hashes the local compressed bytes again. Within the same migration scope, it can reuse a tar inspection when the snapshot ID, logical version, SHA-256, byte length and codec match a previously inspected upload. The complete source catalog is still read and checked, including changes to permissions and links. A new private upload copy is hashed against the inspected source before transfer.

For versioned storage, the initial verification records the S3 version ID returned by the full GET. On reuse, a HEAD on the **current key** must report the same non-null version ID and byte length. ETags alone never qualify. Missing version IDs, changed versions and older receipts require a full GET and SHA-256 check. Failed requests and invalid bytes block publication. New writes from Operator and reversals to standalone always use full readback. The migrator never changes bucket versioning or retention. Review storage costs and the cleanup policy for noncurrent versions before enabling versioning separately.

Use the JSON report to measure the incremental transfer. `reusedInspections` counts skipped tar scans. `verifiedVersions` counts successful HEAD matches. `uploadedBytes` and `readbackBytes` count compressed payload bytes sent and read back for verification in the forward run, excluding retries and HTTP overhead. The local SHA-256 pass, draining, backup and application tests still take time.

Apply verifies the projected BSON in a staging collection and rechecks source catalog and file identities. A single MongoDB collection rename publishes the catalog with replacement disabled. Source versions, optional missing version fields, permissions, extensions, links, effective directories and deletion lists are preserved. Ownership and machine-local cache references are discarded. The private ledger records base IDs, hashes, versions and artifact identities. Protect this database like the source.

## Reverse after writes

Drain the new writer and freeze a **current** backup of its catalog. Use the same S3 store as that writer. Swap the source URI to the frozen distributed copy, provide a new target database and set a new archive output directory. Review the latest generation of every snapshot, including additions and removals.

```sh
node dist/migration/cli.js to-local plan
node dist/migration/cli.js to-local apply "$PLAN"
```

Every object is checked against its length and SHA-256, copied to a fresh directory and reread. Mount that directory at the configured runtime path. Check the published count, restore every generation in isolation and test linked saves, expiry, browser sessions and ingress before switching traffic.

## Interrupted runs

Keep the writer stopped until the outcome is known. A network failure during rename can leave a published catalog. Check the target collections directly. Never replace a published destination. A target containing only upload receipts can be resumed with a fresh plan. If the private staging collection remains or a rollback directory is incomplete, preserve the evidence and retry with a new destination. Review abandoned objects and old backups before removing anything.

## Local integration test

On a dedicated Docker daemon preload `mongo:7`, `redis:7-alpine`, `quay.io/minio/minio:latest` and `node:22-slim`. Run `node test/integration/snapshot-migration.live.cjs` after building. The test uses six snapshots, including the Node binary from the local image for a multipart upload. It checks versioned and unversioned receipts, changed access policy, additions, updates, removals and same-size corruption. It saves twice on stop and once on TTL expiry, then restores all six through HTTP with S3 disabled.
