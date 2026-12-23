import { mongo } from 'mongoose';
import { loadConfig } from '../config/config.loader';
import { check, MigrationError } from './catalog';
import { migrate } from './migrate';

function client(uri?: string) {
  check(
    uri && /^mongodb(\+srv)?:\/\/[^/]+\/[a-zA-Z0-9_-]+(\?.*)?$/.test(uri),
    'Set dedicated migration MongoDB URIs with explicit database names',
  );
  return new mongo.MongoClient(uri, {
    serverSelectionTimeoutMS: 10000,
    writeConcern: { w: 'majority' },
  });
}

async function main() {
  process.umask(0o077);
  const [direction, action, ...args] = process.argv.slice(2);
  check(
    (direction === 'to-s3' || direction === 'to-local') &&
      (action === 'plan' || action === 'stage' || action === 'apply'),
    'Usage: node dist/migration/cli <to-s3|to-local> <plan|stage|apply> [plan-hash] [--skip-failed=N]',
  );
  const expected = action === 'plan' ? undefined : args.shift();
  check(
    !args.length || (args.length === 1 && /^--skip-failed=\d+$/.test(args[0])),
    'Invalid arguments',
  );
  const config = loadConfig(process.env.MIGRATION_CONFIG);
  const s3 = config.snapshots?.s3;
  const pins = config.runtime.docker?.images?.pinnedIds;
  check(
    s3?.enabled && s3.prefix && pins,
    'Configure S3, prefix and base image pins',
  );
  const directory = process.env.MIGRATION_ARCHIVES;
  const runtimeDir = process.env.MIGRATION_RUNTIME_DIR;
  check(
    directory && runtimeDir,
    'Set MIGRATION_ARCHIVES and MIGRATION_RUNTIME_DIR',
  );
  const source = client(process.env.MIGRATION_SOURCE_URI);
  const target = client(process.env.MIGRATION_TARGET_URI);
  try {
    const report = await migrate({
      source: source.db(),
      target: target.db(),
      direction,
      action,
      expected,
      directory,
      runtimeDir,
      pins,
      s3,
      prefix: s3.prefix,
      skipFailed: args.length ? Number(args[0].split('=')[1]) : 0,
    });
    console.log(JSON.stringify(report));
  } finally {
    await Promise.all([source.close(), target.close()]);
  }
}

void main().catch((err) => {
  // SDK and driver errors may include credentials, object keys or customer data.
  console.error(
    err instanceof MigrationError
      ? err.message
      : 'Migration failed. Check configuration, connectivity, archives and private staging state.',
  );
  process.exitCode = 1;
});
