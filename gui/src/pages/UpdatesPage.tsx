import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
        setStatus(`打开链接失败：${String(err)}`);
      });
    },
    [setStatus],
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
        badge: hasMissingFree ? `缺 ${item.meta.missing_free_count} 免费文件` : '可更新',
        detail: verPair,
        folder: effectiveRoot ? itemAbsPath(effectiveRoot, item) : undefined,
      });
    }
    for (const taskItem of versionTask?.task.items ?? []) {
      if (!taskItem.id || byId.has(taskItem.id)) continue;
      byId.set(taskItem.id, {
        id: taskItem.id,
        title: taskItem.message || taskItem.id,
        badge: '可更新',
        detail: '',
        folder: taskItem.path,
      });
    }
    return [...byId.values()];
  }, [outdatedItems, versionTask?.task.items, effectiveRoot]);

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
        label: '版本巡检',
      });
    } catch (err) {
      setStatus(`启动版本巡检失败：${String(err)}`);
    } finally {
      setStartingVer(false);
    }
  };

  const handleBackfill = async (folders: string[]) => {
    if (folders.length === 0 || backfillRunning) return;
    if (!cookie.trim()) {
      void information('需要 Cookie', '免费文件补全需要登录 Cookie，请先前往设置页填写。');
      return;
    }
    setStartingBackfill(true);
    try {
      await runTask('backfill_free', { folders, cookie: cookie || null }, {
        kind: 'backfill_free',
        label: folders.length === 1 ? '补免费文件' : `补免费文件 · ${folders.length} 项`,
      });
    } catch (err) {
      setStatus(`补全免费文件失败：${String(err)}`);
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
              setStatus(`元数据补齐因风控暂停：${st.error || '请稍后重试'}`);
            } else if (st.state === 'cancelled') {
              setStatus('已取消元数据补齐');
            } else if (st.state === 'failed' || st.state === 'error') {
              setStatus(`元数据补齐失败：${st.error || st.message || '请检查网络状态'}`);
            } else {
              const summary = `元数据补齐完成：成功 ${st.succeeded ?? st.done}，跳过 ${st.skipped ?? 0}，失败 ${st.failed}`;
              setStatus(summary);
            }
            void loadItems(effectiveBase, { silent: true });
          }
        } catch (err) {
          stopPolling();
          setEnrichJob(null);
          setStatus(`查询补齐任务失败：${String(err)}`);
        }
      }, 500);
    } catch (err) {
      setStatus(`启动元数据补齐失败：${String(err)}`);
    }
  };

  const handleCancelEnrich = async () => {
    if (!enrichJob) return;
    const { jobId } = enrichJob;
    stopPolling();
    setEnrichJob(null);
    try {
      await invoke('vault_cancel_job', { jobId });
      setStatus('已取消元数据补齐');
    } catch (err) {
      setStatus(`取消元数据补齐失败：${String(err)}`);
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
        title="更新提醒"
        desc="集中查看远端版本更新、缺失免费文件、缺失三件套与待补齐元数据。"
        actions={
          <Row>
            <SecondaryButton
              type="button"
              disabled={loading || !effectiveRoot}
              onClick={() => void loadItems(effectiveBase, { silent: false })}
            >
              <RefreshCw size={14} aria-hidden />
              刷新
            </SecondaryButton>
            <SecondaryButton type="button" onClick={() => navigate('audit')}>
              <ClipboardCheck size={14} aria-hidden />
              目录巡检
            </SecondaryButton>
          </Row>
        }
      />

      <Section>
        <PanelLabel
          extra={
            <Badge kind={updateRows.length > 0 ? 'warn' : 'ok'}>
              {updateRows.length} 项
            </Badge>
          }
        >
          远端更新 / 缺失免费文件
        </PanelLabel>
        <Row>
          <AccentButton
            type="button"
            disabled={verRunning || !effectiveRoot}
            onClick={() => void handleVersionAudit()}
          >
            {verRunning ? '检查中…' : '检查远端更新'}
          </AccentButton>
          {verRunning && versionTask && (
            <SecondaryButton type="button" onClick={() => void cancelTask(versionTask.id)}>
              取消
            </SecondaryButton>
          )}
          <SecondaryButton
            type="button"
            disabled={backfillRunning || backfillFolders.length === 0}
            onClick={() => void handleBackfill(backfillFolders)}
          >
            {backfillRunning ? '补全中…' : `全部补免费文件（${backfillFolders.length}）`}
          </SecondaryButton>
          {backfillRunning && backfillTask && (
            <SecondaryButton type="button" onClick={() => void cancelTask(backfillTask.id)}>
              取消
            </SecondaryButton>
          )}
          <Muted>
            {verTask?.status === 'done'
              ? `上次巡检发现 ${verTask.updateable || updateRows.length} 项可更新`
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
              title="暂无待更新藏品"
              hint="点击「检查远端更新」比对远程免费文件与本地版本。"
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
                      补免费文件
                    </TextButton>
                  )}
                  <TextButton type="button" onClick={() => openInGallery(row.id)}>
                    画廊定位
                  </TextButton>
                  <TextButton type="button" onClick={() => openBoothPage(row.id)}>
                    <ExternalLink size={12} style={{ verticalAlign: '-2px', marginRight: 2 }} />
                    BOOTH
                  </TextButton>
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
              {missingItems.length} 项
            </Badge>
          }
        >
          缺失三件套
        </PanelLabel>
        <Row>
          {linux ? (
            <Muted>当前系统无文件夹图标三件套，修复已隐藏。</Muted>
          ) : (
            <AccentButton
              type="button"
              disabled={repairRunning || missingItems.length === 0}
              onClick={() => void handleRepair(missingItems)}
            >
              <Wrench size={14} aria-hidden />
              {repairRunning ? '修复中…' : `修复全部缺失（${missingItems.length}）`}
            </AccentButton>
          )}
          <SecondaryButton type="button" onClick={() => navigate('audit')}>
            前往完整巡检
          </SecondaryButton>
        </Row>
        <FeedList>
          {missingItems.length === 0 ? (
            <EmptyState
              title="三件套完整"
              hint="当前索引中的藏品均包含封面、图标与配置。"
            />
          ) : (
            missingItems.map((item) => (
              <ListRow key={item.meta.item_id}>
                <Badge kind="warn">缺 {item.meta.missing_three_piece.join(' / ')}</Badge>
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
                      修复
                    </TextButton>
                  )}
                  <TextButton type="button" onClick={() => openInGallery(item.meta.item_id)}>
                    画廊定位
                  </TextButton>
                  <TextButton type="button" onClick={() => void openItemFolder(item)}>
                    <FolderOpen size={12} style={{ verticalAlign: '-2px', marginRight: 2 }} />
                    目录
                  </TextButton>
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
              {unindexedItems.length} 项
            </Badge>
          }
        >
          未索引元数据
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
            {enrichJob ? '补齐中…' : `批量补齐元数据（${unindexedItems.length}）`}
          </AccentButton>
          {enrichJob && (
            <SecondaryButton type="button" onClick={() => void handleCancelEnrich()}>
              取消补齐
            </SecondaryButton>
          )}
          <Muted>按限速顺序联网拉取标签、小类、年龄分级与发售时间，可随时取消。</Muted>
        </Row>
        {enrichJob && (
          <JobStrip>
            <Row style={{ justifyContent: 'space-between' }}>
              <span>
                正在补齐：
                {enrichJob.status
                  ? `${enrichJob.status.done} / ${enrichJob.status.total}（成功 ${enrichJob.status.succeeded ?? 0}，跳过 ${enrichJob.status.skipped ?? 0}，失败 ${enrichJob.status.failed}）`
                  : '正在启动后台任务…'}
                {enrichJob.status?.current_item_id
                  ? ` · 当前 #${enrichJob.status.current_item_id}`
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
              title="元数据已全部补齐"
              hint="所有本地藏品均已具备联网元数据。"
            />
          ) : (
            <>
              {visibleUnindexed.map((item) => (
                <ListRow key={item.meta.item_id}>
                  <Badge kind="wait">
                    <ImageOff size={11} style={{ marginRight: 3 }} aria-hidden />
                    待补齐
                  </Badge>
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
                      补齐
                    </TextButton>
                    <TextButton type="button" onClick={() => openInGallery(item.meta.item_id)}>
                      画廊定位
                    </TextButton>
                    <TextButton type="button" onClick={() => openBoothPage(item.meta.item_id)}>
                      BOOTH
                    </TextButton>
                  </RowActions>
                </ListRow>
              ))}
              {unindexedItems.length > UNINDEXED_PREVIEW_LIMIT && !showAllUnindexed && (
                <ListRow style={{ justifyContent: 'center' }}>
                  <TextButton type="button" onClick={() => setShowAllUnindexed(true)}>
                    展开剩余 {unindexedItems.length - UNINDEXED_PREVIEW_LIMIT} 项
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
