import Docker from 'dockerode';
import { setTimeout as delay } from 'node:timers/promises';
import { resolveRules, TrafficConfig } from '../config/traffic';

const OWNER = 'devic-sandbox.firewall-for';
const firewallName = (name: string) => 'operator-net-' + name;

/** A trusted, local image creates the namespace before the first workload
 * instruction. The sandbox shares only networking, never the setup capability,
 * the helper's filesystem or its PID namespace. No host firewall changes. */
export async function createFirewall(
  docker: Docker,
  name: string,
  network: string,
  policy: TrafficConfig,
  port: number,
): Promise<string> {
  const { addresses, extraHosts } = await resolveRules(policy.egress!, true);
  const helper = await docker.createContainer({
    name: firewallName(name),
    Image: policy.firewallImage!,
    Cmd: [String(port), ...addresses],
    Labels: { [OWNER]: name },
    HostConfig: {
      NetworkMode: network,
      ExtraHosts: extraHosts,
      CapDrop: ['ALL'],
      CapAdd: ['NET_ADMIN'],
      SecurityOpt: ['no-new-privileges:true'],
      Sysctls: { 'net.ipv6.conf.all.disable_ipv6': '1' },
      Memory: 32 * 1024 * 1024,
      PidsLimit: 16,
      ReadonlyRootfs: true,
      Tmpfs: { '/run': 'rw,nosuid,nodev,noexec,size=1m' },
    },
  });
  try {
    await helper.start();
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const probe = await helper.exec({ Cmd: ['test', '-f', '/run/ready'] });
      await probe.start({ Detach: true });
      let result = await probe.inspect();
      while (result.Running && Date.now() < deadline) {
        await delay(20);
        result = await probe.inspect();
      }
      if (!result.Running && result.ExitCode === 0)
        return 'container:' + helper.id;
      await delay(100);
    }
    throw new Error('Network policy setup timed out');
  } catch (error) {
    await helper.remove({ force: true }).catch(() => undefined);
    throw error;
  }
}

export async function removeFirewall(docker: Docker, name: string) {
  try {
    const info = await docker.getContainer(firewallName(name)).inspect();
    if (info.Config.Labels?.[OWNER] === name) {
      await docker.getContainer(info.Id).remove({ force: true });
    }
  } catch (err: any) {
    if (err.statusCode !== 404) throw err;
  }
}

/** Recover a helper left behind by a crash between setup and workload creation. */
export async function sweepFirewalls(docker: Docker, graceMs: number) {
  const helpers = await docker.listContainers({
    all: true,
    filters: JSON.stringify({ label: [OWNER] }),
  });
  for (const helper of helpers) {
    if (Date.now() - helper.Created * 1000 < graceMs) continue;
    const name = helper.Labels[OWNER];
    if (!name || !helper.Names.includes('/' + firewallName(name))) continue;
    try {
      await docker.getContainer(name).inspect();
    } catch (err: any) {
      if (err.statusCode === 404)
        await docker.getContainer(helper.Id).remove({ force: true });
    }
  }
}
