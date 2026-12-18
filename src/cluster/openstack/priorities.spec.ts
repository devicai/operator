import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { loadConfig } from '../../config/config.loader';
import { validateCluster } from '../config';
import { openstack, targets } from './settings';

const common = {
  deployment: 'local',
  authUrl: 'https://identity.invalid/v3',
  projectId: 'test',
  enrollmentUrl: 'https://controller.invalid/enroll',
  issuerCert: '/ca',
  issuerKey: '/issuer',
  maxHourlyEur: 0.1,
  maxWorkers: 2,
  maxStartsPerHour: 3,
};
const machine = {
  region: 'one',
  flavorId: 'small',
  imageId: randomUUID(),
  networkId: randomUUID(),
  securityGroup: 'qa',
  capacity: { slots: 2, cpus: 2, memoryMib: 2048, diskMib: 16384 },
  hourlyEur: 0.05,
};

afterEach(() => jest.restoreAllMocks());

it('accepts a legacy single flavor and preserves explicit priority over price', () => {
  expect(targets(openstack.parse({ ...common, ...machine }))).toEqual([
    machine,
  ]);
  const priorities = [
    { ...machine, region: 'two', hourlyEur: 0.09 },
    machine,
    { ...machine, flavorId: 'large' },
  ];
  expect(targets(openstack.parse({ ...common, priorities }))).toEqual(
    priorities,
  );
  for (const invalid of [
    { priorities: [] },
    { priorities: [machine, machine] },
    { priorities: [machine, { ...machine, region: 'other', networkId: '' }] },
    { priorities, ...machine },
    { priorities, region: 'one' },
    { priorities, minWorkers: 2, auto: true, maxHourlyEur: 0.09 },
    { ...machine, capacity: { ...machine.capacity, memoryMib: 128 } },
    { priorities: [{ ...machine, unknownField: 1 }] },
  ])
    expect(openstack.safeParse({ ...common, ...invalid }).success).toBe(false);
});

it('loads the shipped YAML through the real loader and checks every disk reservation', () => {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URI: 'mongodb://localhost/test',
    REDIS_URL: 'redis://localhost',
    OPERATOR_API_KEY: randomUUID(),
    S3_BUCKET: 'qa',
    S3_REGION: 'test',
    S3_ENDPOINT: 'https://s3.invalid',
    OPERATOR_PRIVATE_BIND_ADDRESS: '127.0.0.1',
    OS_PROJECT_ID: 'test',
    OPERATOR_ENROLLMENT_URL: common.enrollmentUrl,
    GRA11_C3_4_ID: randomUUID(),
    GRA11_C3_8_ID: randomUUID(),
  };
  for (const region of ['GRA11', 'SBG5', 'RBX_A'])
    for (const id of ['D2_8', 'IMAGE', 'NETWORK'])
      env[region + '_' + id + '_ID'] = randomUUID();
  jest.replaceProperty(process, 'env', env);
  const c = loadConfig(
    join(__dirname, '../../../deploy/openstack/control-plane.example.yml'),
  );
  if (c.cluster?.role !== 'control-plane' || !c.cluster.openstack)
    throw Error('Expected OpenStack on the control plane');
  const pool = c.cluster.openstack;
  expect(pool.auto).toBe(false);
  const list = targets(pool);
  expect(list.map((t) => [t.region, t.flavorName])).toEqual([
    ['GRA11', 'd2-8'],
    ['SBG5', 'd2-8'],
    ['RBX-A', 'd2-8'],
    ['GRA11', 'c3-4'],
    ['GRA11', 'c3-8'],
  ]);
  expect(list[2].networkId).toBe(env.RBX_A_NETWORK_ID);
  list[4].capacity.diskMib = 1;
  expect(() => validateCluster(c)).toThrow(/sufficient disk/);
});
