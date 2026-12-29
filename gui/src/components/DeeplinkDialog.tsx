import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import styled from 'styled-components';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import i18n from '../i18n';
import { AccentButton, SecondaryButton } from './ui';
import { error } from './Dialog';
import {
  useDeeplinkStore,
  type DeeplinkKind,
  type DeeplinkNotice,
} from '../store/deeplinkStore';
import { useAppConfigStore } from '../store/appConfigStore';
import { useUiStore } from '../store/uiStore';
import { useVaultStore } from '../store/vaultStore';
import { formatExtensionClient } from '../store/preferences';
import { failedItems, useLatestTask } from '../store/taskStore';
import { runTask } from '../lib/task';

const Overlay = styled.div`
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.32);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 990;
`;

const Panel = styled.div`
  min-width: 440px;
  max-width: 600px;
  background: var(--bvt-surface);
  border: 1px solid var(--bvt-border);
  border-radius: var(--bvt-radius);
  padding: var(--bvt-s5);
  box-shadow: var(--bvt-shadow-2);
`;

const Title = styled.div`
  font-family: var(--bvt-serif);
  font-size: var(--bvt-fz-lg);
  font-weight: 600;
  color: var(--bvt-text);
  border-left: var(--bvt-mark-w) solid var(--bvt-accent);
  padding-left: var(--bvt-s3);
  margin-bottom: var(--bvt-s4);
`;

const MetaList = styled.dl`
  display: grid;
  grid-template-columns: 92px 1fr;
  gap: var(--bvt-s2) var(--bvt-s3);
  margin: 0 0 var(--bvt-s3);
  font-size: var(--bvt-fz-sm);
  dt {
    color: var(--bvt-text3);
  }
  dd {
    margin: 0;
    color: var(--bvt-text);
    word-break: break-all;
    font-family: var(--bvt-mono);
    font-size: var(--bvt-fz-xs);
  }
`;

const Note = styled.div`
  color: var(--bvt-text2);
  font-size: var(--bvt-fz-sm);
  line-height: 1.7;
  white-space: pre-wrap;
  word-break: break-word;
`;

const Buttons = styled.div`
  display: flex;
  justify-content: flex-end;
  gap: var(--bvt-s2);
  margin-top: var(--bvt-s5);
`;

let coldStartDrained = false;

function kindLabel(kind: DeeplinkKind, t: (key: 'tasks:deeplink.kind.toolScheme' | 'tasks:deeplink.kind.officialHandoff' | 'tasks:deeplink.kind.httpsDeeplink') => string): string {
  switch (kind) {
    case 'tool_scheme':
      return t('tasks:deeplink.kind.toolScheme');
    case 'official_handoff':
      return t('tasks:deeplink.kind.officialHandoff');
    case 'https_deeplink':
      return t('tasks:deeplink.kind.httpsDeeplink');
  }
}

