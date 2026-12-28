import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import styled from 'styled-components';
import { GalleryTopbar } from '../components/GalleryTopbar';
import { GalleryGrid } from '../components/GalleryGrid';
import { InspectorPane } from '../components/InspectorPane';
import { useAppConfigStore } from '../store/appConfigStore';
import { useUiStore } from '../store/uiStore';
import { useTaskStore, type TaskKind } from '../store/taskStore';
import { usePreferences } from '../store/preferences';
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
`;

export function VaultGalleryPage({ onOpenIntake, onOpenSettings }: VaultGalleryPageProps) {
  const boothRoot = useAppConfigStore((s) => s.boothRoot);
  const goTo = useUiStore((s) => s.goTo);
  const tasks = useTaskStore((s) => s.tasks);

  const items = useVaultStore((s) => s.items);
  const query = useVaultStore((s) => s.query);
  const sortOrder = useVaultStore((s) => s.sortOrder);
  const categoryFilter = useVaultStore((s) => s.categoryFilter);
  const hideAdult = useVaultStore((s) => s.hideAdult);
  const quickFilter = useVaultStore((s) => s.quickFilter);
  const loadItems = useVaultStore((s) => s.loadItems);
  const triggerIncrementalMigration = useVaultStore((s) => s.triggerIncrementalMigration);
  const selectItem = useVaultStore((s) => s.selectItem);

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
    lastLoadedKeyRef.current = `${effectiveBase ?? ''}\0${state.sortOrder}\0${state.query}`;
    prevQueryRef.current = state.query;
    void loadItems(effectiveBase).then(() => {
      const current = useVaultStore.getState().items;
      const hasStaleHalfDownload = current.some((it) => it.meta.archive_exts.includes('part'));
      void triggerIncrementalMigration(effectiveBase, { forceRescan: hasStaleHalfDownload });
    });
  }, [effectiveBase, loadItems, triggerIncrementalMigration]);

  useEffect(() => {
    const key = `${effectiveBase ?? ''}\0${sortOrder}\0${query}`;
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
  }, [effectiveBase, query, sortOrder, loadItems]);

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

  const filteredCount = useMemo(
    () => filterVaultItems(items, { categoryFilter, hideAdult, quickFilter }).length,
    [items, categoryFilter, hideAdult, quickFilter],
  );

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
