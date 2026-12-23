# Operator

Operator is Devic's open-source sandbox orchestration layer for ephemeral, secure code execution environments.

Two pluggable runtime backends are supported:

- **[microsandbox](https://github.com/nichochar/microsandbox)** — libkrun microVMs with their own kernel. Strongest isolation. Requires `/dev/kvm` on the host (bare metal, dedicated server, or VPS with nested virtualization).
- **Docker** — runs each sandbox as a Docker container. No KVM required. For production use, the host should have [`sysbox-runc`](https://github.com/nestybox/sysbox) installed. Choose the Docker runtime explicitly in the worker configuration.

The runtime is selected via `runtime.type` in `config.yml` and can be swapped at any time without changing application code, schemas, or API surface.

## Features

- **Sandbox Lifecycle** — Create, stop, destroy lightweight microVMs with configurable TTL
- **Command Execution** — Run commands inside sandboxes with CWD tracking and environment variables
- **File Operations** — Read and write files inside running sandboxes, with upload/download support
- **Snapshots** — Stream gzip or zstd archives, store locally or in S3, restore linked sessions or fork independently
- **Profiles** — Reusable configuration templates (image, resources, env vars, init scripts, ports)
- **Interactive Terminal** — WebSocket-based terminal with streaming stdout/stderr
- **MCP Server** — Built-in HTTP MCP server exposing sandbox tools for AI agents
- **MCP Profiles** — Scoped access control for MCP sessions
- **TTL Management** — Auto-expiration with configurable TTL, extend-on-demand, and linked snapshot auto-persist
- **Binding System** — Associate sandboxes with external identifiers (threads, sessions)
- **Extension System** — Config-driven multi-tenancy (no code changes needed for Devic integration)

## Quick Start

### Prerequisites

- Node.js >= 24
- MongoDB
- Redis
- Either:
  - [microsandbox](https://github.com/nichochar/microsandbox) runtime, **or**
  - Docker daemon (with `sysbox-runc` installed for production-grade isolation — see [Runtime backends](#runtime-backends))

### 1. Install

```bash
yarn install
cd frontend && yarn install && cd ..
```

### 2. Configure

```bash
cp config.example.yml config.yml
# Edit config.yml with your database URIs
```

### 3. Run (development)

```bash
# Start infrastructure locally (if needed)
docker compose --profile infra up -d

# Start backend
yarn start:dev

# Start frontend (separate terminal)
cd frontend && yarn dev
```

### 4. Run (Docker)

```bash
# Full stack with local infrastructure
docker compose --profile infra up

# Or just app + frontend (external infrastructure)
docker compose up
```

Backend: http://localhost:3200
Frontend: http://localhost:5174
API Docs: http://localhost:3200/api/v1/docs
MCP: http://localhost:3200/api/v1/mcp
Terminal WS: ws://localhost:3200/ws/terminal

## Configuration

All configuration is in `config.yml`. Environment variables are supported via `${VAR:-default}` syntax.

| Section | Description |
|---------|-------------|
| `server` | Port, base path, CORS |
| `database` | MongoDB connection URI |
| `redis` | Redis connection URL |
| `defaults` | Default image, CPUs, memory, TTL — applied to any backend |
| `runtime` | Selects the backend (`microsandbox` or `docker`) and its options |
| `mcp` | MCP server (enabled, path) |
| `extensions` | Dynamic entity scoping (for multi-tenancy) |
| `auth` | API key authentication for REST and terminal |
| `ingress`, `traffic` | [Signed preview URLs and traffic rules](docs/security-and-storage.md) |
| `snapshots` | [Archive storage, compression and image cache](docs/security-and-storage.md#snapshot-storage) and [offline migration to and from S3](docs/snapshot-migration.md) |
| `webhooks` | Event-driven HTTP callbacks |
| `resourceLimits` | Module-wide caps for total RAM, snapshot disk usage and per-sandbox disk |

### Sandbox defaults

Applied when a `POST /sandboxes` or `POST /snapshots/:id/restore` request omits the corresponding field. Shared by both runtime backends.

```yaml
defaults:
  defaultImage: node:24
  defaultCpus: 1
  defaultMemoryMib: 256
  defaultTtlSeconds: 1800    # 30 minutes
  maxTtlSeconds: 7200        # 2 hours max
  ttlCheckIntervalMs: 30000  # Check every 30s
  autoExtendWindowSeconds: 30  # Renewal window for autoExtend sandboxes
```

> The legacy block name `microsandbox:` is still accepted for backwards compatibility — it is read as `defaults:` if `defaults:` is missing.

#### Keeping a session alive (`autoExtend`)

A sandbox expires on a fixed deadline, which cuts an agent off mid-task whenever
the work outlasts the TTL it was created with. Pass `autoExtend: true` on
`POST /sandboxes` (or on the `create_sandbox` MCP tool) to make the sandbox
renew itself while it is being used:

```json
{ "ttlSeconds": 1800, "autoExtend": true }
```

Any command, file read, file write, directory listing, upload or download arriving in the last
`autoExtendWindowSeconds` (30s by default) before `expiresAt` pushes the expiry
forward by another full `ttlSeconds`. Actions arriving earlier cost nothing —
the sandbox already has time left — so a busy session is renewed roughly once
per TTL rather than on every call.

What it deliberately does not do:

- **Outlive `maxTtlSeconds`.** The ceiling still applies, measured from when the
  sandbox started serving its owner (the hot-pool claim, when there was one).
  The final renewal is clamped to it, and past it the sandbox expires normally
  no matter how busy it is.
- **Keep an idle sandbox alive.** No activity in the window, no renewal.
- **Fail your request.** Renewal is best-effort: if it cannot happen, the
  command or file operation still runs.
- **Cover the WebSocket terminal.** Terminal traffic talks to the runtime
  directly and does not renew the sandbox.

`GET /sandboxes/:id/status` reports `autoExtend` alongside `remainingSeconds`,
and each renewal is logged. `POST /sandboxes/:id/extend-ttl` remains available
for explicit, caller-driven extensions.

### Runtime backends

```yaml
runtime:
  type: microsandbox          # microsandbox | docker

  # Only consulted when type=docker
  docker:
    socketPath: /var/run/docker.sock
    runtime: sysbox-runc      # sysbox-runc | runc
    network: bridge           # used when networkPolicy=allow-all
    hardening:
      dropAllCaps: true
      noNewPrivileges: true
      readOnlyRootfs: false   # most workloads (apt, npm install) break with this
      seccompProfile: default
      pidsLimit: 512
```

#### When to pick which

|                              | `microsandbox`                                | `docker` (sysbox-runc)                         | `docker` (runc)                          |
| ---------------------------- | --------------------------------------------- | ---------------------------------------------- | ---------------------------------------- |
| Isolation level              | microVM with dedicated kernel                 | hardened container, virtualised /proc + /sys   | standard container, kernel shared        |
| KVM required                 | **yes**                                       | no                                             | no                                       |
| Snapshots                    | tar archive of the workdir                    | tar archive of the workdir                     | tar archive of the workdir               |
| Memory / CPU caps            | enforced by libkrun                           | cgroup v2 (`--memory`, `--nano-cpus`)          | cgroup v2 (`--memory`, `--nano-cpus`)    |
| Workload compatibility       | 100 % (real Linux)                            | ~99 % (DinD, systemd OK)                       | 100 %                                    |
| Use against untrusted code   | recommended                                   | recommended                                    | only after additional hardening          |

#### Installing `sysbox-runc` on the host

Use a maintained Sysbox CE package for the host OS and architecture. Check the
[release notes and SHA-256 sums](https://github.com/nestybox/sysbox/releases/tag/v0.7.2)
before installation. After installation, check that Docker lists `sysbox-runc`
with `docker info`. Changing the host runtime can affect every container on the
machine. Drain active workloads and verify their saved data first.

#### Sysbox application mode

On a dedicated, drained worker, set `runtime.docker.hardening.sysboxApplicationMode`
to `true` for application workloads. This option is off by default. It requires
`sysbox-runc`, AppArmor, Docker's default seccomp profile, `dropAllCaps`,
`noNewPrivileges` and a positive PID limit. The setting is per container and
leaves the host daemon configuration unchanged.

Operator reserves `SYSBOX_*` environment variables, checks Docker's merged
configuration before startup and applies the profile to the temporary helper
used for full snapshots. The helper runs offline. An incompatible helper
aborts the save. Legacy containers with a different profile cannot reconnect
or restart through this worker. Finish pending saves, resolve parked disks and
drain the hot pool before switching. Recreate the pool after switching.
Test workloads that use nested containers, system services, privileged package
installation or browser automation before rollout.

Verify the effective process policy on each new host image. Docker configuration
alone cannot confirm that a runtime version enforces it. With Node.js 24 and
the `node:24`, `mongo:7` and `redis:7-alpine` images available locally, run the
following on an isolated test worker with the default AppArmor profile.

```bash
npm run build
OPERATOR_QA_SCOPE=full OPERATOR_QA_SYSBOX_APPLICATION=1 \
  node test/integration/snapshot-ownership.live.cjs
```

The test checks remapped root, empty effective and bounding capability sets,
no new privileges, seccomp filtering, AppArmor enforcement and absence of the
Docker socket on new and restored sandboxes. Confirm the application itself
also works before admitting traffic. To roll back, drain the worker again,
restore the prior configuration and recreate its pool. Existing containers
retain the settings used to create them.

#### Hardening flags

Review these settings under `runtime.docker.hardening` in `config.yml` for each host.

| Flag               | Default   | Effect when enabled                                                                  |
| ------------------ | --------- | ------------------------------------------------------------------------------------ |
| `sysboxApplicationMode` | `false` | Require the per-container Sysbox application profile described above. |
| `dropAllCaps`      | `true`    | Ask Docker to drop all Linux capabilities. Verify on the selected runtime. |
| `noNewPrivileges`  | `true`    | Sets `--security-opt=no-new-privileges`. Stops setuid escalation inside the sandbox. |
| `readOnlyRootfs`   | `false`   | `--read-only`. Useful for ephemeral execution; breaks `apt`, `npm install`, `pip install`. Tmpfs mounts for `/tmp` need to be added if enabled. |
| `seccompProfile`   | `default` | Path to a seccomp profile, or `default` to use Docker's default profile.             |
| `pidsLimit`        | `512`     | Maximum number of processes allowed inside the sandbox.                              |


### Resource Limits

Module-wide hard caps that protect a single host from being exhausted by runaway sandbox or snapshot creation. Limits are aggregated **globally** across all tenants/extension scopes — they are a host-level guardrail, not per-customer quotas.

```yaml
resourceLimits:
  # Sum of memoryMib across sandboxes in pending/creating/running/stopping state.
  # New sandboxes (and snapshot restores) are rejected with HTTP 400 when the
  # projected total would exceed this value.
  maxTotalMemoryMib: 8192            # 8 GiB
  # Real on-disk usage of snapshot tarballs (measured via fs.stat, not the DB
  # `sizeBytes` cache). New snapshots are rejected once total usage reaches
  # this value.
  maxTotalDiskBytes: 21474836480     # 20 GiB
  # Disk a single sandbox may write on top of its image before it is stopped.
  # Counts the container's writable layer only — the image is shared between
  # sandboxes, so it is not charged to any of them.
  warnSandboxDiskBytes: 3221225472   # 3 GiB — flagged, not touched
  maxSandboxDiskBytes: 8589934592    # 8 GiB — stopped
```

#### Per-sandbox disk

`maxTotalDiskBytes` bounds snapshot storage only. What a sandbox writes while it runs — a `pip install`, a model download, a build cache — lands in the container's writable layer, which nothing measured before: a single sandbox could fill the host and take every other service on it down with it.

Usage is sampled every `maintenance.sandboxDiskCheckIntervalMs` and recorded on each sandbox as `diskBytes` / `diskCheckedAt`, so growth is visible in the API and the UI before anything is enforced. A sandbox that reaches `maxSandboxDiskBytes` is stopped through the regular stop path — persisted to its snapshot if linked, unpublished from ingress — and marked `stoppedReason: 'disk-limit'`, so the owner finds a stopped sandbox with an explanation rather than a vanished one.

This is a **reactive** cap, not a kernel quota: a sandbox can overshoot between two samples. A hard cap needs `--storage-opt size=`, which Docker honors only on overlay2 over XFS mounted with `pquota`; on ext4 the daemon rejects it outright. Set both thresholds to `0` (or omit them) to disable the accounting entirely.

#### Background job cadence

Every periodic job reads its interval from config, so a busy host and a laptop can be tuned differently without a rebuild. Omit the block for the defaults shown:

```yaml
maintenance:
  containerSweepIntervalMs: 300000   # reconcile runtime <-> database
  containerSweepGraceMs: 600000      # never reclaim a container younger than this
  sandboxDiskCheckIntervalMs: 60000  # per-sandbox disk sampling
  networkSweepGraceMs: 60000         # shields a network mid-create (ingress only)
  minIntervalMs: 5000                # floor, so a typo cannot busy-loop the daemon
```

The TTL reaper's own cadence stays where it always was, in `defaults.ttlCheckIntervalMs`.

#### What gets enforced where

| Endpoint | Limit checked | Rejection trigger |
|----------|---------------|-------------------|
| `POST /sandboxes` | `maxTotalMemoryMib` | Active RAM + requested `memoryMib` would exceed the limit |
| `POST /snapshots/:id/restore` | `maxTotalMemoryMib` | Active RAM + requested `memoryMib` (or snapshot default) would exceed the limit |
| `POST /snapshots` | `maxTotalDiskBytes` | Current on-disk snapshot bytes already meet or exceed the limit |
| _(background, every minute)_ | `maxSandboxDiskBytes` | A running sandbox's writable layer reached the cap — it is stopped, not rejected |

Rejections are surfaced as `HTTP 400 BadRequestException` with a descriptive message (e.g. `RAM limit exceeded: requested 1024 MiB + in-use 7680 MiB would surpass the configured maximum of 8192 MiB`). The check runs **before** any sandbox or snapshot is created, so a 400 means no side effects took place.

#### Disabling a limit

Each field is independent and optional:

- Omit the field entirely, **or** set it to `0` to disable that specific check.
- Omit the whole `resourceLimits` block to disable both.

```yaml
resourceLimits:
  maxTotalMemoryMib: 8192   # RAM ceiling enforced
  # maxTotalDiskBytes:      # disk check disabled
```

#### How each metric is computed

- **RAM (`memory.usedMib`)** — sum of `memoryMib` over `Sandbox` documents whose status is one of `pending`, `creating`, `running`, `stopping`. Treated as a *reservation*: the limit accounts for capacity the runtime could use, not what the sandbox currently allocates from RSS.
- **Disk (`disk.usedBytes`)** — `fs.stat` over each `Snapshot` document in `ready` status, summed live. The DB's `sizeBytes` field is only refreshed on snapshot creation/persist and drifts while linked sandboxes are running, so it is **not** used for limit accounting. Snapshots whose file is missing on disk count as `0` bytes — they don't block new creations even if the document still reports a size.

The frontend Snapshots page exposes both numbers side by side in the table footer (DB-reported total vs. real on-disk total) so the drift is visible.

#### Reading current usage

Live values are exposed via `GET /api/v1/usage` (see [Usage](#usage) below). The frontend polls this endpoint every 10 s and renders a progress bar above both the Sandboxes and Snapshots tables, plus per-row "RAM share" / "Disk share" columns.

## API Reference

### Sandboxes

| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/api/v1/sandboxes` | Create sandbox |
| GET | `/api/v1/sandboxes` | List sandboxes (with status filter) |
| GET | `/api/v1/sandboxes/:id` | Get sandbox |
| PATCH | `/api/v1/sandboxes/:id/ingress` | Change [link access](#signed-sandbox-links) for a running sandbox |
| POST | `/api/v1/sandboxes/:id/signed-url` | Issue a temporary link for this session |
| GET | `/api/v1/sandboxes/:id/status` | Get status with remaining TTL |
| GET | `/api/v1/sandboxes/by-binding/:bindingId` | Get sandbox by binding ID |
| POST | `/api/v1/sandboxes/:id/command` | Execute command |
| POST | `/api/v1/sandboxes/by-binding/:bindingId/command` | Execute command by binding |
| POST | `/api/v1/sandboxes/:id/stop` | Stop sandbox |
| POST | `/api/v1/sandboxes/:id/extend-ttl` | Extend TTL |
| GET | `/api/v1/sandboxes/:id/files?path=` | Read file |
| POST | `/api/v1/sandboxes/:id/files` | Write file |
| DELETE | `/api/v1/sandboxes/:id` | Destroy sandbox |

### Snapshots

| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/api/v1/snapshots` | Create snapshot from running sandbox |
| GET | `/api/v1/snapshots` | List snapshots (filter by `sandboxId`) |
| GET | `/api/v1/snapshots/:id` | Get snapshot |
| POST | `/api/v1/snapshots/:id/restore` | Restore sandbox from snapshot |
| PATCH | `/api/v1/snapshots/:id` | Set `slug`, `ingressAccess`, `autoRestart` and `startCommand` |
| POST | `/api/v1/snapshots/:id/signed-url` | Issue a temporary [snapshot link](#signed-sandbox-links) |
| DELETE | `/api/v1/snapshots/:id` | Delete snapshot |

#### Snapshot Restore Modes

The restore endpoint accepts a `linked` flag:

- **`linked: true`** (default) — Sandbox stays linked to the snapshot. On stop or TTL expiry, changes are automatically persisted back to the snapshot.
- **`linked: false`** — Fully independent sandbox (fork). The snapshot remains unchanged regardless of what happens in the sandbox.

#### Stable URLs and auto-restart

Restoring mints a new `sandboxId` every time, so publishing a sandbox under its
own id gives a URL that dies with the session — no good for a service someone
wants to link to. Instead, **a linked sandbox restored from a snapshot is published
under the snapshot's subdomain**:

```
PATCH /api/v1/snapshots/:id   { "slug": "my-app" }
    → https://my-app.sandbox.devic.ai
```

Without a slug the subdomain is derived from the snapshot id, so every snapshot
has a stable address with nothing to configure. The slug only makes it
memorable. Sandboxes not born of a snapshot keep being published under their own
id, exactly as before.

Because the address belongs to the snapshot, it can be served when nothing is
running: a visit to a dormant URL restores the snapshot and returns a waiting
page that polls `/__devic/status` and reloads when the service answers. With the
image cache that takes a couple of seconds.

The restore is **linked**, like any other: what gets served this way is an app
with users, and an unlinked sandbox would drop everything they wrote when its
TTL ran out. The snapshot is the thing that persists, so it is written back to
when the sandbox stops or expires. Note what that means — anyone who can reach
the public URL can change the snapshot through the app being served. It gets
`ingress.autoRestartTtlSeconds` rather than the usual default, since nobody
asked for that sandbox explicitly. Concurrent visits are deduplicated through a
Redis claim, so one page load starts one restore, not one per asset.

Linked has a consequence worth planning for: when a session expires, the sandbox
writes itself back, and a full capture of a multi-gigabyte snapshot runs for
minutes (plus a rebuild of its cached image). A visit arriving in that window
**waits** for the save rather than failing — the waiting page says what it is
waiting on and keeps its budget rolling. Restoring with `force` would serve the
version from before the save and then overwrite it with that older filesystem,
losing exactly the writes the save exists to keep.

Turn it off per snapshot with `{"autoRestart": false}`, or entirely with
`ingress.autoRestart: false`.

**Reachability does not live in Redis.** Docker puts each sandbox on its own
bridge network and `publish` joins *this* container to it — an attachment that
dies when the container is replaced. After a restart or a redeploy the routes
still resolve, but the addresses they name are no longer routable from here:
packets vanish and requests hang until the upstream timeout. Two things keep
that from stranding a sandbox:

- On startup, every running sandbox holding a subdomain is republished, which
  reattaches the network and refreshes its address.
- A route whose upstream cannot be connected to (refused, unreachable, or no
  answer within `CONNECT_TIMEOUT_MS`) is checked against the sandbox record:
  - **Sandbox gone or stopped** → the route is dropped and the address served
    as dormant, so the wake-up can replace it. This matters beyond restarts: a
    route that exists suppresses the wake-up, so a stale entry would otherwise
    keep the address dead until the sandbox expired.
  - **Sandbox running but silent** → the route stands and the visitor gets the
    waiting page, which reloads the moment anything starts listening. This is
    the normal state right after a restore, and replacing it would be wrong
    twice: it abandons a sandbox someone may be working in, and it leaves two
    linked sandboxes of one snapshot racing to write themselves back into it.

  An upstream that *accepts* the connection and then misbehaves still gets a
  plain 502 — that is the service's problem, not the route's.

**The subdomain belongs to the snapshot**, which means every sandbox restored
from it contends for one registry key and the last to publish wins. Two rules
keep that from turning into duplicate sandboxes:

- Releasing a route is a compare-and-delete: a sandbox only gives up the
  subdomain if the entry still names it. Otherwise an older sandbox expiring
  would take down the route its younger sibling is serving — and the next visit,
  finding no route, would restore a third.
- A wake-up **republishes a running sandbox of that snapshot** if there is one,
  and only restores when there is not. "No route" is an ambiguous signal: it can
  mean nothing is running, or that something is running and lost the address.

**A snapshot restores files, not processes**, so nothing listens in a freshly
restored sandbox unless the snapshot says what to start:

```
PATCH /api/v1/snapshots/:id   { "startCommand": "cd /workspace && npm start" }
```

It runs after every restore, detached and best-effort — a sandbox whose service
fails to start is still a working sandbox, and the waiting page reports that
nothing is listening rather than the restore erroring out. Output goes to
`/tmp/.devic-start.log` inside the sandbox.

Because it is launched detached, the shell reports success whether or not the
command goes on to start anything — a broken one is invisible until someone
visits the URL and gets a 502. So `PATCH` reads the command back and returns
what it found:

```json
{ "startCommandWarnings": [ { "code": "PGREP_SELF_MATCH", "message": "…", "fix": "…" } ] }
```

The command is saved either way; these are advisory. Three checks, each exact
rather than heuristic:

- **`SYNTAX_ERROR`** — the command is parsed with `sh -n`, the real shell
  parser, which reads without executing. Unbalanced quotes, an unclosed `if`.
- **`PGREP_SELF_MATCH`** — `pgrep -f PAT` searches whole command lines,
  *including the one of the shell evaluating it*, whose command line is the
  start command itself. The pattern is written right there, so it finds itself,
  the guard concludes the service is already up, and nothing starts — silently,
  with an empty log. This is not a matter of writing the pattern better:
  `"[n]ode app.js"` fails too, because `node app.js` is spelled out later in the
  same line. A restore always begins from a fresh container, so the guard has
  nothing to protect against; drop it, or test the port instead.
- **`PKILL_SELF_MATCH`** — same mechanism, worse outcome: it kills the shell
  running the command, so nothing after that point runs.

The same check runs at restore time and logs what it finds, tying the problem to
a specific sandbox.

It deliberately runs **after the filesystem is in place**, not through the
container entrypoint. A tarball restore creates the container, starts it, and
only *then* unpacks into it, so anything the snapshot changed about the boot
path has already been skipped by the time it lands — measured: the same snapshot
self-started from its image and did not from its tarball. Running it here is the
only point that behaves identically on both paths.

`initScript` is not this, and the split is by owner:

- **`initScript` belongs to whoever manages the environment** — a developer
  preparing a sandbox: installing packages, wiring credentials, laying out the
  workspace. It runs on `create` only (`sandboxes.service.ts:214`).
- **`startCommand` belongs to whoever consumes the snapshot** — typically the
  agent working inside it, which is the party that knows how its own service
  starts. It runs on every restore, including the ones a visitor triggers, where
  no init script is in play.

They can overlap: a session started through a caller that also runs an init
script will run both, and if each starts the same server the second one hits
`Address already in use`. Keep the service start in `startCommand` and leave
preparation to `initScript`.

#### Signed sandbox links

An upgrade keeps existing links **public**. With ingress enabled, the most
specific explicit setting wins. Use `inherit` to remove a resource override.

| Setting | Accepted values | Default |
| --- | --- | --- |
| Running sandbox or restore request, `ingressAccess` | `inherit`, `public`, `signed` | Inherit from its source snapshot, otherwise Operator |
| Snapshot, `ingressAccess` | `inherit`, `public`, `signed` | Inherit from Operator |
| Operator, `ingress.access` | `public`, `signed` | `public` |

For a gradual rollout, enable API key authentication and configure an
independent random secret of at least 32 bytes. Keep the existing wildcard
domain and TLS termination. Disable Docker host port publishing and restrict
the proxy listener to the TLS terminator. All replicas must share the same
settings. Apply the configuration to all of them before requiring tokens.

```yaml
auth:
  enabled: true
  strategy: api-key
  apiKeys:
    - name: backend
      key: ${SANDBOX_API_KEY}

ingress:
  enabled: true
  wildcardDomain: sandbox.example.com
  publicScheme: https
  access: public
  signingSecret: ${OPERATOR_INGRESS_SIGNING_SECRET}
  tokenTtlSeconds: 300
```

With this configuration, only resources set to `signed` require a grant.
Set `access: signed` to protect inherited links by default. Explicit `public`
overrides still work. Leave `signingSecret` out entirely on public-only
installations. Operator rejects requests to set `signed` without signing
configured. The lifetime can range from 1 to 3600 seconds.

Use **Link access** in the console or send an authenticated request to the
management API. The following example protects a snapshot and obtains a
temporary link for its next visit. Pass the API key only to the backend.

```http
PATCH /api/v1/snapshots/{snapshotId}
Content-Type: application/json
X-API-Key: <backend API key>

{"ingressAccess":"signed"}
```

```http
POST /api/v1/snapshots/{snapshotId}/signed-url
X-API-Key: <backend API key>
```

- The response contains `url` and `expiresAt`. A snapshot link can start
  a dormant snapshot when auto-restart is enabled. A sandbox link from
  `POST /api/v1/sandboxes/{sandboxId}/signed-url` only works for that running
  instance. Issuing a signed link for a public route returns 409.
- Set `ingressAccess` on create, snapshot import, restore or hot pool claim.
  A new snapshot is an independent resource. The console preselects `signed`
  when capturing a protected sandbox. API callers should specify `signed`
  explicitly to retain that protection under a public default.
- Change a running sandbox with `PATCH /api/v1/sandboxes/{sandboxId}/ingress`
  and the same JSON body. A restore that reattaches to an existing owner
  preserves its override. A conflicting explicit setting returns 409.
  Stopping the owner ends its override. Forks and claimed pool instances
  inherit from their source but have independent URLs. With signing enabled,
  an inherited fork whose source has been deleted requires a signed link.
- List and detail responses include `ingressAccess`, `effectiveIngressAccess`
  and `publicUrlRequiresToken`. Check the effective setting after a change.
  A running owner with its own override determines access to the shared URL.
  The stable `publicUrl` never contains a credential.

Operator checks the current policy in MongoDB on each HTTP request and
WebSocket handshake, including status polling and wake-up. A missing or
invalid grant on a protected route returns 403 before startup. The first
browser GET exchanges `operator_token` for a Secure, HttpOnly, SameSite=Lax
host cookie and redirects to the clean URL. Both the token and the cookie
are reserved and stripped before proxying. Exclude query strings and cookies
from edge logs and disable shared caching for the wildcard domain.

Treat the link as a bearer credential. Anyone holding it can reuse it until
expiry. A policy change applies to new requests and handshakes. Existing
connections stay open, with signed WebSockets closed at grant expiry.
Changing a route to public and back does not revoke unexpired grants.
Rotate the signing secret across all replicas to invalidate issued grants
on subsequent requests. Management API and terminal authentication remain
separate from link access.

#### Snapshot Image Cache

Restoring from a tarball costs time proportional to snapshot size, because the
archive is pushed into the new container and extracted there — single-threaded
gzip inside the sandbox's own CPU quota. Measured against a live instance:

| Snapshot | From tarball | From image |
|---|---|---|
| 0 MB | 3.0 s | ~2 s |
| 199.8 MB | 15–28 s | ~2 s |
| 760.9 MB | 65.1 s | ~2 s |

Enabling `snapshots.imageCache` pre-materializes each snapshot as a container
image, so a restore is a plain container create and no longer scales with size.

**The tarball remains the artifact of record.** Export, import and backups read
it, and the image is rebuilt from it after every capture. Deleting every cached
image costs start time and nothing else — restores fall back to the tarball,
which is the behaviour with the cache off.

Three properties are worth knowing before enabling it:

- **Disk.** An image stores its content uncompressed (that is why it starts
  instantly). Only the delta over the base image is charged to the cache, since
  the base is shared by every sandbox on the host regardless. Set
  `maxTotalBytes`; the least recently restored images are evicted to stay under
  it, and an image backing a live sandbox is never evicted. Independently of the
  cap, every five minutes the module drops images whose snapshot no longer
  exists — deleting a snapshot cannot always remove its image, because the
  daemon refuses while any container (even a stopped one) still references it.
- **Capture cost.** Each capture writes the tarball and then, in the
  background, rebuilds the image (~23 s for a 200 MB snapshot). Nothing waits
  on it: the snapshot is `ready` as soon as the tarball is.
- **Layer depth.** The image is always rebuilt from the ORIGINAL base image, so
  its depth is pinned at base+1 no matter how many times a linked snapshot is
  persisted. This is not an optimization but a correctness requirement: under
  `sysbox-runc` an image of 71 layers fails to start with an opaque OCI error
  while 70 starts fine (measured; the same images run under `runc`), and the
  failure surfaces only at the next restore.

A sandbox restored from a cached image records its base image in a container
label, so its own snapshots stay diffs against that base rather than against
the snapshot image it happened to boot from.

#### Saving a big snapshot

Capturing a large filesystem takes minutes — longer than most reverse proxies
will hold a request open. Two options keep that off the request path:

- `POST /api/v1/sandboxes/:id/stop` with `{"async": true}` — the sandbox goes to
  `stopping`, the response comes back immediately, and the save runs in the
  background. The container is torn down **after** the capture finishes; killing
  it mid-capture SIGKILLs the tar and loses the save. Add `{"save": false}` to
  close a session without keeping its changes.
- `POST /api/v1/snapshots` with `{"async": true}` — returns the `creating`
  document; poll `GET /api/v1/snapshots/:id` for the outcome.

While a save runs, the snapshot carries `saveState: "saving"` and its artifact
on disk is still the **previous** capture (captures write to a temp file and are
renamed into place, so a reader never sees a half-written tarball). Restoring
from it in that window is refused with `409 SNAPSHOT_SAVE_IN_PROGRESS` unless the
caller passes `force: true`, which starts from that last saved version and
accepts being out of sync with the save in flight. Stopping or destroying a
sandbox whose filesystem is being captured is refused the same way.

A capture also rebuilds the image cache, if enabled — scheduled only once the
tarball is renamed into place, so an image never publishes content that is not
yet the artifact of record.

#### One writer per snapshot

A **linked** restore (the default) takes ownership of the snapshot: the sandbox
writes its whole filesystem back on stop or expiry. Two of those on one snapshot
is a lost update by construction — neither save merges with the other, so the
later one erases whatever the earlier wrote, and nothing says so.

It is easy to end up with two without meaning to, because there are two
independent creators that cannot see each other: a visit to the public URL wakes
the snapshot from inside the ingress, while a caller starting a session restores
through the API. Observed on dev: two sandboxes of one snapshot forty-eight
seconds apart, both committing "15 layers" nine minutes apart, the second
discarding twenty minutes of the first's work.

So `POST /snapshots/:id/restore` with `linked` (the default) returns the sandbox
that already owns the snapshot rather than starting a second one, and sets
**`attachedToExisting: true`** in the response. The TTL you asked for is applied
to it if it is longer than what was left; it is never shortened, because the
other holder is still using it. Anything that cannot be changed on a running
container (cpus, memory) is logged as ignored rather than quietly dropped.

Restore with **`linked: false`** to fork instead. A fork never writes back, so
any number can run at once — that is the mode for "give me a scratch copy of
this".

Behind the rule, every linked sandbox records the `persistVersion` it descends
from. A save whose base the snapshot has since moved past is refused and written
to `metadata.lastSaveError` instead of overwriting the versions in between. That
should be unreachable now; it exists because the failure it guards against is
silent, and silent data loss is worth two defences.

#### Commit-based saves

`snapshots.imageCache.commitLive` changes what a save *is*. Instead of walking
the filesystem, tarring it, compressing it, copying it out and replaying it into
a fresh container to rebuild the image, the save seals the sandbox's writable
layer — which the runtime already holds — as the snapshot's image.

Measured on a 1.2 GB delta: **~115 s against 14.9 s**. Of the old 115 s, 83.8 s
was gzip and 29.5 s was rebuilding the image from the tarball just written; the
diff that decides *what changed* was never more than two seconds of it.

It also removes a window this design always had. The tarball path bumps
`persistVersion` when the artifact lands and rebuilds the image afterwards, so
for ~30 s `imageSourceVersion` trails, `isUsable()` says no, and every restore
falls back to replaying a tarball. A commit publishes the image and the version
it describes in one write.

Three things to know:

- **Layers stack once per session, not per save.** A second save inside one
  session replaces the top layer rather than adding to it. From a `node:24` base
  (8 layers) against the runtime's 70-layer ceiling that is ~61 sessions of
  headroom, and `consolidateAtLayers` rebuilds base+1 long before it matters.
  Consolidation rebuilds from the **original base image**, not with
  `docker export | docker import`: that flattens to one layer but shares nothing
  with the base, costing a full copy of it per snapshot.
- **The tarball stays the artifact of record** — export, backups and moving a
  snapshot between hosts all read it — but it is refreshed in the background,
  off the save path. Until it catches up, `tarballVersion` is behind
  `persistVersion` and that gap is the window in which the freshest copy exists
  only as a container image. The UI shows this gap. On standalone Docker with
  native capture, setting `snapshots.imageCache.consolidateAtTarballLag` to a
  positive integer forces the next save at that gap to write the archive
  synchronously. A limit of 2 allows gaps of 1 and 2, then requires a portable
  save. This can make that save slower. Omitting the setting keeps background
  refresh with a warning at 5. This limits versions, not elapsed time.
  A new linked session can inherit an in-flight export only when the image
  digest, generation, archive and export attempt still match and no save is
  active. Remote saves keep their existing journal.
- **Nothing here can lose a save.** A workdir snapshot, a runtime that cannot
  commit, a layer stack out of headroom, or an outright failure all fall back to
  the tarball path unchanged.

On a terminal save (stop, TTL expiry) the regenerable caches are deleted before
the layer is sealed — the tarball path filters them out of its file list and a
commit has no list to filter — and the container is allowed to freeze for the
commit, which under `docker commit` lasts essentially its whole duration
(measured 5.011 s of a 5.043 s commit). A save that leaves the session running
skips both.

Under `sysbox-runc` this rests on a property worth stating plainly, because
`docker diff` disagrees with it: a commit takes the **whole** writable layer.
Verified on the production host with ten markers written across `/usr`, `/etc`,
`/var`, `/root`, `/opt` and the workdir — `docker diff` reported three, the
writable layer held all ten, and the committed image restored all ten. The
sysbox mount points (`/var/lib/docker`, `/var/lib/containerd`, …) stay out of
the commit, so nested-runtime state is never dragged in.

#### Save failure protection

A linked sandbox is removed at close/expiry only after its snapshot save succeeds.
A failed, skipped or conflicting TTL save preserves the live disk and ownership
for a later retry. The sandbox stays protected from orphan cleanup; new operations
after its expiry are rejected with `SANDBOX_EXPIRING`. Failed synchronous closes
return `SNAPSHOT_SAVE_FAILED` (503), or `SNAPSHOT_SAVE_IN_PROGRESS` (409).
Asynchronous closes restore the sandbox to `running` after a save failure so TTL
can retry. An in-flight capture is not assumed to be a successful final save.

Monitor repeated save failures: a retained container consumes resources until
storage recovers or an operator recovers/discards the disk. An explicit
`save: false` is still a discard, and `force` can abandon a capture. This does
not provide durability against losing the sandbox host itself. A service crash
during an asynchronous close can leave `stopping` ownership requiring recovery;
that disk is retained, not automatically discarded.

For a real local stop/TTL/restore smoke with commit-based saving, see
[`test/manual/session-persistence-smoke.py`](test/manual/session-persistence-smoke.py).

### Sandbox Profiles

| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/api/v1/sandbox-profiles` | Create profile |
| GET | `/api/v1/sandbox-profiles` | List profiles |
| GET | `/api/v1/sandbox-profiles/:id` | Get profile |
| PATCH | `/api/v1/sandbox-profiles/:id` | Update profile |
| DELETE | `/api/v1/sandbox-profiles/:id` | Delete profile |

### Optional browser in a Docker sandbox

Build the image from the `browser/` directory, add its repository to the Docker image allowlist and set `browser.image` in Operator configuration. The example configuration reads `OPERATOR_WORKSPACE_BROWSER_IMAGE`. Use a trusted, immutable image reference for hosts managing authenticated sessions.

```sh
docker build -t operator-workspace-browser:v1 browser
```

Pass `{"browserEnabled":true}` to `POST /api/v1/sandboxes` or to the MCP tool `create_sandbox`. The default is false. In the console, select **Enable browser navigation** in **New Sandbox**. The sandbox list shows enabled rows and supports filtering, also available via `GET /api/v1/sandboxes?browserEnabled=true`. Snapshots inherit the source capability. Restoring a protected snapshot requires its trusted base image.

Chromium starts on the first `browser` open. The browser and shell run as separate unprivileged Linux users in one container with a minimum 512 MiB memory limit. The `browser` and `run_command` MCP tools share `/workspace`. To upload, observe a file input, then call `browser` with `{"op":"upload","args":{"ref":1,"path":"report.pdf"}}`. Downloads appear in `/workspace` with a unique prefix. Each tool session has its own browser profile and private control socket in tmpfs.

Applications can integrate human sign-in through the host-only `POST /api/v1/sandboxes/:id/browser/control` endpoint. Set the same high-entropy `OPERATOR_BROWSER_CONTROL_KEY` on Operator and the trusted application backend and pass it in the `x-operator-browser-control` header alongside normal Operator authentication. Keep this credential outside the container and browser frontend. The trusted caller can take over the active tab in place with `take_control` and `{"owner":"<owner>","currentPage":true}`. For a new sign-in, supply an HTTPS `origin` with the owner. During manual control the ordinary browser tool is paused. The application can seal cookies for an authorized HTTPS origin and store their ciphertext. The private `seal_site` operation also captures local storage when called with `includeLocalStorage: true`. Outside private control, a trusted backend can call `seal_current_site` for the current HTTPS origin to save an authorized automation login. This host-only operation seals the same data and rejects a different origin or a session under manual control. The private `restore_profile` operation restores both types. It seeds local storage before navigation using an offline document of the exact origin. A disk snapshot preserves workspace files and excludes the private profile. Chromium runs headless with its internal sandbox disabled, so the two OS users protect against terminal access and share the container kernel.

Trusted backends can open `POST /api/v1/sandboxes/:id/browser/stream` using the same control header and a body of `{"session":"<session id>","op":"stream","args":{"fps":5}}`. The response is newline-delimited JSON with a base64 JPEG in each `screenshot` record. On a public stream, an action may attach a `cursor` with normalized viewport coordinates `x` and `y` to the source image. A URL navigation highlights a matching visible link when present. The selected rate is a ceiling from 1 to 10 frames per second. During private control, include the current `owner` in `args`. Private streams additionally deliver `fields` records with labels, types, origins and opaque field IDs. The `private_action` variant `fill` takes a `field` ID and `text`. Closing the connection stops that subscription.

### MCP Server

The MCP server is available at `POST /api/v1/mcp` (Streamable HTTP).

Tools exposed:
- `create_sandbox` — Create a new sandbox
- `run_command` — Execute a command in a sandbox
- `read_file` — Read file contents from a sandbox
- `write_file` — Write file to a sandbox
- `stop_sandbox` — Stop a running sandbox
- `list_sandboxes` — List all sandboxes

### WebSocket Terminal

Connect to `ws://host/ws/terminal` for interactive terminal sessions.

When API authentication is enabled, include the API key in the WebSocket
handshake via `Authorization: Bearer` or `X-API-Key`. Include the same scope
headers as for REST. Each attachment checks the sandbox in that scope. A
signed application link grants no terminal access. Keep the API listener
private when authentication is disabled. The bundled frontend continues to
deny `/ws/` and sends commands through the REST API.

### Health

| Endpoint | Description |
|----------|-------------|
| GET `/health` | Basic health check |
| GET `/health/ready` | Readiness (DB + Redis) |

### Usage

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/v1/usage` | Aggregated RAM and disk usage with configured limits |

Sample response:

```json
{
  "memory": { "usedMib": 1280, "limitMib": 8192 },
  "disk":   { "usedBytes": 524288000, "limitBytes": 21474836480 }
}
```

`limitMib` / `limitBytes` are `null` when the corresponding limit is disabled in `config.yml` (omitted or set to `0`). `usedMib` is the live reservation sum across active sandboxes; `usedBytes` is the live `fs.stat` total across ready snapshot tarballs (see [Resource Limits](#resource-limits) for details). The endpoint is unauthenticated when `auth.enabled: false`; otherwise it requires the same credentials as the rest of the API.

## Architecture

```
operator/
  src/                          # NestJS backend
    config/                     # YAML config loader with env var resolution
    schemas/                    # Mongoose schemas (Sandbox, SandboxProfile, Snapshot, McpProfile)
    repositories/               # Base repository with extension scoping
    sandboxes/                  # Sandbox CRUD, command execution, TTL service, registry
    snapshots/                  # Snapshot create/restore/persist/delete
    sandbox-profiles/           # Reusable sandbox configuration templates
    mcp/                        # MCP HTTP server
    terminal/                   # WebSocket terminal gateway
    health/                     # Health checks
  frontend/                     # React SPA
    src/
      components/Sandboxes/     # SandboxesPage, TerminalDrawer, FilePreviewDrawer
      components/Snapshots/     # SnapshotsPage
      components/Profiles/      # ProfilesPage, ProfileModal
      components/Mcp/           # McpPage, McpProfileModal
      api/                      # API client + types
      hooks/                    # React Query hooks
```

## Docker Compose

Both backend (`./Dockerfile`) and frontend (`./frontend/Dockerfile`) ship as Docker images. The frontend image is a multi-stage Vite build served by nginx, with `/api` and `/ws` proxied to the `app` service. Infrastructure services use the `infra` profile and are optional:

```bash
# App + frontend only (connect to external Mongo/Redis/runtime)
docker compose up

# Everything local (Mongo, Redis, microsandbox)
docker compose --profile infra up
```

The frontend listens on `${FRONTEND_PORT:-5174}` and proxies API traffic to the `app` container internally.

Connection URIs are configured via environment variables or `config.yml`:
- `DATABASE_URI` — MongoDB
- `REDIS_URL` — Redis

## Devic Integration

To use with the Devic platform, configure extensions in `config.yml`:

```yaml
extensions:
  properties:
    - name: clientUID
      type: string
      required: true
      index: true
      entities: "*"
      source: header
      headerName: x-client-uid
    - name: projectId
      type: string
      required: false
      index: true
      entities: "*"
      source: header
      headerName: x-project-id
```

Devic sends these headers automatically. No code changes needed.

## Distributed execution (experimental)

Omitting `cluster` keeps the standalone service. A [single control plane and Docker workers](docs/control-plane.md) can also share the API. Workers initiate mutually authenticated connections. Each snapshot can live on its originating volume or move between eligible workers through S3. Use a fresh database and Redis for the cluster.

The optional [OpenStack pool](docs/openstack.md) provisions Docker workers manually or on demand. It requires S3 and explicit capacity and cost limits. Use the [YAML example](deploy/openstack/control-plane.example.yml) to [prioritize regions and machine types](docs/openstack.md#order-regions-and-machine-types) for new workers. Each managed worker must pass the [host checks](docs/openstack.md#required-host-profile) for Linux 6.8 or newer, Docker `overlay2` with AppArmor and seccomp, Sysbox in application mode with ID-mapped OverlayFS and a local restore cache. Existing standalone and static deployments keep their current behavior.

## Roadmap

Planned improvements:

- **Controller failover** — generation fencing across redundant controllers and verified worker image caches.
- **Snapshot scheduling** — Periodic auto-snapshots for long-running sandboxes.
- **Resource metrics** — Per-sandbox CPU, memory, disk and network usage from the active runtime backend.
- **Additional runtime backends** — gVisor (`runsc`) and Daytona self-hosted are candidates once the abstraction stabilises.

## License

Apache-2.0

### Snapshot ownership and recovery

A linked restore owns the snapshot. Concurrent restores either attach to its
running owner or return `409 SNAPSHOT_IN_USE` while it is starting, saving or
closing. An expired owner is never renewed by a restore. Only linked owners use
the stable snapshot URL; `linked: false` forks and claimed hot-pool sessions use
an independent URL derived from their sandbox ID. Clients must use the returned
`publicUrl`, not derive it from the source snapshot. Existing forks are republished
with their independent URL when Operator starts.

Snapshot deletion returns `409 SNAPSHOT_IN_USE` while an owner (including a
preserved disk) or capture exists. Close and save the session first, or explicitly
destroy it to discard its changes. An explicit `snapshotId` on stop still checks
the sandbox's original version. Saving to an unrelated snapshot requires the
current `expectedVersion` and no other owner. Save conflicts never merge disks.

When expiration cannot save, transient failures retry after 60 and 120 seconds.
After three failures, or immediately for a missing snapshot/version conflict,
Operator enters `recovery_stopping`, stops the container without removing it,
then records `recovery_pending`. The writable layer is excluded from orphan
cleanup; the stopped container consumes disk but no running-container RAM.
The periodic reconciliation finishes interrupted stops. The UI exposes the
reason and a Recover action.

`POST /api/v1/sandboxes/:id/recover` resumes the preserved disk as an independent
sandbox with a fresh default TTL. It does not overwrite or reclaim the original
snapshot. Create a **new snapshot** of the recovered sandbox to retain the
changes, then close or destroy the recovered session. Recovery does not recreate
a container that has been removed outside Operator. Preserved disks are never
automatically discarded; use the existing explicit sandbox DELETE to discard.

Boot-time interrupted-capture reconciliation assumes one Operator application
process owns a database, as before. Drain the old process before starting its
replacement; do not run mixed releases against the same database. Interrupted
creates/stops are parked for recovery. Existing duplicates are not merged or
silently deleted: inspect their disks and recover each separately.

Local regression (after building, with Node 24 and Docker available):

```sh
node test/integration/snapshot-ownership.live.cjs
```

The regression uses loopback ports 3339/3839/27339/26339, a dedicated Mongo
container/database, Redis, and a generated private API key. It exercises the
public API and removes its own sandboxes, snapshots and service containers.
