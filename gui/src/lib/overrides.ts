import { invoke } from '@tauri-apps/api/core';
import i18n from '../i18n';
import { useAppConfigStore } from '../store/appConfigStore';
import { useUiStore } from '../store/uiStore';
import { showUndo } from '../store/undoStore';
import {
  effectiveTags,
  useVaultStore,
  type EffectiveItem,
  type UserOverrides,
} from '../store/vaultStore';

export interface OverridesPatch {
  category?: string | null;
  subCategory?: string | null;
  isAdult?: boolean | null;
  tags?: string[];
  note?: string | null;
  official?: EffectiveItem['meta'];
}

export interface OverridesMutationOptions {
  base?: string | null;
  message?: string;
}

type PatchResolver = OverridesPatch | ((item: EffectiveItem) => OverridesPatch);
type OverrideField = keyof UserOverrides;

type OverrideSnapshot = {
  itemId: string;
  rootKey: string;
  touched: OverrideField[];
  before: UserOverrides;
  expected: UserOverrides;
};

let mutationQueue: Promise<void> = Promise.resolve();

function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const result = mutationQueue.then(operation, operation);
  mutationQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function configuredBase(): string | null {
  const { boothRoot, defaultBoothRoot } = useAppConfigStore.getState();
  return boothRoot.trim() || defaultBoothRoot.trim() || null;
}

function configFingerprint(): string {
  const { boothRoot, defaultBoothRoot } = useAppConfigStore.getState();
  return JSON.stringify([boothRoot, defaultBoothRoot]);
}

function assertSameLibrary(fingerprint: string): void {
  if (configFingerprint() !== fingerprint) {
    throw new Error(i18n.t('tasks:overrides.librarySwitched'));
  }
}

function cloneOverrides(overrides?: UserOverrides | null): UserOverrides {
  return {
    category: overrides?.category ?? null,
    sub_category: overrides?.sub_category ?? null,
    is_adult: overrides?.is_adult ?? null,
    added_tags: [...(overrides?.added_tags ?? [])],
    removed_tags: [...(overrides?.removed_tags ?? [])],
    note: overrides?.note ?? null,
  };
}

function cleanText(value: string | null): string | null {
  const text = value?.trim() ?? '';
  return text || null;
}

function cleanTags(tags: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of tags) {
    const tag = raw.trim();
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    result.push(tag);
  }
  return result;
}

