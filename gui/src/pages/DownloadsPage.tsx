import { Fragment, useMemo, useState } from 'react';
import styled, { keyframes } from 'styled-components';
import { openPath } from '@tauri-apps/plugin-opener';
import {
  Badge,
  Card,
  Counter,
  EmptyState,
  FlexSection,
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
import { PageTitle } from '../components/PageTitle';
import { QueueActions } from '../components/QueueActions';
import { useUiStore } from '../store/uiStore';
import {
  failedItems,
  isDownloadKind,
  useTaskStore,
  type TaskItem,
  type TaskRecord,
} from '../store/taskStore';
import { cancelTask, retryFailed } from '../lib/task';
import { badgeKind, badgeLabel } from '../lib/booth';
import { formatBytes, formatClock, formatSpeed } from '../lib/format';

type HistoryFilter = 'all' | 'ok' | 'err';

const indeterminateSlide = keyframes`
  0% { transform: translateX(-100%); }
  100% { transform: translateX(320%); }
`;

const ActiveList = styled.div`
  display: flex;
  flex-direction: column;
  gap: var(--bvt-s3);
`;

const ActiveCard = styled(Card)`
  display: flex;
  flex-direction: column;
  gap: var(--bvt-s3);
`;

const CardTop = styled.div`
  display: flex;
  align-items: center;
  gap: var(--bvt-s2);
  min-width: 0;
  .title {
    flex: 1;
    min-width: 0;
    font-weight: 500;
    color: var(--bvt-text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
`;

const CardMeta = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--bvt-s3);
  font-size: var(--bvt-fz-xs);
  color: var(--bvt-text2);
  font-variant-numeric: tabular-nums;
  .left {
    display: flex;
    align-items: center;
    gap: var(--bvt-s3);
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
`;

const IndeterminateBar = styled(ProgressBar)`
  & > div {
    width: 32%;
    transition: none;
    animation: ${indeterminateSlide} calc(1.35s / var(--bvt-anim)) ease-in-out infinite;
  }
`;

const SourceTag = styled.span`
  flex: none;
  display: inline-flex;
  align-items: center;
  height: 19px;
  padding: 0 var(--bvt-s2);
  border: 1px solid var(--bvt-border);
  border-radius: var(--bvt-pill);
  font-size: var(--bvt-fz-xs);
  color: var(--bvt-text2);
  background: var(--bvt-surface2);
`;

const FilterBtn = styled.button<{ $on: boolean }>`
  height: 24px;
  padding: 0 var(--bvt-s3);
  border: 1px solid ${({ $on }) => ($on ? 'transparent' : 'var(--bvt-border)')};
  border-radius: var(--bvt-pill);
  background: ${({ $on }) => ($on ? 'var(--bvt-accent-light)' : 'transparent')};
  color: ${({ $on }) => ($on ? 'var(--bvt-accent-deep)' : 'var(--bvt-text2)')};
  font: inherit;
  font-size: var(--bvt-fz-xs);
  cursor: pointer;
  transition: background-color 0.16s var(--bvt-ease), border-color 0.16s var(--bvt-ease);
  &:hover {
    background: ${({ $on }) => ($on ? 'var(--bvt-accent-light)' : 'var(--bvt-hover)')};
  }
`;

const HistoryPanel = styled(ObsPanel)`
  flex: 1;
`;

const RecordBlock = styled.div`
  border-bottom: 1px solid var(--bvt-border2);
  &:last-child {
    border-bottom: none;
  }
`;

const RecordMain = styled.div`
  display: flex;
  align-items: flex-start;
  gap: var(--bvt-s3);
  padding: var(--bvt-s3) var(--bvt-s3);
  &:hover {
    box-shadow: inset 0 0 0 100vmax color-mix(in srgb, var(--bvt-text) 3%, transparent);
  }
`;

const RecordBody = styled.div`
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
`;

const RecordTitleLine = styled.div`
  display: flex;
  align-items: center;
  gap: var(--bvt-s2);
  min-width: 0;
  .name {
    min-width: 0;
    color: var(--bvt-text);
    font-weight: 500;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
`;

const RecordSub = styled.div`
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--bvt-s2) var(--bvt-s3);
  font-size: var(--bvt-fz-xs);
  color: var(--bvt-text3);
  font-variant-numeric: tabular-nums;
  .err {
    color: var(--bvt-danger);
    word-break: break-word;
  }
`;

const RecordActions = styled.div`
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: var(--bvt-s2);
  padding-top: 1px;
`;

const SubItems = styled.div`
  margin: 0 var(--bvt-s3) var(--bvt-s3) calc(var(--bvt-s3) + var(--bvt-s4));
  border: 1px solid var(--bvt-border2);
  border-radius: var(--bvt-radius-sm);
  background: var(--bvt-bg);
`;

const SummaryStrip = styled(Row)`
  justify-content: space-between;
  gap: var(--bvt-s3);
`;

type RecordStatus = {
  kind: 'ok' | 'run' | 'wait' | 'warn' | 'err';
  label: string;
  bucket: 'ok' | 'err' | 'cancelled';
};

function recordStatusLabel(task: TaskRecord): RecordStatus {
  if (task.status === 'cancelled') {
    return { kind: 'wait', label: '已取消', bucket: 'cancelled' };
  }
  const hasErr = task.failed > 0 || failedItems(task).length > 0;
  if (hasErr) {
    const label = task.kind === 'download' && task.done > 0 ? '部分失败' : '失败';
    return { kind: 'err', label, bucket: 'err' };
  }
  if (task.kind === 'deeplink' && task.items[0]?.status === 'exists') {
    return { kind: 'warn', label: '已存在', bucket: 'ok' };
  }
  return { kind: 'ok', label: '已完成', bucket: 'ok' };
}

function primaryTitle(task: TaskRecord): string {
  return task.transfer?.filename || task.meta?.filename || task.label;
}

function singleItem(task: TaskRecord): TaskItem | undefined {
  return task.kind === 'deeplink' ? task.items[0] : undefined;
}

export function DownloadsPage() {
  const tasks = useTaskStore((s) => s.tasks);
  const clearCompletedDownloads = useTaskStore((s) => s.clearCompletedDownloads);
  const removeTask = useTaskStore((s) => s.removeTask);
  const goTo = useUiStore((s) => s.goTo);
  const setStatus = useUiStore((s) => s.setStatus);
  const [filter, setFilter] = useState<HistoryFilter>('all');
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const { active, history, okCount, errCount } = useMemo(() => {
    const all = Object.entries(tasks)
      .filter(([, t]) => isDownloadKind(t.kind))
      .sort((a, b) => b[1].startedAt - a[1].startedAt);
    const activeList = all.filter(([, t]) => t.status === 'running');
    const historyList = all.filter(([, t]) => t.status !== 'running');
    let ok = 0;
    let err = 0;
    for (const [, t] of historyList) {
      const st = recordStatusLabel(t);
      if (st.bucket === 'err') err += 1;
      else if (st.bucket === 'ok') ok += 1;
    }
    return { active: activeList, history: historyList, okCount: ok, errCount: err };
  }, [tasks]);

  const filteredHistory = useMemo(() => {
    if (filter === 'all') return history;
    return history.filter(([, t]) => recordStatusLabel(t).bucket === filter);
  }, [history, filter]);

  function openFolder(dir: string) {
    void openPath(dir).catch((e) => {
      setStatus(`打开目录失败：${String(e)}`);
    });
  }

  function toggleExpand(id: string) {
    setExpanded((prev) => ({ ...prev, [id]: !prev[id] }));
  }

  const showEmpty = active.length === 0 && history.length === 0;

  return (
    <PageShell>
      <PageTitle
        title="下载管理"
        desc="集中查看浏览器深链与批量下载的实时进度、归档位置与本次会话记录。"
      />

      <Section>
        <SummaryStrip>
          <Row>
            <Counter>进行中 {active.length}</Counter>
            <Muted>·</Muted>
            <Counter>已完成 {okCount}</Counter>
            <Muted>·</Muted>
            <Counter>失败 {errCount}</Counter>
          </Row>
          <Row>
            <SecondaryButton type="button" onClick={() => goTo('links')}>
              前往批量链接
            </SecondaryButton>
            <SecondaryButton
              type="button"
              disabled={history.length === 0}
              onClick={clearCompletedDownloads}
            >
              清空已结束
            </SecondaryButton>
          </Row>
        </SummaryStrip>
      </Section>

      {active.length > 0 && (
        <Section>
          <PanelLabel extra={<Badge kind="run">{active.length} 项进行中</Badge>}>
            正在下载
          </PanelLabel>
          <ActiveList>
            {active.map(([id, t]) => {
              const tr = t.transfer;
              const hasTotal = tr?.total !== undefined && tr.total > 0;
              const pct = hasTotal && tr?.total ? Math.min(100, (tr.downloaded / tr.total) * 100) : 0;
              const speed = tr ? formatSpeed(tr.speedBps) : '';
              return (
                <ActiveCard key={id}>
                  <CardTop>
                    <Badge kind="run">下载中</Badge>
                    {t.sourceTag && <SourceTag>{t.sourceTag}</SourceTag>}
                    <span className="title" title={primaryTitle(t)}>
                      {primaryTitle(t)}
                    </span>
                    <SecondaryButton type="button" onClick={() => void cancelTask(id)}>
                      取消
                    </SecondaryButton>
                  </CardTop>

                  {hasTotal ? (
                    <ProgressBar>
                      <div style={{ width: `${pct}%` }} />
                    </ProgressBar>
                  ) : (
                    <IndeterminateBar>
                      <div />
                    </IndeterminateBar>
                  )}

                  <CardMeta>
                    <span className="left">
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
                        <span>正在获取元数据 / 建立连接…</span>
                      )}
                    </span>
                    {t.total > 1 && (
                      <span>
                        第 {Math.min(t.done + 1, t.total)}/{t.total} 项
                      </span>
                    )}
                  </CardMeta>
                </ActiveCard>
              );
            })}
          </ActiveList>
        </Section>
      )}

      {showEmpty ? (
        <FlexSection>
          <ObsPanel style={{ flex: 1 }}>
            <EmptyState
              title="暂无下载任务"
              hint="从浏览器 BOOTH 商品页点击「用 Toolhub 下载」，或前往「批量链接」添加下载。"
            />
          </ObsPanel>
        </FlexSection>
      ) : (
        <FlexSection>
          <PanelLabel
            extra={
              <Row>
                {(['all', 'ok', 'err'] as HistoryFilter[]).map((k) => (
                  <FilterBtn key={k} type="button" $on={filter === k} onClick={() => setFilter(k)}>
                    {k === 'all' ? `全部 ${history.length}` : k === 'ok' ? `已完成 ${okCount}` : `失败 ${errCount}`}
                  </FilterBtn>
                ))}
              </Row>
            }
          >
            下载记录
          </PanelLabel>
          <HistoryPanel>
            {filteredHistory.length === 0 && (
              <EmptyState title="当前筛选下没有记录" />
            )}
            {filteredHistory.map(([id, t]) => {
              const st = recordStatusLabel(t);
              const ts = formatClock(t.finishedAt ?? t.startedAt);
              const errs = failedItems(t);
              if (t.kind === 'deeplink') {
                const item = singleItem(t);
                const dir = item?.path;
                const itemId = t.meta?.itemId || item?.id || '';
                const sizeText =
                  t.transfer?.total && t.transfer.total > 0
                    ? formatBytes(t.transfer.total)
                    : t.transfer?.downloaded
                      ? formatBytes(t.transfer.downloaded)
                      : '';
                const title = t.meta?.filename || item?.message || t.transfer?.filename || t.label;
                return (
                  <RecordBlock key={id}>
                    <RecordMain>
                      <Badge kind={st.kind}>{st.label}</Badge>
                      <RecordBody>
                        <RecordTitleLine>
                          {t.sourceTag && <SourceTag>{t.sourceTag}</SourceTag>}
                          <span className="name" title={title}>{title}</span>
                        </RecordTitleLine>
                        <RecordSub>
                          <span>{ts}</span>
                          {sizeText && <span>{sizeText}</span>}
                          {dir && <span title={dir}>{dir}</span>}
                          {errs[0] && (
                            <span className="err" title={errs[0].message}>
                              {errs[0].message}
                            </span>
                          )}
                        </RecordSub>
                      </RecordBody>
                      <RecordActions>
                        {dir && (
                          <TextButton type="button" onClick={() => openFolder(dir)}>
                            打开目录
                          </TextButton>
                        )}
                        {itemId && <QueueActions id={itemId} />}
                        <TextButton type="button" onClick={() => removeTask(id)}>
                          移除
                        </TextButton>
                      </RecordActions>
                    </RecordMain>
                  </RecordBlock>
                );
              }

              const isOpen = !!expanded[id];
              return (
                <RecordBlock key={id}>
                  <RecordMain>
                    <Badge kind={st.kind}>{st.label}</Badge>
                    <RecordBody>
                      <RecordTitleLine>
                        {t.sourceTag && <SourceTag>{t.sourceTag}</SourceTag>}
                        <span className="name" title={t.label}>{t.label}</span>
                      </RecordTitleLine>
                      <RecordSub>
                        <span>{ts}</span>
                        <span>完成 {t.done}/{t.total}</span>
                        {t.failed > 0 && <span className="err">失败 {t.failed}</span>}
                      </RecordSub>
                    </RecordBody>
                    <RecordActions>
                      {t.status === 'done' && errs.length > 0 && (
                        <TextButton type="button" onClick={() => void retryFailed(id)}>
                          重试失败
                        </TextButton>
                      )}
                      {t.items.length > 0 && (
                        <TextButton type="button" onClick={() => toggleExpand(id)}>
                          {isOpen ? '收起明细' : `展开明细 (${t.items.length})`}
                        </TextButton>
                      )}
                      <TextButton type="button" onClick={() => removeTask(id)}>
                        移除
                      </TextButton>
                    </RecordActions>
                  </RecordMain>
                  {isOpen && t.items.length > 0 && (
                    <SubItems>
                      {t.items.map((it, idx) => (
                        <Fragment key={`${it.id}-${idx}`}>
                          <ListRow>
                            <Badge kind={badgeKind(it.status)}>{badgeLabel(it.status)}</Badge>
                            <span>{it.id}</span>
                            <span className="msg" title={it.message}>{it.message}</span>
                            {it.path && (
                              <TextButton
                                type="button"
                                onClick={() => openFolder(it.path!)}
                              >
                                打开目录
                              </TextButton>
                            )}
                            <QueueActions id={it.id} />
                          </ListRow>
                        </Fragment>
                      ))}
                    </SubItems>
                  )}
                </RecordBlock>
              );
            })}
          </HistoryPanel>
        </FlexSection>
      )}
    </PageShell>
  );
}
