/**
 * 底部状态栏：全局任务状态 + 进行中任务可取消。
 */

import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import styled from 'styled-components';
import { useUiStore } from '../store/uiStore';
import { useUpdateStore } from '../store/updateStore';
import { failedItems, isDownloadKind, useTaskStore, type TaskRecord } from '../store/taskStore';
import { cancelTask, retryFailed } from '../lib/task';
import { TextButton } from './ui';

const Bar = styled.footer`
  position: relative;
  flex: none;
  display: flex;
  align-items: center;
  gap: var(--bvt-s4);
  width: 100%;
  height: 28px;
  padding: 0 var(--bvt-s4);
  background: var(--bvt-rail-bg);
  border-top: 1px solid var(--bvt-border);
  color: var(--bvt-text3);
  font-size: var(--bvt-fz-xs);
`;

const StatusText = styled.span`
  flex: 1;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
`;

const Pop = styled.div`
  position: absolute;
  right: var(--bvt-s3);
  bottom: 32px;
  z-index: var(--bvt-z-popover);
  min-width: 300px;
  max-width: 440px;
  padding: var(--bvt-s2);
  background: var(--bvt-surface);
  border: 1px solid var(--bvt-border);
  border-radius: var(--bvt-radius);
  box-shadow: var(--bvt-shadow-2);
`;

const PopRow = styled.div`
  display: flex;
  align-items: center;
  gap: var(--bvt-s2);
  padding: var(--bvt-s1) var(--bvt-s2);
  color: var(--bvt-text);
  font-size: var(--bvt-fz-sm);
  .lab { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .meta { flex: none; color: var(--bvt-text2); font-variant-numeric: tabular-nums; }
`;

const PopRowMain = styled.button`
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: var(--bvt-s2);
  padding: 0;
  background: none;
  border: none;
  border-radius: var(--bvt-radius-sm);
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: color 160ms var(--bvt-ease);
  &:hover { color: var(--bvt-accent); }
  &:focus-visible {
    outline: 2px solid var(--bvt-accent);
    outline-offset: 2px;
  }
  .lab { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
`;

const PopFooter = styled.div`
  display: flex;
  justify-content: flex-end;
  padding: var(--bvt-s2) var(--bvt-s2) 0;
  margin-top: var(--bvt-s1);
  border-top: 1px solid var(--bvt-border2);
`;

function taskProgressLabel(t: TaskRecord): string {
  if (t.status === 'running' && t.transfer?.total && t.transfer.total > 0) {
    const pct = Math.min(100, Math.round((t.transfer.downloaded / t.transfer.total) * 100));
    return `${pct}%`;
  }
  return `${t.done}/${t.total || '?'}`;
}

function isRetryableTask(t: TaskRecord): boolean {
  return t.kind !== 'deeplink' && failedItems(t).length > 0;
}

function statusBarKey(tasks: Record<string, TaskRecord>): string {
  return Object.entries(tasks)
    .filter(([, t]) => t.status === 'running' || (t.status === 'done' && isRetryableTask(t)))
    .map(([id, t]) => {
      const pct = t.transfer?.total && t.transfer.total > 0
        ? Math.min(100, Math.round((t.transfer.downloaded / t.transfer.total) * 100))
        : '';
      return `${id}:${t.status}:${t.done}:${t.total}:${t.failed}:${pct}`;
    })
    .sort()
    .join('|');
}

export function StatusBar() {
  const { t } = useTranslation(['nav', 'common']);
  const status = useUiStore((s) => s.status);
  const goTo = useUiStore((s) => s.goTo);
  const info = useUpdateStore((s) => s.info);
  const key = useTaskStore((s) => statusBarKey(s.tasks));
  const [open, setOpen] = useState(false);
  const list = useMemo(() => {
    const tasks = useTaskStore.getState().tasks;
    return Object.entries(tasks)
      .filter(([, t]) => t.status === 'running' || (t.status === 'done' && isRetryableTask(t)))
      .sort((a, b) => b[1].startedAt - a[1].startedAt)
      .slice(0, 8);
  }, [key]);
  const n = list.filter(([, t]) => t.status === 'running').length;

  return (
    <Bar>
      <StatusText>{status || '\u00A0'}</StatusText>
      {n > 0 && (
        <TextButton type="button" onClick={() => setOpen((v) => !v)}>
          {t('nav:statusBar.runningTasks', { count: n })}
        </TextButton>
      )}
      {n === 0 && list.length > 0 && (
        <TextButton type="button" onClick={() => setOpen((v) => !v)}>
          {t('nav:statusBar.retryableTasks', { count: list.length })}
        </TextButton>
      )}
      {info?.has_update && (
        <TextButton type="button" onClick={() => goTo('settings')}>
          {t('nav:statusBar.updateAvailable', { version: info.remote_version })}
        </TextButton>
      )}
      {open && (
        <Pop>
          {list.length === 0 && <PopRow>{t('nav:statusBar.noRunningTasks')}</PopRow>}
          {list.map(([id, tItem]) => {
            const dl = isDownloadKind(tItem.kind);
            return (
              <PopRow key={id}>
                {dl ? (
                  <PopRowMain
                    type="button"
                    onClick={() => {
                      setOpen(false);
                      goTo('downloads');
                    }}
                  >
                    <span className="lab">{tItem.label}</span>
                    <span className="meta">{taskProgressLabel(tItem)}</span>
                  </PopRowMain>
                ) : (
                  <>
                    <span className="lab">{tItem.label}</span>
                    <span className="meta">{taskProgressLabel(tItem)}</span>
                  </>
                )}
                {tItem.status === 'running' && (
                  <TextButton
                    type="button"
                    onClick={() => {
                      void cancelTask(id);
                    }}
                  >
                    {t('common:actions.cancel')}
                  </TextButton>
                )}
                {tItem.status === 'done' && failedItems(tItem).length > 0 && (
                  <TextButton
                    type="button"
                    onClick={() => {
                      void retryFailed(id);
                    }}
                  >
                    {t('common:actions.retry')}
                  </TextButton>
                )}
              </PopRow>
            );
          })}
          {list.some(([, tItem]) => isDownloadKind(tItem.kind)) && (
            <PopFooter>
              <TextButton
                type="button"
                onClick={() => {
                  setOpen(false);
                  goTo('downloads');
                }}
              >
                {t('nav:statusBar.openDownloads')}
              </TextButton>
            </PopFooter>
          )}
        </Pop>
      )}
    </Bar>
  );
}
