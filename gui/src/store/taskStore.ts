import { create } from 'zustand';
import i18n from '../i18n';
import { useAppConfigStore } from './appConfigStore';
import { useLibraryStore } from './libraryStore';
import { showUndo } from './undoStore';

export type TaskKind =
  | 'download'
  | 'deeplink'
  | 'organize'
  | 'search'
  | 'search_archive'
  | 'audit'
  | 'audit_fix'
  | 'version_audit'
  | 'backfill_free'
  | 'mismatch_audit'
  | 'fix_mismatch'
  | 'intake';

export type TaskStatus = 'running' | 'done' | 'cancelled' | 'error';

export type TaskCandidate = {
  id: string;
  name: string;
  price: number;
};

export type TaskItem = {
  id: string;
  message: string;
  status: string;
  path?: string;
  price?: number;
  source?: string;
  candidates?: TaskCandidate[];
  picked?: string;
  ambiguous?: boolean;
};

export type TransferState = {
  filename?: string;
  downloaded: number;
  total?: number;
  speedBps: number;
  updatedAt: number;
};

export type TaskMeta = {
  itemId?: string;
  filename?: string;
};

export type TaskRecord = {
  kind: TaskKind;
  label: string;
  status: TaskStatus;
  total: number;
  done: number;
  failed: number;
  updateable: number;
  items: TaskItem[];
  logs: string[];
  startedAt: number;
  finishedAt?: number;
  sourceTag?: string;
  meta?: TaskMeta;
  transfer?: TransferState;
  cmd: string;
  args: Record<string, unknown>;
};

export type ProgressEvt = {
  type: string;
  total?: number;
  done?: number;
  failed?: number;
  updateable?: number;
  id?: string;
  message?: string;
  status?: string;
  line?: string;
  path?: string;
  price?: number;
  source?: string;
  candidates?: TaskCandidate[];
  picked?: string | null;
  ambiguous?: boolean;
  filename?: string;
  downloaded?: number;
};

type TaskState = {
  tasks: Record<string, TaskRecord>;
  latestByKind: Partial<Record<TaskKind, string>>;
  begin: (
    taskId: string,
    init: Pick<TaskRecord, 'kind' | 'label' | 'cmd' | 'args' | 'sourceTag' | 'meta'>,
  ) => void;
  applyEvent: (taskId: string, evt: ProgressEvt) => void;
  clearCompletedDownloads: () => void;
  removeTask: (taskId: string) => void;
  restoreTasks: (snapshot: {
    tasks: Record<string, TaskRecord>;
    latestByKind: Partial<Record<TaskKind, string>>;
  }) => void;
};

/**
 * 任务结束后静默回写库存索引。
 *
 * 下载 / 归档 / 检索 / 修复都会改变库结构，而这些操作的进度事件都汇聚到本 store 的
 * `finished` 分支——在此统一刷新，用户下次进库存页直接命中新缓存，不必手动点刷新，
 * 也不必知道"缓存"这回事。失败静默：刷不上最多退化成一次全扫。
 */
function refreshLibraryCache() {
  const { boothRoot, defaultBoothRoot } = useAppConfigStore.getState();
  if (boothRoot || defaultBoothRoot) void useLibraryStore.getState().load(boothRoot);
}

