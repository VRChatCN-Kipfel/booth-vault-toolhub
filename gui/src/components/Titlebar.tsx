import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import styled, { css, keyframes } from 'styled-components';
import { ArrowDown, Check, Minus, Square, X } from 'lucide-react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { useUpdateStore } from '../store/updateStore';
import { useUiStore } from '../store/uiStore';
import { isDownloadKind, useTaskStore, type TaskRecord } from '../store/taskStore';
import { formatBytes, formatSpeed } from '../lib/format';
import { platform } from '../lib/platform';

const H = 36;
const COMPLETE_HOLD_MS = 2500;
const COLLAPSE_MS = 220;

const capsuleExpand = keyframes`
  from {
    opacity: 0;
    max-width: 0;
    padding-left: 0;
    padding-right: 0;
    transform: scale(0.95);
  }
  to {
    opacity: 1;
    max-width: 300px;
    padding-left: 10px;
    padding-right: 10px;
    transform: scale(1);
  }
`;

const capsuleCollapse = keyframes`
  from {
    opacity: 1;
    max-width: 300px;
    padding-left: 10px;
    padding-right: 10px;
    transform: scale(1);
  }
  to {
    opacity: 0;
    max-width: 0;
    padding-left: 0;
    padding-right: 0;
    transform: scale(0.95);
  }
`;

const checkPop = keyframes`
  from {
    opacity: 0;
    transform: scale(0.7);
  }
  to {
    opacity: 1;
    transform: scale(1);
  }
`;

const indeterminateSlide = keyframes`
  0% { transform: translateX(-100%); }
  100% { transform: translateX(320%); }
`;

const Bar = styled.div`
  height: ${H}px;
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  background: var(--bvt-rail-bg);
  border-bottom: 1px solid var(--bvt-border);
  -webkit-app-region: drag;
  user-select: none;
  html[data-platform='mac'] & {
    padding-left: calc(env(titlebar-area-x, 16px) + env(titlebar-area-width, 62px) + 10px);
    height: max(${H}px, env(titlebar-area-height, ${H}px));
    background: transparent;
    border-bottom-color: transparent;
  }
`;

const Title = styled.div`
  flex: none;
  white-space: nowrap;
  padding-left: var(--bvt-s4);
  font-family: var(--bvt-serif);
  font-size: var(--bvt-fz-xs);
  letter-spacing: 0.18em;
  color: var(--bvt-text3);
  html[data-platform='mac'] & { padding-left: 0; }
`;

const Right = styled.div`
  display: flex;
  align-items: center;
  min-width: 0;
`;

const DownloadCapsule = styled.button<{ $done: boolean; $closing: boolean }>`
  -webkit-app-region: no-drag;
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  max-width: 300px;
  margin-right: var(--bvt-s2);
  padding: 0 10px;
  overflow: hidden;
  border-radius: var(--bvt-pill);
  border: 1px solid
    ${({ $done }) =>
      $done
        ? 'color-mix(in srgb, var(--bvt-success) 38%, var(--bvt-border))'
        : 'color-mix(in srgb, var(--bvt-accent) 28%, var(--bvt-border))'};
  background: ${({ $done }) => ($done ? 'var(--bvt-success-l)' : 'var(--bvt-surface)')};
  color: ${({ $done }) => ($done ? 'var(--bvt-success)' : 'var(--bvt-text)')};
  font-size: var(--bvt-fz-xs);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  cursor: pointer;
  pointer-events: ${({ $closing }) => ($closing ? 'none' : 'auto')};
  transition:
    background-color calc(220ms / var(--bvt-anim)) var(--bvt-ease-out),
    border-color calc(220ms / var(--bvt-anim)) var(--bvt-ease-out),
    color calc(220ms / var(--bvt-anim)) var(--bvt-ease-out);
  animation: ${({ $closing }) => ($closing ? capsuleCollapse : capsuleExpand)}
    calc(220ms / var(--bvt-anim)) var(--bvt-ease-out) both;

  &:hover {
    border-color: ${({ $done }) =>
      $done
        ? 'var(--bvt-success)'
        : 'color-mix(in srgb, var(--bvt-accent) 55%, var(--bvt-border))'};
  }

  .dl-icon {
    width: 12px;
    height: 12px;
    flex: none;
    color: var(--bvt-accent);
  }

  .ok-icon {
    width: 12px;
    height: 12px;
    flex: none;
    color: var(--bvt-success);
    animation: ${checkPop} calc(260ms / var(--bvt-anim)) var(--bvt-ease-spring) both;
  }

  .fname {
    max-width: 118px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: 500;
  }

  .sep {
    opacity: 0.45;
    flex: none;
  }

  .stat {
    color: ${({ $done }) => ($done ? 'var(--bvt-success)' : 'var(--bvt-text2)')};
    flex: none;
  }

  .extra {
    flex: none;
    padding: 0 4px;
    border-radius: var(--bvt-pill);
    background: var(--bvt-accent-light);
    color: var(--bvt-accent-deep);
    font-size: 10px;
    line-height: 15px;
  }
`;

