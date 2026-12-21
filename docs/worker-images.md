# Portable worker images and direct snapshot restores

This is an experimental, independent part of Operator. It does not depend on a particular application, cloud account or tenant. The first release builds **candidate** images. The running scheduler still takes explicit image IDs from its [OpenStack configuration](openstack.md). No build, instance creation or config update runs at service startup.

## What lives where

| Location | Contents | Lifetime |
| --- | --- | --- |
| Provider image service | Clean Ubuntu host, Docker, Sysbox, worker service, public controller trust root and approved generic OCI images pinned by digest | One revision per account and supported destination, plus a rollback revision during rollout |
| Controller | Snapshot metadata, placement, ownership, S3 authorization and worker enrollment | Durable metadata and separate secret storage |
| Private S3-compatible bucket | Immutable, versioned user archives | Independent of the VM fleet |
| Worker data disk | Temporary files and a bounded local restore cache keyed by generation | Disposable after confirmed saves and drain |

**No user snapshots go into the VM image.** Never use a worker that handled a real workload as the builder. The recipe assumes a pristine provider OS image and trusted, reviewed OCI digests. A digest identifies content but cannot establish what an image contains. Do not select tenant-derived images, embed registry credentials or pass a directory of local files. A fleet with a million snapshots builds the same baseline as an empty fleet. Do not turn on prewarming as part of this roll-out.

## Stage 1 — Build candidates

