import { describe, expect, it } from 'vitest';
import { compareManualOrder, type OrderedIssue, planReorder } from './issue-order';

function column(...orders: number[]): OrderedIssue[] {
  return orders.map((sortOrder, i) => ({
    createdAt: `2026-01-${String(i + 1).padStart(2, '0')}`,
    id: String.fromCharCode(97 + i),
    sortOrder,
  }));
}

/** Apply the plan and return the order every client would then draw. */
function drop(items: OrderedIssue[], draggedId: string, overId: string | null): string {
  const dragged = items.find(i => i.id === draggedId) ?? {
    createdAt: '2025-01-01',
    id: draggedId,
    sortOrder: 0,
  };
  const next = new Map([...items, dragged].map(i => [i.id, { ...i }]));
  for (const write of planReorder(items, draggedId, overId)) {
    for (const id of write.ids) {
      (next.get(id) as OrderedIssue).sortOrder = write.sortOrder;
    }
  }
  return [...next.values()]
    .sort(compareManualOrder)
    .map(i => i.id)
    .join('');
}

function arrayMove(ids: string, dragged: string, over: string): string {
  const rest = [...ids].filter(c => c !== dragged);
  rest.splice(ids.indexOf(over), 0, dragged);
  return rest.join('');
}

describe('planReorder within a column', () => {
  const shapes: Record<string, number[]> = {
    'all tied at 0': [0, 0, 0, 0, 0],
    distinct: [1, 2, 3, 4, 5],
    'negative and mixed': [-3, -3, 0, 0, 7],
    'tie in the middle': [1, 2, 2, 2, 3],
  };
  for (const [name, orders] of Object.entries(shapes)) {
    it(`follows arrayMove for every pair: ${name}`, () => {
      const items = column(...orders);
      const ids = items.map(i => i.id).join('');
      for (const dragged of ids) {
        for (const over of ids) {
          expect(drop(items, dragged, over), `${dragged} on ${over}`).toBe(
            arrayMove(ids, dragged, over),
          );
        }
        expect(drop(items, dragged, null), `${dragged} on the column`).toBe(
          `${ids.replace(dragged, '')}${dragged}`,
        );
      }
    });
  }

  it('writes nothing when the card does not move', () => {
    expect(planReorder(column(0, 0), 'a', 'a')).toEqual([]);
    expect(planReorder(column(0, 0), 'b', null)).toEqual([]);
    expect(planReorder(column(0), 'a', null)).toEqual([]);
  });

  it('writes one value when the neighbours leave room', () => {
    expect(planReorder(column(1, 2, 3), 'a', 'b')).toEqual([{ ids: ['a'], sortOrder: 2.5 }]);
    expect(planReorder(column(1, 2, 3), 'c', 'a')).toEqual([{ ids: ['c'], sortOrder: 0 }]);
  });

  it('stays at two writes for a long tied column', () => {
    const items = Array.from({ length: 500 }, (_, i) => ({ id: `i${i}`, sortOrder: 0 }));
    const plan = planReorder(items, 'i0', 'i250');
    expect(plan).toHaveLength(2);
  });

  it('keeps working when midpoints run out of precision', () => {
    const items = column(1, 1 + Number.EPSILON, 5);
    expect(drop(items, 'c', 'b')).toBe('acb');
    const tied = column(1, 1 + Number.EPSILON, 1 + Number.EPSILON, 9);
    expect(drop(tied, 'd', 'c')).toBe('abdc');
  });
});

describe('planReorder from another column', () => {
  it('inserts before the card it was dropped on, and at the end for the column', () => {
    expect(drop(column(0, 0, 0), 'x', 'a')).toBe('xabc');
    expect(drop(column(0, 0, 0), 'x', 'b')).toBe('axbc');
    expect(drop(column(0, 0, 0), 'x', 'c')).toBe('abxc');
    expect(drop(column(0, 0, 0), 'x', null)).toBe('abcx');
  });

  it('keeps the current value in an empty column', () => {
    expect(planReorder([], 'x', null)).toEqual([]);
  });
});
