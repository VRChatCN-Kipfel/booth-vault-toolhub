import { useEffect, useRef, useState } from 'react';
import styled from 'styled-components';
import { open } from '@tauri-apps/plugin-dialog';
import {
  AccentButton, SecondaryButton, ObsPanel, ProgressBar, Badge, PanelLabel, PageShell,
  Section, FlexSection, Row, ListRow, EmptyState, Counter, Checkbox, CheckLabel,
} from '../components/ui';
import { information } from '../components/Dialog';
import { QueueActions } from '../components/QueueActions';
import { useAppConfigStore } from '../store/appConfigStore';
import { useUiStore, type IntakeScanRow, type PendingIntakePaths } from '../store/uiStore';
import { failedItems, useLatestTask } from '../store/taskStore';
import { cancelTask, retryFailed, runTask } from '../lib/task';
import { useThemeStore, resolveMode } from '../store/themeStore';
import { THEMES } from '../theme/themes';
import { dropTile } from '../theme/motifs';
import { badgeKind, badgeLabel } from '../lib/booth';
import { invoke } from '@tauri-apps/api/core';

const DropZone = styled.div<{ dragging: boolean }>`
  position: relative;
  height: 168px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--bvt-s2);
  border: 1px dashed
    ${({ dragging }) =>
      dragging ? 'var(--bvt-accent)' : 'color-mix(in srgb, var(--bvt-text3) 45%, transparent)'};
  border-radius: var(--bvt-radius);
  background: ${({ dragging }) => (dragging ? 'var(--bvt-accent-light)' : 'var(--bvt-input-bg)')};
  color: var(--bvt-text2);
  font-size: var(--bvt-fz-md);
  transition: border-color 0.2s var(--bvt-ease), background-color 0.2s var(--bvt-ease);
  &:hover { border-color: color-mix(in srgb, var(--bvt-accent) 50%, transparent); }
  .hint { font-size: var(--bvt-fz-sm); color: var(--bvt-text3); }
`;

const Motif = styled.div`
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
  svg { width: 26px; height: 26px; }
`;

const NoList = styled(ObsPanel)`
  max-height: 96px;
  padding: var(--bvt-s1) 0;
  .path {
    padding: 2px var(--bvt-s3);
    font-size: var(--bvt-fz-sm);
    color: var(--bvt-text2);
    word-break: break-all;
  }
`;

const QueueList = styled(ObsPanel)`
  flex: 1;
`;

function actionable(kind: string): boolean {
  return kind === 'with-id' || kind === 'search-by-name';
}

function samePaths(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((path, index) => path === b[index]);
}

async function scan(paths: string[], out: string): Promise<IntakeScanRow[]> {
  const res = await invoke<{ items: IntakeScanRow[] }>('intake_scan', {
    dirs: paths,
    out: out || null,
  });
  return res.items ?? [];
}

const KIND_LABEL: Record<string, string> = {
  'with-id': '带 ID',
  'search-by-name': '按名检索',
  'already-archived': '已在库',
  sidecar: '旁路文件',
  unknown: '无法判定',
};

