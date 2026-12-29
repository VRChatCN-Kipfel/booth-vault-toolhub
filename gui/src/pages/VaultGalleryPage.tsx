import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import styled from 'styled-components';
import { List, Pencil, Sparkles, X } from 'lucide-react';
import { GalleryTopbar } from '../components/GalleryTopbar';
import { GalleryGrid } from '../components/GalleryGrid';
import { InspectorPane } from '../components/InspectorPane';
import { SecondaryButton } from '../components/ui';
import { useAppConfigStore } from '../store/appConfigStore';
import { useUiStore } from '../store/uiStore';
import { useTaskStore, type TaskKind } from '../store/taskStore';
import { usePreferences } from '../store/preferences';
import { useListStore } from '../store/listStore';
import { openQuickLook } from '../store/quickLookStore';
import { openItemFolder } from '../lib/itemActions';
import {
  filterVaultItems,
  useVaultStore,
  type EffectiveItem,
} from '../store/vaultStore';

export interface VaultGalleryPageProps {
  onOpenIntake?: () => void;
  onOpenSettings?: () => void;
}

const REFRESH_TASK_KINDS = new Set<TaskKind>([
  'download',
  'deeplink',
  'organize',
  'search_archive',
  'audit_fix',
  'backfill_free',
  'fix_mismatch',
  'intake',
]);

const QUERY_DEBOUNCE_MS = 120;

const Shell = styled.div`
  position: relative;
  flex: 1;
  display: flex;
  min-height: 0;
  overflow: hidden;
`;

const CenterColumn = styled.div`
  position: relative;
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
`;

const TopbarFloat = styled.div`
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  z-index: var(--bvt-z-topbar, 20);
  display: flex;
  flex-direction: column;
`;

const ActiveListStrip = styled.div.attrs({ className: 'bvt-glass' })`
  display: flex;
  align-items: center;
  gap: var(--bvt-s3);
  padding: 6px var(--bvt-s4);
  border-top: none;
  border-left: none;
  border-right: none;
  font-size: var(--bvt-fz-xs);
  color: var(--bvt-text2);

  .info {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .name {
    flex: none;
    font-size: var(--bvt-fz-sm);
    font-weight: 600;
    color: var(--bvt-text);
  }

  .desc {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--bvt-text3);
  }

  .query {
    font-family: var(--bvt-mono);
    color: var(--bvt-accent-deep);
  }

  .cnt {
    flex: none;
    font-variant-numeric: tabular-nums;
    color: var(--bvt-text3);
  }

  button {
    height: 24px;
    padding: 0 8px;
    font-size: var(--bvt-fz-xs);
  }
`;

