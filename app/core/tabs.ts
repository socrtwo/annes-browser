/**
 * Tab-strip arithmetic for pinned tabs, tab groups, stacks, sorting and window arrangement. Pure:
 * the window controller keeps the tabs and asks these functions where things go.
 *
 * Model. Every tab may be pinned, or belong to at most one group (never both). Pinned tabs come
 * first, then the rest; each group's tabs are contiguous. A stack is a group drawn as one slot in
 * the tab strip (a collapsed group whose label is the title of its current tab); everything else
 * about it is a group.
 */

import { siteKey } from './keynav.ts';

/** What the order functions need to know about a tab. */
export interface TabSlot {
  pinned: boolean;
  group?: number | undefined;
}

export const GROUP_COLORS = ['blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange', 'grey'] as const;
export type GroupColor = (typeof GROUP_COLORS)[number];
export const isGroupColor = (v: unknown): v is GroupColor => (GROUP_COLORS as readonly unknown[]).includes(v);

export const MAX_GROUP_NAME = 40;
export const MAX_WINDOW_NAME = 60;
export const MAX_GROUPS = 100;

/**
 * A name typed by the user (a group or a window): text only. Control characters, direction
 * overrides and invisible formatting characters are removed, white space is collapsed, and the
 * result is cut to `max` characters. The interface shows it with `textContent` only.
 */
export function cleanName(raw: unknown, max: number): string {
  if (typeof raw !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  const text = raw.slice(0, 1000).replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁩﻿]/g, ' ').replace(/\s+/g, ' ').trim();
  return [...text].slice(0, max).join('').trim();
}

/**
 * The order the strip must have: pinned tabs first (in their current order), then the others, with
 * each group's tabs gathered at the place of that group's first tab. Returns the new order as
 * indexes into `tabs`. Stable: an order that already obeys the rules is returned unchanged.
 */
export function normalizeOrder(tabs: readonly TabSlot[]): number[] {
  const pinned: number[] = [];
  const rest: number[] = [];
  const groups = new Map<number, number[]>();
  for (let i = 0; i < tabs.length; i++) {
    const t = tabs[i]!;
    if (t.pinned) { pinned.push(i); continue; }
    if (t.group === undefined) { rest.push(i); continue; }
    const members = groups.get(t.group);
    if (members) members.push(i);
    else { groups.set(t.group, [i]); rest.push(-1 - t.group); }
  }
  return [...pinned, ...rest.flatMap((i) => (i >= 0 ? [i] : groups.get(-1 - i)!))];
}

/** First and last index (inclusive) of the run of tabs `index` may move within. */
function moveRange(tabs: readonly TabSlot[], index: number): [number, number] {
  const t = tabs[index]!;
  const pinnedEnd = tabs.findIndex((x) => !x.pinned);
  const firstUnpinned = pinnedEnd < 0 ? tabs.length : pinnedEnd;
  if (t.pinned) return [0, firstUnpinned - 1];
  if (t.group !== undefined) {
    const first = tabs.findIndex((x) => !x.pinned && x.group === t.group);
    let last = first;
    while (last + 1 < tabs.length && tabs[last + 1]!.group === t.group && !tabs[last + 1]!.pinned) last++;
    return [first, last];
  }
  return [firstUnpinned, tabs.length - 1];
}

/**
 * Move one tab a step left (-1) or right (+1), wrapping at the ends of its run: pinned tabs among
 * the pinned, a grouped tab inside its group, and an ungrouped tab among the unpinned tabs, stepping
 * over a whole group at once. Returns the new order as indexes into `tabs` (`tabs` must already
 * obey `normalizeOrder`).
 */
export function moveInOrder(tabs: readonly TabSlot[], index: number, delta: 1 | -1): number[] {
  const order = tabs.map((_, i) => i);
  if (index < 0 || index >= tabs.length) return order;
  const [lo, hi] = moveRange(tabs, index);
  if (hi <= lo) return order;
  const t = tabs[index]!;
  if (t.pinned || t.group !== undefined) {
    const to = index + delta > hi ? lo : index + delta < lo ? hi : index + delta;
    order.splice(index, 1);
    order.splice(to, 0, index);
    return order;
  }
  // Ungrouped: units are single ungrouped tabs or whole groups.
  const units: number[][] = [];
  for (let i = lo; i <= hi; i++) {
    const g = tabs[i]!.group;
    const last = units.at(-1);
    if (g !== undefined && last && tabs[last[0]!]!.group === g) last.push(i);
    else units.push([i]);
  }
  const at = units.findIndex((u) => u[0] === index);
  const [unit] = units.splice(at, 1);
  const to = at + delta > units.length ? 0 : at + delta < 0 ? units.length : at + delta;
  units.splice(to, 0, unit!);
  return [...order.slice(0, lo), ...units.flat(), ...order.slice(hi + 1)];
}

