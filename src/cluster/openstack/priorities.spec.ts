import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { loadConfig } from '../../config/config.loader';
import { validateCluster } from '../config';
import { launchOrder, openstack, projectedCost, targets } from './settings';
import { Clouds } from './clouds';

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
    FSN1_IMAGE_ID: '9007199254740993',
    FSN1_NETWORK_ID: '101',
    FSN1_FIREWALL_ID: '99',
    GRA11_C3_4_ID: randomUUID(),
    GRA11_C3_8_ID: randomUUID(),
  };
  for (const region of ['GRA11', 'SBG5', 'RBX_A'])
    for (const id of ['D2_8', 'IMAGE', 'NETWORK'])
      env[region + '_' + id + '_ID'] = randomUUID();
  jest.replaceProperty(process, 'env', env);
  const mixed = loadConfig(
    join(__dirname, '../../../deploy/hetzner/control-plane.example.yml'),
  );
  if (mixed.cluster?.role !== 'control-plane' || !mixed.cluster.openstack)
    throw Error('Expected mixed pool on the control plane');
  const controller = mixed.cluster.openstack;
  expect(controller.auto).toBe(false);
  expect(launchOrder(controller).map((t) => t.region)).toEqual([
    'fsn1',
    'GRA11',
  ]);
  expect(launchOrder(controller)[0].imageId).toBe(env.FSN1_IMAGE_ID);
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

const reserve = {
  name: 'reserve',
  authUrl: 'https://reserve.invalid/v3',
  projectId: 'reserve',
};
const alternate = { ...machine, cloud: 'reserve' };
const named = {
  ...common,
  clouds: [reserve],
  priorities: [machine, alternate],
};
const billing = { bootSeconds: 60, minimumSeconds: 60, incrementSeconds: 60 };
const rankByCost = { workSeconds: 3600 };

it('allows matching region and flavor IDs on independent clouds only', () => {
  expect(openstack.parse(named)).toBeDefined();
  for (const entry of [
    { ...named, clouds: [] },
    { ...named, clouds: [reserve, reserve] },
    { ...named, clouds: [{ ...reserve, name: 'default' }] },
    { ...named, clouds: [{ ...reserve, name: 'RESERVE' }] },
    { ...named, clouds: [{ ...reserve, authUrl: 'http://reserve.invalid' }] },
    { ...named, clouds: [{ ...reserve, authUrl: 'missing' }] },
    {
      ...named,
      clouds: [
        {
          name: 'reserve',
          authUrl: common.authUrl + '/',
          projectId: common.projectId,
        },
      ],
    },
    { ...named, clouds: [{ ...reserve, password: 'invalid' }] },
    { ...named, priorities: [alternate, alternate] },
    { ...named, priorities: [{ ...alternate, authUrl: reserve.authUrl }] },
  ])
    expect(openstack.safeParse(entry).success).toBe(false);
});

it('never fills in missing credentials from the primary cloud', () => {
  const config = openstack.parse(named);
  const credentials = { OS_USERNAME: 'user', OS_PASSWORD: randomUUID() };
  expect(() => new Clouds(config, credentials)).toThrow(/Missing/);
  expect(
    () =>
      new Clouds(config, {
        ...credentials,
        OPERATOR_OS_RESERVE_APPLICATION_CREDENTIAL_ID: randomUUID(),
      }),
  ).toThrow(/Incomplete/);
  const accounts = new Clouds(config, {
    ...credentials,
    OPERATOR_OS_RESERVE_USERNAME: 'user',
    OPERATOR_OS_RESERVE_PASSWORD: randomUUID(),
  });
  expect(accounts.get('reserve').provider).not.toBe(accounts.get().provider);
  expect(() => accounts.get('unconfigured')).toThrow(/Missing/);
});

it('compares projected bills without changing declaration order or charging cooldown twice', () => {
  const c = openstack.parse({
    ...named,
    rankByCost,
    minimumLifetimeSeconds: 7200,
    cooldownSeconds: 300,
    priorities: [
      { ...machine, billing: { ...billing, incrementSeconds: 3600 } },
      { ...alternate, billing: { ...billing, fixedEur: 0.01 } },
      {
        ...machine,
        flavorId: 'third',
        billing: { ...billing, minimumSeconds: 10800 },
      },
    ],
  });
  expect(launchOrder(c).map((o) => o.cloud ?? o.flavorId)).toEqual([
    'reserve',
    'small',
    'third',
  ]);
  const list = targets(c);
  expect(list.map((o) => o.cloud ?? o.flavorId)).toEqual([
    'small',
    'reserve',
    'third',
  ]);
  expect(projectedCost(c, list[0])).toBeCloseTo(0.15);
  expect(projectedCost(c, list[1])).toBeCloseTo((7260 / 3600) * 0.05 + 0.01);
  expect(projectedCost(c, list[2])).toBeCloseTo(0.15);
});