function tagsOverride(item: EffectiveItem, desiredTags: string[]): Pick<UserOverrides, 'added_tags' | 'removed_tags'> {
  const desired = new Set(cleanTags(desiredTags));
  const official = new Set(item.meta.tags.map((tag) => tag.trim()).filter(Boolean));
  return {
    added_tags: [...desired].filter((tag) => !official.has(tag)),
    removed_tags: [...official].filter((tag) => !desired.has(tag)),
  };
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function applyPatch(item: EffectiveItem, patch: OverridesPatch): {
  next: UserOverrides;
  before: UserOverrides;
  touched: OverrideField[];
} {
  const before = cloneOverrides(item.overrides);
  const next = cloneOverrides(item.overrides);
  const candidates: Array<[OverrideField, unknown]> = [];

  if (patch.category !== undefined) {
    next.category = cleanText(patch.category);
    candidates.push(['category', next.category]);
  }
  if (patch.subCategory !== undefined) {
    next.sub_category = cleanText(patch.subCategory);
    candidates.push(['sub_category', next.sub_category]);
  }
  if (patch.isAdult !== undefined) {
    next.is_adult = patch.isAdult;
    candidates.push(['is_adult', next.is_adult]);
  }
  if (patch.note !== undefined) {
    next.note = cleanText(patch.note);
    candidates.push(['note', next.note]);
  }
  if (patch.tags !== undefined) {
    const tagValues = tagsOverride(item, patch.tags);
    next.added_tags = tagValues.added_tags;
    next.removed_tags = tagValues.removed_tags;
    candidates.push(['added_tags', next.added_tags], ['removed_tags', next.removed_tags]);
  }

  const touched = candidates
    .filter(([field, value]) => !sameValue(before[field], value))
    .map(([field]) => field);
  return { next, before, touched };
}

function patchStillCurrent(item: EffectiveItem, snapshot: OverrideSnapshot): boolean {
  const current = cloneOverrides(item.overrides);
  return snapshot.touched.every((field) => sameValue(current[field], snapshot.expected[field]));
}

function restoreSnapshot(item: EffectiveItem, snapshot: OverrideSnapshot): UserOverrides {
  const restored = cloneOverrides(item.overrides);
  for (const field of snapshot.touched) {
    if (field === 'added_tags' || field === 'removed_tags') {
      restored[field] = [...snapshot.before[field]];
    } else if (field === 'category') {
      restored.category = snapshot.before.category ?? null;
    } else if (field === 'sub_category') {
      restored.sub_category = snapshot.before.sub_category ?? null;
    } else if (field === 'is_adult') {
      restored.is_adult = snapshot.before.is_adult ?? null;
    } else {
      restored.note = snapshot.before.note ?? null;
    }
  }
  return restored;
}

async function latestItem(base: string | null, itemId: string): Promise<EffectiveItem> {
  const item = await invoke<EffectiveItem | null>('vault_get_item', { base, itemId });
  if (!item) {
    throw new Error(i18n.t('tasks:overrides.notIndexed', { itemId }));
  }
  return item;
}

async function writeOverrides(base: string | null, itemId: string, overrides: UserOverrides): Promise<void> {
  await invoke('vault_set_overrides', { base, itemId, overrides });
}

async function refreshIfCurrent(base: string | null, fingerprint: string): Promise<void> {
  if (configFingerprint() !== fingerprint) return;
  await useVaultStore.getState().loadItems(base, { silent: true });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function defaultMessage(patch: OverridesPatch, count: number): string {
  if (count === 1 && patch.tags !== undefined) return i18n.t('tasks:overrides.updatedTags');
  let label: string;
  if (patch.category !== undefined) label = i18n.t('tasks:overrides.updatedField.category');
  else if (patch.subCategory !== undefined) label = i18n.t('tasks:overrides.updatedField.subCategory');
  else if (patch.isAdult !== undefined) label = i18n.t('tasks:overrides.updatedField.isAdult');
  else if (patch.note !== undefined) label = i18n.t('tasks:overrides.updatedField.note');
  else label = i18n.t('tasks:overrides.updatedField.tags');
  return count > 1 ? i18n.t('tasks:overrides.updatedWithCount', { label, count }) : label;
}

async function undoSnapshots(
  snapshots: OverrideSnapshot[],
  base: string | null,
  fingerprint: string,
): Promise<boolean> {
  return enqueue(async () => {
    let restoredCount = 0;
    let skippedCount = 0;
    const failures: string[] = [];

    for (const snapshot of [...snapshots].reverse()) {
      try {
        assertSameLibrary(fingerprint);
        const current = await latestItem(base, snapshot.itemId);
        if (current.meta.root_key !== snapshot.rootKey) {
          throw new Error(i18n.t('tasks:overrides.notInOriginalLibrary'));
        }
        if (!patchStillCurrent(current, snapshot)) {
          skippedCount += 1;
          continue;
        }
        await writeOverrides(base, snapshot.itemId, restoreSnapshot(current, snapshot));
        restoredCount += 1;
      } catch (error) {
        failures.push(`#${snapshot.itemId}: ${errorText(error)}`);
      }
    }

    try {
      await refreshIfCurrent(base, fingerprint);
    } catch (error) {
      failures.push(i18n.t('tasks:overrides.refreshFailed', { error: errorText(error) }));
    }

    const parts = [i18n.t('tasks:overrides.undoDone', { count: restoredCount })];
    if (skippedCount > 0) parts.push(i18n.t('tasks:overrides.undoSkipped', { count: skippedCount }));
    if (failures.length > 0) {
      parts.push(i18n.t('tasks:overrides.undoFailed', { count: failures.length, error: failures[0] }));
    }
    const sep = i18n.resolvedLanguage?.startsWith('en') ? '; ' : '；';
    useUiStore.getState().setStatus(parts.join(sep));
    return failures.length === 0;
  });
}

async function mutate(
  inputItems: EffectiveItem[],
  resolver: PatchResolver,
  options: OverridesMutationOptions = {},
): Promise<boolean> {
  return enqueue(async () => {
    const items = [...new Map(inputItems.map((item) => [item.meta.item_id, item])).values()];
    if (items.length === 0) return false;
    if (new Set(items.map((item) => item.meta.root_key)).size > 1) {
      useUiStore.getState().setStatus(i18n.t('tasks:overrides.crossLibrary'));
      return false;
    }

    const base = options.base !== undefined ? options.base : configuredBase();
    const fingerprint = configFingerprint();
    const rootKey = items[0].meta.root_key;
    const snapshots: OverrideSnapshot[] = [];
    const failures: string[] = [];
    let staticPatch: OverridesPatch | null = typeof resolver === 'function' ? null : resolver;

    try {
      for (const item of items) {
        try {
          assertSameLibrary(fingerprint);
          const current = await latestItem(base, item.meta.item_id);
          if (current.meta.root_key !== rootKey) {
            throw new Error(i18n.t('tasks:overrides.notInCurrentLibrary'));
          }
          const patch = typeof resolver === 'function' ? resolver(current) : resolver;
          staticPatch = patch;
          const editingItem = patch.official
            ? { ...current, meta: { ...current.meta, tags: patch.official.tags } }
            : current;
          const { next, before, touched } = applyPatch(editingItem, patch);
          if (touched.length === 0) continue;
          await writeOverrides(base, item.meta.item_id, next);
          snapshots.push({
            itemId: item.meta.item_id,
            rootKey,
            touched,
            before,
            expected: next,
          });
        } catch (error) {
          failures.push(`#${item.meta.item_id}: ${errorText(error)}`);
        }
      }

      if (snapshots.length > 0) {
        try {
          await refreshIfCurrent(base, fingerprint);
        } catch (error) {
          failures.push(i18n.t('tasks:overrides.refreshFailed', { error: errorText(error) }));
        }
        if (snapshots.some((snapshot) => snapshot.touched.length > 0)) {
          let message = options.message ?? defaultMessage(staticPatch ?? {}, snapshots.length);
          if (failures.length > 0) {
            message = i18n.t('tasks:overrides.withFailures', { label: message, count: failures.length });
          }
          showUndo(message, async () => {
            await undoSnapshots(snapshots, base, fingerprint);
          });
        }
      }

      if (failures.length > 0) {
        useUiStore.getState().setStatus(
          snapshots.length > 0
            ? i18n.t('tasks:overrides.partialModified', {
                done: snapshots.length,
                failed: failures.length,
                error: failures[0],
              })
            : i18n.t('tasks:overrides.allFailed', {
                failed: failures.length,
                error: failures[0],
              }),
        );
      } else if (snapshots.length === 0) {
        useUiStore.getState().setStatus(i18n.t('tasks:overrides.noChange'));
      }
      return snapshots.length > 0;
    } catch (error) {
      useUiStore.getState().setStatus(i18n.t('tasks:overrides.saveFailed', { error: errorText(error) }));
      return false;
    }
  });
}

export function saveOverrides(
  item: EffectiveItem,
  patch: PatchResolver,
  options?: OverridesMutationOptions,
): Promise<boolean> {
  return mutate([item], patch, options);
}

export async function addTag(
  items: EffectiveItem[],
  tag: string,
  options?: OverridesMutationOptions,
): Promise<void> {
  const value = tag.trim();
  if (!value) return;
  await mutate(
    items,
    (item) => ({ official: item.meta, tags: [...effectiveTags(item), value] }),
    { ...options, message: options?.message ?? i18n.t('tasks:overrides.addedTag', { tag: value }) },
  );
}

export async function removeTag(
  items: EffectiveItem[],
  tag: string,
  options?: OverridesMutationOptions,
): Promise<void> {
  const value = tag.trim();
  if (!value) return;
  await mutate(
    items,
    (item) => ({ official: item.meta, tags: effectiveTags(item).filter((itemTag) => itemTag !== value) }),
    { ...options, message: options?.message ?? i18n.t('tasks:overrides.removedTag', { tag: value }) },
  );
}

export async function changeCategory(
  items: EffectiveItem[],
  category: string,
  options?: OverridesMutationOptions,
): Promise<void> {
  const value = category.trim();
  if (!value) {
    useUiStore.getState().setStatus(i18n.t('tasks:overrides.emptyCategory'));
    return;
  }
  await mutate(
    items,
    { category: value },
    {
      ...options,
      message: options?.message ?? i18n.t('tasks:overrides.changedCategory', { count: items.length, category: value }),
    },
  );
}