const CapsuleTrack = styled.span`
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 2px;
  background: color-mix(in srgb, var(--bvt-border) 65%, transparent);
  pointer-events: none;
`;

const CapsuleFill = styled.span<{ $done: boolean; $indeterminate: boolean }>`
  display: block;
  height: 100%;
  background: ${({ $done }) => ($done ? 'var(--bvt-success)' : 'var(--bvt-accent)')};
  transition:
    width 120ms linear,
    background-color calc(220ms / var(--bvt-anim)) var(--bvt-ease-out);
  ${({ $indeterminate }) =>
    $indeterminate &&
    css`
      width: 34%;
      transition: none;
      animation: ${indeterminateSlide} calc(1.3s / var(--bvt-anim)) ease-in-out infinite;
    `}
`;

const Meta = styled.button`
  -webkit-app-region: no-drag;
  display: flex;
  align-items: center;
  gap: var(--bvt-s2);
  height: 22px;
  margin-right: var(--bvt-s2);
  padding: 0 var(--bvt-s2);
  background: transparent;
  border: none;
  border-radius: var(--bvt-radius);
  color: var(--bvt-text3);
  font-size: var(--bvt-fz-xs);
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  &:hover { color: var(--bvt-text); background: var(--bvt-hover); }
  .dot {
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: var(--bvt-accent);
  }
`;

const Controls = styled.div`
  display: flex;
  -webkit-app-region: no-drag;
`;

const CtrlBtn = styled.button`
  width: 44px;
  height: ${H}px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: transparent;
  border: none;
  color: var(--bvt-text2);
  cursor: pointer;
  &:hover { background: var(--bvt-hover); color: var(--bvt-text); }
  &.close:hover { background: var(--bvt-danger); color: #fff; }
  svg { width: 13px; height: 13px; }
`;

const isMac = platform() === 'mac';

function taskFilename(task: TaskRecord): string {
  return task.transfer?.filename || task.meta?.filename || task.label;
}

type CompletedNotice = {
  filename: string;
  count: number;
  closing: boolean;
};

export interface TitlebarProps {
  onOpenTransfers?: () => void;
}

