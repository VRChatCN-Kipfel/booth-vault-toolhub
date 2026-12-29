import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import styled from 'styled-components';
import { invoke } from '@tauri-apps/api/core';
import { openUrl } from '@tauri-apps/plugin-opener';
import {
  ClipboardCheck,
  ExternalLink,
  FolderOpen,
  ImageOff,
  RefreshCw,
  Sparkles,
  Wrench,
} from 'lucide-react';
import {
  AccentButton,
  Badge,
  EmptyState,
  ListRow,
  Muted,
  ObsPanel,
  PageShell,
  PanelLabel,
  ProgressBar,
  Row,
  SecondaryButton,
  Section,
  TextButton,
} from '../components/ui';
import { information } from '../components/Dialog';
import { PageTitle } from '../components/PageTitle';
import { useAppConfigStore } from '../store/appConfigStore';
import { useUiStore } from '../store/uiStore';
import { useLatestTask } from '../store/taskStore';
import { useListStore } from '../store/listStore';
import {
  isItemOutdated,
  itemAbsPath,
  useVaultStore,
  type EffectiveItem,
} from '../store/vaultStore';
import { cancelTask, runTask } from '../lib/task';
import { repairItems } from '../lib/repair';
import { openItemFolder } from '../lib/itemActions';
import { boothItemUrl } from '../lib/booth';
import { isLinux } from '../lib/platform';

export interface UpdatesPageProps {
  onNavigate?: (page: string) => void;
  onSelectInGallery?: (itemId: string) => void;
}

interface DaemonJobInfo {
  job_id: string;
  kind?: string;
  state: string;
  total: number;
  done: number;
  succeeded?: number;
  skipped?: number;
  failed: number;
  current_item_id?: string | null;
  error?: string | null;
  message?: string | null;
}

const FeedList = styled(ObsPanel)`
  max-height: 300px;
  min-height: 112px;
`;

const ItemId = styled.span`
  flex: none;
  font-family: var(--bvt-mono);
  font-size: var(--bvt-fz-xs);
  color: var(--bvt-text3);
  font-variant-numeric: tabular-nums;
`;

const ItemTitle = styled.span`
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--bvt-fz-sm);
  color: var(--bvt-text);
`;

const ItemMeta = styled.span`
  flex: none;
  font-size: var(--bvt-fz-xs);
  color: var(--bvt-text3);
  font-variant-numeric: tabular-nums;
`;

const RowActions = styled.span`
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: var(--bvt-s2);
`;

const IconTextButton = styled(TextButton)`
  display: inline-flex;
  align-items: center;
  gap: 4px;
`;

const IconBadge = styled(Badge)`
  gap: 4px;
`;

const JobStrip = styled.div`
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: var(--bvt-s2) var(--bvt-s3);
  border: 1px solid var(--bvt-border);
  border-radius: var(--bvt-radius);
  background: var(--bvt-surface2);
  font-size: var(--bvt-fz-xs);
  color: var(--bvt-text2);
  font-variant-numeric: tabular-nums;
`;

const TERMINAL_JOB_STATES = new Set([
  'done',
  'completed',
  'cancelled',
  'rate_limited',
  'failed',
  'error',
]);

const UNINDEXED_PREVIEW_LIMIT = 60;