export function DeeplinkDialog() {
  const { t } = useTranslation(['tasks', 'common']);
  const queue = useDeeplinkStore((s) => s.queue);
  const enqueue = useDeeplinkStore((s) => s.enqueue);
  const shift = useDeeplinkStore((s) => s.shift);
  const boothRoot = useAppConfigStore((s) => s.boothRoot);
  const cookie = useAppConfigStore((s) => s.cookie);
  const setStatus = useUiStore((s) => s.setStatus);
  const latestDeeplink = useLatestTask('deeplink');
  const [busy, setBusy] = useState(false);
  const reportedTaskRef = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | null = null;

    const setup = async () => {
      try {
        const fn = await listen<DeeplinkNotice>('deeplink://notice', (evt) => {
          if (!cancelled && evt.payload) {
            enqueue([evt.payload]);
          }
        });
        if (cancelled) {
          fn();
          return;
        }
        unlisten = fn;
        if (!coldStartDrained) {
          coldStartDrained = true;
          const items = await invoke<DeeplinkNotice[]>('take_pending_deeplinks');
          if (Array.isArray(items) && items.length > 0) {
            enqueue(items);
          }
        }
      } catch {
        coldStartDrained = false;
      }
    };
    void setup();

    return () => {
      cancelled = true;
      if (unlisten) unlisten();
    };
  }, [enqueue]);

  useEffect(() => {
    if (!latestDeeplink) return;
    const { id, task } = latestDeeplink;
    if (task.status !== 'done' && task.status !== 'cancelled') return;
    if (reportedTaskRef.current === id) return;
    reportedTaskRef.current = id;
    if (task.status === 'cancelled') {
      setStatus(i18n.t('tasks:deeplink.status.cancelled'));
      return;
    }
    const errs = failedItems(task);
    if (errs.length > 0) {
      setStatus(i18n.t('tasks:deeplink.status.failed', { message: errs[0].message }));
      void error(i18n.t('tasks:deeplink.error.failedTitle'), errs[0].message);
    } else if (task.items.length > 0) {
      setStatus(i18n.t('tasks:deeplink.status.done', { message: task.items[0].message }));
    }
  }, [latestDeeplink, setStatus]);

  const current = queue[0];
  if (!current) return null;

  if (current.type === 'rejected') {
    return createPortal(
      <Overlay data-bvt-modal="true">
        <Panel role="dialog" aria-modal="true" aria-labelledby="bvt-deeplink-title">
          <Title id="bvt-deeplink-title">{t('tasks:deeplink.rejectedTitle')}</Title>
          <Note>{current.message}</Note>
          <Buttons>
            <AccentButton onClick={() => shift()}>{t('tasks:deeplink.confirm')}</AccentButton>
          </Buttons>
        </Panel>
      </Overlay>,
      document.body,
    );
  }

  const { summary } = current;

  async function onDismiss() {
    setBusy(true);
    try {
      await invoke('dismiss_deeplink', { token: summary.token });
    } catch {
      // 已被消费或过期时静默关闭弹窗
    } finally {
      setBusy(false);
      shift();
    }
  }

  async function onConfirm() {
    setBusy(true);
    const sourceTag =
      summary.kind === 'official_handoff'
        ? t('tasks:deeplink.sourceTag.official')
        : !summary.requiresCookie && summary.kind === 'tool_scheme'
          ? t('tasks:deeplink.sourceTag.schemeNoCookie')
          : t('tasks:deeplink.sourceTag.default');
    try {
      await runTask(
        'confirm_deeplink_download',
        {
          token: summary.token,
          out: boothRoot || null,
          dryRun: false,
          cookie: cookie || null,
        },
        {
          kind: 'deeplink',
          label: t('tasks:deeplink.taskLabel', {
            target:
              summary.filename ||
              summary.downloadableId ||
              summary.itemId ||
              t('tasks:deeplink.taskTargetFallback'),
          }),
          sourceTag,
          meta: {
            itemId: summary.itemId ?? undefined,
            filename: summary.filename ?? undefined,
          },
        },
      );
      setStatus(t('tasks:deeplink.status.started', { label: summary.label }));
      useVaultStore.getState().openInspector('transfers');
      shift();
    } catch (e) {
      const msg = String(e);
      void error(t('tasks:deeplink.error.startTitle'), msg);
      if (!msg.includes('未指定输出目录')) {
        shift();
      }
    } finally {
      setBusy(false);
    }
  }

  return createPortal(
    <Overlay data-bvt-modal="true">
      <Panel role="dialog" aria-modal="true" aria-labelledby="bvt-deeplink-title">
        <Title id="bvt-deeplink-title">{t('tasks:deeplink.title')}</Title>
        <MetaList>
          <dt>{t('tasks:deeplink.label.kind')}</dt>
          <dd>{kindLabel(summary.kind, t)}</dd>
          {summary.client && (
            <>
              <dt>{t('tasks:deeplink.label.client')}</dt>
              <dd>{formatExtensionClient(summary.client)}</dd>
            </>
          )}
          <dt>{t('tasks:deeplink.label.id')}</dt>
          <dd>{summary.label}</dd>
          {summary.itemId && (
            <>
              <dt>{t('tasks:deeplink.label.itemId')}</dt>
              <dd>{summary.itemId}</dd>
            </>
          )}
          {summary.downloadableId && (
            <>
              <dt>{t('tasks:deeplink.label.downloadableId')}</dt>
              <dd>{summary.downloadableId}</dd>
            </>
          )}
          {summary.variationId && (
            <>
              <dt>{t('tasks:deeplink.label.variationId')}</dt>
              <dd>{summary.variationId}</dd>
            </>
          )}
          {summary.filename && (
            <>
              <dt>{t('tasks:deeplink.label.filename')}</dt>
              <dd>{summary.filename}</dd>
            </>
          )}
        </MetaList>
        <Note>
          {summary.requiresCookie
            ? t('tasks:deeplink.note.withCookie')
            : summary.kind === 'official_handoff'
              ? t('tasks:deeplink.note.official')
              : t('tasks:deeplink.note.extension')}
          {queue.length > 1 ? `\n${t('tasks:deeplink.note.morePending', { count: queue.length - 1 })}` : ''}
        </Note>
        <Buttons>
          <SecondaryButton disabled={busy} onClick={() => void onDismiss()}>
            {t('tasks:deeplink.cancel')}
          </SecondaryButton>
          <AccentButton disabled={busy} onClick={() => void onConfirm()}>
            {busy ? t('tasks:deeplink.starting') : t('tasks:deeplink.start')}
          </AccentButton>
        </Buttons>
      </Panel>
    </Overlay>,
    document.body,
  );
}
