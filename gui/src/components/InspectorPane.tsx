import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import styled, { keyframes } from 'styled-components';
import { invoke } from '@tauri-apps/api/core';
import { openPath, openUrl, revealItemInDir } from '@tauri-apps/plugin-opener';
import {
  Check,
  Copy,
  Crosshair,
  ExternalLink,
  FolderOpen,
  ImageOff,
  RefreshCw,
  Settings2,
  Store,
  Trash2,
  X,
} from 'lucide-react';
import { Badge, EmptyState, GhostButton, SecondaryButton, TextButton } from './ui';
import { glassSurface } from '../theme/global';
import { coverUrl } from '../lib/coverUrl';
import { boothItemUrl } from '../lib/booth';
import { formatBytes, formatClock, formatSpeed } from '../lib/format';
import { cancelTask, retryFailed } from '../lib/task';
import { useAppConfigStore } from '../store/appConfigStore';
import { useUiStore } from '../store/uiStore';
import {
  failedItems,
  isDownloadKind,
  useTaskStore,
  type TaskRecord,
} from '../store/taskStore';
import {
  effectiveCategory,
  effectiveIsAdult,
  effectiveSubCategory,
  effectiveTags,
  itemAbsPath,
  useVaultStore,
  type EffectiveItem,
  type VaultJobStatus,
} from '../store/vaultStore';

export interface InspectorPaneProps {
  base?: string | null;
  onOpenSettings?: () => void;
}

const PANE_W = 320;

const fadeIn = keyframes`
  from { opacity: 0; }
  to { opacity: 1; }
`;

const indeterminateSlide = keyframes`
  0% { transform: translateX(-100%); }
  100% { transform: translateX(320%); }
`;

const Scrim = styled.div<{ $open: boolean }>`
  display: none;

  @media (max-width: 860px) {
    display: block;
    position: absolute;
    inset: 0;
    z-index: calc(var(--bvt-z-drawer, 40) - 1);
    background: rgba(0, 0, 0, 0.34);
    opacity: ${({ $open }) => ($open ? 1 : 0)};
    pointer-events: ${({ $open }) => ($open ? 'auto' : 'none')};
    transition: opacity calc(180ms / var(--bvt-anim)) var(--bvt-ease-out);
  }
`;

const OuterShell = styled.aside<{ $open: boolean }>`
  flex: none;
  width: ${({ $open }) => ($open ? `${PANE_W}px` : '0px')};
  height: 100%;
  overflow: hidden;
  background: var(--bvt-shell-bg);
  border-left: ${({ $open }) => ($open ? '1px solid var(--bvt-border)' : '1px solid transparent')};
  transition: width calc(240ms / var(--bvt-anim)) var(--bvt-ease-in-out),
    border-color calc(240ms / var(--bvt-anim)) var(--bvt-ease-in-out);

  @media (max-width: 860px) {
    ${glassSurface}
    position: absolute;
    top: 0;
    right: 0;
    bottom: 0;
    width: min(${PANE_W}px, calc(100vw - 56px));
    z-index: var(--bvt-z-drawer, 40);
    border-top: none;
    border-right: none;
    border-bottom: none;
    box-shadow: var(--bvt-shadow-2);
    transform: translateX(${({ $open }) => ($open ? '0' : '100%')});
    pointer-events: ${({ $open }) => ($open ? 'auto' : 'none')};
    transition: transform calc(240ms / var(--bvt-anim)) var(--bvt-ease-in-out);
  }
`;

// Internal content stays fixed at 320px wide so text never reflows while pushing open/closed (§6.2).
const InnerPanel = styled.div`
  width: ${PANE_W}px;
  max-width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  min-height: 0;
`;

const Header = styled.div`
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--bvt-s2);
  padding: var(--bvt-s3) var(--bvt-s3) var(--bvt-s2);
  border-bottom: 1px solid var(--bvt-border2);
`;

const TabTrack = styled.div`
  position: relative;
  display: grid;
  grid-template-columns: 1fr 1fr;
  flex: 1;
  height: 30px;
  padding: 2px;
  background: var(--bvt-surface2);
  border: 1px solid var(--bvt-border);
  border-radius: var(--bvt-radius);
`;

