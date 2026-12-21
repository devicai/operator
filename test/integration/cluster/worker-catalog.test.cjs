const assert = require('node:assert/strict');
const { test } = require('node:test');
const { load } = require('js-yaml');
const { catalog } = require('../../../deploy/packer/catalog.cjs');

function sample(provider, overrides = {}) {
  const ovh = provider === 'openstack';
  return {
    builds: [
      {
        artifact_id: ovh
          ? '11111111-2222-4333-8444-555555555555'
          : '9007199254740993',
        builder_type: provider,
        custom_data: {
          release: 'trial',
          controller: 'c'.repeat(64),
          provider,
          worker: 'registry.invalid/operator@sha256:' + 'a'.repeat(64),
          node: 'node@sha256:' + 'b'.repeat(64),
          allow_sysfs_names: 'false',
          cloud: ovh ? 'ovh' : 'hetzner',
          region: ovh ? 'GRA11' : 'fsn1',
          neverPublish: 'private-build-notes',
          ...overrides,
        },
      },
    ],
  };
}

test('reproducible YAML preserves native IDs and emits only candidate metadata', () => {
  const inputs = [sample('openstack'), sample('hcloud')];
  const yaml = catalog(inputs);
  assert.equal(yaml, catalog(inputs.reverse()));
  assert(!yaml.includes('private-build-notes'));
  const { workerImages: c } = load(yaml);
  assert.equal(c.status, 'candidate');
  assert.equal(c.allowSysfsNames, false);
  assert.equal(c.targets[0].imageId, '9007199254740993');
  assert.equal(c.targets[1].region, 'GRA11');
});

test('reject mixed profiles, duplicates and ambiguous images', () => {
  const first = sample('openstack');
  for (const changes of [
    { release: 'older' },
    { controller: '0'.repeat(64) },
    { allow_sysfs_names: 'true' },
    { node: 'node:24' },
    { provider: 'openstack' },
  ]) {
    assert.throws(() => catalog([first, sample('hcloud', changes)]));
  }
  assert.throws(() => catalog([first, first]), /Duplicate/);
  assert.throws(() => catalog([]));
  for (const type of ['openstack', 'hcloud']) {
    const invalid = sample(type);
    invalid.builds[0].artifact_id = type === 'hcloud' ? '123x' : '123';
    assert.throws(() => catalog([invalid]));
  }
});
