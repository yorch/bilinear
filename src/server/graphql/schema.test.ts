import { readdir } from 'node:fs/promises';
import { makeExecutableSchema } from '@graphql-tools/schema';
import { describe, expect, it } from 'vitest';
import { resolvers } from './resolvers';
import { typeDefs } from './schema';

/**
 * Builds the real executable schema the way `/api/graphql` does.
 *
 * Until this existed, an SDL syntax error, a field pointing at a type that
 * was renamed or deleted, or a resolver map keyed to a type the SDL doesn't
 * declare would all pass `yarn typecheck`, `yarn test`, and `yarn build` —
 * `typeDefs` is just a template literal and nothing parsed it — and surface
 * only when a server booted. That is a whole-API outage from a class of
 * mistake a two-line test catches.
 */
describe('GraphQL schema', () => {
  const schema = makeExecutableSchema({
    resolvers,
    typeDefs,
  });

  it('parses and every referenced type resolves', () => {
    // makeExecutableSchema throws on unparseable SDL or an unknown type
    // reference, so reaching here is most of the assertion.
    expect(schema.getQueryType()).toBeDefined();
    expect(schema.getMutationType()).toBeDefined();
  });

  it('has no resolvers for types or fields the SDL does not declare', () => {
    // Catches a resolver left behind after its schema field was renamed or
    // removed — dead code that reads as live. Checked by hand rather than
    // via makeExecutableSchema's `requireResolversToMatchSchema`, which this
    // version of @graphql-tools/schema does not accept.
    const orphans: string[] = [];
    for (const [typeName, fieldMap] of Object.entries(resolvers)) {
      const type = schema.getType(typeName);
      if (!type) {
        orphans.push(typeName);
        continue;
      }
      if (!('getFields' in type) || typeof fieldMap !== 'object' || fieldMap === null) {
        continue;
      }
      const declared = type.getFields() as Record<string, unknown>;
      for (const fieldName of Object.keys(fieldMap)) {
        // Scalars and union/interface resolvers carry `__`-prefixed and
        // config keys that are not fields.
        if (fieldName.startsWith('__')) {
          continue;
        }
        if (!(fieldName in declared)) {
          orphans.push(`${typeName}.${fieldName}`);
        }
      }
    }
    expect(orphans).toEqual([]);
  });

  it('exposes the membership-management surface', () => {
    const mutation = schema.getMutationType();
    const query = schema.getQueryType();
    const mutationFields = mutation ? Object.keys(mutation.getFields()) : [];
    const queryFields = query ? Object.keys(query.getFields()) : [];

    expect(mutationFields).toEqual(
      expect.arrayContaining([
        'organizationInviteAccept',
        'organizationInviteCreate',
        'organizationInviteRevoke',
        'organizationMemberRemove',
        'organizationSwitch',
      ]),
    );
    expect(queryFields).toEqual(
      expect.arrayContaining(['organizationInvites', 'viewerOrganizations']),
    );
  });

  it('returns one shared payload from every enter-an-organization mutation', () => {
    // These three drifted apart as separate types once already; pinning them
    // to one type is the point of EnterOrganizationPayload.
    const fields = schema.getMutationType()?.getFields();
    const names = ['organizationCreate', 'organizationSwitch', 'organizationInviteAccept'].map(f =>
      String(fields?.[f]?.type),
    );
    expect(names).toEqual([
      'EnterOrganizationPayload!',
      'EnterOrganizationPayload!',
      'EnterOrganizationPayload!',
    ]);
  });
});

describe('resolver coverage', () => {
  const schema = makeExecutableSchema({ resolvers, typeDefs });

  it('every Query and Mutation field has a resolver', () => {
    // The orphan check above catches a resolver with no schema field. This is
    // the other direction: a field declared in the SDL but never wired into
    // `resolvers/index.ts` falls back to default resolution, which returns
    // `undefined` — a non-null field then nulls the whole response at
    // runtime, and nothing before this would have said so.
    const missing: string[] = [];
    for (const rootName of ['Query', 'Mutation'] as const) {
      const rootType = schema.getType(rootName);
      // `resolvers` also holds scalar types (DateTime, JSON), so it is not a
      // uniform map of field maps — narrow through `unknown` at the one key
      // we actually index rather than lying about the whole object's shape.
      const wired = (resolvers[rootName] ?? {}) as unknown as Record<string, unknown>;
      if (!rootType || !('getFields' in rootType)) {
        continue;
      }
      for (const fieldName of Object.keys(rootType.getFields())) {
        if (!(fieldName in wired)) {
          missing.push(`${rootName}.${fieldName}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it('every field resolver a resolver file defines is wired into the map', async () => {
    // `index.ts` lists the types one by one, so a new type block in a resolver
    // file is silently ignored until it is added there: a non-null field then
    // fails every query that selects it.
    const dir = new URL('./resolvers/', import.meta.url);
    const files = (await readdir(dir)).filter(
      f => f.endsWith('.ts') && !f.endsWith('.test.ts') && f !== 'index.ts',
    );
    const wired = resolvers as unknown as Record<string, Record<string, unknown> | undefined>;
    const missing: string[] = [];
    let checked = 0;
    for (const file of files) {
      const module = (await import(`./resolvers/${file.slice(0, -3)}.ts`)) as object;
      for (const [name, map] of Object.entries(module)) {
        if (!name.endsWith('Resolvers')) {
          continue;
        }
        for (const [type, fields] of Object.entries(map as Record<string, object>)) {
          for (const field of Object.keys(fields)) {
            checked += 1;
            if (!wired[type]?.[field]) {
              missing.push(`${file}: ${type}.${field}`);
            }
          }
        }
      }
    }
    expect(missing).toEqual([]);
    expect(checked).toBeGreaterThan(200);
  });
});
