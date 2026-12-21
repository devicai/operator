#!/usr/bin/env node
// Run locally after successful builds. Never change the live pool from a manifest.
const { readFileSync } = require('node:fs');
const { dump } = require('js-yaml');
const { z } = require('zod');

const manifest = z.object({
  builds: z
    .array(
      z.object({
        builder_type: z.enum(['openstack', 'hcloud']),
        artifact_id: z.string(),
        custom_data: z.object({
          cloud: z.string().regex(/^[a-z][a-z0-9-]{0,38}$/),
          provider: z.enum(['openstack', 'hcloud']),
          region: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,30}$/),
          release: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,38}$/),
          worker: z
            .string()
            .regex(/^([a-z0-9][a-z0-9._:/-]+@)?sha256:[0-9a-f]{64}$/),
          node: z
            .string()
            .regex(/^(docker.io\/library\/)?node@sha256:[0-9a-f]{64}$/),
          controller: z.string().regex(/^[a-f0-9]{64}$/),
          allow_sysfs_names: z.enum(['true', 'false']),
        }),
      }),
    )
    .nonempty(),
});

function catalog(manifests) {
  const targets = new Map();
  let profile;
  for (const input of manifests) {
    for (const build of manifest.parse(input).builds) {
      const { cloud, provider, region, ...common } = build.custom_data;
      if (build.builder_type !== provider) throw Error('Builder mismatch');
      if (profile && JSON.stringify(common) !== JSON.stringify(profile))
        throw Error('Use one release, controller and host profile per catalog');
      profile = common;
      const imageId = build.artifact_id;
      if (provider === 'openstack') z.string().uuid().parse(imageId);
      else
        z.string()
          .regex(/^[1-9][0-9]*$/)
          .parse(imageId);
      const key = cloud + '/' + region;
      if (targets.has(key)) throw Error('Duplicate account and region');
      targets.set(key, { cloud, provider, region, imageId });
    }
  }
  if (!profile) throw Error('Supply at least one Packer manifest');
  return dump({
    workerImages: {
      status: 'candidate',
      release: profile.release,
      controllerFingerprint: profile.controller,
      platform: 'linux/x64',
      operator: profile.worker,
      node: profile.node,
      allowSysfsNames: profile.allow_sysfs_names === 'true',
      targets: [...targets.keys()].sort().map((key) => targets.get(key)),
    },
  });
}

module.exports = { catalog };
if (require.main === module) {
  try {
    const inputs = process.argv
      .slice(2)
      .map((p) => JSON.parse(readFileSync(p, 'utf8')));
    process.stdout.write(catalog(inputs));
  } catch {
    console.error(
      'Cannot generate catalog. Check manifests, profiles, native IDs and duplicate targets.',
    );
    process.exitCode = 1;
  }
}
