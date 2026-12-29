/**
 * 实验检索页：文件名 → score_and_pick 候选 → 歧义人工选 → 原路径+forceId 归档。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import styled from 'styled-components';
import { openUrl } from '@tauri-apps/plugin-opener';
import {
  AccentButton, SecondaryButton, TextArea, ObsPanel, ProgressBar, Badge, PanelLabel, PageShell,
  Section, FlexSection, Row, ListRow, EmptyState, Muted, Counter,
} from '../components/ui';
import { QueueActions } from '../components/QueueActions';
import { useAppConfigStore } from '../store/appConfigStore';
import { useUiStore } from '../store/uiStore';
import { failedItems, useLatestTask } from '../store/taskStore';
import { cancelTask, retryFailed, runTask } from '../lib/task';
import { badgeKind, badgeLabel, boothItemUrl, formatPrice } from '../lib/booth';

const ResultList = styled(ObsPanel)`
  flex: 1;
`;

/** 一个来源文件一组：组头是文件路径，组内是候选商品。 */
const FileBlock = styled.div`
  border-bottom: 1px solid var(--bvt-border);
  &:last-child { border-bottom: none; }
`;

const FileHead = styled.div`
  display: flex;
  align-items: center;
  gap: var(--bvt-s2);
  padding: var(--bvt-s2) var(--bvt-s3);
  background: var(--bvt-surface2);
  font-size: var(--bvt-fz-sm);
  color: var(--bvt-text2);
  .path { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
`;

const AmbiguousHint = styled.div`
  padding: var(--bvt-s1) var(--bvt-s3);
  color: var(--bvt-warn);
  font-size: var(--bvt-fz-sm);
`;

const ResultRow = styled(ListRow)`
  cursor: pointer;
  border-bottom: none;
  .price { flex: none; color: var(--bvt-text2); font-size: var(--bvt-fz-sm); }
`;

const ArchiveList = styled(ObsPanel)`
  max-height: 160px;
`;

