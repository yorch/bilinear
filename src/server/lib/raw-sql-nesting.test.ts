import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The production build holds more than one copy of the Prisma runtime, and the
 * client is one global shared by all of them. A tagged `$queryRaw` builds its
 * query with the CLIENT's copy, which does not recognise a `Prisma.sql` fragment
 * made by the caller's copy and binds it as a JSON parameter: Postgres then
 * rejects the query, in production only. Building the whole query with
 * `Prisma.sql` and passing it as an argument keeps it in one copy.
 */
const TAGGED =
  /\$(?:queryRaw|executeRaw)(?:<[^`(]*>)?`((?:[^`$]|\$(?!\{)|\$\{(?:[^`{}]|`[^`]*`)*\})*)`/g;
/** A fragment is built in place, or is a constant named `…_SQL`. */
const FRAGMENT = /\$\{\s*(?:Prisma\.\w+|[A-Z][A-Z0-9_]*_SQL\b)/;

function nestedFragments(source: string): string[] {
  return [...source.matchAll(TAGGED)].map(m => m[1]).filter(body => FRAGMENT.test(body));
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return sources(path);
    }
    return /\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) ? [path] : [];
  });
}

describe('raw SQL fragments', () => {
  it('recognises a fragment inside a tagged query, and only there', () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: source text under test
    expect(nestedFragments('tx.$executeRaw`VALUES ${Prisma.join(rows)}`')).toHaveLength(1);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: source text under test
    expect(nestedFragments('db.$queryRaw<Row[]>`WHERE a = ${id} AND ${LIVE_SQL}`')).toHaveLength(1);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: source text under test
    expect(nestedFragments('db.$queryRaw(Prisma.sql`WHERE ${LIVE_SQL}`)')).toHaveLength(0);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: source text under test
    expect(nestedFragments('db.$queryRaw`WHERE a = ${id}::uuid LIMIT ${MAX}`')).toHaveLength(0);
  });

  it('never nests one in a tagged query', () => {
    const offenders = sources(join(process.cwd(), 'src/server')).filter(
      path => nestedFragments(readFileSync(path, 'utf8')).length > 0,
    );
    expect(offenders).toEqual([]);
  });
});
