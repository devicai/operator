# Enrolling workers from an identity-free image

An optional `cluster.openstack.bootstrap` section delivers the controller's public CA, the pinned image list and a worker-only configuration at boot. An existing image with its own template and trusted enrollment endpoint can continue using the original single-ticket cloud-init flow by omitting the section.

Use a clean image prepared according to [the OpenStack guide](openstack.md). Clear cloud-init state, SSH host keys, previous grants, certificates, workers, caches and customer data before sealing. Leave the enrollment executable and systemd service installed. Keep the CA signing key, provider credentials, MongoDB, Redis, S3 keys and the SSH client private key outside the image and Nova user data. Protect Nova user data and instance metadata as secrets. A one-use enrollment ticket and a per-instance proof are present there. Restrict sandbox access to metadata and host services.

## Private network

Use a private DNS name in `host`, an HTTPS enrollment URL accessible over the private network and a controller certificate covering both names. Omit `forward`. The CA file should contain the issuing public certificate for the enrollment and control endpoints. Use a single certificate. The control plane reads it at startup and serializes only the certificate. The service signs a worker certificate only after checking the ticket, deployment, server identity, selected image and runtime profile. Each worker generates its own key pair.

## Reverse SSH for hosts without shared routing

This optional example uses an Ubuntu cloud image with cloud-init, a fresh Ed25519 host key and the default `ubuntu` account with noninteractive sudo. The worker container must use the host network for loopback. Keep the sandbox containers on their own networks. Use `--init --network=host` on the **worker service** Docker command only. Limit SSH ingress on the VM to the controller's public IPv4 address. Keep SSH gateway ports disabled and allow remote TCP forwarding. Use a dedicated client key pair and a separate, persistent private grants directory per deployment.

```yaml
# Under cluster.openstack
enrollmentUrl: https://localhost:19444/api/v1/cluster/openstack/enroll
bootstrap:
  controllerCa: /run/operator/controller-ca.pem
  host: localhost
  images:
    "node:24": "${NODE_24_IMAGE_ID}"
  restoreCache:
    maxEntries: 8
    maxMib: 4096
  directS3:
    baseUrl: https://s3.example.org/private-bucket/snapshots/
    maxMib: 1024
    maxExpandedMib: 12288
  forward:
    directory: /var/lib/operator/forwards
    network: Ext-Net
    source: 192.0.2.10
    publicKey: "${FORWARD_PUBLIC_KEY}"
```

1. Provide the full local Docker image ID, including `sha256:`, for each allowed image. Pin `browserImage` as well if enabled. Use a bucket prefix matching the controller and enable `snapshots.s3.directWorkerDownload` for direct restores. Only signed reads are sent to workers.
2. Set `cluster.port` to 9443 and use a server certificate covering `localhost` and the private controller DNS names. Run [the enrollment proxy](../deploy/openstack/enrollment-proxy.cjs) in the controller network namespace. The listener exposes only the enrollment POST over TLS on private port 9444 and uses the API at 127.0.0.1 port 3200. Keep both services off public interfaces.
3. Create a 0700 directory writable by the controller and readable by [operator-forward](../deploy/openstack/operator-forward). Persist it across restarts and protect it like the enrollment credentials. Use the Ed25519 public key without its comment. The private key belongs only to the supervisor and must have mode 0600. Set `source` to the actual IPv4 egress address. The selected Nova network must return one public IPv4 for each worker.
4. Run both helpers under a process supervisor. Use a stable private controller address reachable from the forwarder. The forwarder requires Python 3, OpenSSH and no Docker socket or provider credentials.

```sh
node deploy/openstack/enrollment-proxy.cjs "$PRIVATE_BIND" "$CERT" "$KEY"
# Separate service on the controller host
python3 deploy/openstack/operator-forward "$GRANTS" "$SSH_KEY" "$PRIVATE_CONTROLLER_IP"
```

Bootstrapping replaces the entire worker template. It supports the listed settings only. If a deployment needs custom traffic rules, use a preconfigured private-network image until those rules are represented in the generated template. Verify the effective network policy before sending any workload.

The controller publishes a grant only for an active, owned VM using the configured image. Before each connection the helper verifies a proof bound to the instance UUID and the scanned SSH host key, then uses strict host-key checking for both loopback forwards. The authorized key restricts the source, command and remote listeners. The worker uses loopback port 19444 for enrollment and 9443 for mTLS. A failed connection retries with a new identity check. Retiring the VM revokes the grant. Inspect private connectivity, the worker service and host identity before replacing an offline worker. Keep the grants directory and data volume intact during recovery.

## Rehearse recovery

Before creating billable resources, arm an independent cleanup job on an always-on host with a time limit and credentials valid through cleanup. Bind it to the unique test deployment, project, region, flavor, image, worker ID and nonce. Keep the signer and cleanup capabilities independent of the test client and controller. Rehearse disconnection with a simulated provider first. Pool limits bound the hourly rate and launch count. They do not enforce a cumulative spending limit.

Use a disposable controller, dedicated MongoDB, Redis and S3 storage, synthetic data and one VM. Check that the local slot fills before a remote launch. Confirm that a second linked restore returns the same owner. Interrupt a save after a successful object upload and before publication. Verify the last published version stays unchanged until integrity checks pass. After an unclean controller exit, fence the former writer and confirm its exact database claim before operator-assisted release. Never expire a writer lock based solely on a missed heartbeat.

On restart check the attempt ID, version increment, previous generation and a fresh restore of the file contents. Request drain while a save is pending. The server must remain until all sessions, reservations and writes clear. Verify the grant disappears, Nova reports no server and the new generation restores on a separate worker. An unrecoverable disk loss before capture reaches durable storage can lose the latest unsaved changes.