function parseFiles(blob: string): string[] {
  return blob.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

export function SearchPage() {
  const { t } = useTranslation('tasks');
  const boothRoot = useAppConfigStore((s) => s.boothRoot);
  const cookie = useAppConfigStore((s) => s.cookie);
  const consumeSearchPaths = useUiStore((s) => s.consumeSearchPaths);
  const preview = useLatestTask('search');
  const archive = useLatestTask('search_archive');
  const [text, setText] = useState('');
  const [selected, setSelected] = useState<Record<string, string>>({});
  const [starting, setStarting] = useState(false);
  const [status, setStatus] = useState('');

  const previewTask = preview?.task;
  const archiveTask = archive?.task;
  const searching = starting || previewTask?.status === 'running';
  const archiving = archiveTask?.status === 'running';
  const groups = useMemo(
    () => (previewTask?.items ?? []).filter((i) => i.candidates),
    [previewTask],
  );
  const errors = (previewTask?.items ?? []).filter((i) => i.status === 'err' && !i.candidates);
  const archiveQueue = archiveTask?.items ?? [];
  const archiveFailed = archiveTask ? failedItems(archiveTask) : [];
  const archiveTotal = archiveTask?.total ?? 0;
  const archiveDone = archiveTask?.done ?? archiveQueue.length;

  const blocked = groups.some((g) => g.ambiguous && g.source && !selected[g.source]);
  const picks = groups.flatMap((g) => {
    if (!g.source) return [];
    if (g.ambiguous) {
      const id = selected[g.source];
      return id ? [{ source: g.source, id }] : [];
    }
    const id = selected[g.source] || g.picked;
    return id ? [{ source: g.source, id }] : [];
  });

  async function search() {
    const files = parseFiles(text);
    if (files.length === 0) return;
    setSelected({});
    setStatus(t('search.searching'));
    setStarting(true);
    try {
      await runTask(
        'search',
        {
          files,
          baseDir: boothRoot || null,
          dryRun: true,
          cookie: cookie || null,
        },
        { kind: 'search' },
      );
      setStatus(t('search.searchDone'));
    } catch (e) {
      setStatus(String(e));
    } finally {
      setStarting(false);
    }
  }

  function toggle(source: string, id: string) {
    setSelected((sel) => (sel[source] === id ? { ...sel, [source]: '' } : { ...sel, [source]: id }));
  }

  const clickPending = useRef<{
    source: string;
    id: string;
    timer: ReturnType<typeof setTimeout>;
  } | null>(null);

  useEffect(() => () => {
    if (clickPending.current) clearTimeout(clickPending.current.timer);
  }, []);

  function handleRowClick(source: string, id: string) {
    const pending = clickPending.current;
    if (pending && pending.source === source && pending.id === id) {
      clearTimeout(pending.timer);
      clickPending.current = null;
      return;
    }
    if (pending) {
      clearTimeout(pending.timer);
      clickPending.current = null;
      toggle(pending.source, pending.id);
    }
    clickPending.current = {
      source,
      id,
      timer: setTimeout(() => {
        clickPending.current = null;
        toggle(source, id);
      }, 250),
    };
  }

  function handleRowDoubleClick(id: string) {
    if (clickPending.current) {
      clearTimeout(clickPending.current.timer);
      clickPending.current = null;
    }
    void openUrl(boothItemUrl(id));
  }

  async function archiveSelected() {
    if (picks.length === 0 || blocked) return;
    setStarting(true);
    try {
      await runTask(
        'search',
        {
          files: picks.map((p) => p.source),
          baseDir: boothRoot || null,
          dryRun: false,
          forceIds: picks.map((p) => p.id),
          cookie: cookie || null,
        },
        { kind: 'search_archive', label: t('search.archiveLabel') },
      );
    } catch (e) {
      setStatus(String(e));
    } finally {
      setStarting(false);
    }
  }

  useEffect(() => {
    const paths = consumeSearchPaths();
    if (paths.length === 0) return;
    setText((prev) => {
      const have = new Set(parseFiles(prev));
      const extra = paths.filter((p) => !have.has(p));
      if (extra.length === 0) return prev;
      return [...parseFiles(prev), ...extra].join('\n');
    });
  }, [consumeSearchPaths]);

  const running = searching || archiving;

  return (
    <PageShell>
      <Section>
        <PanelLabel>{t('search.inputLabel')}</PanelLabel>
        <TextArea
          rows={3}
          placeholder={t('search.placeholder')}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <Row>
          <AccentButton onClick={() => void search()} disabled={running || !text.trim()}>
            {t('search.runSearch')}
          </AccentButton>
          <AccentButton onClick={() => void archiveSelected()} disabled={running || picks.length === 0 || blocked}>
            {t('search.archiveSelected', { count: picks.length })}
          </AccentButton>
          <SecondaryButton onClick={() => setSelected({})} disabled={running}>
            {t('search.clearSelection')}
          </SecondaryButton>
          {running && (preview || archive) && (
            <SecondaryButton
              onClick={() => {
                if (previewTask?.status === 'running' && preview) void cancelTask(preview.id);
                if (archiveTask?.status === 'running' && archive) void cancelTask(archive.id);
              }}
            >
              {t('search.cancel')}
            </SecondaryButton>
          )}
          {archive && archiveTask?.status === 'done' && archiveFailed.length > 0 && (
            <SecondaryButton onClick={() => void retryFailed(archive.id)}>
              {t('search.retryFailed', { count: archiveFailed.length })}
            </SecondaryButton>
          )}
          {status && <Muted>{status}</Muted>}
        </Row>
      </Section>

      <FlexSection>
        <PanelLabel>{t('search.resultsLabel')}</PanelLabel>
        <ResultList>
          {groups.map((g) => {
            const source = g.source ?? '';
            const chosen = selected[source] || (!g.ambiguous ? g.picked : undefined);
            return (
              <FileBlock key={source || g.id}>
                <FileHead>
                  <Badge kind={badgeKind(g.status)}>
                    {g.ambiguous ? t('search.ambiguousBadge') : badgeLabel(g.status)}
                  </Badge>
                  <span className="path">{source}</span>
                </FileHead>
                {g.ambiguous && (
                  <AmbiguousHint>{t('search.ambiguousHint')}</AmbiguousHint>
                )}
                {(g.candidates ?? []).map((c) => (
                  <ResultRow
                    key={`${source}:${c.id}`}
                    $selected={chosen === c.id}
                    onClick={() => handleRowClick(source, c.id)}
                    onDoubleClick={() => handleRowDoubleClick(c.id)}
                    title={chosen === c.id ? t('search.rowSelectedTitle') : t('search.rowUnselectedTitle')}
                  >
                    <Badge kind="ok">{t('search.idBadge')}</Badge>
                    <span>{c.id}</span>
                    <span className="grow">{c.name}</span>
                    <span className="price">{formatPrice(c.price)}</span>
                    <QueueActions id={c.id} />
                  </ResultRow>
                ))}
              </FileBlock>
            );
          })}
          {errors.map((it, i) => (
            <FileHead key={`err-${i}`}>
              <Badge kind="err">{t('search.errorBadge')}</Badge>
              <span className="path">{it.id} {it.message}</span>
            </FileHead>
          ))}
          {groups.length === 0 && errors.length === 0 && (
            <EmptyState title={t('search.emptyTitle')} hint={t('search.emptyHint')} />
          )}
        </ResultList>
      </FlexSection>

      {(archiving || archiveQueue.length > 0) && (
        <Section>
          <PanelLabel extra={<Counter>{archiveDone}/{archiveTotal}</Counter>}>
            {t('search.progressLabel')}
          </PanelLabel>
          <ProgressBar>
            <div style={{ width: `${archiveTotal ? (archiveDone / archiveTotal) * 100 : 0}%` }} />
          </ProgressBar>
          <ArchiveList>
            {archiveQueue.map((it, i) => (
              <ListRow key={i}>
                <Badge kind={badgeKind(it.status)}>{badgeLabel(it.status)}</Badge>
                <span>{it.id}</span>
                <span className="msg">{it.message}</span>
                <QueueActions id={it.id} path={it.path} />
              </ListRow>
            ))}
          </ArchiveList>
        </Section>
      )}
    </PageShell>
  );
}