const TabSlider = styled.div<{ $index: number }>`
  position: absolute;
  top: 2px;
  left: 2px;
  width: calc(50% - 2px);
  height: calc(100% - 4px);
  border-radius: var(--bvt-radius-sm);
  background: var(--bvt-surface);
  box-shadow: var(--bvt-shadow-1);
  transform: translateX(${({ $index }) => ($index === 0 ? '0%' : '100%')});
  transition: transform calc(220ms / var(--bvt-anim)) var(--bvt-ease-in-out);
`;

const TabBtn = styled.button<{ $active: boolean }>`
  position: relative;
  z-index: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  border: none;
  background: transparent;
  color: ${({ $active }) => ($active ? 'var(--bvt-text)' : 'var(--bvt-text2)')};
  font-size: var(--bvt-fz-sm);
  font-weight: ${({ $active }) => ($active ? 600 : 400)};
  cursor: pointer;
  transition: color 0.16s var(--bvt-ease);
`;

const TabBadge = styled.span`
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  border-radius: var(--bvt-pill);
  background: var(--bvt-accent);
  color: var(--bvt-on-accent);
  font-size: 10px;
  font-weight: 600;
  line-height: 16px;
  text-align: center;
  font-variant-numeric: tabular-nums;
`;

const CloseBtn = styled.button`
  flex: none;
  width: 28px;
  height: 28px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: var(--bvt-radius);
  background: transparent;
  color: var(--bvt-text2);
  cursor: pointer;

  &:hover {
    background: var(--bvt-hover);
    color: var(--bvt-text);
  }
`;

const BodyScroll = styled.div`
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: var(--bvt-s3);
  display: flex;
  flex-direction: column;
  gap: var(--bvt-s3);
  animation: ${fadeIn} calc(140ms / var(--bvt-anim)) var(--bvt-ease-out);
`;

const DetailCoverWrap = styled.div`
  position: relative;
  width: 210px;
  height: 210px;
  align-self: center;
  border-radius: var(--bvt-radius-card);
  border: 1px solid var(--bvt-border);
  background: var(--bvt-surface2);
  overflow: hidden;
  flex: none;

  img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }

  .fallback {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 6px;
    color: var(--bvt-text3);
    font-family: var(--bvt-mono);
    font-size: var(--bvt-fz-xs);
  }
`;

const TitleBlock = styled.div`
  display: flex;
  flex-direction: column;
  gap: 6px;
`;

const DetailTitle = styled.h2`
  font-size: var(--bvt-fz-lg);
  font-weight: 600;
  line-height: 1.42;
  color: var(--bvt-text);
  word-break: break-word;
  user-select: text;
`;

const ShopRow = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--bvt-s2);
  font-size: var(--bvt-fz-sm);
  color: var(--bvt-text2);

  .shop {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    user-select: text;
  }

  .id {
    flex: none;
    font-family: var(--bvt-mono);
    font-size: var(--bvt-fz-xs);
    color: var(--bvt-text3);
    user-select: text;
  }
`;

const ChipRow = styled.div`
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
`;

const TagChip = styled.span`
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 8px;
  border-radius: var(--bvt-pill);
  border: 1px solid var(--bvt-border);
  background: var(--bvt-surface2);
  color: var(--bvt-text2);
  font-size: var(--bvt-fz-xs);
  user-select: text;
`;

const Excerpt = styled.p`
  font-size: var(--bvt-fz-xs);
  line-height: 1.65;
  color: var(--bvt-text2);
  white-space: pre-wrap;
  word-break: break-word;
  user-select: text;
  max-height: 112px;
  overflow-y: auto;
`;

const MetaGrid = styled.dl`
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: var(--bvt-s3);
  border-radius: var(--bvt-radius);
  border: 1px solid var(--bvt-border2);
  background: var(--bvt-surface);
`;

const MetaRow = styled.div`
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--bvt-s2);
  font-size: var(--bvt-fz-xs);

  dt {
    flex: none;
    color: var(--bvt-text3);
  }
  dd {
    min-width: 0;
    text-align: right;
    color: var(--bvt-text);
    word-break: break-all;
    font-variant-numeric: tabular-nums;
    user-select: text;
  }
  dd.mono {
    font-family: var(--bvt-mono);
    color: var(--bvt-text2);
    text-align: left;
  }
