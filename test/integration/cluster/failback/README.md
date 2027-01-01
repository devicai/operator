# Isolated return to standalone

This destructive integration test requires a disposable local Docker daemon. The worker and standalone container receive its Docker socket. Use a host with no other Operator sessions, no production credentials and no external clients. Preload mongo:7, redis:7-alpine, rustfs/rustfs:latest and node:22-slim. Build the current Dockerfile and a separate standalone image from 50e92be. Run from the repository root with Bash, Docker and OpenSSL.

```sh
APP_IMAGE=operator:cluster OLD_IMAGE=operator:standalone bash test/integration/cluster/failback/run.sh
```

The runner creates a private network, MongoDB, Redis, a local S3-compatible store, a real controller, one mTLS worker and a private HTTP gate. It prepares one linked session with an unsaved marker. The old container stays in created state. The worker uses Docker init to receive TERM after draining. The standalone image uses the same MongoDB database and bucket through a local TCP bridge.

The runner invokes return.sh once. It rejects unexpected roles and restart policies, closes the HTTP gate, drains requests, saves the session, checks the remote generation and waits for both processes to exit. It requires the controller claim to be released. Standalone must pass readiness and restore the correct bytes before the gate changes upstream. The gate measures the blocked interval with its own monotonic clock. The runner repeats the restore through the switched route.

Set FAIL_VERIFY=1 to inject a mismatched marker. Expect nonzero exit, the original upstream and a frozen gate before fixture teardown. A failed operation after fencing can leave the service unavailable. External restarts, other writers, direct ingress, browser sessions, long-lived connections and disconnected workers are outside this fixture. Never point it at a deployment.