it('requires explicit valid billing data for all cost-ranked options', () => {
  for (const bad of [
    undefined,
    { ...billing, incrementSeconds: 0 },
    { ...billing, fixedEur: -1 },
    { ...billing, bootSeconds: -2 },
    { ...billing, minimumSeconds: 0.5 },
  ]) {
    expect(
      openstack.safeParse({
        ...named,
        rankByCost,
        priorities: [
          { ...machine, billing },
          { ...alternate, billing: bad },
        ],
      }).success,
    ).toBe(false);
  }
  expect(
    openstack.safeParse({ ...named, rankByCost: { workSeconds: 0 } }).success,
  ).toBe(false);
  const c = openstack.parse({
    ...common,
    priorities: [
      { ...machine, billing: { ...billing, fixedEur: 5 } },
      { ...machine, flavorId: 'low', hourlyEur: 0.01, billing },
    ],
  });
  expect(launchOrder(c)[0].flavorId).toBe('small');
  expect(projectedCost(c, targets(c)[0])).toBeUndefined();
});

const hcloud = { name: 'reserve', provider: 'hcloud', projectId: 'private' };
const location = {
  region: 'fsn1',
  flavorId: 'cx33',
  imageId: '9007199254740993',
  networkId: '101',
  firewallId: '99',
  capacity: machine.capacity,
  hourlyEur: 0.04,
};
const primary = {
  ...common,
  provider: 'hcloud',
  authUrl: undefined,
  priorities: [location],
};

it('accepts a Hetzner-only pool without Keystone, retaining 64-bit resource IDs', () => {
  const c = openstack.parse(primary);
  expect(targets(c)).toEqual([location]);
  const env = { HCLOUD_TOKEN: randomUUID() };
  expect(new Clouds(c, env).get().provider.kind).toBe('hcloud');
  expect(
    () => new Clouds(c, { OPERATOR_HCLOUD_RESERVE_TOKEN: env.HCLOUD_TOKEN }),
  ).toThrow(/Missing HCLOUD_TOKEN/);
  expect(
    () => new Clouds(c, { ...env, OPERATOR_HCLOUD_BIN: 'relative' }),
  ).toThrow(/absolute/);
  const two = openstack.parse({ ...primary, clouds: [hcloud] });
  expect(() => new Clouds(two, env)).toThrow(
    /Missing OPERATOR_HCLOUD_RESERVE_TOKEN/,
  );
  expect(
    () =>
      new Clouds(two, {
        ...env,
        OPERATOR_HCLOUD_RESERVE_TOKEN: env.HCLOUD_TOKEN,
      }),
  ).toThrow(/Repeated/);
});

it('rejects mixed identities, unsafe IDs and missing network policy before launch', () => {
  for (const invalid of [
    { ...common, priorities: [location] },
    { ...primary, authUrl: common.authUrl },
    { ...primary, priorities: [machine] },
    { ...primary, priorities: [{ ...location, firewallId: undefined }] },
    { ...primary, priorities: [{ ...location, securityGroup: 'qa' }] },
    { ...primary, priorities: [{ ...location, networkId: machine.networkId }] },
    { ...primary, clouds: [{ ...hcloud, authUrl: common.authUrl }] },
    { ...primary, clouds: [{ ...hcloud, token: randomUUID() }] },
    { ...common, clouds: [hcloud], priorities: [alternate] },
    { ...common, authUrl: undefined, priorities: [machine] },
    ...[
      5,
      '0',
      '-1',
      '01',
      '1e3',
      '9223372036854775808',
      '92233720368547758070',
    ].map((imageId) => ({
      ...primary,
      priorities: [{ ...location, imageId }],
    })),
  ])
    expect(openstack.safeParse(invalid).success).toBe(false);
});

it('ranks both providers by projected bill, preserving independent credentials and project scopes', () => {
  const billing = {
    bootSeconds: 90,
    minimumSeconds: 3600,
    incrementSeconds: 3600,
  };
  const c = openstack.parse({
    ...common,
    clouds: [hcloud],
    rankByCost: { workSeconds: 900 },
    priorities: [
      { ...machine, billing },
      { ...location, cloud: 'reserve', billing },
    ],
  });
  const env = {
    OS_USERNAME: 'test',
    OS_PASSWORD: randomUUID(),
    OPERATOR_HCLOUD_RESERVE_TOKEN: randomUUID(),
  };
  const clouds = new Clouds(c, env);
  expect(launchOrder(c).map((t) => clouds.get(t.cloud).provider.kind)).toEqual([
    'hcloud',
    'openstack',
  ]);
  const rotated = new Clouds(c, {
    ...env,
    OPERATOR_HCLOUD_RESERVE_TOKEN: randomUUID(),
  });
  expect(clouds.get().scope).toEqual(rotated.get().scope);
  expect(clouds.get('reserve').scope).not.toEqual(rotated.get('reserve').scope);
});