export function DragDropPage() {
  const boothRoot = useAppConfigStore((s) => s.boothRoot);
  const cookie = useAppConfigStore((s) => s.cookie);
  const [onUnknown, setOnUnknown] = useState('report');
  const [onAmbiguous, setOnAmbiguous] = useState('ask');
  const [yes, setYes] = useState(false);
  const sendToSearch = useUiStore((s) => s.sendToSearch);
  const consumeIntakePaths = useUiStore((s) => s.consumeIntakePaths);
  const pendingIntakePaths = useUiStore((s) => s.pendingIntakePaths);
  const { theme, mode, systemTheme } = useThemeStore();
  const resolved = resolveMode(mode, systemTheme);
  const pal = THEMES[theme][resolved];
  const latest = useLatestTask('intake');
  const task = latest?.task;
  const [paths, setPaths] = useState<string[]>([]);
  const [rows, setRows] = useState<IntakeScanRow[]>([]);
  const [starting, setStarting] = useState(false);
  const [scanning, setScanning] = useState(false);
  const summarized = useRef<string | null>(null);
  const pathsRef = useRef<string[]>([]);
  const scanningCount = useRef(0);
  const clearGeneration = useRef(0);
  const scanRevisions = useRef(new Map<string, number>());

  const groups: Record<string, IntakeScanRow[]> = {};
  for (const row of rows) (groups[row.kind] ??= []).push(row);
  const actionableCount = rows.filter((row) => actionable(row.kind)).length;
  const unknownRows = groups.unknown ?? [];
  const running = starting || task?.status === 'running';
  const queue = task?.items ?? [];
  const total = task?.total ?? 0;
  const failed = task ? failedItems(task) : [];

  useEffect(() => {
    if (!latest || !task || task.status !== 'done') return;
    if (summarized.current === latest.id) return;
    summarized.current = latest.id;
    const exists = task.items.filter((item) => item.status === 'exists');
    const mismatch = task.items.filter((item) => item.status === 'mismatch');
    if (exists.length === 0 && mismatch.length === 0) return;
    const lines = [
      exists.length ? `已存在 ${exists.length} 件：${exists.map((item) => item.id).join('、')}` : '',
      mismatch.length ? `错位 ${mismatch.length} 件：${mismatch.map((item) => item.id).join('、')}` : '',
    ].filter(Boolean);
    void information('归档汇总', lines.join('\n'));
  }, [latest, task]);

  async function addPaths(incoming: string[], cached?: PendingIntakePaths['scanned']) {
    const additions = incoming.filter((path) => path && !pathsRef.current.includes(path));
    if (additions.length === 0) return;
    const nextPaths = [...pathsRef.current, ...additions];
    const clearVersion = clearGeneration.current;
    const additionsVersion = new Map(
      additions.map((path) => [path, (scanRevisions.current.get(path) ?? 0) + 1]),
    );
    for (const [path, version] of additionsVersion) scanRevisions.current.set(path, version);
    pathsRef.current = nextPaths;
    setPaths(nextPaths);

    if (cached && samePaths(cached.paths, incoming)) {
      setRows((current) => {
        const seen = new Set(current.map((row) => row.path));
        return [...current, ...cached.rows.filter((row) => !seen.has(row.path))];
      });
      return;
    }

    scanningCount.current += 1;
    setScanning(true);
    try {
      const got = await scan(additions, boothRoot);
      const activePaths = new Set(pathsRef.current);
      const accepted = got.filter((row) => {
        const revision = scanRevisions.current.get(row.path);
        return (
          clearGeneration.current === clearVersion &&
          activePaths.has(row.path) &&
          revision === additionsVersion.get(row.path)
        );
      });
      setRows((current) => {
        const seen = new Set(current.map((row) => row.path));
        return [...current, ...accepted.filter((row) => !seen.has(row.path))];
      });
    } catch (error) {
      if (clearGeneration.current === clearVersion) void information('判定失败', String(error));
    } finally {
      scanningCount.current = Math.max(0, scanningCount.current - 1);
      setScanning(scanningCount.current > 0);
    }
  }

  useEffect(() => {
    if (!pendingIntakePaths) return;
    consumeIntakePaths();
    void addPaths(pendingIntakePaths.paths, pendingIntakePaths.scanned);
  }, [pendingIntakePaths, consumeIntakePaths]);

  async function pickFiles() {
    const selected = await open({ multiple: true, title: '选择要归档的文件' });
    if (!selected) return;
    await addPaths(Array.isArray(selected) ? selected : [selected]);
  }

  async function start() {
    if (paths.length === 0) return;
    setStarting(true);
    try {
      await runTask(
        'intake',
        {
          dirs: paths,
          out: boothRoot || null,
          dryRun: false,
          onUnknown: onUnknown || null,
          onAmbiguous: onAmbiguous || null,
          confirm: yes,
          cookie: cookie || null,
        },
        { kind: 'intake' },
      );
      pathsRef.current = [];
      setPaths([]);
      setRows([]);
      scanRevisions.current.clear();
      clearGeneration.current += 1;
    } catch (error) {
      void information('入库失败', String(error));
    } finally {
      setStarting(false);
    }
  }

  function clearAll() {
    clearGeneration.current += 1;
    pathsRef.current = [];
    scanRevisions.current.clear();
    setPaths([]);
    setRows([]);
    setScanning(false);
  }

  return (
    <PageShell>
      <Section>
        <DropZone
          dragging={scanning}
          role="region"
          aria-label="待入库的目录或文件"
          data-tour="intake-files"
        >
          <Motif
            style={{ opacity: scanning ? 0.3 : 0.14 }}
            dangerouslySetInnerHTML={{ __html: dropTile(theme, pal.accent) }}
          />
          <div>{scanning ? '正在由引擎判定文件身份…' : '从任意页面拖入目录或压缩包'}</div>
          <div className="hint">
            目录会被递归展开并逐个判定（带 ID / 无 ID 压缩包 / 已在库 / 旁路文件 / 无法判定）
          </div>
        </DropZone>

        {Object.entries(groups)
          .filter(([kind]) => kind !== 'unknown')
          .map(([kind, list]) => (
            <div key={kind}>
              <PanelLabel>
                {KIND_LABEL[kind] ?? kind}（{list.length}）
              </PanelLabel>
              <NoList>
                {list.map((row) => (
                  <div className="path" key={row.path}>
                    {row.path} · {row.reason}
                  </div>
                ))}
              </NoList>
            </div>
          ))}

        {unknownRows.length > 0 && (
          <>
            <PanelLabel
              extra={
                <SecondaryButton onClick={() => sendToSearch(unknownRows.map((row) => row.path))}>
                  去实验检索
                </SecondaryButton>
              }
            >
              无法判定（{unknownRows.length}）
            </PanelLabel>
            <NoList>
              {unknownRows.map((row) => (
                <div className="path" key={row.path}>
                  {row.path} · {row.reason}
                </div>
              ))}
            </NoList>
          </>
        )}
      </Section>

      <Section>
        <Row>
          <SecondaryButton onClick={() => void pickFiles()} disabled={running || scanning}>
            选择文件
          </SecondaryButton>
          <AccentButton
            onClick={() => void start()}
            disabled={running || scanning || actionableCount === 0}
          >
            开始入库（{actionableCount}）
          </AccentButton>
          <SecondaryButton onClick={clearAll} disabled={running}>
            清空
          </SecondaryButton>
          {running && latest && (
            <SecondaryButton onClick={() => void cancelTask(latest.id)}>取消</SecondaryButton>
          )}
          {latest && task?.status === 'done' && failed.length > 0 && (
            <SecondaryButton onClick={() => void retryFailed(latest.id)}>重试失败（{failed.length}）</SecondaryButton>
          )}
          <Counter>
            待处理 {actionableCount} · 完成 {queue.filter((item) => item.status === 'ok').length}
          </Counter>
        </Row>
        <Row>
          <CheckLabel>
            <Checkbox
              type="checkbox"
              checked={yes}
              onChange={(event) => setYes(event.currentTarget.checked)}
            />
            已确认（按名检索需确认后才联网）
          </CheckLabel>
          <SecondaryButton
            onClick={() => setOnUnknown(onUnknown === 'report' ? 'move' : 'report')}
            disabled={running}
          >
            无法判定：{onUnknown === 'move' ? '移入 _待处理' : '仅报告'}
          </SecondaryButton>
          <SecondaryButton
            onClick={() => setOnAmbiguous(onAmbiguous === 'ask' ? 'force' : 'ask')}
            disabled={running}
          >
            歧义：{onAmbiguous === 'ask' ? '不自动归档' : '强制归档'}
          </SecondaryButton>
        </Row>
        <ProgressBar>
          <div style={{ width: `${total ? (queue.length / total) * 100 : 0}%` }} />
        </ProgressBar>
      </Section>

      <FlexSection>
        <PanelLabel>入库队列</PanelLabel>
        <QueueList>
          {queue.map((item, index) => (
            <ListRow key={`${item.id}-${index}`}>
              <Badge kind={badgeKind(item.status)}>{badgeLabel(item.status)}</Badge>
              <span>{item.id}</span>
              <span className="msg">{item.message}</span>
              <QueueActions id={item.id} path={item.path} />
            </ListRow>
          ))}
          {queue.length === 0 && (
            <EmptyState title="队列是空的" hint="拖入目录或文件，或点「选择文件」" />
          )}
        </QueueList>
      </FlexSection>
    </PageShell>
  );
}
