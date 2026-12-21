# Local workers with overflow capacity

A control plane and a static worker may run on the same host. Give the worker
its own certificate, stable ID, private volume, Docker socket and an explicit
capacity **after** reserving RAM, CPU and disk for the host, MongoDB, Redis,
the controller and temporary archives. Keep the controller off the Docker
socket. Use a dedicated database and S3 prefix as in [cluster setup](control-plane.md).
Keep the standalone hot pool and image cache disabled. Use the worker's bounded
restore cache. A global memory limit, if set, still covers all workers.

Merge the following settings into a complete [pool configuration](openstack.md).
Use separate TLS endpoints for enrollment and RPC. The first example can
create billable machines on an unserved request. Test the cloud image, network,
limits, prices, cleanup and restore path before enabling automatic creation.

~~~yaml
cluster:
  role: control-plane
  workers: [local]
  preferredWorkers: [local]
  openstack:
    auto: true
    minWorkers: 0
    maxWorkers: 1
    maxStartsPerHour: 1
    minimumLifetimeSeconds: 3600
    cooldownSeconds: 300
    forecast:
      mode: observe
      horizonSeconds: 180
      historyWindows: 480
      minWindows: 20
      maxFreePercent: 20
      minProbabilityPercent: 70
~~~

Set the independent hourly ceiling and priorities in the existing pool
configuration. That ceiling limits estimated hourly rates of active machines.
Use provider quotas and billing alerts too. Keep auto disabled for manual
operation and omit forecast in that case.

## Admission

1. Reusing an active session keeps its original worker. A local disk pin always
   requires the exact worker and volume, even while that worker is offline.
2. Fresh portable allocations first consider the eligible preferred tier, even
   if a remote worker already has the image. Only configured static IDs may be
   preferred. Within each tier the usual cache, utilization, optional latency
   and ID order applies. Without preferredWorkers, placement is unchanged.
3. If a heartbeat is missing, a host is draining or a request exceeds the
   remaining CPU, memory, disk or slot budget, consider other ready workers.
   In-flight reservations consume headroom. New requests return to the
   preferred tier when they fit. Existing remote sessions stay in place.
4. Only an unserved, portable request can trigger reactive provisioning with
   minWorkers zero. The pool rechecks availability after connecting to the
   provider. No compatible offer means no VM. Use Prefer: wait=300 on create
   or restore, or handle WORKER_CAPACITY_PENDING and Retry-After. A request
   that times out may leave an already requested machine booting.
5. The automatic lifetime floor starts at join and can overlap idle cooldown.
   Retained sessions, outstanding saves and an unconfirmed drain block removal.

## Forecast

The optional forecast is visible on the protected GET /api/v1/cluster/openstack
response. Observe mode records a recommendation only. The history contains
aggregate resource requests from portable starts and completed restores.
It excludes pins, prewarming, retries waiting for capacity and session reuse.
Each complete time window contributes one observation, including quiet windows.
A restart, clock reversal or gap longer than the horizon resets learning.

The controller reports the lowest free percentage across the four resources
in the eligible fleet, accounting for actual disk space. It checks how often
a recent window requested more than today's free capacity in any dimension.
For example, 14 overflows across 20 windows give 70%. This empirical frequency
assumes no releases during the horizon and pools resources across workers.
It cannot model fragmentation or time-of-day seasonality. Exact placement
still checks each worker individually. The example uses an hour of evidence
before recommending a launch and keeps up to 24 hours of history in memory.

Use mode proactive only to authorize early **billable** launches. Both the
low-capacity and historical-frequency thresholds must be met. With no existing
managed machine, the controller can then request one using the latest portable
request as a sizing hint. Pending real demand and minimum capacity take priority.
A predicted launch is marked predicted in the worker history. The trigger
re-arms after managed capacity is gone and free capacity has recovered. All
launches share the existing rate, worker count and start limits. Set mode back
to observe to stop early launches. Drain existing machines normally.
