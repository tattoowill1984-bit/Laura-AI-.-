import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets, withNightwatchFileLock } from './nightwatch/index.js';

export type EverydayListCategory = 'groceries' | 'errands' | 'packing' | 'shopping' | 'checklist';

export interface EverydayListItem {
  id: string;
  text: string;
  done: boolean;
  addedAt: string;
  doneAt?: string;
}

export interface EverydayListRecord {
  id: string;
  name: string;
  slug: string;
  category: EverydayListCategory;
  items: EverydayListItem[];
  createdAt: string;
  updatedAt: string;
}

const DEFAULT_STATE_DIR = path.resolve(process.cwd(), '.sovereign_state');
const LISTS_FILE = 'everyday_lists.json';
const LISTS_LOCK = 'everyday_lists.lock';

function resolvePaths(customBaseDir?: string): { dir: string; filePath: string; lockPath: string } {
  const dir = customBaseDir ? path.resolve(customBaseDir) : DEFAULT_STATE_DIR;
  return {
    dir,
    filePath: path.join(dir, LISTS_FILE),
    lockPath: path.join(dir, LISTS_LOCK)
  };
}

function slugifyListName(name: string): string {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'general';
}

function inferCategory(name: string, explicit?: string): EverydayListCategory {
  const allowed: EverydayListCategory[] = ['groceries', 'errands', 'packing', 'shopping', 'checklist'];
  if (explicit && allowed.includes(explicit.toLowerCase() as EverydayListCategory)) {
    return explicit.toLowerCase() as EverydayListCategory;
  }
  const lower = name.toLowerCase();
  if (/grocer|food|fridge|pantry|costco|market/.test(lower)) return 'groceries';
  if (/errand|chore|stop|pickup|todo/.test(lower)) return 'errands';
  if (/pack|trip|travel|camp|luggage/.test(lower)) return 'packing';
  if (/shop|buy|gift|hardware|amazon/.test(lower)) return 'shopping';
  return 'checklist';
}

function readLists(customBaseDir?: string): EverydayListRecord[] {
  const { filePath } = resolvePaths(customBaseDir);
  if (!fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Array.isArray(parsed) ? (parsed as EverydayListRecord[]) : [];
  } catch {
    return [];
  }
}

function mutateLists<T>(
  fn: (lists: EverydayListRecord[]) => { next: EverydayListRecord[]; result: T },
  customBaseDir?: string
): T {
  const { dir, filePath, lockPath } = resolvePaths(customBaseDir);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return withNightwatchFileLock(lockPath, () => {
    const current = readLists(customBaseDir);
    const { next, result } = fn(current);
    const tmp = `${filePath}.tmp.${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
    return result;
  });
}

export function listAllEverydayLists(customBaseDir?: string): EverydayListRecord[] {
  return readLists(customBaseDir);
}

export function getEverydayList(nameOrSlug: string, customBaseDir?: string): EverydayListRecord | null {
  const slug = slugifyListName(nameOrSlug);
  return readLists(customBaseDir).find((l) => l.slug === slug || l.id === nameOrSlug) || null;
}

export function createOrGetEverydayList(
  name: string,
  category?: string,
  customBaseDir?: string
): EverydayListRecord {
  const cleanName = redactSecrets(String(name || 'Checklist').trim()).redactedText.slice(0, 80) || 'Checklist';
  const slug = slugifyListName(cleanName);
  return mutateLists((lists) => {
    const existing = lists.find((l) => l.slug === slug);
    if (existing) return { next: lists, result: existing };
    const now = new Date().toISOString();
    const created: EverydayListRecord = {
      id: `lst_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
      name: cleanName,
      slug,
      category: inferCategory(cleanName, category),
      items: [],
      createdAt: now,
      updatedAt: now
    };
    return { next: [created, ...lists], result: created };
  }, customBaseDir);
}

export function addItemsToEverydayList(
  listName: string,
  rawItems: string[],
  options: { category?: string; customBaseDir?: string } = {}
): { list: EverydayListRecord; addedCount: number } {
  const cleanName = redactSecrets(String(listName || 'Checklist').trim()).redactedText.slice(0, 80) || 'Checklist';
  const slug = slugifyListName(cleanName);
  const candidates = (rawItems || [])
    .map((s) => redactSecrets(String(s || '').trim()).redactedText.slice(0, 140))
    .filter(Boolean);

  return mutateLists((lists) => {
    const now = new Date().toISOString();
    let idx = lists.findIndex((l) => l.slug === slug);
    let target: EverydayListRecord;
    if (idx < 0) {
      target = {
        id: `lst_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
        name: cleanName,
        slug,
        category: inferCategory(cleanName, options.category),
        items: [],
        createdAt: now,
        updatedAt: now
      };
      lists = [target, ...lists];
      idx = 0;
    } else {
      target = { ...lists[idx], items: [...lists[idx].items] };
    }

    let addedCount = 0;
    for (const text of candidates) {
      const lower = text.toLowerCase();
      const dup = target.items.find((i) => !i.done && i.text.toLowerCase() === lower);
      if (dup) continue;
      target.items.push({
        id: `li_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
        text,
        done: false,
        addedAt: now
      });
      addedCount += 1;
    }
    target.updatedAt = now;
    const next = lists.map((l, i) => (i === idx ? target : l));
    return { next, result: { list: target, addedCount } };
  }, options.customBaseDir);
}

