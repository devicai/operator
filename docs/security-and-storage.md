# Operating private sandboxes

## Signed access

Keep the API listener on a private network behind an authenticated backend. Only that backend should supply tenant extension headers. Keep Docker, MongoDB and Redis private. Terminate TLS at a trusted edge on a domain dedicated to sandbox applications, separate from the control UI. Restrict the plain HTTP proxy listener to this edge. Disable CDN caching and redact the query string, Cookie and Set-Cookie at the edge, including traces and error reports.

```yaml
auth:
  enabled: true
  strategy: api-key
  apiKeys:
    - name: backend
      key: ${SANDBOX_API_KEY}
ingress:
  enabled: true
  access: signed
  wildcardDomain: preview.example.org
  publicScheme: https
  signingSecret: ${OPERATOR_INGRESS_SIGNING_SECRET}
  tokenTtlSeconds: 300
```

Generate each secret independently from at least 32 random bytes. Signed ingress requires API key authentication. A missing secret, a shared API and signing key, an unsupported authentication strategy, a TTL outside 1–3600 seconds or direct Docker host port publishing prevents startup. Disabled ingress stays disabled. When ingress is enabled, links default to public unless the instance or a resource requires signing. The [link hierarchy](../README.md#signed-sandbox-links) applies on workers and standalone hosts.

The backend sends an authenticated POST with the same scope headers as a resource lookup. The response contains `url` and `expiresAt` and has `Cache-Control: no-store`. Keep the result out of logs. The stable `publicUrl` field never contains credentials.

| Request | Scope |
| --- | --- |
| `POST /api/v1/sandboxes/:id/signed-url` | One running, published sandbox. Expires with that identity even when a successor inherits its hostname. |
| `POST /api/v1/snapshots/:id/signed-url` | One snapshot and hostname. Allows its linked owner and automatic wake-up when enabled. Reassigning a slug does not transfer access. |

The URL grants bearer access to **all paths and methods** of that application's hostname until expiration. It can be shared and replayed during that window. Invalidate all outstanding grants by rotating the signing secret and restarting the proxy. The browser exchanges `operator_token` for a secure host-only HttpOnly cookie and receives a 303 redirect to a clean path. HTTP clients must retain cookies on redirects. WebSocket clients can use the cookie or pass the query token on the upgrade. The proxy checks expiry on every request and closes upgraded sockets at expiry. A request already in progress may finish. The application receives neither the reserved cookie nor the URL token.

The terminal is a separate private API service. Enable API authentication even when preview ingress is disabled. Browser applications cannot add arbitrary handshake headers to the native WebSocket constructor. The bundled frontend uses REST for commands.

## Traffic rules

```yaml
traffic:
  ingress: ['192.0.2.0/24', 'office.example.org', '2001:db8::1']
  trustedProxies: ['198.51.100.2']
  egress: ['api.example.org', '203.0.113.8']
  firewallImage: operator-network:local
```

Rules apply to the entire instance. Omitting a list leaves that direction unrestricted. An empty list denies new traffic in that direction. Ingress restrictions and signed access are cumulative. The ingress list covers the embedded preview proxy only. Restrict the API, terminal and any microVM host forwarding at the host firewall.

**Inbound.** Operator resolves configured names at proxy startup and matches source IPs, including IPv6. It walks X-Forwarded-For from right to left only behind explicitly trusted IPs or CIDRs. Configure the edge to replace or append the real client IP. Use narrow proxy ranges. Never use a request's Host header as proof of the caller's identity.

**Outbound.** Build the trusted helper on each Docker worker before enabling egress filtering.

```sh
docker build -t operator-network:local security/network
```

Pin the reviewed helper by immutable image ID in production. Keep this image under operator control. It owns a fresh network namespace, installs default-drop rules and signals readiness before the workload starts. Only the helper receives NET_ADMIN. The workload drops all capabilities and runs with no-new-privileges. The helper allows local loopback, established replies and the configured preview TCP port when ingress is enabled. Reserve an additional 32 MiB memory limit and one bridge per networked sandbox. No changes to the host firewall are required. If the helper fails, creation fails. Validate namespace sharing with the chosen OCI runtime before enabling this feature. The integration checks used Docker with runc. Microsandbox configuration rejects this egress feature.

Outbound rules accept IPv4 addresses, CIDRs or exact names. Names are resolved once per creation on the host and pinned in the sandbox hosts file. Non-public results require explicit IP entries. IPv6 and link-local metadata access remain disabled. This is IP filtering across all ports. An allowed IP can host several services or domains. Use a dedicated authenticated application proxy for protocol or hostname enforcement. Recreate existing sandboxes and drain prewarmed sessions after changing rules or DNS. A sandbox using `networkPolicy: deny-all` stays offline on restore. Older snapshots that never stored a policy need review before being restored.

## Snapshot storage

During a restore, GNU tar running as UID 0 with no effective Linux capabilities and `NoNewPrivs` enabled uses `--no-same-owner`. In this profile newly extracted files can belong to the extracting user even if the archive records another user or group. Check applications that depend on specific file ownership before migrating. This applies to workdir and full snapshots, including streamed restores. It leaves the stored archive intact. Other profiles and tar implementations keep their existing behavior. Extraction failures still abort the restore.

Local storage remains the default. To place new archives in a private S3-compatible bucket, configure the following block and use a dedicated bucket or prefix per installation.

```yaml
snapshots:
  compression: zstd
  s3:
    enabled: true
    bucket: ${OPERATOR_S3_BUCKET}
    region: ${OPERATOR_S3_REGION:-us-east-1}
    endpoint: ${OPERATOR_S3_ENDPOINT:-}
    prefix: snapshots
    forcePathStyle: true
    accessKeyId: ${OPERATOR_S3_ACCESS_KEY_ID:-}
    secretAccessKey: ${OPERATOR_S3_SECRET_ACCESS_KEY:-}
  imageCache:
    enabled: true
    maxTotalBytes: 10737418240
    commitLive: false
```

Use HTTPS except for a loopback test endpoint. Omit the endpoint to use AWS regional endpoints. Use `forcePathStyle: false` for virtual-hosted providers. Omit both credentials to use the AWS SDK credential chain, or supply both plus an optional `sessionToken`. Grant read, write, delete and multipart abort permissions only for the chosen prefix. Enable bucket encryption, block public access and set a lifecycle rule for incomplete multipart uploads. Keep the bucket and endpoint stable while referenced by snapshots.

Creation, ZIP import and linked saves upload immutable objects. MongoDB publishes the object key, size and SHA-256 with the snapshot metadata. An unsuccessful upload cannot replace the last committed version. A successful linked save retires the previous object after updating MongoDB. Deletion remains retryable if object storage is unavailable. Reconcile orphan objects against MongoDB after interrupted writes or failed cleanup. Back up MongoDB and the bucket together. The database holds runtime settings and filesystem deletions that the archive alone cannot recover. An existing local snapshot moves on its next successful archive save. Enabling S3 does not bulk migrate historical files. Keep S3 enabled until all remote snapshots are migrated or removed.

Remote mode requires `commitLive: false` so a successful save always has a portable archive. A matching local image skips download and extraction. Cold restores overlap the download with container creation, verify length and digest before extraction, and share one temporary file between concurrent readers. The last reader removes the file. Budget scratch space for parallel captures and cold reads. The existing disk meter covers local snapshot paths only. Monitor the bucket, transient disk usage and Docker image cache separately.

### Portable full snapshots

The Docker image includes a Go helper for full snapshots, including isolated browser sessions. When developing from source, build it for the machine running Operator and restart the service.

```sh
mkdir -p bin
(cd native/snapshot && go test ./... && go build -o ../../bin/operator-snapshot .)
```

The worker freezes a running container for its Docker commit and compares stopped exports against the original base image. No application is started in the export containers. Plan for a scan of the merged filesystem, worker-side compression, a bounded in-memory base index and scratch space for one large file per export. Keep the original base available. External volumes, unsupported entry types or attributes, and incomplete streams fail the capture. The export currently accepts up to 32 GiB of tar input, 500,000 included entries and 20,000 deletions. The existing exclusions for volatile paths and configured caches apply. Workdir captures still use guest tools. Browser full snapshots require a rebuilt native helper on the worker. Update workers before controllers. The only allowed browser mount is the private tmpfs at `/run/devic-browser`. Neither the Docker commit nor the archive includes its contents. A restore recreates regular browser downloads in `/workspace` under the browser UID with no additional capabilities. A worker reporting support must complete the export or report an error.

A successful local commit makes the new image available immediately. While `tarballVersion` trails `persistVersion`, keep the image and its base on this host. Do not run external image pruning during this period. For pre-commit records without a tarball version, the original archive is current. The standalone service checks for interrupted exports at startup and every 30 seconds. Failures back off to one hour. Alert on `archiveState=recovery_required` after three failures and check image identity, available storage, unsupported metadata and the original base before retrying. Automatic attempts continue. The current file and one previous local generation can coexist, so allow space for both and the next capture.

A verified local archive has a byte count and SHA-256. A successful export only advances the pointer if the source, version, writer and attempt still match. A local commit alone cannot survive loss of the host. Distributed saves still require journal publication and verification of the remote artifact. Keep the worker until the save completes.

### Other capture paths

Docker streams guest captures and root restores. For guest captures gzip runs in the sandbox and zstd uses host CPU. Non-root restores retain a seekable archive for permission checks. Other runtime providers keep the existing staging path. ZIP imports also enforce `uploads.maxExpandedSnapshotMb` and `uploads.maxSnapshotEntries` before repacking.

### Local measurements

Docker Desktop, runc, Linux arm64 container, Node 24, 1 CPU, 256 MiB. A full snapshot contained 32 MiB random bytes and 32 MiB zero-filled files. Six alternating runs per variant used the same local base image. Each restore included a fresh container start and archive replay. File hashes were checked. No S3, application startup or image cache was included. Medians in milliseconds follow.

| Codec | Save with staging | Streamed save | Start with staging | Streamed start |
| --- | ---: | ---: | ---: | ---: |
| gzip | 1847 | 1769 | 1165 | 819 |
| zstd | 747 | 449 | 665 | 522 |

The streamed zstd archive was about 2.2 KiB larger on this sample. The staged path used the existing zstd CLI at level 9. The streamed path avoids both raw tar files during capture and root restore. Measure representative workloads on the target runtime, especially non-root restores, before selecting a codec.

## Isolation checklist

Run untrusted workloads on dedicated, patched workers. Prefer a separate guest kernel for stronger tenant isolation. Keep runtime sockets, cloud credentials and host mounts outside the guest. Restrict images to reviewed repositories and immutable digests, set memory, process and disk caps, and validate seccomp and AppArmor on each host. An explicitly configured invalid seccomp file now prevents startup. See [runtime hardening](../security/README.md) and [the multi-host design](control-plane.md). These controls reduce exposure. They cannot guarantee containment of every kernel or runtime vulnerability.


## On-demand Docker startup

When Docker confirms a running root container with the requested absolute working directory, no mounts and a writable root filesystem, a restore can rely on Docker's working directory creation. Streaming extraction checks the UID inside the same process before running tar. The browser, non-root restore paths and worker cache health checks retain their separate setup. An existing directory alone does not establish write access for a different UID.

Set `snapshots.parallelIngress: true` to try overlapping local proxy attachment and Docker startup in standalone mode. This requires a containerized proxy on a dedicated sandbox bridge. It skips browser, filtered egress, denied network and hot reserve paths. The optional connection follows configured Sysbox profile checks. It does not publish an HTTP route. Normal publication waits for restoration, applies ownership and link rules, and retries an unsuccessful early connection. The default is false.

See [restore measurements and distributed cache policy](control-plane.md#on-demand-restore-policies).
