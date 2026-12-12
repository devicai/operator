/**
 * Local-only test on a new Docker bridge. Requires node:24-bookworm-slim and
 * the reviewed helper built with docker build -t operator-network:local security/network.
 * Run yarn ts-node test/integration/traffic.live.ts
 */
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import Docker from 'dockerode';
import { DockerRuntimeProvider } from '../../src/runtime/docker.runtime-provider';
import { ModuleConfig } from '../../src/config/config.types';

const image = 'node:24-bookworm-slim';
const name = 'traffic-test-' + randomUUID();
const network = 'devic-' + name;
const docker = new Docker({ socketPath: '/var/run/docker.sock' });
const servers: Docker.Container[] = [];

async function listener() {
  const box = await docker.createContainer({
    Image: image,
    Cmd: [
      'node',
      '-e',
      'require("http").createServer((req,res)=>res.end("ok")).listen(8080)',
    ],
    HostConfig: { NetworkMode: network, CapDrop: ['ALL'] },
  });
  servers.push(box);
  await box.start();
  return (await box.inspect()).NetworkSettings.Networks[network].IPAddress;
}

async function main() {
  const bridge = await docker.createNetwork({
    Name: network,
    Driver: 'bridge',
  });
  let provider: DockerRuntimeProvider | undefined;
  try {
    const allowed = await listener();
    const denied = await listener();
    provider = new DockerRuntimeProvider({
      runtime: { type: 'docker', docker: { runtime: 'runc' } },
      traffic: { egress: [allowed], firewallImage: 'operator-network:local' },
    } as ModuleConfig);
    const box = await provider.create({
      name,
      image,
      workdir: '/workspace',
      cpus: 1,
      memoryMib: 256,
      env: {},
    });
    const check = (ip: string) =>
      box.exec(
        `node -e 'fetch("http://${ip}:8080",{signal:AbortSignal.timeout(1500)}).then(r=>r.text()).then(console.log).catch(()=>console.log("blocked"))'`,
      );
    assert.equal((await check(allowed)).stdout.trim(), 'ok');
    assert.equal((await check(denied)).stdout.trim(), 'blocked');
    assert.equal(
      (await box.exec('grep CapEff /proc/self/status')).stdout
        .trim()
        .split(/\s+/)[1],
      '0000000000000000',
    );
    console.log(
      'Allowed peer reachable, unlisted peer blocked, workload capabilities dropped',
    );
  } finally {
    await Promise.all(
      servers.map((box) => box.remove({ force: true, v: true })),
    );
    await provider?.remove(name);
    await bridge.remove().catch((err) => {
      if (err.statusCode !== 404) throw err;
    });
  }
}
main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
