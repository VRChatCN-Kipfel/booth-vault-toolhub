/**
 * 批量链接页：粘贴含 BOOTH 链接的文本 → 解析 ID → 下载归档。
 */

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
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
  const { t } = useTranslation('tasks');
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
    setHint(pending.text || pending.shop ? t('links.pastedHint') : '');
  }, [pendingDownloadInput, consumeDownloadInput, t]);

  const running = starting || task?.status === 'running';
  const queue = task?.items ?? [];
  const total = task?.total ?? 0;
  const done = task?.done ?? 0;
  const failed = task ? failedItems(task) : [];

  async function start() {
    if (!text.trim() && !shop.trim()) {
      setHint(t('links.noIdHint'));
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
        { sourceTag: t('links.sourceTag') },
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
        <PanelLabel>{t('links.sourceLabel')}</PanelLabel>
        <TextArea
          rows={6}
          placeholder={t('links.textareaPlaceholder')}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <Row>
          <Input
            value={shop}
            onChange={(e) => setShop(e.target.value)}
            placeholder={t('links.shopPlaceholder')}
            style={{ flex: 1, minWidth: 180 }}
            disabled={running}
          />
          <Input
            value={limit}
            onChange={(e) => setLimit(e.target.value.replace(/[^\d]/g, ''))}
            placeholder={t('links.limitPlaceholder')}
            style={{ width: 88 }}
            disabled={running}
          />
          <CheckLabel>
            <Checkbox checked={dryRun} onChange={(e) => setDryRun(e.target.checked)} disabled={running} />
            {t('links.dryRunLabel')}
          </CheckLabel>
        </Row>
      </Section>

      <Section>
        <Row>
          <AccentButton onClick={() => void start()} disabled={running || (!text.trim() && !shop.trim())}>
            {dryRun ? t('links.startPreview') : t('links.startDownload')}
          </AccentButton>
          <SecondaryButton onClick={() => { setText(''); setShop(''); setLimit(''); }} disabled={running}>
            {t('links.clear')}
          </SecondaryButton>
          {running && latest && (
            <SecondaryButton onClick={() => void cancelTask(latest.id)}>{t('links.cancel')}</SecondaryButton>
          )}
          {latest && task?.status === 'done' && failed.length > 0 && (
            <SecondaryButton onClick={() => void retryFailed(latest.id)}>
              {t('links.retryFailed', { count: failed.length })}
            </SecondaryButton>
          )}
          <Counter>{done}/{total}</Counter>
          {hint && <Muted>{hint}</Muted>}
        </Row>
        <ProgressBar>
          <div style={{ width: `${total ? (done / total) * 100 : 0}%` }} />
        </ProgressBar>
      </Section>

      <FlexSection>
        <PanelLabel>{t('links.queueLabel')}</PanelLabel>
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
            <EmptyState title={hint || t('links.emptyTitle')} hint={t('links.emptyHint')} />
          )}
        </QueueList>
      </FlexSection>
    </PageShell>
  );
}
