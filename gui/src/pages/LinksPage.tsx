/**
 * 批量链接页：粘贴含 BOOTH 链接的文本 → 解析 ID → 下载归档。
 */

import { useEffect, useState } from 'react';
import styled from 'styled-components';
import {
  AccentButton, SecondaryButton, TextArea, Input, ObsPanel, ProgressBar, Badge, PanelLabel,
  PageShell, Section, FlexSection, Row, ListRow, EmptyState, Counter, Checkbox, CheckLabel, Muted,
} from '../components/ui';
import { QueueActions } from '../components/QueueActions';
import { useAppConfigStore } from '../store/appConfigStore';
import { useUiStore } from '../store/uiStore';
import { failedItems, useLatestTask } from '../store/taskStore';
import { cancelTask, retryFailed, runTask } from '../lib/task';
import { badgeKind, badgeLabel } from '../lib/booth';

const QueueList = styled(ObsPanel)`
  flex: 1;
`;

export function LinksPage() {
  const boothRoot = useAppConfigStore((s) => s.boothRoot);
  const cookie = useAppConfigStore((s) => s.cookie);
  const latest = useLatestTask('download');
  const task = latest?.task;
  const [text, setText] = useState('');
  const [shop, setShop] = useState('');
  const [dryRun, setDryRun] = useState(false);
  const [limit, setLimit] = useState('');
  const [starting, setStarting] = useState(false);
  const [hint, setHint] = useState('');
  const consumeDownloadInput = useUiStore((s) => s.consumeDownloadInput);
  const pendingDownloadInput = useUiStore((s) => s.pendingDownloadInput);

  useEffect(() => {
    const pending = pendingDownloadInput;
    if (!pending) return;
    consumeDownloadInput();
    setText((current) => {
      if (!pending.text) return current;
      const existing = new Set(current.split(/\r?\n/).map((line) => line.trim()).filter(Boolean));
      const additions = pending.text.split(/\r?\n/).filter((line) => !existing.has(line.trim()));
      return [...(current.trim() ? [current.trimEnd()] : []), ...additions].join('\n');
    });
    if (pending.shop) setShop(pending.shop);
    setHint(pending.text || pending.shop ? '已识别粘贴内容，请确认后开始归档' : '');
  }, [pendingDownloadInput, consumeDownloadInput]);

  const running = starting || task?.status === 'running';
  const queue = task?.items ?? [];
  const total = task?.total ?? 0;
  const done = task?.done ?? 0;
  const failed = task ? failedItems(task) : [];

  async function start() {
    if (!text.trim() && !shop.trim()) {
      setHint('未解析到有效商品 ID，也未填写店铺');
      return;
    }
    setHint('');
    setStarting(true);
    try {
      const n = Number(limit);
      await runTask(
        'download',
        {
          items: text.trim() ? [text] : [],
          shop: shop.trim() || null,
          out: boothRoot || null,
          limit: Number.isFinite(n) && n > 0 ? n : null,
          dryRun,
          cookie: cookie || null,
        },
        { sourceTag: '批量链接' },
      );
    } catch (e) {
      setHint(String(e));
    } finally {
      setStarting(false);
    }
  }

  return (
    <PageShell>
      <Section>
        <PanelLabel>来源</PanelLabel>
        <TextArea
          rows={6}
          placeholder={'粘贴含 BOOTH 商品链接的文本（如聊天记录）…\n非输入状态下也可直接 Ctrl+V 识别并带回这里\n支持全 locale 链接：https://booth.pm/ja/items/1234567\n也支持裸 ID：1234567'}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <Row>
          <Input
            value={shop}
            onChange={(e) => setShop(e.target.value)}
            placeholder="店铺 URL 或子域名（可选）"
            style={{ flex: 1, minWidth: 180 }}
            disabled={running}
          />
          <Input
            value={limit}
            onChange={(e) => setLimit(e.target.value.replace(/[^\d]/g, ''))}
            placeholder="上限"
            style={{ width: 88 }}
            disabled={running}
          />
          <CheckLabel>
            <Checkbox checked={dryRun} onChange={(e) => setDryRun(e.target.checked)} disabled={running} />
            预览（不下载）
          </CheckLabel>
        </Row>
      </Section>

      <Section>
        <Row>
          <AccentButton onClick={() => void start()} disabled={running || (!text.trim() && !shop.trim())}>
            {dryRun ? '预览' : '开始归档'}
          </AccentButton>
          <SecondaryButton onClick={() => { setText(''); setShop(''); setLimit(''); }} disabled={running}>
            清空
          </SecondaryButton>
          {running && latest && (
            <SecondaryButton onClick={() => void cancelTask(latest.id)}>取消</SecondaryButton>
          )}
          {latest && task?.status === 'done' && failed.length > 0 && (
            <SecondaryButton onClick={() => void retryFailed(latest.id)}>重试失败（{failed.length}）</SecondaryButton>
          )}
          <Counter>{done}/{total}</Counter>
          {hint && <Muted>{hint}</Muted>}
        </Row>
        <ProgressBar>
          <div style={{ width: `${total ? (done / total) * 100 : 0}%` }} />
        </ProgressBar>
      </Section>

      <FlexSection>
        <PanelLabel>下载队列</PanelLabel>
        <QueueList>
          {queue.map((it, i) => (
            <ListRow key={`${it.id}-${i}`}>
              <Badge kind={badgeKind(it.status)}>{badgeLabel(it.status)}</Badge>
              <span>{it.id}</span>
              <span className="msg">{it.message}</span>
              <QueueActions id={it.id} path={it.path} />
            </ListRow>
          ))}
          {queue.length === 0 && (
            <EmptyState title={hint || '还没有队列'} hint="贴入链接或填写店铺后开始归档" />
          )}
        </QueueList>
      </FlexSection>
    </PageShell>
  );
}
