import { create } from 'zustand';
import { invoke } from '@tauri-apps/api/core';
import i18n from '../i18n';
import { useUiStore } from './uiStore';
import { showUndo } from './undoStore';
import { useVaultStore } from './vaultStore';

export type ListKind =
  | { type: 'manual'; item_ids: string[] }
  | { type: 'smart'; query: string };

export interface VaultList {
  id: string;
  name: string;
  description?: string | null;
  kind: ListKind;
  created_at: number;
  updated_at: number;
}

export type ManualVaultList = VaultList & {
  kind: { type: 'manual'; item_ids: string[] };
};

export type SmartVaultList = VaultList & {
  kind: { type: 'smart'; query: string };
};

export interface ListDialogState {
  open: boolean;
  mode: 'create' | 'edit';
  editingList: VaultList | null;
  initialKind: 'manual' | 'smart';
}

function nowSecs(): number {
  return Math.floor(Date.now() / 1000);
}

export function newListId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `list-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function dedupeIds(ids: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function syncVaultListQuery(lists: VaultList[], activeListId: string | null): void {
  const active = activeListId ? lists.find((l) => l.id === activeListId) : undefined;
  const nextQuery = active?.kind.type === 'smart' ? active.kind.query.trim() || null : null;
  const vault = useVaultStore.getState();
  if (vault.listQuery !== nextQuery) {
    vault.setListQuery(nextQuery);
  }
}

interface ListStoreState {
  lists: VaultList[];
  loading: boolean;
  error: string | null;
  activeListId: string | null;
  dialogState: ListDialogState;

  loadLists: () => Promise<void>;
  setActiveList: (id: string | null) => void;
  openCreateDialog: (initialKind?: 'manual' | 'smart') => void;
  openEditDialog: (list: VaultList) => void;
  closeDialog: () => void;
  upsertList: (list: VaultList) => Promise<void>;
  deleteList: (listId: string) => Promise<void>;
  addItemsToManualList: (listId: string, itemIds: string[]) => Promise<number>;
  removeItemFromManualList: (listId: string, itemId: string) => Promise<boolean>;
  toggleItemInManualList: (listId: string, itemId: string) => Promise<boolean>;
}

const CLOSED_DIALOG: ListDialogState = {
  open: false,
  mode: 'create',
  editingList: null,
  initialKind: 'manual',
};

export const useListStore = create<ListStoreState>((set, get) => ({
  lists: [],
  loading: false,
  error: null,
  activeListId: null,
  dialogState: CLOSED_DIALOG,

  loadLists: async () => {
    set({ loading: true });
    try {
      const lists = await invoke<VaultList[]>('vault_list_lists');
      const currentActive = get().activeListId;
      const validActive =
        currentActive && lists.some((l) => l.id === currentActive) ? currentActive : null;
      set({
        lists,
        activeListId: validActive,
        loading: false,
        error: null,
      });
      syncVaultListQuery(lists, validActive);
    } catch (err) {
      const msg = errorText(err);
      set({ loading: false, error: msg });
    }
  },

  setActiveList: (id) => {
    const lists = get().lists;
    const validId = id && lists.some((l) => l.id === id) ? id : null;
    set({ activeListId: validId });
    syncVaultListQuery(lists, validId);
  },

  openCreateDialog: (initialKind = 'manual') =>
    set({
      dialogState: {
        open: true,
        mode: 'create',
        editingList: null,
        initialKind,
      },
    }),

  openEditDialog: (list) =>
    set({
      dialogState: {
        open: true,
        mode: 'edit',
        editingList: list,
        initialKind: list.kind.type,
      },
    }),

  closeDialog: () => set({ dialogState: CLOSED_DIALOG }),

  upsertList: async (list) => {
    await invoke('vault_upsert_list', { list });
    set((s) => {
      const idx = s.lists.findIndex((l) => l.id === list.id);
      const next =
        idx >= 0
          ? s.lists.map((l, i) => (i === idx ? list : l))
          : [...s.lists, list];
      next.sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));
      syncVaultListQuery(next, s.activeListId);
      return { lists: next, error: null };
    });
  },

  deleteList: async (listId) => {
    const previous = get().lists.find((l) => l.id === listId);
    try {
      await invoke('vault_delete_list', { listId });
      set((s) => {
        const next = s.lists.filter((l) => l.id !== listId);
        const nextActive = s.activeListId === listId ? null : s.activeListId;
        syncVaultListQuery(next, nextActive);
        return {
          lists: next,
          activeListId: nextActive,
          error: null,
        };
      });
      if (previous) {
        showUndo(i18n.t('tasks:lists.deleted', { name: previous.name }), async () => {
          await get().upsertList(previous);
        });
      }
    } catch (err) {
      const msg = i18n.t('tasks:lists.deleteFailed', { error: errorText(err) });
      set({ error: msg });
      useUiStore.getState().setStatus(msg);
      throw err;
    }
  },

  addItemsToManualList: async (listId, itemIds) => {
    const target = get().lists.find((l) => l.id === listId);
    if (!target || target.kind.type !== 'manual') return 0;

    const prevIds = [...target.kind.item_ids];
    const existingSet = new Set(prevIds);
    const toAdd = dedupeIds(itemIds).filter((id) => !existingSet.has(id));
    if (toAdd.length === 0) {
      useUiStore.getState().setStatus(i18n.t('tasks:lists.alreadyInList', { name: target.name }));
      return 0;
    }

    const updated: VaultList = {
      ...target,
      kind: { type: 'manual', item_ids: [...prevIds, ...toAdd] },
      updated_at: nowSecs(),
    };

    try {
      await get().upsertList(updated);
      showUndo(
        i18n.t('tasks:lists.addedItems', { count: toAdd.length, name: target.name }),
        async () => {
          const current = get().lists.find((l) => l.id === listId);
          if (!current || current.kind.type !== 'manual') return;
          await get().upsertList({
            ...current,
            kind: { type: 'manual', item_ids: prevIds },
            updated_at: nowSecs(),
          });
        },
      );
      return toAdd.length;
    } catch (err) {
      useUiStore.getState().setStatus(i18n.t('tasks:lists.addFailed', { error: errorText(err) }));
      return 0;
    }
  },

  removeItemFromManualList: async (listId, itemId) => {
    const target = get().lists.find((l) => l.id === listId);
    if (!target || target.kind.type !== 'manual') return false;

    const prevIds = [...target.kind.item_ids];
    if (!prevIds.includes(itemId)) return false;

    const nextIds = prevIds.filter((id) => id !== itemId);
    const updated: VaultList = {
      ...target,
      kind: { type: 'manual', item_ids: nextIds },
      updated_at: nowSecs(),
    };

    try {
      await get().upsertList(updated);
      showUndo(i18n.t('tasks:lists.removedItem', { name: target.name }), async () => {
        const current = get().lists.find((l) => l.id === listId);
        if (!current || current.kind.type !== 'manual') return;
        await get().upsertList({
          ...current,
          kind: { type: 'manual', item_ids: prevIds },
          updated_at: nowSecs(),
        });
      });
      return true;
    } catch (err) {
      useUiStore.getState().setStatus(i18n.t('tasks:lists.removeFailed', { error: errorText(err) }));
      return false;
    }
  },

  toggleItemInManualList: async (listId, itemId) => {
    const target = get().lists.find((l) => l.id === listId);
    if (!target || target.kind.type !== 'manual') return false;
    if (target.kind.item_ids.includes(itemId)) {
      await get().removeItemFromManualList(listId, itemId);
      return false;
    }
    const added = await get().addItemsToManualList(listId, [itemId]);
    return added > 0;
  },
}));