export function VaultGalleryPage({ onOpenIntake, onOpenSettings }: VaultGalleryPageProps) {
  const { t } = useTranslation('gallery');
  const boothRoot = useAppConfigStore((s) => s.boothRoot);
  const goTo = useUiStore((s) => s.goTo);
  const tasks = useTaskStore((s) => s.tasks);

  const items = useVaultStore((s) => s.items);
  const query = useVaultStore((s) => s.query);
  const listQuery = useVaultStore((s) => s.listQuery);
  const sortOrder = useVaultStore((s) => s.sortOrder);
  const categoryFilter = useVaultStore((s) => s.categoryFilter);
  const hideAdult = useVaultStore((s) => s.hideAdult);
  const quickFilter = useVaultStore((s) => s.quickFilter);
  const loadItems = useVaultStore((s) => s.loadItems);
  const triggerIncrementalMigration = useVaultStore((s) => s.triggerIncrementalMigration);
  const selectItem = useVaultStore((s) => s.selectItem);

  const lists = useListStore((s) => s.lists);
  const activeListId = useListStore((s) => s.activeListId);
  const setActiveList = useListStore((s) => s.setActiveList);
  const openEditDialog = useListStore((s) => s.openEditDialog);

  const activeList = useMemo(
    () => (activeListId ? lists.find((l) => l.id === activeListId) ?? null : null),
    [lists, activeListId],
  );

  const effectiveBase = boothRoot.trim() || null;

  const lastLoadedKeyRef = useRef<string | null>(null);
  const prevQueryRef = useRef<string>(query);
  const seenFinishedRef = useRef<Set<string> | null>(null);
  const topbarWrapRef = useRef<HTMLDivElement>(null);
  const [topbarHeight, setTopbarHeight] = useState(112);

  useEffect(() => {
    const el = topbarWrapRef.current;
    if (!el) return;
    const update = () => {
      const h = Math.ceil(el.getBoundingClientRect().height);
      if (h > 0) setTopbarHeight(h);
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  if (seenFinishedRef.current === null) {
    const initial = new Set<string>();
    for (const [id, t] of Object.entries(tasks)) {
      if (t.status === 'done' && REFRESH_TASK_KINDS.has(t.kind)) {
        initial.add(`${id}:${t.finishedAt ?? 0}`);
      }
    }
    seenFinishedRef.current = initial;
  }

  useEffect(() => {
    const state = useVaultStore.getState();
    lastLoadedKeyRef.current = `${effectiveBase ?? ''}\0${state.sortOrder}\0${state.listQuery ?? ''}\0${state.query}`;
    prevQueryRef.current = state.query;
    void loadItems(effectiveBase).then(() => {
      const current = useVaultStore.getState().items;
      const hasStaleHalfDownload = current.some((it) => it.meta.archive_exts.includes('part'));
      void triggerIncrementalMigration(effectiveBase, { forceRescan: hasStaleHalfDownload });
    });
  }, [effectiveBase, loadItems, triggerIncrementalMigration]);

  useEffect(() => {
    const key = `${effectiveBase ?? ''}\0${sortOrder}\0${listQuery ?? ''}\0${query}`;
    if (lastLoadedKeyRef.current === key) return;

    const queryChanged = prevQueryRef.current !== query;
    prevQueryRef.current = query;

    if (queryChanged && query.trim() !== '') {
      const tid = window.setTimeout(() => {
        lastLoadedKeyRef.current = key;
        void loadItems(effectiveBase, { silent: true });
      }, QUERY_DEBOUNCE_MS);
      return () => window.clearTimeout(tid);
    }

    lastLoadedKeyRef.current = key;
    void loadItems(effectiveBase, { silent: true });
  }, [effectiveBase, query, listQuery, sortOrder, loadItems]);

  useEffect(() => {
    const seen = seenFinishedRef.current;
    if (!seen) return;
    let hasNewFinished = false;
    for (const [id, t] of Object.entries(tasks)) {
      if (t.status !== 'done' || !REFRESH_TASK_KINDS.has(t.kind)) continue;
      const key = `${id}:${t.finishedAt ?? 0}`;
      if (!seen.has(key)) {
        seen.add(key);
        hasNewFinished = true;
      }
    }
    if (hasNewFinished) {
      void triggerIncrementalMigration(effectiveBase, { forceRescan: true });
    }
  }, [tasks, effectiveBase, triggerIncrementalMigration]);

  const filteredCount = useMemo(() => {
    const baseFiltered = filterVaultItems(items, { categoryFilter, hideAdult, quickFilter });
    if (activeList?.kind.type === 'manual') {
      const idSet = new Set(activeList.kind.item_ids);
      return baseFiltered.filter((item) => idSet.has(item.meta.item_id)).length;
    }
    return baseFiltered.length;
  }, [items, categoryFilter, hideAdult, quickFilter, activeList]);

  const handleOpenIntake = useCallback(() => {
    if (onOpenIntake) onOpenIntake();
    else goTo('links');
  }, [onOpenIntake, goTo]);

  const handleOpenSettings = useCallback(() => {
    if (onOpenSettings) onOpenSettings();
    else goTo('settings');
  }, [onOpenSettings, goTo]);

  const handleRefresh = useCallback(() => {
    void triggerIncrementalMigration(effectiveBase, { forceRescan: true });
  }, [effectiveBase, triggerIncrementalMigration]);

  const handleRetry = useCallback(() => {
    void loadItems(effectiveBase);
    void triggerIncrementalMigration(effectiveBase, { forceRescan: true });
  }, [effectiveBase, loadItems, triggerIncrementalMigration]);

  const handleItemDoubleClick = useCallback(
    (item: EffectiveItem) => {
      selectItem(item.meta.item_id, false);
      if (usePreferences.getState().doubleClick === 'folder') void openItemFolder(item);
      else openQuickLook(item);
    },
    [selectItem],
  );

  return (
    <Shell>
      <CenterColumn>
        <TopbarFloat ref={topbarWrapRef}>
          <GalleryTopbar
            base={effectiveBase}
            onOpenIntake={handleOpenIntake}
            onRefresh={handleRefresh}
            filteredCount={filteredCount}
          />
          {activeList && (
            <ActiveListStrip>
              <div className="info">
                {activeList.kind.type === 'smart' ? (
                  <Sparkles size={13} aria-hidden />
                ) : (
                  <List size={13} aria-hidden />
                )}
                <span className="name">{activeList.name}</span>
                {activeList.description ? (
                  <span className="desc" title={activeList.description}>
                    {activeList.description}
                  </span>
                ) : activeList.kind.type === 'smart' ? (
                  <span className="desc query" title={activeList.kind.query}>
                    {activeList.kind.query}
                  </span>
                ) : null}
                <span className="cnt">
                  {activeList.kind.type === 'manual'
                    ? t('listStrip.countManual', {
                        filtered: filteredCount,
                        total: activeList.kind.item_ids.length,
                      })
                    : t('listStrip.countSmart', { count: filteredCount })}
                </span>
              </div>
              <SecondaryButton type="button" onClick={() => openEditDialog(activeList)}>
                <Pencil size={12} aria-hidden />
                {t('listStrip.editList')}
              </SecondaryButton>
              <SecondaryButton type="button" onClick={() => setActiveList(null)}>
                <X size={12} aria-hidden />
                {t('listStrip.exitList')}
              </SecondaryButton>
            </ActiveListStrip>
          )}
        </TopbarFloat>
        <GalleryGrid
          base={effectiveBase}
          topInset={topbarHeight}
          onRetry={handleRetry}
          onItemDoubleClick={handleItemDoubleClick}
          onOpenIntake={handleOpenIntake}
        />
      </CenterColumn>
      <InspectorPane base={effectiveBase} onOpenSettings={handleOpenSettings} />
    </Shell>
  );
}
