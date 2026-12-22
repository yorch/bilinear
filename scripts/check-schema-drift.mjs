// Fails when the migrated database and prisma/schema.prisma disagree.
// Needs DATABASE_URL pointing at a database `prisma migrate deploy` has run on.
import { execFileSync } from 'node:child_process';

// The only statements a clean tree emits: both indexes come from the custom
// migration and cannot be declared in the Prisma DSL (see
// docs/DATABASE_SCHEMA.md). Anything else is drift.
const EXPECTED = new Set([
  'DROP INDEX "idx_issues_title_trgm";',
  'DROP INDEX "sync_actions_organization_id_xact_id_id_idx";',
]);

const sql = execFileSync(
  'yarn',
  [
    'prisma',
    'migrate',
    'diff',
    '--from-config-datasource',
    '--to-schema',
    'prisma/schema.prisma',
    '--script',
  ],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] },
);

const unexpected = sql
  .split('\n')
  .map(line => line.trim())
  // Drop comments, blank lines and the config-loading banner.
  .filter(line => line && !line.startsWith('--') && !line.startsWith('Loaded Prisma config'))
  .filter(line => !EXPECTED.has(line));

if (unexpected.length > 0) {
  process.stderr.write(
    `Schema drift: the migrations do not produce prisma/schema.prisma.\n\n${unexpected.join('\n')}\n`,
  );
  process.exit(1);
}
process.stdout.write('No schema drift.\n');