The [Packer template](../deploy/packer/worker.pkr.hcl) selects exactly one destination per invocation. Both builders use the [same installation script](../deploy/packer/install.sh) and the existing [host admission checks](openstack.md#required-host-profile). OpenStack produces a private Glance image. Hetzner produces a project snapshot of the empty builder. This infrastructure snapshot is separate from application snapshots. Neither image includes an enrolled worker identity. The Hetzner image is only a build target until a native provisioning and enrollment adapter exists.

Run from the repository root with Node 24, the project dependencies and Packer. The plugin versions are pinned in [versions.pkr.hcl](../deploy/packer/versions.pkr.hcl). The local tests start a loopback Keystone stub because the OpenStack plugin authenticates during validation. No real cloud credentials are needed for these checks.

```sh
packer init deploy/packer
packer fmt -check deploy/packer
python3 -B test/integration/cluster/test_worker_packer.py
node --test test/integration/cluster/worker-catalog.test.cjs
```

For a real build choose a reviewed, provider-supplied Ubuntu 24.04 amd64 image with cloud-init, a compatible kernel and a builder disk no larger than the smallest target. Review the pinned Docker, containerd and Sysbox packages for current security updates before promotion. The script checks the official Sysbox 0.7.2 package digest and substitutes the Noble fuse3 dependency in the package metadata. It compares the extracted payloads before installation. It does not recompile Sysbox.

Use a separate project, build credentials, a dedicated security group or firewall restricting SSH to the runner, and a disposable VM. The builder needs HTTPS access to the package and image sources, and the runner needs SSH reachability. Registry pulls require read access without a registry login. For private worker builds use the export option below. Supply the controller's public CA only, never its signing key. The enrollment endpoint must also be trusted by the host. Require an audited trust root and private controller connectivity.

Example site settings for OpenStack in a private file outside the repository:

```hcl
provider        = "openstack"
cloud           = "ovh-lab"
region          = "GRA11"
release         = "trial-001"
source_image    = "<ubuntu-image-uuid>"
machine         = "c3-4"
network         = "<network-uuid>"
firewall        = "builder-ssh"
controller_host = "controller.internal.example"
operator_image  = "registry.example/operator@sha256:<64-hex-digits>"
node_image      = "node@sha256:<64-hex-digits>"
```

Choose the approved Debian-based Node 24 digest. For Hetzner set `provider = "hcloud"`, a distinct account label in `cloud`, a location such as `fsn1`, a supported x86 server type, an Ubuntu 24.04 image ID, `network = "none"` and the Hetzner firewall name or ID. The OpenStack plugin reads standard OpenStack environment variables. The Hetzner plugin reads `HCLOUD_TOKEN`. Supply only the selected account's credentials through the build runner.

For an unpublished worker, export exactly one reviewed Linux amd64 Operator image from a clean build machine into a private directory outside the repository. Set the following values in place of the worker registry digest. Use the full Docker image ID, including the `sha256:` prefix, from `docker image inspect --format '{{.Id}}'`. The archive checksum is the separate, unprefixed SHA-256 of the `docker save` output. The installer checks both before sealing the image. Never supply a host filesystem, user snapshot, running container export or registry login file.

```hcl
operator_image          = "sha256:<64-hex-digits>"
operator_archive        = "/absolute/private/path/operator.tar"
operator_archive_sha256 = "<64-hex-digits>"
```

Strict isolation checks are the default. Sysbox can expose host interface names through sysfs on some kernels. If that disclosure is explicitly accepted for a test, `allow_sysfs_names = true` permits extra names with a warning and records the exception in the manifest. Actual interfaces must still be limited to loopback and the IPv4 route table must be empty. Neither that probe nor successful enrollment certifies application egress filtering.

### Paid build and inventory

A build creates billable resources. Set project spending limits, avoid concurrent builds and check for leftover VMs, keys, disks, IPs and images on failure. Use a fresh manifest for each release. Packer appends to the manifest in the current directory. Keep both the manifest and the generated inventory private.

```sh
export PKR_VAR_controller_ca_pem="$(cat "$CONTROLLER_CA_FILE")"
packer validate -var-file="$SITE_SETTINGS" deploy/packer
packer build -parallel-builds=1 -var-file="$SITE_SETTINGS" deploy/packer
node deploy/packer/catalog.cjs worker-manifest.json > worker-catalog.yml
```

The catalog accepts multiple manifest paths and preserves native IDs as strings. It rejects mixed controller fingerprints, releases, OCI digests, sysfs policies and duplicate account/region pairs. It is an inventory for review. Operator does not read it as runtime configuration. Check account, image owner, visibility, region, minimum disk and availability against the provider before using an ID.

Boot a separate VM from the candidate. Confirm it receives fresh host keys and machine ID, has an empty cache, starts with the expected profile and connects over private mTLS using a one-time registration ticket. Check isolation, the worker digest, a first restore, a second independent restore, save and recovery on another machine. Test with non-sensitive data first. Verify the removal of the test resources.

For an approved OpenStack image set the matching `cluster.openstack.priorities[].imageId` or its environment variable in the [existing YAML](../deploy/openstack/control-plane.example.yml). Keep the previous image until all workers using it have drained. Roll back by restoring the previous ID for new launches. Never replace a live image in place or remove a disk holding unconfirmed changes.

## Stage 2 — Worker downloads directly from S3 (planned)

Today the control plane acquires the archive on a miss and streams the restore to the worker. Keep this path as the default. Add an opt-in controller policy and a negotiated worker capability. Older workers, local pins, standalone restores and unsupported archive formats keep their current path. A user never supplies a download URL.

```mermaid
sequenceDiagram
    participant C as Controller
    participant W as Selected worker
    participant S as Private object store
    C->>W: Reserve a restore for a committed generation
    W-->>C: Report hit or confirmed miss
    alt Cache hit
        W-->>C: Reuse the local image
    else Eligible cache miss
        C->>C: Recheck ownership and sign GET for this object
        C->>W: Send temporary URL, size and digest over mTLS
        W->>S: GET the exact object over HTTPS
        S-->>W: Compressed archive
        W->>W: Verify bytes and digest, then extract in isolation
        W-->>C: Return timing and restore result
    end
```

1. Resolve an active linked session before provisioning. Coalesce simultaneous opens of the same linked generation and reserve a single writer. Among eligible workers, prefer an exact cache hit, then existing free capacity, then a new eligible machine. Preserve resource, platform, pin and drain constraints.
2. On a confirmed miss, resolve the immutable object from the committed record under the existing lease. Use the S3 SDK presigner for an HTTPS GET with a proposed 120-second start window. Bind the RPC to the authenticated worker, allocation, generation, fingerprint and encoding. The [URL is a bearer capability](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html) that can be reused until expiry. Verify the expiry behavior against each S3-compatible service. Never expose it to a sandbox, persist it, put it in a command, or include it in logs, errors or traces.
3. Accept only the configured S3 endpoint and expected bucket addressing mode. Reject redirects, unapproved destinations and credentials in the URL authority. Require TLS verification, request timeouts, a size limit and a disk reservation. Stream into private temporary storage, verify the exact compressed size and SHA-256 from the controller, then decode using the correct codec with expansion limits. Run the existing isolated extraction and image checks. Clean partial files on cancellation, failure, process exit and restart.
4. A worker can request at most one replacement URL after expiry while it still owns the same active restore. Reject stale generations and failed integrity checks. Never silently retry a corrupt object over the old path. Retain the previous generation until outstanding leases expire. Handle controller restarts, overlapping saves and cancellation without publishing an incomplete cache entry.
5. Keep writes on the existing controller-mediated path. A save is durable once the verified object and committed reference are published. Drain only after all saves complete. After a confirmed permanent host loss, revoke the old identity and fence the old writer before reopening the last confirmed generation. Heartbeat loss alone is insufficient.

### Acceptance criteria

- The first eligible miss issues one object GET from the worker and transfers zero archive bytes through the controller. A hit makes no signing request and no S3 GET. Test both cache creation and the existing on-demand policy.
- Compare both restore paths with identical data and worker types. Measure VM request to ready, acquisition, verification, decompression, extraction, Docker commit, API response and first successful application response separately. Record provider traffic charges, billable time, cache reuse and temporary disk usage.
- Exercise invalid certificates, redirected responses, expiry, partial downloads, wrong hashes, insufficient disk, mixed versions, save in progress, cancellation and a worker dying before and after the download. Confirm no secrets in logs and no stale or partial cache entries.
- Verify unchanged standalone, local-only, browser and legacy worker behavior. Disable the policy to revert subsequent restores without changing the catalog or S3 objects.

## Stage 3 — Real provider selection

Add a Hetzner lifecycle adapter with native IDs, identity verification, deterministic discovery after a lost create response, and provider-specific cleanup. Do not feed Hetzner IDs into the Nova UUID validator. Persist the original account, region and VM identity for every attempt. Test sequential handoff with an independent, non-sensitive archive in both directions. Use a separate authorization for concurrent capacity tests.

Rank compatible, validated destinations by projected cost including credits, minimum billing increments, measured boot time, demand, idle time, drain, storage and object transfer. Enforce gross rate and total cost limits before creating a VM. Extend the same contract to other OpenStack projects and native clouds after these tests. Production cutover remains separate from image publication.