export function setEverydayListItemDone(
  listName: string,
  itemIdOrText: string,
  done = true,
  customBaseDir?: string
): { list: EverydayListRecord | null; updatedItem: EverydayListItem | null } {
  const slug = slugifyListName(listName);
  const needle = String(itemIdOrText || '').trim().toLowerCase();
  if (!needle) return { list: null, updatedItem: null };

  return mutateLists((lists) => {
    const idx = lists.findIndex((l) => l.slug === slug || l.id === listName);
    if (idx < 0) return { next: lists, result: { list: null, updatedItem: null } };
    const now = new Date().toISOString();
    let updatedItem: EverydayListItem | null = null;
    const target: EverydayListRecord = {
      ...lists[idx],
      items: lists[idx].items.map((item) => {
        const match =
          item.id === itemIdOrText ||
          item.text.toLowerCase() === needle ||
          item.text.toLowerCase().includes(needle);
        if (!match || updatedItem) return item;
        updatedItem = {
          ...item,
          done,
          doneAt: done ? now : undefined
        };
        return updatedItem;
      }),
      updatedAt: now
    };
    return {
      next: lists.map((l, i) => (i === idx ? target : l)),
      result: { list: target, updatedItem }
    };
  }, customBaseDir);
}

export function removeItemFromEverydayList(
  listName: string,
  itemIdOrText: string,
  customBaseDir?: string
): { list: EverydayListRecord | null; removed: boolean } {
  const slug = slugifyListName(listName);
  const needle = String(itemIdOrText || '').trim().toLowerCase();
  return mutateLists((lists) => {
    const idx = lists.findIndex((l) => l.slug === slug || l.id === listName);
    if (idx < 0) return { next: lists, result: { list: null, removed: false } };
    const before = lists[idx].items.length;
    const filtered = lists[idx].items.filter(
      (i) => i.id !== itemIdOrText && i.text.toLowerCase() !== needle
    );
    const target: EverydayListRecord = {
      ...lists[idx],
      items: filtered,
      updatedAt: new Date().toISOString()
    };
    return {
      next: lists.map((l, i) => (i === idx ? target : l)),
      result: { list: target, removed: filtered.length < before }
    };
  }, customBaseDir);
}

export function clearCompletedEverydayListItems(
  listName: string,
  customBaseDir?: string
): { list: EverydayListRecord | null; clearedCount: number } {
  const slug = slugifyListName(listName);
  return mutateLists((lists) => {
    const idx = lists.findIndex((l) => l.slug === slug || l.id === listName);
    if (idx < 0) return { next: lists, result: { list: null, clearedCount: 0 } };
    const remaining = lists[idx].items.filter((i) => !i.done);
    const clearedCount = lists[idx].items.length - remaining.length;
    const target: EverydayListRecord = {
      ...lists[idx],
      items: remaining,
      updatedAt: new Date().toISOString()
    };
    return {
      next: lists.map((l, i) => (i === idx ? target : l)),
      result: { list: target, clearedCount }
    };
  }, customBaseDir);
}

export function resetEverydayList(
  listName: string,
  customBaseDir?: string
): EverydayListRecord | null {
  const slug = slugifyListName(listName);
  return mutateLists((lists) => {
    const idx = lists.findIndex((l) => l.slug === slug || l.id === listName);
    if (idx < 0) return { next: lists, result: null };
    const now = new Date().toISOString();
    const target: EverydayListRecord = {
      ...lists[idx],
      items: lists[idx].items.map((i) => ({ ...i, done: false, doneAt: undefined })),
      updatedAt: now
    };
    return {
      next: lists.map((l, i) => (i === idx ? target : l)),
      result: target
    };
  }, customBaseDir);
}

export function deleteEverydayList(listName: string, customBaseDir?: string): boolean {
  const slug = slugifyListName(listName);
  return mutateLists((lists) => {
    const next = lists.filter((l) => l.slug !== slug && l.id !== listName);
    return { next, result: next.length < lists.length };
  }, customBaseDir);
}