export const useTaskStore = create<TaskState>((set) => ({
  tasks: {},
  latestByKind: {},

  begin: (taskId, init) =>
    set((s) => {
      const latestByKind = { ...s.latestByKind, [init.kind]: taskId };
      return {
        tasks: {
          ...pruneTasks(s.tasks, latestByKind, taskId),
          [taskId]: {
            kind: init.kind,
            label: init.label,
            status: 'running',
            total: 0,
            done: 0,
            failed: 0,
            updateable: 0,
            items: [],
            logs: [],
            startedAt: Date.now(),
            sourceTag: init.sourceTag,
            meta: init.meta,
            cmd: init.cmd,
            args: stripSensitiveArgs(init.args),
          },
        },
        latestByKind,
      };
    }),

  applyEvent: (taskId, evt) =>
    set((s) => {
      const t = s.tasks[taskId];
      if (!t) return s;
      const next: TaskRecord = { ...t, items: t.items, logs: t.logs };
      switch (evt.type) {
        case 'taskStarted':
          next.total = evt.total ?? next.total;
          break;
        case 'progress':
          next.done = evt.done ?? next.done;
          next.total = evt.total ?? next.total;
          break;
        case 'byteProgress': {
          const now = Date.now();
          const downloaded = Math.max(0, evt.downloaded ?? 0);
          const filename = evt.filename ?? next.transfer?.filename;
          const prev = next.transfer;
          if (
            !prev ||
            (evt.filename && prev.filename && evt.filename !== prev.filename) ||
            downloaded < prev.downloaded
          ) {
            next.transfer = {
              filename,
              downloaded,
              total: evt.total,
              speedBps: 0,
              updatedAt: now,
            };
          } else {
            const dt = (now - prev.updatedAt) / 1000;
            if (dt >= 0.1) {
              const inst = (downloaded - prev.downloaded) / dt;
              const speedBps = prev.speedBps > 0 ? prev.speedBps * 0.65 + inst * 0.35 : inst;
              next.transfer = {
                filename,
                downloaded,
                total: evt.total ?? prev.total,
                speedBps,
                updatedAt: now,
              };
            } else {
              next.transfer = {
                filename,
                downloaded,
                total: evt.total ?? prev.total,
                speedBps: prev.speedBps,
                updatedAt: prev.updatedAt,
              };
            }
          }
          break;
        }
        case 'itemDone':
          next.items = capItems([
            ...next.items,
            {
              id: String(evt.id ?? ''),
              message: String(evt.message ?? ''),
              status: String(evt.status ?? 'ok'),
              path: evt.path,
              price: evt.price,
            },
          ]);
          break;
        case 'candidates':
          next.items = capItems([
            ...next.items,
            {
              id: String(evt.picked ?? ''),
              message: '',
              status: evt.ambiguous ? 'ambiguous' : evt.picked ? 'ok' : 'err',
              source: evt.source,
              path: evt.source,
              candidates: evt.candidates,
              picked: evt.picked ?? undefined,
              ambiguous: evt.ambiguous,
            },
          ]);
          break;
        case 'itemError':
          next.items = capItems([
            ...next.items,
            {
              id: String(evt.id ?? ''),
              message: String(evt.message ?? ''),
              status: 'err',
            },
          ]);
          break;
        case 'finished': {
          const abort = next.items.some(isAbortItem);
          const errCount = next.items.filter((i) => i.status === 'err').length;
          next.status = 'done';
          next.finishedAt = Date.now();
          if (next.transfer) {
            next.transfer = { ...next.transfer, speedBps: 0 };
          }
          if (abort) {
            next.done = Math.max(next.done, evt.done ?? 0);
            next.failed = Math.max(next.failed, evt.failed ?? 0, errCount);
          } else {
            next.done = evt.done ?? next.done;
            next.failed = evt.failed ?? errCount;
          }
          next.updateable = evt.updateable ?? next.updateable;
          // 延到本次 set 之外再触发：reducer 内不做副作用。
          queueMicrotask(refreshLibraryCache);
          break;
        }
        case 'cancelled':
          next.status = 'cancelled';
          next.finishedAt = Date.now();
          if (next.transfer) {
            next.transfer = { ...next.transfer, speedBps: 0 };
          }
          break;
        case 'log':
          next.logs = capped([...next.logs, String(evt.line ?? '')], LOG_CAP);
          break;
        default:
          break;
      }
      return { tasks: { ...s.tasks, [taskId]: next } };
    }),

  clearCompletedDownloads: () =>
    set((s) => {
      const removed = new Set<string>();
      const removedTasks: Record<string, TaskRecord> = {};
      const tasks: Record<string, TaskRecord> = {};
      for (const [id, t] of Object.entries(s.tasks)) {
        if (isDownloadKind(t.kind) && t.status !== 'running') {
          removed.add(id);
          removedTasks[id] = t;
        } else {
          tasks[id] = t;
        }
      }
      if (removed.size === 0) return s;
      const latestByKind = { ...s.latestByKind };
      for (const [kind, id] of Object.entries(latestByKind) as [TaskKind, string | undefined][]) {
        if (id && removed.has(id)) delete latestByKind[kind];
      }
      const snapshot = {
        tasks: removedTasks,
        latestByKind: {} as Partial<Record<TaskKind, string>>,
      };
      for (const [kind, id] of Object.entries(s.latestByKind) as [TaskKind, string | undefined][]) {
        if (id && removed.has(id)) snapshot.latestByKind[kind] = id;
      }
      showUndo(i18n.t('tasks:task.clearedDownloads', { count: removed.size }), () => {
        useTaskStore.getState().restoreTasks(snapshot);
      });
      return { tasks, latestByKind };
    }),

  removeTask: (taskId) =>
    set((s) => {
      const t = s.tasks[taskId];
      if (!t || t.status === 'running') return s;
      showUndo(i18n.t('tasks:task.removedTask', { label: t.label }), () => {
        useTaskStore.getState().restoreTasks({
          tasks: { [taskId]: t },
          latestByKind: { [t.kind]: taskId },
        });
      });
      const tasks = { ...s.tasks };
      delete tasks[taskId];
      const latestByKind = { ...s.latestByKind };
      for (const [kind, id] of Object.entries(latestByKind) as [TaskKind, string | undefined][]) {
        if (id === taskId) delete latestByKind[kind];
      }
      return { tasks, latestByKind };
    }),

  restoreTasks: (snapshot) =>
    set((s) => {
      const tasks = { ...s.tasks };
      for (const [id, task] of Object.entries(snapshot.tasks)) {
        if (!tasks[id]) tasks[id] = task;
      }
      const latestByKind = { ...s.latestByKind };
      for (const [kind, id] of Object.entries(snapshot.latestByKind) as [TaskKind, string | undefined][]) {
        if (id && !latestByKind[kind]) latestByKind[kind] = id;
      }
      return { tasks, latestByKind };
    }),
}));

