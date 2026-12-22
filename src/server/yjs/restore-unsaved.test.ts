import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

const db = vi.hoisted(() => ({
  documents: [] as Array<Record<string, unknown>>,
  issues: [] as Array<Record<string, unknown>>,
  keys: new Map<string, string>(),
  restore: vi.fn(async (_: object) => true),
  where: [] as Array<Record<string, unknown>>,
}));
const table = vi.hoisted(() => (rows: () => Array<Record<string, unknown>>) => ({
  findMany: async (query: { take?: number; where: Record<string, unknown> }) => {
    const { gt, in: ids } = (query.where.id ?? {}) as { gt?: string; in?: string[] };
    if (!ids) {
      db.where.push(query.where);
    }
    return rows()
      .filter(({ id }) => (!gt || String(id) > gt) && (!ids || ids.includes(String(id))))
      .slice(0, query.take);
  },
}));
vi.mock('@/server/lib/prisma', () => ({
  prisma: { document: table(() => db.documents), issue: table(() => db.issues) },
}));
vi.mock('@/server/lib/redis', () => ({
  redis: {
    get: async (key: string) => db.keys.get(key) ?? null,
    set: async (key: string, value: string) => db.keys.set(key, value),
  },
}));
vi.mock('./save-text', () => ({ restoreCollabText: db.restore }));

import { hashHtml, packState } from './collab-state';
import { renderHtml } from './render-html';
import { restoreUnsavedText, unsavedHtml } from './restore-unsaved';

function state(text: string, agreedWith: string | null) {
  const doc = new Y.Doc();
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText(text)]);
  doc.getXmlFragment('default').insert(0, [paragraph]);
  return packState(Y.encodeStateAsUpdate(doc), hashHtml(agreedWith));
}

describe('unsavedHtml', () => {
  it('finds text that was typed after the last save', () => {
    expect(unsavedHtml({ html: null, state: state('typed', null) })).toBe('<p>typed</p>');
  });

  it.each([
    ['there is no state', '<p>a</p>', null],
    ['they agree', '<p>typed</p>', state('typed', '<p>typed</p>')],
    ['the text was replaced since, or cleared', null, state('typed', '<p>typed</p>')],
    ['the history is unknown', null, state('typed', null).subarray(41)],
    // Opening alone leads to this; restoring it would take the link out.
    [
      'the editor only dropped what it does not support',
      '<p><a href="ftp:x">typed</a></p>',
      state('typed', '<p><a href="ftp:x">typed</a></p>'),
    ],
  ])('finds nothing when %s', (_label, html, bytes) => {
    expect(unsavedHtml({ html, state: bytes })).toBeNull();
  });
});

it('takes a document nobody has filled for no statement about the text', () => {
  const doc = new Y.Doc();
  doc.getMap('meta').set('lineage', 'x');
  const bytes = packState(Y.encodeStateAsUpdate(doc), hashHtml('<p>a</p>'));
  expect(unsavedHtml({ html: '<p>a</p>', state: bytes })).toBeNull();
});

it('does not write text again that the column already has', () => {
  const doc = new Y.Doc();
  const paragraph = new Y.XmlElement('paragraph');
  const text = new Y.XmlText('a');
  paragraph.insert(0, [text]);
  doc.getXmlFragment('default').insert(0, [paragraph]);
  // Not part of the HTML, so the document always has more than the column.
  text.format(0, 1, { link: { href: 'javascript:alert(1)' } });
  const html = renderHtml(doc);
  expect(html).not.toContain('javascript');
  const bytes = packState(Y.encodeStateAsUpdate(doc), hashHtml(html));
  expect(unsavedHtml({ html, state: bytes })).toBeNull();
});

describe('restoreUnsavedText', () => {
  const issue = (id: string) => ({
    description: null,
    descriptionState: state(id, null),
    id,
    organizationId: 'o1',
  });
  beforeEach(() => {
    db.documents = [];
    db.issues = [];
    db.keys.clear();
    db.restore.mockClear();
    db.where.length = 0;
  });

  it('restores issues and documents, then only looks at what changed since', async () => {
    db.issues = [issue('i1')];
    db.documents = [
      {
        content: '<p>a</p>',
        contentState: state('ab', '<p>a</p>'),
        id: 'd1',
        organizationId: 'o1',
      },
    ];
    expect(await restoreUnsavedText(new Date('2026-01-01T01:00:00Z'))).toBe(2);
    expect(db.restore.mock.calls.map(([call]) => call)).toEqual([
      { base: '', entity: { id: 'i1', type: 'issue' }, html: '<p>i1</p>', orgId: 'o1' },
      { base: '<p>a</p>', entity: { id: 'd1', type: 'document' }, html: '<p>ab</p>', orgId: 'o1' },
    ]);
    expect(db.where[0].updatedAt).toEqual({ lte: new Date('2026-01-01T00:57:00Z') });
    db.where.length = 0;
    await restoreUnsavedText(new Date('2026-01-01T02:00:00Z'));
    expect(db.where[0].updatedAt).toEqual({
      gt: new Date('2026-01-01T00:57:00Z'),
      lte: new Date('2026-01-01T01:57:00Z'),
    });
  });

  it('reaches the rows after the first page', async () => {
    db.issues = Array.from({ length: 1_001 }, (_, i) => issue(`i${String(i).padStart(4, '0')}`));
    expect(await restoreUnsavedText()).toBe(1_001);
  });

  it('remembers how far it got when Redis does not', async () => {
    await restoreUnsavedText(new Date('2026-01-01T03:00:00Z'));
    db.keys.clear();
    db.where.length = 0;
    await restoreUnsavedText(new Date('2026-01-01T04:00:00Z'));
    expect(db.where[0].updatedAt).toMatchObject({ gt: new Date('2026-01-01T02:57:00Z') });
  });

  it('goes on after a failure, and looks at everything again next time', async () => {
    db.issues = [issue('i1'), issue('i2')];
    db.restore.mockRejectedValueOnce(new Error('database down'));
    expect(await restoreUnsavedText()).toBe(1);
    expect(db.keys.size).toBe(0);
  });
});
