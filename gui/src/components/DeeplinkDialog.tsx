import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import styled from 'styled-components';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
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

function kindLabel(kind: DeeplinkKind): string {
  switch (kind) {
    case 'tool_scheme':
      return '自建协议 (booth-vault-toolhub://)';
    case 'official_handoff':
      return '官方协议接管 (booth-library-manager://)';
    case 'https_deeplink':
      return 'BOOTH HTTPS 深链';
  }
}

export function DeeplinkDialog() {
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
      setStatus('已取消深链下载');
      return;
    }
    const errs = failedItems(task);
    if (errs.length > 0) {
      setStatus(`深链下载失败：${errs[0].message}`);
      void error('深链下载失败', errs[0].message);
    } else if (task.items.length > 0) {
      setStatus(`深链下载完成：${task.items[0].message}`);
    }
  }, [latestDeeplink, setStatus]);

  const current = queue[0];
  if (!current) return null;

  if (current.type === 'rejected') {
    return createPortal(
      <Overlay data-bvt-modal="true">
        <Panel role="dialog" aria-modal="true" aria-labelledby="bvt-deeplink-title">
          <Title id="bvt-deeplink-title">已拒绝外部协议链接</Title>
          <Note>{current.message}</Note>
          <Buttons>
            <AccentButton onClick={() => shift()}>确定</AccentButton>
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
        ? '官方协议 · 免 Cookie'
        : !summary.requiresCookie && summary.kind === 'tool_scheme'
          ? '深链 · 免 Cookie'
          : '深链';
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
          label: `深链下载 · ${summary.filename || summary.downloadableId || summary.itemId || '文件'}`,
          sourceTag,
          meta: {
            itemId: summary.itemId ?? undefined,
            filename: summary.filename ?? undefined,
          },
        },
      );
      setStatus(`已开始深链下载：${summary.label}`);
      useVaultStore.getState().openInspector('transfers');
      shift();
    } catch (e) {
      const msg = String(e);
      void error('无法开始深链下载', msg);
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
        <Title id="bvt-deeplink-title">确认深链下载</Title>
        <MetaList>
          <dt>协议来源</dt>
          <dd>{kindLabel(summary.kind)}</dd>
          {summary.client && (
            <>
              <dt>触发来源</dt>
              <dd>{formatExtensionClient(summary.client)}</dd>
            </>
          )}
          <dt>脱敏标识</dt>
          <dd>{summary.label}</dd>
          {summary.itemId && (
            <>
              <dt>商品 ID</dt>
              <dd>{summary.itemId}</dd>
            </>
          )}
          {summary.downloadableId && (
            <>
              <dt>下载项 ID</dt>
              <dd>{summary.downloadableId}</dd>
            </>
          )}
          {summary.variationId && (
            <>
              <dt>变体 ID</dt>
              <dd>{summary.variationId}</dd>
            </>
          )}
          {summary.filename && (
            <>
              <dt>文件名</dt>
              <dd>{summary.filename}</dd>
            </>
          )}
        </MetaList>
        <Note>
          {summary.requiresCookie
            ? '将使用本地配置的 BOOTH Cookie 兑换预签名直链并归档到当前库目录。'
            : summary.kind === 'official_handoff'
              ? '将使用官方协议传入的预签名直链直接下载（免应用 Cookie；若已过期请回浏览器重按）。'
              : '将使用浏览器扩展兑换的预签名直链直接下载（免应用 Cookie；若已过期请回浏览器重按）。'}
          {queue.length > 1 ? `\n另有 ${queue.length - 1} 条待确认请求。` : ''}
        </Note>
        <Buttons>
          <SecondaryButton disabled={busy} onClick={() => void onDismiss()}>
            取消
          </SecondaryButton>
          <AccentButton disabled={busy} onClick={() => void onConfirm()}>
            {busy ? '启动中…' : '开始下载'}
          </AccentButton>
        </Buttons>
      </Panel>
    </Overlay>,
    document.body,
  );
}