`;

const ActionGrid = styled.div`
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--bvt-s2);
`;

const EnrichStatus = styled.div`
  font-size: var(--bvt-fz-xs);
  color: var(--bvt-text2);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--bvt-s2);
  padding: 6px var(--bvt-s2);
  border-radius: var(--bvt-radius-sm);
  background: var(--bvt-surface2);
`;

const TransferHeader = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--bvt-s2);
  font-size: var(--bvt-fz-xs);
  color: var(--bvt-text2);
  font-variant-numeric: tabular-nums;
`;

const TransferCard = styled.div`
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: var(--bvt-s3);
  border-radius: var(--bvt-radius);
  border: 1px solid var(--bvt-border);
  background: var(--bvt-surface);
`;

const TransferTop = styled.div`
  display: flex;
  align-items: flex-start;
  gap: var(--bvt-s2);
`;

const MiniThumb = styled.div`
  flex: none;
  width: 36px;
  height: 36px;
  border-radius: var(--bvt-radius-sm);
  border: 1px solid var(--bvt-border2);
  background: var(--bvt-surface2);
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--bvt-text3);

  img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
`;

const TransferInfo = styled.div`
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;

  .name {
    font-size: var(--bvt-fz-sm);
    font-weight: 500;
    color: var(--bvt-text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .sub {
    font-size: var(--bvt-fz-xs);
    color: var(--bvt-text3);
    font-variant-numeric: tabular-nums;
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .err {
    font-size: var(--bvt-fz-xs);
    color: var(--bvt-danger);
    word-break: break-word;
  }
`;

// Byte progress bar uses 120ms linear to match backend PROGRESS_INTERVAL (§6.3).
const ByteProgressTrack = styled.div`
  height: 4px;
  border-radius: 999px;
  background: var(--bvt-border2);
  overflow: hidden;
`;

const ByteProgressFill = styled.div`
  height: 100%;
  border-radius: inherit;
  background: var(--bvt-accent);
  transition: width 120ms linear;
`;

const IndeterminateBarFill = styled.div`
  height: 100%;
  width: 32%;
  border-radius: inherit;
  background: var(--bvt-accent);
  animation: ${indeterminateSlide} calc(1.35s / var(--bvt-anim)) ease-in-out infinite;
`;

const TransferActions = styled.div`
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--bvt-s2);
`;

const MultiNote = styled.div`
  font-size: var(--bvt-fz-xs);
  color: var(--bvt-accent-deep);
  background: var(--bvt-accent-light);
  padding: 5px 10px;
  border-radius: var(--bvt-radius-sm);
`;