export function Titlebar({ onOpenTransfers }: TitlebarProps) {
  const { t } = useTranslation(['nav', 'common']);
  const info = useUpdateStore((s) => s.info);
  const goTo = useUiStore((s) => s.goTo);
  const tasks = useTaskStore((s) => s.tasks);
  const ver = info?.local_version;

  const activeDownloads = useMemo(() => {
    return Object.entries(tasks)
      .filter(([, t]) => isDownloadKind(t.kind) && t.status === 'running')
      .sort((a, b) => {
        const aHasTr = a[1].transfer ? 1 : 0;
        const bHasTr = b[1].transfer ? 1 : 0;
        if (aHasTr !== bHasTr) return bHasTr - aHasTr;
        return b[1].startedAt - a[1].startedAt;
      });
  }, [tasks]);

  const trackedIdsRef = useRef<string[]>([]);
  const holdTimerRef = useRef<number | null>(null);
  const unmountTimerRef = useRef<number | null>(null);
  const [completed, setCompleted] = useState<CompletedNotice | null>(null);

  const clearTimers = () => {
    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
    if (unmountTimerRef.current !== null) {
      window.clearTimeout(unmountTimerRef.current);
      unmountTimerRef.current = null;
    }
  };

  useEffect(() => clearTimers, []);

  useEffect(() => {
    if (activeDownloads.length > 0) {
      clearTimers();
      setCompleted(null);
      trackedIdsRef.current = activeDownloads.map(([id]) => id);
      return;
    }
    if (trackedIdsRef.current.length === 0) return;

    const finishedOk = trackedIdsRef.current
      .map((id) => tasks[id])
      .filter((t): t is TaskRecord => Boolean(t && t.status === 'done' && t.failed === 0));
    trackedIdsRef.current = [];

    if (finishedOk.length === 0) return;

    const latest = finishedOk.sort(
      (a, b) => (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt),
    )[0];
    setCompleted({
      filename: taskFilename(latest),
      count: finishedOk.length,
      closing: false,
    });
    clearTimers();
    holdTimerRef.current = window.setTimeout(() => {
      setCompleted((prev) => (prev ? { ...prev, closing: true } : null));
      unmountTimerRef.current = window.setTimeout(() => {
        setCompleted(null);
      }, COLLAPSE_MS);
    }, COMPLETE_HOLD_MS);
  }, [activeDownloads, tasks]);

  const primary = activeDownloads[0]?.[1];
  const tr = primary?.transfer;
  const hasTotal = tr?.total !== undefined && tr.total > 0;
  const pct =
    hasTotal && tr?.total
      ? Math.min(100, Math.max(0, Math.round((tr.downloaded / tr.total) * 100)))
      : primary && primary.total > 0
        ? Math.min(100, Math.max(0, Math.round((primary.done / primary.total) * 100)))
        : null;
  const speed = tr ? formatSpeed(tr.speedBps) : '';
  const activeFilename = primary ? taskFilename(primary) : '';
  const indeterminate = Boolean(primary && !hasTotal && primary.total <= 0);

  function openTransfers() {
    if (onOpenTransfers) {
      onOpenTransfers();
    } else {
      goTo('downloads');
    }
  }

  const activeSummary = `${activeFilename}${pct !== null ? ` · ${pct}%` : ''}${speed ? ` · ${speed}` : ''}`;

  return (
    <Bar data-tauri-drag-region>
      <Title data-tauri-drag-region>{t('common:brand.full')}</Title>
      <Right data-tour="titlebar-right">
        {primary && (
          <DownloadCapsule
            type="button"
            $done={false}
            $closing={false}
            onClick={openTransfers}
            title={t('nav:titlebar.activeDownloadTitle', { summary: activeSummary })}
            aria-label={t('nav:titlebar.activeDownloadLabel')}
          >
            <ArrowDown className="dl-icon" aria-hidden />
            <span className="fname">{activeFilename}</span>
            {pct !== null ? (
              <>
                <span className="sep">·</span>
                <span className="stat">{pct}%</span>
              </>
            ) : tr && tr.downloaded > 0 ? (
              <>
                <span className="sep">·</span>
                <span className="stat">{formatBytes(tr.downloaded)}</span>
              </>
            ) : null}
            {speed && (
              <>
                <span className="sep">·</span>
                <span className="stat">{speed}</span>
              </>
            )}
            {activeDownloads.length > 1 && (
              <span className="extra">+{activeDownloads.length - 1}</span>
            )}
            <CapsuleTrack aria-hidden>
              <CapsuleFill
                $done={false}
                $indeterminate={indeterminate}
                style={indeterminate ? undefined : { width: `${pct ?? 0}%` }}
              />
            </CapsuleTrack>
          </DownloadCapsule>
        )}
        {!primary && completed && (
          <DownloadCapsule
            type="button"
            $done
            $closing={completed.closing}
            onClick={openTransfers}
            title={t('nav:titlebar.doneDownloadTitle', { filename: completed.filename })}
            aria-label={t('nav:titlebar.doneDownloadLabel')}
          >
            <Check className="ok-icon" aria-hidden />
            <span className="fname">{completed.filename}</span>
            <span className="sep">·</span>
            <span className="stat">
              {completed.count > 1
                ? t('nav:titlebar.completedMultiple', { count: completed.count })
                : t('nav:titlebar.completedSingle')}
            </span>
            <CapsuleTrack aria-hidden>
              <CapsuleFill $done $indeterminate={false} style={{ width: '100%' }} />
            </CapsuleTrack>
          </DownloadCapsule>
        )}
        {ver && (
          <Meta type="button" onClick={() => goTo('settings')} title={t('nav:titlebar.updates')}>
            {info?.has_update && <span className="dot" />}
            {info?.has_update
              ? t('nav:titlebar.updateAvailable', { version: info.remote_version })
              : ver}
          </Meta>
        )}
        {!isMac && <WinControls />}
      </Right>
    </Bar>
  );
}

function WinControls() {
  const { t } = useTranslation('nav');
  const win = getCurrentWindow();
  return (
    <Controls>
      <CtrlBtn
        type="button"
        onClick={() => void win.minimize()}
        title={t('titlebar.minimize')}
        aria-label={t('titlebar.minimize')}
      >
        <Minus />
      </CtrlBtn>
      <CtrlBtn
        type="button"
        onClick={() => void win.toggleMaximize()}
        title={t('titlebar.maximize')}
        aria-label={t('titlebar.maximize')}
      >
        <Square />
      </CtrlBtn>
      <CtrlBtn
        className="close"
        type="button"
        onClick={() => void win.close()}
        title={t('titlebar.close')}
        aria-label={t('titlebar.close')}
      >
        <X />
      </CtrlBtn>
    </Controls>
  );
}
