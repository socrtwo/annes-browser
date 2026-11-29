import { describe, expect, it } from 'vitest';
import {
  cascadeBounds, cleanName, duplicateIndexes, GROUP_COLORS, moveInOrder, nextGroup, nextGroupColor, normalizeOrder, sortOrder, tileBounds,
  type TabSlot,
} from '../app/core/tabs.ts';

const P: TabSlot = { pinned: true };
const U: TabSlot = { pinned: false };
const G = (group: number): TabSlot => ({ pinned: false, group });

describe('tab names', () => {
  it('are text only: control, direction and invisible characters go, space collapses, length is bounded', () => {
    expect(cleanName('  Work‮<b>\n\tstuff​ ', 40)).toBe('Work <b> stuff');
    expect(cleanName('x'.repeat(100), 40)).toHaveLength(40);
    expect(cleanName('😀'.repeat(50), 10)).toBe('😀'.repeat(10));
    expect(cleanName(42, 40)).toBe('');
    expect(cleanName('\u0000\u0007', 40)).toBe('');
  });
});

describe('tab order', () => {
  it('puts pinned tabs first and gathers each group where its first tab is', () => {
    expect(normalizeOrder([U, P, G(1), U, G(2), G(1), P, G(2)])).toEqual([1, 6, 0, 2, 5, 3, 4, 7]);
  });
  it('leaves an order that already obeys the rules alone', () => {
    const tabs = [P, P, U, G(1), G(1), U, G(2)];
    expect(normalizeOrder(tabs)).toEqual(tabs.map((_, i) => i));
  });
  it('moves a pinned tab among the pinned and a grouped tab inside its group, wrapping', () => {
    const tabs = [P, P, U, G(1), G(1), G(1), U];
    expect(moveInOrder(tabs, 0, -1)).toEqual([1, 0, 2, 3, 4, 5, 6]);
    expect(moveInOrder(tabs, 5, 1)).toEqual([0, 1, 2, 5, 3, 4, 6]);
    expect(moveInOrder(tabs, 3, 1)).toEqual([0, 1, 2, 4, 3, 5, 6]);
  });
  it('moves an ungrouped tab over a whole group at once', () => {
    const tabs = [U, G(1), G(1), U];
    expect(moveInOrder(tabs, 0, 1)).toEqual([1, 2, 0, 3]);
    expect(moveInOrder(tabs, 3, -1)).toEqual([0, 3, 1, 2]);
    // And wraps at the ends of the unpinned run.
    expect(moveInOrder([P, U, U], 1, -1)).toEqual([0, 2, 1]);
    for (const order of [moveInOrder(tabs, 0, 1), moveInOrder(tabs, 3, -1)]) expect(normalizeOrder(order.map((i) => tabs[i]!))).toEqual([0, 1, 2, 3]);
  });
  it('a single tab or an index out of range does not move', () => {
    expect(moveInOrder([U], 0, 1)).toEqual([0]);
    expect(moveInOrder([U, U], 5, 1)).toEqual([0, 1]);
  });
});

describe('duplicates and sorting', () => {
  it('finds tabs showing an address an earlier tab shows, keeping the given one', () => {
    expect(duplicateIndexes(['a', 'b', 'a', '', '', 'b', 'a'])).toEqual([2, 5, 6]);
    expect(duplicateIndexes(['a', 'b', 'a'], 2)).toEqual([0]);
  });
  it('sorts by title or site inside each run; pinned first, groups as blocks', () => {
    const t = (title: string, url: string, slot: TabSlot = U) => ({ ...slot, title, url });
    const tabs = [t('Zed', 'https://b.example/'), t('pin B', 'https://z.example/', P), t('alpha', 'https://www.c.example/'), t('g2', 'https://a.example/', G(1)),
      t('g1', 'https://a.example/', G(1)), t('pin A', 'https://y.example/', P), t('Mid', 'gopher://a.example/')];
    expect(sortOrder(tabs, 'title')).toEqual([5, 1, 2, 6, 4, 3, 0]);
    expect(sortOrder(tabs, 'site')).toEqual([5, 1, 6, 0, 4, 3, 2]);
  });
});

describe('groups', () => {
  it('get an unused colour, then go round the list', () => {
    expect(nextGroupColor([])).toBe(GROUP_COLORS[0]);
    expect(nextGroupColor(['blue', 'red'])).toBe('yellow');
    expect(GROUP_COLORS).toContain(nextGroupColor([...GROUP_COLORS]));
  });
  it('next and previous group wrap around', () => {
    expect(nextGroup([4, 7, 9], 7, 1)).toBe(9);
    expect(nextGroup([4, 7, 9], 9, 1)).toBe(4);
    expect(nextGroup([4, 7, 9], 4, -1)).toBe(9);
    expect(nextGroup([4, 7, 9], undefined, 1)).toBe(4);
    expect(nextGroup([], undefined, 1)).toBeUndefined();
  });
});

describe('window arrangement', () => {
  const area = { x: 0, y: 20, width: 1600, height: 1000 };
  it('tiles without overlap, inside the work area', () => {
    for (const n of [1, 2, 3, 5, 9]) {
      const r = tileBounds(n, area);
      expect(r).toHaveLength(n);
      for (const a of r) expect(a.x >= area.x && a.y >= area.y && a.x + a.width <= area.x + area.width && a.y + a.height <= area.y + area.height).toBe(true);
      for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
        const a = r[i]!; const b = r[j]!;
        expect(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y).toBe(true);
      }
    }
  });
  it('cascades with a step, all the same size, inside the work area', () => {
    const r = cascadeBounds(4, area);
    expect(r[1]!.x - r[0]!.x).toBe(32);
    expect(new Set(r.map((b) => `${b.width}x${b.height}`)).size).toBe(1);
    for (const b of cascadeBounds(40, area)) expect(b.x + b.width <= area.x + area.width && b.y + b.height <= area.y + area.height).toBe(true);
  });
});