function formatAddedAt(sec: number): string {
  if (!sec || !Number.isFinite(sec)) return '未知';
  const d = new Date(sec * 1000);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${y}-${m}-${day} ${hh}:${mm}`;
}

function addedSourceHint(source: number): string {
  switch (source) {
    case 0:
      return 'booth.txt';
    case 1:
      return '目录时间';
    case 2:
      return '索引迁移';
    default:
      return '';
  }
}

function taskPrimaryTitle(t: TaskRecord): string {
  return t.transfer?.filename || t.meta?.filename || t.label;
}

function taskItemId(t: TaskRecord): string {
  return t.meta?.itemId || t.items[0]?.id || '';
}

function taskOutputDir(t: TaskRecord): string | undefined {
  for (const it of t.items) {
    if (it.path) return it.path;
  }
  return undefined;
}

function TransferThumb({ itemId }: { itemId: string }) {
  const [failed, setFailed] = useState(false);
  if (!itemId || failed) {
    return (
      <MiniThumb>
        <ImageOff size={14} aria-hidden />
      </MiniThumb>
    );
  }
  return (
    <MiniThumb>
      <img
        src={coverUrl(itemId)}
        alt=""
        loading="lazy"
        onError={() => setFailed(true)}
      />
    </MiniThumb>
  );
}

export function InspectorPane({ base, onOpenSettings }: InspectorPaneProps) {
  const boothRoot = useAppConfigStore((s) => s.boothRoot);
  const defaultBoothRoot = useAppConfigStore((s) => s.defaultBoothRoot);
  const effectiveBase = base !== undefined ? base : boothRoot || defaultBoothRoot || null;

  const setStatus = useUiStore((s) => s.setStatus);
  const goTo = useUiStore((s) => s.goTo);

  const items = useVaultStore((s) => s.items);
  const activeId = useVaultStore((s) => s.activeId);
  const selectedIds = useVaultStore((s) => s.selectedIds);
  const inspectorOpen = useVaultStore((s) => s.inspectorOpen);
  const inspectorTab = useVaultStore((s) => s.inspectorTab);
  const setInspectorOpen = useVaultStore((s) => s.setInspectorOpen);
  const setInspectorTab = useVaultStore((s) => s.setInspectorTab);
  const loadItems = useVaultStore((s) => s.loadItems);
  const locateItem = useVaultStore((s) => s.locateItem);

  const tasks = useTaskStore((s) => s.tasks);
  const clearCompletedDownloads = useTaskStore((s) => s.clearCompletedDownloads);
  const removeTask = useTaskStore((s) => s.removeTask);

  // 60ms debounce prevents cover decode churn during rapid arrow-key scrubbing (§6.3).
  const [debouncedActiveId, setDebouncedActiveId] = useState<string | null>(activeId);
  useEffect(() => {
    if (!activeId) {
      setDebouncedActiveId(null);
      return;
    }
    const tid = window.setTimeout(() => setDebouncedActiveId(activeId), 60);
    return () => window.clearTimeout(tid);
  }, [activeId]);

  const activeItem: EffectiveItem | undefined = useMemo(
    () => (debouncedActiveId ? items.find((it) => it.meta.item_id === debouncedActiveId) : undefined),
    [items, debouncedActiveId],
  );

  const [coverFailed, setCoverFailed] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [enrichJob, setEnrichJob] = useState<{
    jobId: string;
    itemId: string;
    status: VaultJobStatus | null;
  } | null>(null);
  const pollTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setCoverFailed(false);
  }, [activeItem?.meta.item_id]);

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  useEffect(() => stopPolling, [stopPolling]);

  const downloadTasks = useMemo(() => {
    return Object.entries(tasks)
      .filter(([, t]) => isDownloadKind(t.kind))
      .sort((a, b) => b[1].startedAt - a[1].startedAt);
  }, [tasks]);

  const activeDownloads = useMemo(
    () => downloadTasks.filter(([, t]) => t.status === 'running'),
    [downloadTasks],
  );

  const finishedDownloads = useMemo(
    () => downloadTasks.filter(([, t]) => t.status !== 'running'),
    [downloadTasks],
  );

  const openDirPath = useCallback(
    (dir: string) => {
      void revealItemInDir(dir).catch(() =>
        openPath(dir).catch((err) => {
          setStatus(`打开目录失败：${String(err)}`);
        }),
      );
    },
    [setStatus],
  );

  const handleOpenItemFolder = (item: EffectiveItem) => {
    const abs = itemAbsPath(effectiveBase || '', item);
    if (!abs) {
      setStatus('未配置归档根目录，无法打开目录');
      return;
    }
    openDirPath(abs);
  };

  const handleCopyId = (id: string) => {
    void navigator.clipboard
      .writeText(id)
      .then(() => {
        setCopiedId(id);
        window.setTimeout(() => {
          setCopiedId((prev) => (prev === id ? null : prev));
        }, 1500);
      })
      .catch((err) => {
        setStatus(`复制失败：${String(err)}`);
      });
  };

  const handleEnrich = async (itemId: string) => {
    stopPolling();
    try {
      const jobId = await invoke<string>('vault_start_enrich', {
        base: effectiveBase || null,
        itemIds: [itemId],
      });
      setEnrichJob({ jobId, itemId, status: null });

      pollTimerRef.current = window.setInterval(async () => {
        try {
          const st = await invoke<VaultJobStatus | null>('vault_job_status', { jobId });
          if (!st) {
            stopPolling();
            setEnrichJob(null);
            void loadItems(effectiveBase, { silent: true });
            return;
          }
          setEnrichJob({ jobId, itemId, status: st });
          const terminal =
            st.state === 'done' ||
            st.state === 'completed' ||
            st.state === 'failed' ||
            st.state === 'error' ||
            st.state === 'cancelled';
          if (terminal) {
            stopPolling();
            setEnrichJob(null);
            if (st.failed > 0 || st.state === 'failed' || st.state === 'error') {
              setStatus(`元数据补齐未完成：${st.message || '请检查网络或商品状态'}`);
            } else if (st.state !== 'cancelled') {
              setStatus(`已补齐商品 #${itemId} 的元数据`);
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
      setStatus(`取消任务失败：${String(err)}`);
    }
  };

  const handleOpenSettings = () => {
    if (onOpenSettings) onOpenSettings();
    else goTo('settings');
  };

  const age = activeItem ? effectiveIsAdult(activeItem) : null;
  const tags = activeItem ? effectiveTags(activeItem) : [];
  const category = activeItem ? effectiveCategory(activeItem) : '';
  const subCategory = activeItem ? effectiveSubCategory(activeItem) : null;

  return (
    <>
      <Scrim $open={inspectorOpen} onClick={() => setInspectorOpen(false)} aria-hidden />
      <OuterShell $open={inspectorOpen} aria-label="检视与传输栏">
        <InnerPanel>
          <Header>
            <TabTrack role="tablist" aria-label="右侧面板模式">
              <TabSlider $index={inspectorTab === 'detail' ? 0 : 1} aria-hidden />
              <TabBtn
                type="button"
                role="tab"
                aria-selected={inspectorTab === 'detail'}
                $active={inspectorTab === 'detail'}
                onClick={() => setInspectorTab('detail')}
              >
                详情
              </TabBtn>
              <TabBtn
                type="button"
                role="tab"
                aria-selected={inspectorTab === 'transfers'}
                $active={inspectorTab === 'transfers'}
                onClick={() => setInspectorTab('transfers')}
              >
                传输
                {activeDownloads.length > 0 && <TabBadge>{activeDownloads.length}</TabBadge>}
              </TabBtn>
            </TabTrack>
            <CloseBtn
              type="button"
              onClick={() => setInspectorOpen(false)}
              aria-label="收起检视栏"
              title="收起检视栏"
            >
              <X size={15} />
            </CloseBtn>
          </Header>

          {inspectorTab === 'detail' ? (
            <BodyScroll key="detail">
              {selectedIds.length > 1 && (
                <MultiNote>已多选 {selectedIds.length} 项 · 当前检视最近点击项</MultiNote>
              )}

              {!activeItem ? (
                <EmptyState title="未选中藏品" hint="在画廊中点击任意卡片查看元数据与快捷操作。" />
              ) : (
                <>
                  <DetailCoverWrap>
                    {activeItem.meta.has_cover && !coverFailed ? (
                      <img
                        src={coverUrl(activeItem.meta.item_id, activeItem.meta.modified_at)}
                        alt={activeItem.meta.title || activeItem.meta.item_id}
                        onError={() => setCoverFailed(true)}
                      />
                    ) : (
                      <div className="fallback">
                        <ImageOff size={24} strokeWidth={1.6} aria-hidden />
                        <span>#{activeItem.meta.item_id}</span>
                      </div>
                    )}
                  </DetailCoverWrap>

                  <TitleBlock>
                    <DetailTitle>{activeItem.meta.title || activeItem.meta.item_id}</DetailTitle>
                    <ShopRow>
                      <span className="shop" title={activeItem.meta.shop_name || '未知店铺'}>
                        <Store size={13} aria-hidden />
                        {activeItem.meta.shop_name || '未知店铺'}
                      </span>
                      <span className="id">#{activeItem.meta.item_id}</span>
                    </ShopRow>
                  </TitleBlock>

                  <ChipRow>
                    <Badge kind="wait">{category || '未分类'}</Badge>
                    {subCategory && <Badge kind="wait">{subCategory}</Badge>}
                    {age === true ? (
                      <Badge kind="err">R-18</Badge>
                    ) : age === false ? (
                      <Badge kind="ok">全年龄</Badge>
                    ) : (
                      <Badge kind="wait">未分级</Badge>
                    )}
                  </ChipRow>

                  {tags.length > 0 && (
                    <ChipRow>
                      {tags.map((tag) => (
                        <TagChip key={tag}>#{tag}</TagChip>
                      ))}
                    </ChipRow>
                  )}

                  {activeItem.meta.description_excerpt && (
                    <Excerpt>{activeItem.meta.description_excerpt}</Excerpt>
                  )}

                  <MetaGrid>
                    <MetaRow>
                      <dt>体积</dt>
                      <dd>{formatBytes(activeItem.meta.size_bytes)}</dd>
                    </MetaRow>
                    <MetaRow>
                      <dt>入库时间（BVT 记录）</dt>
                      <dd title={addedSourceHint(activeItem.meta.added_at_source)}>
                        {formatAddedAt(activeItem.meta.added_at)}
                      </dd>
                    </MetaRow>
                    <MetaRow>
                      <dt>三件套状态</dt>
                      <dd>
                        {activeItem.meta.missing_three_piece.length === 0 ? (
                          <Badge kind="ok">完整</Badge>
                        ) : (
                          <Badge kind="warn">
                            缺 {activeItem.meta.missing_three_piece.join(' / ')}
                          </Badge>
                        )}
                      </dd>
                    </MetaRow>
                    {activeItem.meta.archive_exts.length > 0 && (
                      <MetaRow>
                        <dt>包含格式</dt>
                        <dd>{activeItem.meta.archive_exts.join(', ')}</dd>
                      </MetaRow>
                    )}
                    <MetaRow>
                      <dt>相对路径</dt>
                      <dd className="mono" title={activeItem.meta.dir_rel}>
                        {activeItem.meta.dir_rel}
                      </dd>
                    </MetaRow>
                  </MetaGrid>

                  {enrichJob && enrichJob.itemId === activeItem.meta.item_id && (
                    <EnrichStatus>
                      <span>
                        正在联网补齐元数据
                        {enrichJob.status?.message ? `：${enrichJob.status.message}` : '…'}
                      </span>
                      <TextButton type="button" onClick={() => void handleCancelEnrich()}>
                        取消
                      </TextButton>
                    </EnrichStatus>
                  )}

                  <ActionGrid>
                    <SecondaryButton
                      type="button"
                      onClick={() => handleOpenItemFolder(activeItem)}
                    >
                      <FolderOpen size={14} />
                      打开目录
                    </SecondaryButton>

                    <SecondaryButton
                      type="button"
                      onClick={() =>
                        void openUrl(boothItemUrl(activeItem.meta.item_id)).catch((err) =>
                          setStatus(`打开链接失败：${String(err)}`),
                        )
                      }
                    >
                      <ExternalLink size={14} />
                      打开 BOOTH 页
                    </SecondaryButton>

                    <SecondaryButton
                      type="button"
                      onClick={() => handleCopyId(activeItem.meta.item_id)}
                    >
                      {copiedId === activeItem.meta.item_id ? (
                        <>
                          <Check size={14} />
                          已复制 ID
                        </>
                      ) : (
                        <>
                          <Copy size={14} />
                          复制 ID
                        </>
                      )}
                    </SecondaryButton>

                    <SecondaryButton
                      type="button"
                      disabled={Boolean(enrichJob)}
                      onClick={() => void handleEnrich(activeItem.meta.item_id)}
                    >
                      <RefreshCw size={14} />
                      联网补齐元数据
                    </SecondaryButton>
                  </ActionGrid>
                </>
              )}
            </BodyScroll>
          ) : (
            <BodyScroll key="transfers">
              <TransferHeader>
                <span>
                  进行中 {activeDownloads.length} · 历史 {finishedDownloads.length}
                </span>
                <GhostButton
                  type="button"
                  disabled={finishedDownloads.length === 0}
                  onClick={clearCompletedDownloads}
                  style={{ height: 24, padding: '0 8px', fontSize: 'var(--bvt-fz-xs)' }}
                >
                  <Trash2 size={12} />
                  清空已结束
                </GhostButton>
              </TransferHeader>

              {downloadTasks.length === 0 ? (
                <EmptyState
                  title="暂无传输任务"
                  hint="从浏览器扩展触发深链下载，或使用批量入库开始下载后将在此实时显示。"
                />
              ) : (
                <>
                  {activeDownloads.map(([id, task]) => {
                    const tr = task.transfer;
                    const hasTotal = tr?.total !== undefined && tr.total > 0;
                    const pct =
                      hasTotal && tr?.total ? Math.min(100, (tr.downloaded / tr.total) * 100) : 0;
                    const speed = tr ? formatSpeed(tr.speedBps) : '';
                    const itemId = taskItemId(task);

                    return (
                      <TransferCard key={id}>
                        <TransferTop>
                          <TransferThumb itemId={itemId} />
                          <TransferInfo>
                            <span className="name" title={taskPrimaryTitle(task)}>
                              {taskPrimaryTitle(task)}
                            </span>
                            <span className="sub">
                              {tr ? (
                                <>
                                  <span>
                                    {hasTotal && tr.total
                                      ? `${formatBytes(tr.downloaded)} / ${formatBytes(tr.total)} (${Math.round(pct)}%)`
                                      : `已下载 ${formatBytes(tr.downloaded)}`}
                                  </span>
                                  {speed && <span>{speed}</span>}
                                </>
                              ) : (
                                <span>正在建立连接…</span>
                              )}
                            </span>
                          </TransferInfo>
                        </TransferTop>

                        <ByteProgressTrack>
                          {hasTotal ? (
                            <ByteProgressFill style={{ width: `${pct}%` }} />
                          ) : (
                            <IndeterminateBarFill />
                          )}
                        </ByteProgressTrack>

                        <TransferActions>
                          <Badge kind="run">下载中</Badge>
                          <TextButton
                            type="button"
                            onClick={() => void cancelTask(id)}
                            style={{ marginLeft: 'auto' }}
                          >
                            取消
                          </TextButton>
                        </TransferActions>
                      </TransferCard>
                    );
                  })}

                  {finishedDownloads.map(([id, task]) => {
                    const errs = failedItems(task);
                    const isFailed =
                      task.status === 'error' || task.failed > 0 || errs.length > 0;
                    const isCancelled = task.status === 'cancelled';
                    const itemId = taskItemId(task);
                    const dir = taskOutputDir(task);
                    const ts = formatClock(task.finishedAt ?? task.startedAt);
                    const sizeVal = task.transfer?.total || task.transfer?.downloaded || 0;

                    return (
                      <TransferCard key={id}>
                        <TransferTop>
                          <TransferThumb itemId={itemId} />
                          <TransferInfo>
                            <span className="name" title={taskPrimaryTitle(task)}>
                              {taskPrimaryTitle(task)}
                            </span>
                            <span className="sub">
                              <Badge
                                kind={isCancelled ? 'wait' : isFailed ? 'err' : 'ok'}
                              >
                                {isCancelled ? '已取消' : isFailed ? '失败' : '已完成'}
                              </Badge>
                              <span>{ts}</span>
                              {sizeVal > 0 && <span>{formatBytes(sizeVal)}</span>}
                            </span>
                            {isFailed && errs[0] && (
                              <span className="err" title={errs[0].message}>
                                {errs[0].message}
                              </span>
                            )}
                          </TransferInfo>
                        </TransferTop>

                        <TransferActions>
                          {!isFailed && !isCancelled && dir && (
                            <TextButton type="button" onClick={() => openDirPath(dir)}>
                              <FolderOpen size={12} style={{ verticalAlign: '-2px', marginRight: 3 }} />
                              打开目录
                            </TextButton>
                          )}

                          {!isFailed && !isCancelled && itemId && (
                            <TextButton
                              type="button"
                              onClick={() => locateItem(itemId)}
                            >
                              <Crosshair size={12} style={{ verticalAlign: '-2px', marginRight: 3 }} />
                              定位卡片
                            </TextButton>
                          )}

                          {isFailed && (
                            <>
                              <TextButton type="button" onClick={handleOpenSettings}>
                                <Settings2 size={12} style={{ verticalAlign: '-2px', marginRight: 3 }} />
                                前往设置
                              </TextButton>
                              {itemId && (
                                <TextButton
                                  type="button"
                                  onClick={() =>
                                    void openUrl(boothItemUrl(itemId)).catch((err) =>
                                      setStatus(`打开链接失败：${String(err)}`),
                                    )
                                  }
                                >
                                  <ExternalLink size={12} style={{ verticalAlign: '-2px', marginRight: 3 }} />
                                  重开 BOOTH 页
                                </TextButton>
                              )}
                              {task.kind === 'download' && (
                                <TextButton type="button" onClick={() => void retryFailed(id)}>
                                  重试
                                </TextButton>
                              )}
                            </>
                          )}

                          <TextButton
                            type="button"
                            onClick={() => removeTask(id)}
                            style={{ marginLeft: 'auto', color: 'var(--bvt-text3)' }}
                          >
                            移除
                          </TextButton>
                        </TransferActions>
                      </TransferCard>
                    );
                  })}
                </>
              )}
            </BodyScroll>
          )}
        </InnerPanel>
      </OuterShell>
    </>
  );
}