/** Indexes of tabs whose address another tab before them already shows. `keep` (if given) is never one of them. */
export function duplicateIndexes(urls: readonly string[], keep?: number): number[] {
  const firstAt = new Map<string, number>();
  if (keep !== undefined && urls[keep]) firstAt.set(urls[keep]!, keep);
  const out: number[] = [];
  urls.forEach((u, i) => {
    if (!u || i === keep) return;
    if (firstAt.has(u)) out.push(i);
    else firstAt.set(u, i);
  });
  return out;
}

/** The site a tab belongs to, for sorting and grouping: host name without `www.`, or '' for other pages. */
export function tabSite(url: string): string {
  return siteKey(url) ?? '';
}

/**
 * The order for Arrange Tabs By: pinned tabs stay first and groups stay where they are as blocks;
 * the tabs inside each run (the pinned, each group, the ungrouped tabs) are sorted by title or by
 * site (then title). Returns the new order as indexes into `tabs`.
 */
export function sortOrder(tabs: readonly (TabSlot & { title: string; url: string })[], by: 'title' | 'site'): number[] {
  const key = (i: number) => {
    const t = tabs[i]!;
    return by === 'site' ? [tabSite(t.url) || '￿', t.title.toLowerCase()] : [t.title.toLowerCase(), tabSite(t.url)];
  };
  const cmp = (a: number, b: number) => {
    const [a1, a2] = key(a);
    const [b1, b2] = key(b);
    return a1!.localeCompare(b1!) || a2!.localeCompare(b2!) || a - b;
  };
  const base = normalizeOrder(tabs);
  const pinned = base.filter((i) => tabs[i]!.pinned).sort(cmp);
  const ungrouped = base.filter((i) => !tabs[i]!.pinned && tabs[i]!.group === undefined).sort(cmp);
  // Groups keep their places among the ungrouped tabs' positions: blocks are put back in order.
  const out = [...pinned];
  const seen = new Set<number>();
  let u = 0;
  for (const i of base) {
    const t = tabs[i]!;
    if (t.pinned) continue;
    if (t.group === undefined) { out.push(ungrouped[u++]!); continue; }
    if (seen.has(t.group)) continue;
    seen.add(t.group);
    out.push(...base.filter((j) => !tabs[j]!.pinned && tabs[j]!.group === t.group).sort(cmp));
  }
  return out;
}

/** The next colour for a new group: the first not used yet, else round the list. */
export function nextGroupColor(used: readonly string[]): GroupColor {
  return GROUP_COLORS.find((c) => !used.includes(c)) ?? GROUP_COLORS[used.length % GROUP_COLORS.length]!;
}

/** The first tab index of the group after (or before) the active tab's position, wrapping. Groups are given in strip order. */
export function nextGroup(groupsInOrder: readonly number[], current: number | undefined, delta: 1 | -1): number | undefined {
  if (groupsInOrder.length === 0) return undefined;
  const at = current === undefined ? -1 : groupsInOrder.indexOf(current);
  if (at < 0) return delta > 0 ? groupsInOrder[0] : groupsInOrder.at(-1);
  return groupsInOrder[(at + delta + groupsInOrder.length) % groupsInOrder.length];
}

export interface Rect { x: number; y: number; width: number; height: number }

/** Cascade: each window a little below and to the right of the one before, all the same size. */
export function cascadeBounds(count: number, area: Rect, step = 32): Rect[] {
  const width = Math.max(480, Math.round(area.width * 0.7));
  const height = Math.max(320, Math.round(area.height * 0.75));
  const room = Math.max(1, Math.floor(Math.min(area.width - width, area.height - height) / step) + 1);
  return Array.from({ length: count }, (_, i) => {
    const k = i % room;
    return { x: area.x + k * step, y: area.y + k * step, width: Math.min(width, area.width), height: Math.min(height, area.height) };
  });
}

/** Tile: a grid with as many columns as needed for a roughly square layout; no two windows overlap. */
export function tileBounds(count: number, area: Rect): Rect[] {
  if (count <= 0) return [];
  const cols = Math.ceil(Math.sqrt(count));
  const rows = Math.ceil(count / cols);
  const w = Math.floor(area.width / cols);
  const h = Math.floor(area.height / rows);
  return Array.from({ length: count }, (_, i) => ({ x: area.x + (i % cols) * w, y: area.y + Math.floor(i / cols) * h, width: w, height: h }));
}
