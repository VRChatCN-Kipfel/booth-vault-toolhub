import { Fragment, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import styled, { keyframes } from 'styled-components';
import { openPath } from '@tauri-apps/plugin-opener';
import i18n from '../i18n';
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
    return { kind: 'wait', label: i18n.t('tasks:downloads.statusCancelled'), bucket: 'cancelled' };
  }
  const hasErr = task.failed > 0 || failedItems(task).length > 0;
  if (hasErr) {
    const label =
      task.kind === 'download' && task.done > 0
        ? i18n.t('tasks:downloads.statusPartialFailed')
        : i18n.t('tasks:downloads.statusFailed');
    return { kind: 'err', label, bucket: 'err' };
  }
  if (task.kind === 'deeplink' && task.items[0]?.status === 'exists') {
    return { kind: 'warn', label: i18n.t('tasks:downloads.statusExists'), bucket: 'ok' };
  }
  return { kind: 'ok', label: i18n.t('tasks:downloads.statusDone'), bucket: 'ok' };
}

function primaryTitle(task: TaskRecord): string {
  return task.transfer?.filename || task.meta?.filename || task.label;
}

function singleItem(task: TaskRecord): TaskItem | undefined {
  return task.kind === 'deeplink' ? task.items[0] : undefined;
}

export function DownloadsPage() {
  const { t } = useTranslation('tasks');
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
      setStatus(t('downloads.openFolderFailed', { error: String(e) }));
    });
  }

  function toggleExpand(id: string) {
    setExpanded((prev) => ({ ...prev, [id]: !prev[id] }));
  }

  const showEmpty = active.length === 0 && history.length === 0;

  return (
    <PageShell>
      <PageTitle
        title={t('downloads.title')}
        desc={t('downloads.desc')}
      />

      <Section>
        <SummaryStrip>
          <Row>
            <Counter>{t('downloads.summaryActive', { count: active.length })}</Counter>
            <Muted>·</Muted>
            <Counter>{t('downloads.summaryDone', { count: okCount })}</Counter>
            <Muted>·</Muted>
            <Counter>{t('downloads.summaryFailed', { count: errCount })}</Counter>
          </Row>
          <Row>
            <SecondaryButton type="button" onClick={() => goTo('links')}>
              {t('downloads.goToLinks')}
            </SecondaryButton>
            <SecondaryButton
              type="button"
              disabled={history.length === 0}
              onClick={clearCompletedDownloads}
            >
              {t('downloads.clearFinished')}
            </SecondaryButton>
          </Row>
        </SummaryStrip>
      </Section>

      {active.length > 0 && (
        <Section>
          <PanelLabel extra={<Badge kind="run">{t('downloads.activeCount', { count: active.length })}</Badge>}>
            {t('downloads.activeSection')}
          </PanelLabel>
          <ActiveList>
            {active.map(([id, tTask]) => {
              const tr = tTask.transfer;
              const hasTotal = tr?.total !== undefined && tr.total > 0;
              const pct = hasTotal && tr?.total ? Math.min(100, (tr.downloaded / tr.total) * 100) : 0;
              const speed = tr ? formatSpeed(tr.speedBps) : '';
              return (
                <ActiveCard key={id}>
                  <CardTop>
                    <Badge kind="run">{t('downloads.downloading')}</Badge>
                    {tTask.sourceTag && <SourceTag>{tTask.sourceTag}</SourceTag>}
                    <span className="title" title={primaryTitle(tTask)}>
                      {primaryTitle(tTask)}
                    </span>
                    <SecondaryButton type="button" onClick={() => void cancelTask(id)}>
                      {t('downloads.cancel')}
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
                              ? t('downloads.bytesProgress', {
                                  downloaded: formatBytes(tr.downloaded),
                                  total: formatBytes(tr.total),
                                  percent: Math.round(pct),
                                })
                              : t('downloads.bytesDownloaded', { downloaded: formatBytes(tr.downloaded) })}
                          </span>
                          {speed && <span>{speed}</span>}
                        </>
                      ) : (
                        <span>{t('downloads.connecting')}</span>
                      )}
                    </span>
                    {tTask.total > 1 && (
                      <span>
                        {t('downloads.batchProgress', {
                          current: Math.min(tTask.done + 1, tTask.total),
                          total: tTask.total,
                        })}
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
              title={t('downloads.emptyTitle')}
              hint={t('downloads.emptyHint')}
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
                    {k === 'all'
                      ? t('downloads.filterAll', { count: history.length })
                      : k === 'ok'
                        ? t('downloads.filterOk', { count: okCount })
                        : t('downloads.filterErr', { count: errCount })}
                  </FilterBtn>
                ))}
              </Row>
            }
          >
            {t('downloads.historySection')}
          </PanelLabel>
          <HistoryPanel>
            {filteredHistory.length === 0 && (
              <EmptyState title={t('downloads.filterEmpty')} />
            )}
            {filteredHistory.map(([id, tTask]) => {
              const st = recordStatusLabel(tTask);
              const ts = formatClock(tTask.finishedAt ?? tTask.startedAt);
              const errs = failedItems(tTask);
              if (tTask.kind === 'deeplink') {
                const item = singleItem(tTask);
                const dir = item?.path;
                const itemId = tTask.meta?.itemId || item?.id || '';
                const sizeText =
                  tTask.transfer?.total && tTask.transfer.total > 0
                    ? formatBytes(tTask.transfer.total)
                    : tTask.transfer?.downloaded
                      ? formatBytes(tTask.transfer.downloaded)
                      : '';
                const title = tTask.meta?.filename || item?.message || tTask.transfer?.filename || tTask.label;
                return (
                  <RecordBlock key={id}>
                    <RecordMain>
                      <Badge kind={st.kind}>{st.label}</Badge>
                      <RecordBody>
                        <RecordTitleLine>
                          {tTask.sourceTag && <SourceTag>{tTask.sourceTag}</SourceTag>}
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
                            {t('downloads.openFolder')}
                          </TextButton>
                        )}
                        {itemId && <QueueActions id={itemId} />}
                        <TextButton type="button" onClick={() => removeTask(id)}>
                          {t('downloads.remove')}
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
                        {tTask.sourceTag && <SourceTag>{tTask.sourceTag}</SourceTag>}
                        <span className="name" title={tTask.label}>{tTask.label}</span>
                      </RecordTitleLine>
                      <RecordSub>
                        <span>{ts}</span>
                        <span>{t('downloads.batchDoneSummary', { done: tTask.done, total: tTask.total })}</span>
                        {tTask.failed > 0 && (
                          <span className="err">{t('downloads.batchFailedCount', { count: tTask.failed })}</span>
                        )}
                      </RecordSub>
                    </RecordBody>
                    <RecordActions>
                      {tTask.status === 'done' && errs.length > 0 && (
                        <TextButton type="button" onClick={() => void retryFailed(id)}>
                          {t('downloads.retryFailed')}
                        </TextButton>
                      )}
                      {tTask.items.length > 0 && (
                        <TextButton type="button" onClick={() => toggleExpand(id)}>
                          {isOpen
                            ? t('downloads.collapseItems')
                            : t('downloads.expandItems', { count: tTask.items.length })}
                        </TextButton>
                      )}
                      <TextButton type="button" onClick={() => removeTask(id)}>
                        {t('downloads.remove')}
                      </TextButton>
                    </RecordActions>
                  </RecordMain>
                  {isOpen && tTask.items.length > 0 && (
                    <SubItems>
                      {tTask.items.map((it, idx) => (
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
                                {t('downloads.openFolder')}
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