export function UpdatesPage({ onNavigate, onSelectInGallery }: UpdatesPageProps) {
  const { t } = useTranslation('tasks');
  const boothRoot = useAppConfigStore((s) => s.boothRoot);
  const defaultBoothRoot = useAppConfigStore((s) => s.defaultBoothRoot);
  const cookie = useAppConfigStore((s) => s.cookie);
  const effectiveRoot = boothRoot || defaultBoothRoot;
  const effectiveBase = boothRoot.trim() || null;

  const setStatus = useUiStore((s) => s.setStatus);
  const goTo = useUiStore((s) => s.goTo);
  const items = useVaultStore((s) => s.items);
  const loading = useVaultStore((s) => s.loading);
  const loadItems = useVaultStore((s) => s.loadItems);

  const versionTask = useLatestTask('version_audit');
  const backfillTask = useLatestTask('backfill_free');
  const repairTask = useLatestTask('audit_fix');

  const [startingVer, setStartingVer] = useState(false);
  const [startingBackfill, setStartingBackfill] = useState(false);
  const [repairing, setRepairing] = useState(false);
  const [showAllUnindexed, setShowAllUnindexed] = useState(false);
  const [enrichJob, setEnrichJob] = useState<{
    jobId: string;
    status: DaemonJobInfo | null;
  } | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const lastVerFinishedRef = useRef<number | undefined>(versionTask?.task.finishedAt);
  const lastBackfillFinishedRef = useRef<number | undefined>(backfillTask?.task.finishedAt);

  const linux = isLinux();
  const verRunning = startingVer || versionTask?.task.status === 'running';
  const backfillRunning = startingBackfill || backfillTask?.task.status === 'running';
  const repairRunning = repairing || repairTask?.task.status === 'running';

  const navigate = useCallback(
    (page: string) => {
      if (onNavigate) onNavigate(page);
      else goTo(page);
    },
    [onNavigate, goTo],
  );

  const openInGallery = useCallback(
    (itemId: string) => {
      useListStore.getState().setActiveList(null);
      const vault = useVaultStore.getState();
      vault.setCategoryFilter(null);
      vault.setQuickFilter('all');
      vault.locateItem(itemId);
      vault.openInspector('detail');
      if (onSelectInGallery) onSelectInGallery(itemId);
      else goTo('gallery');
    },
    [onSelectInGallery, goTo],
  );

  const openBoothPage = useCallback(
    (itemId: string) => {
      void openUrl(boothItemUrl(itemId)).catch((err) => {
        setStatus(t('updates.openUrlFailed', { error: String(err) }));
      });
    },
    [setStatus, t],
  );

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  useEffect(() => stopPolling, [stopPolling]);

  useEffect(() => {
    if (items.length === 0 && effectiveRoot) {
      void loadItems(effectiveBase, { silent: true });
    }
  }, [effectiveBase, effectiveRoot, items.length, loadItems]);

  useEffect(() => {
    const fin = versionTask?.task.finishedAt;
    if (versionTask?.task.status === 'done' && fin && fin !== lastVerFinishedRef.current) {
      lastVerFinishedRef.current = fin;
      void loadItems(effectiveBase, { silent: true });
    }
  }, [versionTask?.task.status, versionTask?.task.finishedAt, effectiveBase, loadItems]);

  useEffect(() => {
    const fin = backfillTask?.task.finishedAt;
    if (backfillTask?.task.status === 'done' && fin && fin !== lastBackfillFinishedRef.current) {
      lastBackfillFinishedRef.current = fin;
      void loadItems(effectiveBase, { silent: true });
    }
  }, [backfillTask?.task.status, backfillTask?.task.finishedAt, effectiveBase, loadItems]);

  const { outdatedItems, missingItems, unindexedItems } = useMemo(() => {
    const outdated: EffectiveItem[] = [];
    const missing: EffectiveItem[] = [];
    const unindexed: EffectiveItem[] = [];
    for (const item of items) {
      if (isItemOutdated(item)) outdated.push(item);
      if (item.meta.missing_three_piece.length > 0) missing.push(item);
      if (item.meta.meta_fetched_at === null) unindexed.push(item);
    }
    return { outdatedItems: outdated, missingItems: missing, unindexedItems: unindexed };
  }, [items]);

  const updateRows = useMemo(() => {
    const byId = new Map<
      string,
      {
        id: string;
        title: string;
        badge: string;
        detail: string;
        folder?: string;
      }
    >();
    for (const item of outdatedItems) {
      const id = item.meta.item_id;
      const hasMissingFree = item.meta.missing_free_count > 0;
      const verPair =
        item.meta.remote_version && item.meta.local_version
          ? `${item.meta.local_version} → ${item.meta.remote_version}`
          : item.meta.remote_version || '';
      byId.set(id, {
        id,
        title: item.meta.title || id,
        badge: hasMissingFree
          ? t('updates.remote.badgeMissingFree', { count: item.meta.missing_free_count })
          : t('updates.remote.badgeUpdateable'),
        detail: verPair,
        folder: effectiveRoot ? itemAbsPath(effectiveRoot, item) : undefined,
      });
    }
    for (const taskItem of versionTask?.task.items ?? []) {
      if (!taskItem.id || byId.has(taskItem.id)) continue;
      byId.set(taskItem.id, {
        id: taskItem.id,
        title: taskItem.message || taskItem.id,
        badge: t('updates.remote.badgeUpdateable'),
        detail: '',
        folder: taskItem.path,
      });
    }
    return [...byId.values()];
  }, [outdatedItems, versionTask?.task.items, effectiveRoot, t]);

  const verTask = versionTask?.task;
  const verPct =
    verTask && verTask.total > 0
      ? (verTask.done / verTask.total) * 100
      : verTask?.status === 'done'
        ? 100
        : 0;

  const handleVersionAudit = async () => {
    if (!effectiveRoot || verRunning) return;
    setStartingVer(true);
    try {
      await runTask('version_audit', { base: effectiveBase }, {
        kind: 'version_audit',
        label: t('updates.remote.auditLabel'),
      });
    } catch (err) {
      setStatus(t('updates.remote.auditFailed', { error: String(err) }));
    } finally {
      setStartingVer(false);
    }
  };

  const handleBackfill = async (folders: string[]) => {
    if (folders.length === 0 || backfillRunning) return;
    if (!cookie.trim()) {
      void information(t('updates.cookieRequiredTitle'), t('updates.cookieRequiredBody'));
      return;
    }
    setStartingBackfill(true);
    try {
      await runTask('backfill_free', { folders, cookie: cookie || null }, {
        kind: 'backfill_free',
        label:
          folders.length === 1
            ? t('updates.remote.backfillLabelOne')
            : t('updates.remote.backfillLabelMany', { count: folders.length }),
      });
    } catch (err) {
      setStatus(t('updates.remote.backfillFailed', { error: String(err) }));
    } finally {
      setStartingBackfill(false);
    }
  };

  const handleRepair = async (targets: EffectiveItem[]) => {
    if (targets.length === 0 || repairRunning) return;
    setRepairing(true);
    try {
      await repairItems(targets);
      void loadItems(effectiveBase, { silent: true });
    } finally {
      setRepairing(false);
    }
  };

  const handleStartEnrich = async (itemIds: string[]) => {
    if (itemIds.length === 0 || !effectiveRoot) return;
    stopPolling();
    try {
      const jobId = await invoke<string>('vault_start_enrich', {
        base: effectiveBase,
        itemIds,
      });
      setEnrichJob({ jobId, status: null });

      pollTimerRef.current = window.setInterval(async () => {
        try {
          const st = await invoke<DaemonJobInfo | null>('vault_job_status', { jobId });
          if (!st) {
            stopPolling();
            setEnrichJob(null);
            void loadItems(effectiveBase, { silent: true });
            return;
          }
          setEnrichJob({ jobId, status: st });
          if (TERMINAL_JOB_STATES.has(st.state)) {
            stopPolling();
            setEnrichJob(null);
            if (st.state === 'rate_limited') {
              setStatus(
                t('updates.enrich.rateLimited', {
                  error: st.error || t('updates.enrich.rateLimitedFallback'),
                }),
              );
            } else if (st.state === 'cancelled') {
              setStatus(t('updates.enrich.cancelled'));
            } else if (st.state === 'failed' || st.state === 'error') {
              setStatus(
                t('updates.enrich.failed', {
                  error: st.error || st.message || t('updates.enrich.failedFallback'),
                }),
              );
            } else {
              const summary = t('updates.enrich.doneSummary', {
                succeeded: st.succeeded ?? st.done,
                skipped: st.skipped ?? 0,
                failed: st.failed,
              });
              setStatus(summary);
            }
            void loadItems(effectiveBase, { silent: true });
          }
        } catch (err) {
          stopPolling();
          setEnrichJob(null);
          setStatus(t('updates.enrich.queryFailed', { error: String(err) }));
        }
      }, 500);
    } catch (err) {
      setStatus(t('updates.enrich.startFailed', { error: String(err) }));
    }
  };

  const handleCancelEnrich = async () => {
    if (!enrichJob) return;
    const { jobId } = enrichJob;
    stopPolling();
    setEnrichJob(null);
    try {
      await invoke('vault_cancel_job', { jobId });
      setStatus(t('updates.enrich.cancelled'));
    } catch (err) {
      setStatus(t('updates.enrich.cancelFailed', { error: String(err) }));
    }
  };

  const visibleUnindexed = showAllUnindexed
    ? unindexedItems
    : unindexedItems.slice(0, UNINDEXED_PREVIEW_LIMIT);
  const enrichPct =
    enrichJob?.status && enrichJob.status.total > 0
      ? Math.min(100, (enrichJob.status.done / enrichJob.status.total) * 100)
      : 0;
  const backfillFolders = updateRows
    .map((row) => row.folder)
    .filter((folder): folder is string => Boolean(folder));

  return (
    <PageShell>
      <PageTitle
        title={t('updates.title')}
        desc={t('updates.desc')}
        actions={
          <Row>
            <SecondaryButton
              type="button"
              disabled={loading || !effectiveRoot}
              onClick={() => void loadItems(effectiveBase, { silent: false })}
            >
              <RefreshCw size={14} aria-hidden />
              {t('updates.refresh')}
            </SecondaryButton>
            <SecondaryButton type="button" onClick={() => navigate('audit')}>
              <ClipboardCheck size={14} aria-hidden />
              {t('updates.goToAudit')}
            </SecondaryButton>
          </Row>
        }
      />

      <Section>
        <PanelLabel
          extra={
            <Badge kind={updateRows.length > 0 ? 'warn' : 'ok'}>
              {t('updates.countBadge', { count: updateRows.length })}
            </Badge>
          }
        >
          {t('updates.remote.title')}
        </PanelLabel>
        <Row>
          <AccentButton
            type="button"
            disabled={verRunning || !effectiveRoot}
            onClick={() => void handleVersionAudit()}
          >
            {verRunning ? t('updates.remote.checking') : t('updates.remote.check')}
          </AccentButton>
          {verRunning && versionTask && (
            <SecondaryButton type="button" onClick={() => void cancelTask(versionTask.id)}>
              {t('updates.actions.cancel')}
            </SecondaryButton>
          )}
          <SecondaryButton
            type="button"
            disabled={backfillRunning || backfillFolders.length === 0}
            onClick={() => void handleBackfill(backfillFolders)}
          >
            {backfillRunning
              ? t('updates.remote.backfilling')
              : t('updates.remote.backfillAll', { count: backfillFolders.length })}
          </SecondaryButton>
          {backfillRunning && backfillTask && (
            <SecondaryButton type="button" onClick={() => void cancelTask(backfillTask.id)}>
              {t('updates.actions.cancel')}
            </SecondaryButton>
          )}
          <Muted>
            {verTask?.status === 'done'
              ? t('updates.remote.lastResult', { count: verTask.updateable || updateRows.length })
              : verRunning
                ? `${verTask?.done ?? 0} / ${verTask?.total ?? 0}`
                : ''}
          </Muted>
        </Row>
        {(verRunning || verTask?.status === 'done') && (
          <ProgressBar>
            <div style={{ width: `${verPct}%` }} />
          </ProgressBar>
        )}
        <FeedList>
          {updateRows.length === 0 ? (
            <EmptyState
              title={t('updates.remote.emptyTitle')}
              hint={t('updates.remote.emptyHint')}
            />
          ) : (
            updateRows.map((row) => (
              <ListRow key={row.id}>
                <Badge kind="warn">{row.badge}</Badge>
                <ItemId>#{row.id}</ItemId>
                <ItemTitle title={row.title}>{row.title}</ItemTitle>
                {row.detail && <ItemMeta>{row.detail}</ItemMeta>}
                <RowActions>
                  {row.folder && (
                    <TextButton
                      type="button"
                      disabled={backfillRunning}
                      onClick={() => void handleBackfill([row.folder!])}
                    >
                      {t('updates.remote.backfillOne')}
                    </TextButton>
                  )}
                  <TextButton type="button" onClick={() => openInGallery(row.id)}>
                    {t('updates.actions.locateInGallery')}
                  </TextButton>
                  <IconTextButton type="button" onClick={() => openBoothPage(row.id)}>
                    <ExternalLink size={12} aria-hidden />
                    {t('updates.actions.booth')}
                  </IconTextButton>
                </RowActions>
              </ListRow>
            ))
          )}
        </FeedList>
      </Section>

      <Section>
        <PanelLabel
          extra={
            <Badge kind={missingItems.length > 0 ? 'warn' : 'ok'}>
              {t('updates.countBadge', { count: missingItems.length })}
            </Badge>
          }
        >
          {t('updates.threePiece.title')}
        </PanelLabel>
        <Row>
          {linux ? (
            <Muted>{t('updates.threePiece.linuxHint')}</Muted>
          ) : (
            <AccentButton
              type="button"
              disabled={repairRunning || missingItems.length === 0}
              onClick={() => void handleRepair(missingItems)}
            >
              <Wrench size={14} aria-hidden />
              {repairRunning
                ? t('updates.threePiece.repairing')
                : t('updates.threePiece.repairAll', { count: missingItems.length })}
            </AccentButton>
          )}
          <SecondaryButton type="button" onClick={() => navigate('audit')}>
            {t('updates.threePiece.goToFullAudit')}
          </SecondaryButton>
        </Row>
        <FeedList>
          {missingItems.length === 0 ? (
            <EmptyState
              title={t('updates.threePiece.emptyTitle')}
              hint={t('updates.threePiece.emptyHint')}
            />
          ) : (
            missingItems.map((item) => (
              <ListRow key={item.meta.item_id}>
                <Badge kind="warn">
                  {t('updates.threePiece.badgeMissing', {
                    items: item.meta.missing_three_piece.join(' / '),
                  })}
                </Badge>
                <ItemId>#{item.meta.item_id}</ItemId>
                <ItemTitle title={item.meta.title || item.meta.item_id}>
                  {item.meta.title || item.meta.item_id}
                </ItemTitle>
                <RowActions>
                  {!linux && (
                    <TextButton
                      type="button"
                      disabled={repairRunning}
                      onClick={() => void handleRepair([item])}
                    >
                      {t('updates.threePiece.repairOne')}
                    </TextButton>
                  )}
                  <TextButton type="button" onClick={() => openInGallery(item.meta.item_id)}>
                    {t('updates.actions.locateInGallery')}
                  </TextButton>
                  <IconTextButton type="button" onClick={() => void openItemFolder(item)}>
                    <FolderOpen size={12} aria-hidden />
                    {t('updates.actions.folder')}
                  </IconTextButton>
                </RowActions>
              </ListRow>
            ))
          )}
        </FeedList>
      </Section>

      <Section>
        <PanelLabel
          extra={
            <Badge kind={unindexedItems.length > 0 ? 'wait' : 'ok'}>
              {t('updates.countBadge', { count: unindexedItems.length })}
            </Badge>
          }
        >
          {t('updates.enrich.title')}
        </PanelLabel>
        <Row>
          <AccentButton
            type="button"
            disabled={Boolean(enrichJob) || unindexedItems.length === 0 || !effectiveRoot}
            onClick={() =>
              void handleStartEnrich(unindexedItems.map((it) => it.meta.item_id))
            }
          >
            <Sparkles size={14} aria-hidden />
            {enrichJob
              ? t('updates.enrich.running')
              : t('updates.enrich.startAll', { count: unindexedItems.length })}
          </AccentButton>
          {enrichJob && (
            <SecondaryButton type="button" onClick={() => void handleCancelEnrich()}>
              {t('updates.enrich.cancel')}
            </SecondaryButton>
          )}
          <Muted>{t('updates.enrich.hint')}</Muted>
        </Row>
        {enrichJob && (
          <JobStrip>
            <Row style={{ justifyContent: 'space-between' }}>
              <span>
                {enrichJob.status
                  ? t('updates.enrich.progress', {
                      done: enrichJob.status.done,
                      total: enrichJob.status.total,
                      succeeded: enrichJob.status.succeeded ?? 0,
                      skipped: enrichJob.status.skipped ?? 0,
                      failed: enrichJob.status.failed,
                    })
                  : t('updates.enrich.starting')}
                {enrichJob.status?.current_item_id
                  ? t('updates.enrich.currentItem', { id: enrichJob.status.current_item_id })
                  : ''}
              </span>
              <span>{Math.round(enrichPct)}%</span>
            </Row>
            <ProgressBar>
              <div style={{ width: `${enrichPct}%` }} />
            </ProgressBar>
          </JobStrip>
        )}
        <FeedList>
          {unindexedItems.length === 0 ? (
            <EmptyState
              title={t('updates.enrich.emptyTitle')}
              hint={t('updates.enrich.emptyHint')}
            />
          ) : (
            <>
              {visibleUnindexed.map((item) => (
                <ListRow key={item.meta.item_id}>
                  <IconBadge kind="wait">
                    <ImageOff size={11} aria-hidden />
                    {t('updates.enrich.badgePending')}
                  </IconBadge>
                  <ItemId>#{item.meta.item_id}</ItemId>
                  <ItemTitle title={item.meta.title || item.meta.item_id}>
                    {item.meta.title || item.meta.item_id}
                  </ItemTitle>
                  <RowActions>
                    <TextButton
                      type="button"
                      disabled={Boolean(enrichJob)}
                      onClick={() => void handleStartEnrich([item.meta.item_id])}
                    >
                      {t('updates.enrich.startOne')}
                    </TextButton>
                    <TextButton type="button" onClick={() => openInGallery(item.meta.item_id)}>
                      {t('updates.actions.locateInGallery')}
                    </TextButton>
                    <TextButton type="button" onClick={() => openBoothPage(item.meta.item_id)}>
                      {t('updates.actions.booth')}
                    </TextButton>
                  </RowActions>
                </ListRow>
              ))}
              {unindexedItems.length > UNINDEXED_PREVIEW_LIMIT && !showAllUnindexed && (
                <ListRow style={{ justifyContent: 'center' }}>
                  <TextButton type="button" onClick={() => setShowAllUnindexed(true)}>
                    {t('updates.enrich.expandMore', {
                      count: unindexedItems.length - UNINDEXED_PREVIEW_LIMIT,
                    })}
                  </TextButton>
                </ListRow>
              )}
            </>
          )}
        </FeedList>
      </Section>
    </PageShell>
  );
}