export function useLatestTask(kind: TaskKind): { id: string; task: TaskRecord } | undefined {
  const id = useTaskStore((s) => s.latestByKind[kind]);
  const task = useTaskStore((s) => (id ? s.tasks[id] : undefined));
  if (!id || !task) return undefined;
  return { id, task };
}

const ABORT_MSG = '任务异常终止';

function isAbortItem(i: TaskItem): boolean {
  return i.message === ABORT_MSG || i.message === i18n.t('tasks:task.abortMessage');
}

export function failedItems(task: TaskRecord): TaskItem[] {
  return task.items.filter((i) => i.status === 'err' && !isAbortItem(i));
}

function keepTask(
  id: string,
  t: TaskRecord,
  latestByKind: Partial<Record<TaskKind, string>>,
): boolean {
  if (t.status === 'running') return true;
  if (t.status === 'done' && t.failed > 0) return true;
  return latestByKind[t.kind] === id;
}

const DOWNLOAD_HISTORY_CAP = 50;

export function isDownloadKind(kind: TaskKind): boolean {
  return kind === 'deeplink' || kind === 'download';
}

function pruneTasks(
  tasks: Record<string, TaskRecord>,
  latestByKind: Partial<Record<TaskKind, string>>,
  keepId: string,
): Record<string, TaskRecord> {
  const recentDownloads = new Set(
    Object.entries(tasks)
      .filter(([, t]) => isDownloadKind(t.kind))
      .sort((a, b) => b[1].startedAt - a[1].startedAt)
      .slice(0, DOWNLOAD_HISTORY_CAP)
      .map(([id]) => id),
  );
  const next: Record<string, TaskRecord> = {};
  for (const [id, t] of Object.entries(tasks)) {
    if (id === keepId || keepTask(id, t, latestByKind) || recentDownloads.has(id)) {
      next[id] = t;
    }
  }
  return next;
}

const ITEM_CAP = 500;
const LOG_CAP = 200;

function capped<T>(xs: T[], cap: number): T[] {
  return xs.length > cap ? xs.slice(-cap) : xs;
}

function capItems(xs: TaskItem[]): TaskItem[] {
  if (xs.length <= ITEM_CAP) return xs;
  const errs = xs.filter((i) => i.status === 'err');
  const keepErr = errs.length > ITEM_CAP ? errs.slice(-ITEM_CAP) : errs;
  const keepErrSet = new Set(keepErr);
  const room = ITEM_CAP - keepErr.length;
  const others = room > 0 ? xs.filter((i) => !keepErrSet.has(i)).slice(-room) : [];
  const keep = new Set([...keepErr, ...others]);
  return xs.filter((i) => keep.has(i));
}

function stripSensitiveArgs(args: Record<string, unknown>): Record<string, unknown> {
  if (!('cookie' in args) && !('token' in args)) return args;
  const next = { ...args };
  delete next.cookie;
  delete next.token;
  return next;
}
