import { create } from 'zustand';
import { invoke } from '@tauri-apps/api/core';
import i18n from '../i18n';
import { platform } from '../lib/platform';

export interface ItemMeta {
  root_key: string;
  item_id: string;
  dir_rel: string;
  category_dir: string;
  title: string;
  shop_name: string;
  shop_avatar_url: string | null;
  shop_avatar_local: string | null;
  category_official: string | null;
  sub_category_official: string | null;
  is_adult: boolean | null;
  tags: string[];
  description_excerpt: string | null;
  published_at: string | null;
  added_at: number;
  added_at_source: number;
  modified_at: number;
  size_bytes: number;
  archive_exts: string[];
  has_cover: boolean;
  meta_fetched_at: number | null;
  meta_source: number;
  source_version: number;
  missing_three_piece: string[];
  remote_version: string | null;
  local_version: string | null;
  missing_free_count: number;
  last_version_check_at: number | null;
}

export interface UserOverrides {
  category?: string | null;
  sub_category?: string | null;
  is_adult?: boolean | null;
  added_tags: string[];
  removed_tags: string[];
  note?: string | null;
}

export interface EffectiveItem {
  meta: ItemMeta;
  overrides?: UserOverrides | null;
}

export type SortOrder =
  | 'added_desc'
  | 'added_asc'
  | 'modified_desc'
  | 'modified_asc'
  | 'name_asc'
  | 'name_desc'
  | 'shop_asc'
  | 'shop_desc'
  | 'published_desc'
  | 'published_asc'
  | 'id_desc'
  | 'id_asc'
  | 'size_desc'
  | 'size_asc';

export const SORT_OPTIONS: ReadonlyArray<{ value: SortOrder; label: string }> = [
  { value: 'added_desc', get label() { return i18n.t('gallery:sort.added_desc'); } },
  { value: 'added_asc', get label() { return i18n.t('gallery:sort.added_asc'); } },
  { value: 'modified_desc', get label() { return i18n.t('gallery:sort.modified_desc'); } },
  { value: 'modified_asc', get label() { return i18n.t('gallery:sort.modified_asc'); } },
  { value: 'name_asc', get label() { return i18n.t('gallery:sort.name_asc'); } },
  { value: 'name_desc', get label() { return i18n.t('gallery:sort.name_desc'); } },
  { value: 'shop_asc', get label() { return i18n.t('gallery:sort.shop_asc'); } },
  { value: 'shop_desc', get label() { return i18n.t('gallery:sort.shop_desc'); } },
  { value: 'published_desc', get label() { return i18n.t('gallery:sort.published_desc'); } },
  { value: 'published_asc', get label() { return i18n.t('gallery:sort.published_asc'); } },
  { value: 'id_desc', get label() { return i18n.t('gallery:sort.id_desc'); } },
  { value: 'id_asc', get label() { return i18n.t('gallery:sort.id_asc'); } },
  { value: 'size_desc', get label() { return i18n.t('gallery:sort.size_desc'); } },
  { value: 'size_asc', get label() { return i18n.t('gallery:sort.size_asc'); } },
];

export interface MigrationFailure {
  item_id: string;
  dir_rel: string;
  error: string;
}

export interface MigrationBatchReport {
  scanned_total: number;
  migrated: number;
  remaining: number;
  failures: MigrationFailure[];
}

export interface VaultDaemonStatus {
  pid: number;
  protocol_version: number;
  exe_build_id: string;
  endpoint: string;
  vault_ready: boolean;
  http_cache_ready: boolean;
  write_queue_len: number;
  active_jobs: number;
  vault_error: string | null;
  http_cache_error: string | null;
}

export interface VaultJobStatus {
  job_id: string;
  state: string;
  total: number;
  done: number;
  failed: number;
  current_item_id: string | null;
  message: string | null;
}

export interface VaultListResponse {
  items: EffectiveItem[];
  fallback_from_index: boolean;
}

export type VaultViewMode = 'grid' | 'list';
export type InspectorTab = 'detail' | 'transfers';
export type QuickFilter = 'all' | 'recent' | 'missing' | 'unindexed' | 'outdated';

