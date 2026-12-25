import { buildSchema } from 'graphql';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { typeDefs } from '@/server/graphql/schema';
import { addTrackingSink, trackResponse } from '.';
import { MUTATION_EVENTS } from './events';

describe('MUTATION_EVENTS', () => {
  it('names only mutations the server has', () => {
    const fields = buildSchema(typeDefs).getMutationType()?.getFields() ?? {};
    expect(Object.keys(MUTATION_EVENTS).filter(name => !(name in fields))).toEqual([]);
  });
});

describe('trackResponse', () => {
  const sink = vi.fn();
  let remove = () => {};
  const listen = () => {
    remove = addTrackingSink(sink);
  };
  afterEach(() => {
    remove();
    sink.mockReset();
  });

  it('reports a successful mutation without anything from its result', () => {
    listen();
    trackResponse({ data: { issueCreate: { issue: { title: 'Secret' }, success: true } } });
    expect(sink.mock.calls).toEqual([[{ name: 'issue_created' }]]);
  });

  it('reports nothing for refused writes, failures and reads', () => {
    listen();
    trackResponse({ data: { issueCreate: { success: false } } });
    trackResponse({ data: { issueCreate: null } });
    trackResponse({ data: { issueCreate: { success: true } }, errors: [{}] });
    trackResponse({ data: { constructor: {}, issues: [{}] } });
    expect(sink).not.toHaveBeenCalled();
  });

  it('stops after the sink is removed, and survives one that throws', () => {
    listen();
    sink.mockImplementation(() => {
      throw new Error('vendor');
    });
    expect(() => trackResponse({ data: { teamCreate: { success: true } } })).not.toThrow();
    remove();
    trackResponse({ data: { teamCreate: { success: true } } });
    expect(sink).toHaveBeenCalledTimes(1);
  });
});
