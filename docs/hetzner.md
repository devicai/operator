# Hetzner Cloud workers

Experimental. A single control plane can place dynamic workers on OpenStack, Hetzner Cloud, or both. The existing `cluster.openstack` key, admin routes, worker IDs and MongoDB collection remain in use. An omitted provider selects OpenStack. Standalone and OpenStack-only installations do not require Go or the helper.

## Images and access

Use a private worker image in the destination project, with cloud-init and the [required host profile](openstack.md#required-host-profile). Prepare it once, for example with Packer. Bake only trusted infrastructure, common runtime images and the public controller trust root. Each boot uses a new identity. Keep application snapshots in S3, outside the machine image.

- Select a compatible architecture and a disk large enough for the image, runtime, cache, journal and declared sandbox reservations.
- Verify cloud-init supplies the decimal Hetzner server ID in `/var/lib/cloud/data/instance-id`. The image needs the same [enrollment program](../deploy/openstack/operator-enroll) as OpenStack. Allow the worker to reach the HTTPS enrollment endpoint and controller RPC over a trusted path.
- Pre-create the private network, subnet and restrictive cloud firewall. The adapter requests those IDs and uses provider defaults for public addressing. Include any public IP charges in the configured rate. No inbound service is required on a worker. Disable remote password login on the image.
- Apply host rules to private traffic too. [Hetzner Cloud Firewalls](https://docs.hetzner.com/cloud/firewalls/faq/) cover public traffic. Validate isolation from metadata, management services and other tenants on the actual image. Checking the firewall ID and applied status does not verify its rule contents.
- Provision connectivity to the controller separately. Attaching a network does not create cross-provider routing or a VPN.

## Controller package

The controller invokes a small local executable linked against the [official Go SDK](https://github.com/hetznercloud/hcloud-go). Only the controller needs it. Go is a build dependency. Build both images from the same commit, in a clean checkout.

```sh
docker build -t operator:local .
docker build -f deploy/hetzner/Dockerfile --build-arg OPERATOR_IMAGE=operator:local \
  -t operator:hetzner providers/hetzner
docker run --rm --network none operator:hetzner /usr/local/bin/operator-hcloud --protocol
```

The last command must print `1`. For a native controller, run `CGO_ENABLED=0 go build -mod=readonly -trimpath -o /path/to/operator-hcloud .` inside `providers/hetzner`. Install the binary read-only at `/usr/local/bin/operator-hcloud` or set the absolute `OPERATOR_HCLOUD_BIN` path. Protect that path as carefully as the controller executable. A missing or incompatible binary stops the attempt before the reservation.

## Configuration

Start with the [mixed example](../deploy/hetzner/control-plane.example.yml) and [controller prerequisites](openstack.md). Replace all example prices, capacities, timing assumptions and native IDs. The example allows one dynamic worker and three starts per hour. Automatic creation is disabled. A manual launch still incurs charges.

| Setting | Meaning |
| --- | --- |
| `provider: hcloud` | Select the native Hetzner client for the account. Omit `authUrl` for this account. |
| `projectId` | Stable, unique local project label. The token determines the remote project. |
| `region`, `flavorId` | Hetzner location and server type names, for example `fsn1` and `cx33`. |
| `imageId`, `networkId`, `firewallId` | Quoted positive decimal IDs in the selected project. Keep them as strings through deployment. |
| `OPERATOR_HCLOUD_RESERVE_TOKEN` | Dedicated project token for the example account named `reserve`. For other names use `OPERATOR_HCLOUD_<UPPERCASE_NAME>_TOKEN`. |
| `HCLOUD_TOKEN` | Only for a default account with `provider: hcloud`. Named accounts never inherit this token. |

For a Hetzner-only controller, put `provider: hcloud` and the project label directly in `cluster.openstack`. Remove `authUrl`, `clouds`, the OpenStack priority and the remaining priority's `cloud` field. Keep the `priorities` array. Use the existing independent admin key, CA, signing key and HTTPS enrollment endpoint. Inject the project token into the controller environment only. The helper receives one request on stdin with a bounded lifetime and an empty inherited environment.

The [cost model](openstack.md) ranks eligible offers using the configured rates and billing increments when `rankByCost` is set. Otherwise YAML order wins. Start and hourly limits apply across providers. This is a forecast from operator-supplied values. Live quotes, credits, transfer fees and an accumulated invoice cap are outside this adapter.

## Recovery and retirement

The pool persists the provider, account, target and attempt nonce before creation. Unknown responses, conflicts and timeouts hold the reservation. The SDK cannot replay a failed creation. The controller searches the original project for the unique name and verifies the deployment, worker, nonce and location. A missing match after an ambiguous launch leaves the attempt pending for operator investigation. A specific 4xx capacity or target rejection can advance to another offer. Authentication, quota and throttling errors stop fallback.

Enrollment requires the matching server ID and one-use ticket, a running server, the configured image and type, attached network, applied firewall, compatible profile and a subsequent authenticated heartbeat. The existing drain checks protect active workloads, snapshot saves and recovery generations. Removal rechecks server identity before DELETE and keeps capacity charged until absence is confirmed.

Keep the original credentials available through retirement. A token fingerprint binds active attempts to the original project credential. A changed token, even in the same project, blocks reconciliation. Disable automatic launches, drain and confirm removal before rotating it. For emergency revocation, reconcile the outstanding servers directly in the original project before resuming the pool. Monitor unresolved attempts because they may still incur charges.

## Local verification

From the repository root with Node 24, Go, MongoDB and OpenSSL 3 or later installed, run the following. The fixture uses a loopback-only SDK endpoint compiled exclusively into the test executable.

```sh
(cd providers/hetzner && go mod verify && go vet ./... && go test ./...)
yarn build
OPERATOR_TEST_HCLOUD=1 node --test test/integration/cluster/openstack-priorities.cjs
```

On an isolated Docker test host with Redis and the cached test images, run `QA_HCLOUD=1 QA_AUTO_RETIRE=1 node test/integration/cluster/openstack.cjs`. It exercises the API, mTLS, placement, command execution, snapshot save, restore and retirement. The cloud APIs, host report and S3 endpoint are simulated. Docker uses local runc. Before enabling automatic placement, validate a real clean boot, network policy, Sysbox, billing, restore and removal in a dedicated project.