export interface MigrationProgress {
  running: boolean;
  migrated: number;
  remaining: number;
  failures: MigrationFailure[];
}

export interface LoadItemsOptions {
  query?: string;
  listQuery?: string | null;
  sort?: SortOrder;
  silent?: boolean;
}

export const CARD_WIDTH_MIN = 120;
export const CARD_WIDTH_MAX = 260;
export const CARD_WIDTH_DEFAULT = 180;

const MIGRATION_BATCH_SIZE = 80;
const HIGHLIGHT_MS = 1200;
const RECENT_WINDOW_SECS = 30 * 24 * 3600;

export function effectiveCategory(item: EffectiveItem): string {
  const ov = item.overrides?.category?.trim();
  if (ov) return ov;
  const off = item.meta.category_official?.trim();
  if (off) return off;
  return item.meta.category_dir;
}

export function effectiveSubCategory(item: EffectiveItem): string | null {
  const ov = item.overrides?.sub_category?.trim();
  if (ov) return ov;
  const off = item.meta.sub_category_official?.trim();
  if (off) return off;
  return null;
}

export function effectiveIsAdult(item: EffectiveItem): boolean | null {
  if (item.overrides?.is_adult !== undefined && item.overrides.is_adult !== null) {
    return item.overrides.is_adult;
  }
  return item.meta.is_adult ?? null;
}

