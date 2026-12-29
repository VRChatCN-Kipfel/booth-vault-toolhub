/**
 * 长任务：Channel 写入模块级 zustand，页面只订阅。
 */

import { Channel, invoke } from '@tauri-apps/api/core';
import i18n from '../i18n';
import {
  useTaskStore,
  type ProgressEvt,
  type TaskKind,
  type TaskMeta,
  type TaskRecord,
  failedItems,
} from '../store/taskStore';
import { useAppConfigStore } from '../store/appConfigStore';

export type { ProgressEvt, TaskKind };

function kindLabel(kind: TaskKind): string | undefined {
  switch (kind) {
    case 'download':
      return i18n.t('tasks:task.kind.download');
    case 'deeplink':
      return i18n.t('tasks:task.kind.deeplink');
    case 'organize':
      return i18n.t('tasks:task.kind.organize');
    case 'search':
      return i18n.t('tasks:task.kind.search');
    case 'search_archive':
      return i18n.t('tasks:task.kind.search_archive');
    case 'audit':
      return i18n.t('tasks:task.kind.audit');
    case 'audit_fix':
      return i18n.t('tasks:task.kind.audit_fix');
    case 'version_audit':
      return i18n.t('tasks:task.kind.version_audit');
    case 'backfill_free':
      return i18n.t('tasks:task.kind.backfill_free');
    case 'mismatch_audit':
      return i18n.t('tasks:task.kind.mismatch_audit');
    case 'fix_mismatch':
      return i18n.t('tasks:task.kind.fix_mismatch');
    case 'intake':
      return i18n.t('tasks:task.kind.intake');
    default:
      return undefined;
  }
}

export async function runTask(
  cmd: string,
  args: Record<string, unknown>,
  opts?: { kind?: TaskKind; label?: string; sourceTag?: string; meta?: TaskMeta },
): Promise<string> {
  const kind = opts?.kind ?? (cmd as TaskKind);
  const label = opts?.label ?? kindLabel(kind) ?? cmd;
  let taskId = '';
  const pending: ProgressEvt[] = [];
  const onEventCh = new Channel<ProgressEvt>();
  onEventCh.onmessage = (evt) => {
    if (!taskId) pending.push(evt);
    else useTaskStore.getState().applyEvent(taskId, evt);
  };
  const got = await invoke<string>(cmd, { ...args, onEvent: onEventCh });
  useTaskStore.getState().begin(got, {
    kind,
    label,
    cmd,
    args,
    sourceTag: opts?.sourceTag,
    meta: opts?.meta,
  });
  taskId = got;
  for (const evt of pending) {
    useTaskStore.getState().applyEvent(taskId, evt);
  }
  return taskId;
}

export async function cancelTask(taskId: string): Promise<void> {
  await invoke('cancel_task', { taskId });
}

function asStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : [];
}

function forceIdForRetry(file: string, task: TaskRecord): string {
  const origFiles = asStringList(task.args.files);
  const origForce = asStringList(task.args.forceIds);
  const idx = origFiles.indexOf(file);
  if (idx >= 0 && origForce[idx]) return origForce[idx];
  const previewId = useTaskStore.getState().latestByKind.search;
  const preview = previewId ? useTaskStore.getState().tasks[previewId] : undefined;
  return preview?.items.find((i) => i.source === file && i.picked)?.picked ?? '';
}

export async function retryFailed(taskId: string): Promise<string | null> {
  const task = useTaskStore.getState().tasks[taskId];
  if (!task) return null;
  const failed = failedItems(task);
  if (failed.length === 0) return null;
  const ids = failed.map((i) => i.path || i.source || i.id).filter(Boolean);
  if (ids.length === 0) return null;
  const args = { ...task.args };
  args.cookie = useAppConfigStore.getState().cookie || null;
  if (task.kind === 'download' || task.cmd === 'download') {
    const localizedPrefix = i18n.t('tasks:task.shopPagingErrorPrefix');
    const isShopPagingErr = (msg: string) =>
      msg.startsWith('店铺翻页失败') || msg.startsWith(localizedPrefix);
    const shopErrs = failed.filter((i) => isShopPagingErr(i.message));
    const itemErrs = failed.filter((i) => !isShopPagingErr(i.message));
    const prevShop = typeof task.args.shop === 'string' ? task.args.shop : '';
    const retryItems = itemErrs.map((i) => i.id).filter(Boolean);
    const retryShop = shopErrs.length ? prevShop || shopErrs[0].id : null;
    if (retryItems.length === 0 && !retryShop) return null;
    args.items = retryItems;
    args.shop = retryShop;
  } else if (task.kind === 'organize' || task.cmd === 'organize') {
    args.archives = ids;
  } else if (task.cmd === 'search') {
    args.files = ids;
    args.dryRun = false;
    args.forceIds = ids.map((file) => forceIdForRetry(file, task));
  } else if (task.kind === 'intake' || task.cmd === 'intake') {
    const dirs = asStringList(task.args.dirs);
    if (dirs.length === 0) return null;
    args.dirs = dirs;
  } else {
    return null;
  }
  return runTask(task.cmd, args, {
    kind: task.kind,
    label: i18n.t('tasks:task.retryLabel', { label: task.label }),
  });
}