export function effectiveTags(item: EffectiveItem): string[] {
  const removed = new Set(
    (item.overrides?.removed_tags ?? []).map((t) => t.trim()).filter(Boolean),
  );
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of item.meta.tags) {
    const t = raw.trim();
    if (!t || removed.has(t) || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  for (const raw of item.overrides?.added_tags ?? []) {
    const t = raw.trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

export function itemAbsPath(root: string, item: EffectiveItem): string {
  const trimmedRoot = root.replace(/[\\/]+$/, '');
  const segs = item.meta.dir_rel.split('/').filter(Boolean);
  if (!trimmedRoot) return segs.join('/');
  const sep = platform() === 'win' ? '\\' : '/';
  return [trimmedRoot, ...segs].join(sep);
}

export function isItemOutdated(item: EffectiveItem): boolean {
  if (item.meta.missing_free_count > 0) return true;
  if (item.meta.remote_version && item.meta.local_version) {
    return item.meta.remote_version !== item.meta.local_version;
  }
  return false;
}

export function filterVaultItems(
  items: EffectiveItem[],
  opts: {
    categoryFilter: string | null;
    hideAdult: boolean;
    quickFilter: QuickFilter;
  },
): EffectiveItem[] {
  const { categoryFilter, hideAdult, quickFilter } = opts;
  const recentCutoff =
    quickFilter === 'recent' ? Math.floor(Date.now() / 1000) - RECENT_WINDOW_SECS : 0;

  return items.filter((item) => {
    if (hideAdult && effectiveIsAdult(item) === true) {
      return false;
    }
    if (
      categoryFilter &&
      item.meta.category_dir !== categoryFilter &&
      effectiveCategory(item) !== categoryFilter
    ) {
      return false;
    }
    switch (quickFilter) {
      case 'recent':
        return item.meta.added_at >= recentCutoff;
      case 'missing':
        return item.meta.missing_three_piece.length > 0;
      case 'unindexed':
        return item.meta.meta_fetched_at === null;
      case 'outdated':
        return isItemOutdated(item);
      case 'all':
      default:
        return true;
    }
  });
}

function clampCardWidth(width: number): number {
  if (!Number.isFinite(width)) return CARD_WIDTH_DEFAULT;
  return Math.round(Math.max(CARD_WIDTH_MIN, Math.min(CARD_WIDTH_MAX, width)));
}

function looksLikeQueryError(msg: string, query: string): boolean {
  if (!query.trim()) return false;
  return /\(offset \d+,\s*expected /.test(msg) || /查询语法|query syntax|unexpected token/i.test(msg);
}

let loadSeq = 0;
let highlightTimer: ReturnType<typeof setTimeout> | null = null;

interface VaultState {
  items: EffectiveItem[];
  loading: boolean;
  fallbackFromIndex: boolean;
  error: string | null;
  query: string;
  listQuery: string | null;
  queryError: string | null;
  sortOrder: SortOrder;
  viewMode: VaultViewMode;
  cardWidth: number;
  categoryFilter: string | null;
  hideAdult: boolean;
  quickFilter: QuickFilter;
  activeId: string | null;
  selectedIds: string[];
  inspectorOpen: boolean;
  inspectorTab: InspectorTab;
  sidebarCollapsed: boolean;
  highlightItemId: string | null;
  migration: MigrationProgress;

  loadItems: (base: string | null, opts?: LoadItemsOptions) => Promise<void>;
  triggerIncrementalMigration: (
    base: string | null,
    opts?: { forceRescan?: boolean },
  ) => Promise<void>;
  setQuery: (query: string) => void;
  setListQuery: (listQuery: string | null) => void;
  setSortOrder: (sortOrder: SortOrder) => void;
  setViewMode: (viewMode: VaultViewMode) => void;
  setCardWidth: (width: number) => void;
  setCategoryFilter: (category: string | null) => void;
  toggleHideAdult: () => void;
  setHideAdult: (hideAdult: boolean) => void;
  setQuickFilter: (filter: QuickFilter) => void;
  selectItem: (id: string | null, multi?: boolean) => void;
  setSelection: (ids: string[], activeId?: string | null) => void;
  openInspector: (tab?: InspectorTab) => void;
  toggleInspector: () => void;
  setInspectorOpen: (open: boolean) => void;
  setInspectorTab: (tab: InspectorTab) => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  toggleSidebar: () => void;
  locateItem: (id: string) => void;
  clearError: () => void;
}

export const useVaultStore = create<VaultState>((set, get) => ({
  items: [],
  loading: false,
  fallbackFromIndex: false,
  error: null,
  query: '',
  listQuery: null,
  queryError: null,
  sortOrder: 'added_desc',
  viewMode: 'grid',
  cardWidth: CARD_WIDTH_DEFAULT,
  categoryFilter: null,
  hideAdult: false,
  quickFilter: 'all',
  activeId: null,
  selectedIds: [],
  inspectorOpen: true,
  inspectorTab: 'detail',
  sidebarCollapsed: false,
  highlightItemId: null,
  migration: {
    running: false,
    migrated: 0,
    remaining: 0,
    failures: [],
  },

  loadItems: async (base, opts) => {
    const seq = ++loadSeq;
    const baseQuery = opts?.query !== undefined ? opts.query : get().query;
    const listQuery = opts?.listQuery !== undefined ? opts.listQuery : get().listQuery;
    const sort = opts?.sort !== undefined ? opts.sort : get().sortOrder;
    const silent = opts?.silent ?? false;
    const trimmedBase = baseQuery.trim();
    const trimmedList = listQuery?.trim() ?? '';
    const trimmedQuery = trimmedList
      ? trimmedBase
        ? `(${trimmedList}) ${trimmedBase}`
        : trimmedList
      : trimmedBase;

    if (!silent || get().items.length === 0) {
      set({ loading: true });
    }

    try {
      const res = await invoke<VaultListResponse>('vault_list_items', {
        base: base || null,
        query: trimmedQuery ? trimmedQuery : null,
        sort,
      });
      if (seq !== loadSeq) return;
      set({
        items: res.items,
        fallbackFromIndex: res.fallback_from_index,
        loading: false,
        error: null,
        queryError: null,
      });
    } catch (err) {
      if (seq !== loadSeq) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (looksLikeQueryError(msg, trimmedQuery)) {
        set({ queryError: msg, loading: false });
      } else {
        set({ error: msg, loading: false });
      }
    }
  },

  // Incremental migration in batches of 80 avoids holding daemon write lock across large vaults (§9.3 G).
  triggerIncrementalMigration: async (base, opts) => {
    if (get().migration.running) return;
    const forceRescan = opts?.forceRescan ?? false;
    set({
      migration: {
        running: true,
        migrated: 0,
        remaining: 0,
        failures: [],
      },
    });

    let totalMigrated = 0;
    const allFailures: MigrationFailure[] = [];
    const seenFailureIds = new Set<string>();

    try {
      while (true) {
        const report = await invoke<MigrationBatchReport>('vault_migrate_batch', {
          base: base || null,
          maxItems: forceRescan ? 0 : MIGRATION_BATCH_SIZE,
          forceRescan,
        });

        totalMigrated += report.migrated;
        for (const f of report.failures) {
          const key = `${f.item_id}:${f.dir_rel}`;
          if (!seenFailureIds.has(key)) {
            seenFailureIds.add(key);
            allFailures.push(f);
          }
        }

        const done = forceRescan || report.remaining <= 0 || report.migrated === 0;
        set({
          migration: {
            running: !done,
            migrated: totalMigrated,
            remaining: forceRescan ? 0 : report.remaining,
            failures: [...allFailures],
          },
        });

        if (report.migrated > 0 || forceRescan) {
          void get().loadItems(base, { silent: true });
        }

        if (done) break;
        await new Promise((resolve) => setTimeout(resolve, 16));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      set((s) => ({
        error: msg,
        migration: {
          ...s.migration,
          running: false,
        },
      }));
    }
  },

  setQuery: (query) =>
    set((s) => ({
      query,
      queryError: query.trim() === '' && !s.listQuery ? null : s.queryError,
    })),

  setListQuery: (listQuery) =>
    set((s) => ({
      listQuery,
      queryError: !listQuery && s.query.trim() === '' ? null : s.queryError,
    })),

  setSortOrder: (sortOrder) => set({ sortOrder }),
  setViewMode: (viewMode) => set({ viewMode }),
  setCardWidth: (width) => set({ cardWidth: clampCardWidth(width) }),
  setCategoryFilter: (categoryFilter) => set({ categoryFilter }),
  toggleHideAdult: () => set((s) => ({ hideAdult: !s.hideAdult })),
  setHideAdult: (hideAdult) => set({ hideAdult }),
  setQuickFilter: (quickFilter) => set({ quickFilter }),

  selectItem: (id, multi = false) =>
    set((s) => {
      if (id === null) {
        return { activeId: null, selectedIds: [] };
      }
      if (!multi) {
        return { activeId: id, selectedIds: [id] };
      }
      const exists = s.selectedIds.includes(id);
      if (exists) {
        const nextIds = s.selectedIds.filter((x) => x !== id);
        const nextActive =
          s.activeId === id ? (nextIds.length > 0 ? nextIds[nextIds.length - 1] : null) : s.activeId;
        return { activeId: nextActive, selectedIds: nextIds };
      }
      return {
        activeId: id,
        selectedIds: [...s.selectedIds, id],
      };
    }),

  setSelection: (ids, activeId) =>
    set((s) => {
      const visible = new Set(s.items.map((item) => item.meta.item_id));
      const selectedIds = [...new Set(ids)].filter((id) => visible.has(id));
      const nextActive =
        activeId && selectedIds.includes(activeId)
          ? activeId
          : (selectedIds[selectedIds.length - 1] ?? null);
      return { selectedIds, activeId: nextActive };
    }),

  openInspector: (tab) =>
    set((s) => ({
      inspectorOpen: true,
      inspectorTab: tab ?? s.inspectorTab,
    })),

  toggleInspector: () => set((s) => ({ inspectorOpen: !s.inspectorOpen })),
  setInspectorOpen: (inspectorOpen) => set({ inspectorOpen }),
  setInspectorTab: (inspectorTab) => set({ inspectorTab }),
  setSidebarCollapsed: (sidebarCollapsed) => set({ sidebarCollapsed }),
  toggleSidebar: () => set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })),

  locateItem: (id) => {
    if (highlightTimer !== null) {
      clearTimeout(highlightTimer);
    }
    set({
      activeId: id,
      selectedIds: [id],
      highlightItemId: id,
    });
    highlightTimer = setTimeout(() => {
      highlightTimer = null;
      if (get().highlightItemId === id) {
        set({ highlightItemId: null });
      }
    }, HIGHLIGHT_MS);
  },

  clearError: () => set({ error: null }),
}));
