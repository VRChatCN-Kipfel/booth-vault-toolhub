/**
 * 目录巡检页：三件套完整性巡检 + 修复 + 版本巡检 + 错位纠正。
 */

import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import styled from 'styled-components';
import {
  AccentButton, SecondaryButton, ObsPanel, ProgressBar, Badge, PageShell, PanelLabel,
  Section, Row, ListRow, EmptyState, Checkbox, Muted,
} from '../components/ui';
import { information } from '../components/Dialog';
import { QueueActions } from '../components/QueueActions';
import { PageTitle } from '../components/PageTitle';
import { useAppConfigStore } from '../store/appConfigStore';
import { useUiStore } from '../store/uiStore';
import { useLatestTask, type TaskKind } from '../store/taskStore';
import { cancelTask, runTask } from '../lib/task';
import { badgeKind, badgeLabel } from '../lib/booth';
import { isLinux } from '../lib/platform';

const FilterBtn = styled.button<{ $on: boolean }>`
  height: 26px;
  padding: 0 var(--bvt-s3);
  border: 1px solid ${({ $on }) => ($on ? 'transparent' : 'var(--bvt-border)')};
  border-radius: var(--bvt-pill);
  background: ${({ $on }) => ($on ? 'var(--bvt-accent-light)' : 'transparent')};
  color: ${({ $on }) => ($on ? 'var(--bvt-accent-deep)' : 'var(--bvt-text2)')};
  font: inherit;
  font-size: var(--bvt-fz-sm);
  cursor: pointer;
  transition: background-color 0.16s var(--bvt-ease), border-color 0.16s var(--bvt-ease);
  &:hover { background: ${({ $on }) => ($on ? 'var(--bvt-accent-light)' : 'var(--bvt-hover)')}; }
`;

const ScanList = styled(ObsPanel)`
  max-height: 320px;
  min-height: 140px;
`;

type Filter = 'all' | 'missing' | 'updateable' | 'mismatch';

export function AuditPage() {
  const { t } = useTranslation('tasks');
  const boothRoot = useAppConfigStore((s) => s.boothRoot);
  const defaultBoothRoot = useAppConfigStore((s) => s.defaultBoothRoot);
  const effectiveRoot = boothRoot || defaultBoothRoot;
  const cookie = useAppConfigStore((s) => s.cookie);
  const setStatus = useUiStore((s) => s.setStatus);
  const scan = useLatestTask('audit');
  const fix = useLatestTask('audit_fix');
  const version = useLatestTask('version_audit');
  const backfill = useLatestTask('backfill_free');
  const mismatch = useLatestTask('mismatch_audit');
  const fixingMis = useLatestTask('fix_mismatch');
  const [starting, setStarting] = useState<TaskKind | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [picked, setPicked] = useState<string[]>([]);
  const linux = isLinux();

  const scanTask = scan?.task;
  const fixTask = fix?.task;
  const verTask = version?.task;
  const backfillTask = backfill?.task;
  const misTask = mismatch?.task;
  const fixMisTask = fixingMis?.task;

  const scanning = starting === 'audit' || scanTask?.status === 'running';
  const fixing = starting === 'audit_fix' || fixTask?.status === 'running';
  const versioning = starting === 'version_audit' || verTask?.status === 'running';
  const backfilling = starting === 'backfill_free' || backfillTask?.status === 'running';
  const mismatching = starting === 'mismatch_audit' || misTask?.status === 'running';
  const fixingMismatch = starting === 'fix_mismatch' || fixMisTask?.status === 'running';

  const scanItems = scanTask?.items ?? [];
  const missingItems = scanItems.filter((i) => i.status !== 'ok');
  const full = scanTask && scanTask.status !== 'running' ? scanItems.length - missingItems.length : 0;
  const missing = missingItems.length;
  const verItems = verTask?.items ?? [];
  const misItems = useMemo(() => {
    const fromDetect = misTask?.items ?? [];
    const fromFix = (fixMisTask?.items ?? []).concat(
      (fixMisTask?.logs ?? []).map((line) => ({ id: '', message: line, status: 'ok' })),
    );
    return fromDetect.length ? fromDetect : fromFix;
  }, [misTask, fixMisTask]);

  const verPct = verTask && verTask.total > 0 ? (verTask.done / verTask.total) * 100 : verTask?.status === 'done' ? 100 : 0;

  async function launch(kind: TaskKind, cmd: string, args: Record<string, unknown>, label?: string) {
    if (!effectiveRoot) return;
    setStarting(kind);
    try {
      await runTask(cmd, args, { kind, label });
    } catch (e) {
      setStatus(String(e));
    } finally {
      setStarting(null);
    }
  }

  function togglePick(id: string) {
    setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  }

  const showScan = filter === 'all' || filter === 'missing';
  const showMis = filter === 'all' || filter === 'mismatch';
  const showVer = filter === 'all' || filter === 'updateable';
  const scanView = filter === 'missing' ? missingItems : scanItems;

  return (
    <PageShell data-tour="audit-shell">
      <PageTitle
        title={t('audit.title')}
        desc={t('audit.desc')}
        actions={
          <Row>
            {(['all', 'missing', 'updateable', 'mismatch'] as Filter[]).map((k) => (
              <FilterBtn key={k} type="button" $on={filter === k} onClick={() => setFilter(k)}>
                {k === 'all'
                  ? t('audit.filterAll')
                  : k === 'missing'
                    ? t('audit.filterMissing', { count: missing })
                    : k === 'updateable'
                      ? t('audit.filterUpdateable', { count: verItems.length })
                      : t('audit.filterMismatch', { count: misTask?.failed ?? misItems.length })}
              </FilterBtn>
            ))}
          </Row>
        }
      />

      {showScan && (
        <Section>
          <PanelLabel
            extra={
              <Row>
                <Badge kind="ok">{t('audit.scan.fullBadge', { count: full })}</Badge>
                <Badge kind="warn">{t('audit.scan.missingBadge', { count: missing })}</Badge>
              </Row>
            }
          >
            {t('audit.scan.title')}
          </PanelLabel>
          <Row>
            <AccentButton
              onClick={() => void launch('audit', 'audit', { base: boothRoot || null, dryRun: true, noFix: true })}
              disabled={scanning || !effectiveRoot}
            >
              {scanning ? t('audit.scan.running') : t('audit.scan.start')}
            </AccentButton>
            {scanning && scan && (
              <SecondaryButton onClick={() => void cancelTask(scan.id)}>{t('audit.cancel')}</SecondaryButton>
            )}
            {!linux && (
              <>
                <SecondaryButton
                  onClick={() =>
                    void launch(
                      'audit_fix',
                      'audit',
                      { base: boothRoot || null, dryRun: false, noFix: false },
                      t('audit.scan.fixLabel'),
                    )
                  }
                  disabled={fixing || missing === 0}
                >
                  {t('audit.scan.fixAll')}
                </SecondaryButton>
                {fixing && fix && (
                  <SecondaryButton onClick={() => void cancelTask(fix.id)}>{t('audit.cancel')}</SecondaryButton>
                )}
              </>
            )}
            {linux && <Muted>{t('audit.scan.linuxHint')}</Muted>}
            <Muted>
              {scanTask?.status === 'done'
                ? t('audit.scan.summary', { total: scanItems.length, missing })
                : scanning
                  ? t('audit.scan.running')
                  : ''}
            </Muted>
          </Row>
          <ScanList>
            {scanView.map((it, i) => (
              <ListRow key={`${it.id}-${i}`}>
                <Badge kind={badgeKind(it.status)}>
                  {it.status === 'ok' ? t('audit.scan.rowOk') : t('audit.scan.rowMissing')}
                </Badge>
                <span>{it.id}</span>
                <span className="msg">{it.message}</span>
                <QueueActions id={it.id} path={it.path} />
              </ListRow>
            ))}
            {scanView.length === 0 && (
              <EmptyState title={t('audit.scan.emptyTitle')} hint={t('audit.scan.emptyHint')} />
            )}
          </ScanList>
        </Section>
      )}

      {showMis && (
        <Section>
          <PanelLabel>{t('audit.mismatch.title')}</PanelLabel>
          <Muted>{t('audit.mismatch.desc')}</Muted>
          <Row>
            <AccentButton
              onClick={() => void launch('mismatch_audit', 'mismatch_audit', { base: boothRoot || null })}
              disabled={scanning || mismatching || !effectiveRoot}
            >
              {mismatching ? t('audit.mismatch.detecting') : t('audit.mismatch.detect')}
            </AccentButton>
            {mismatching && mismatch && (
              <SecondaryButton onClick={() => void cancelTask(mismatch.id)}>{t('audit.cancel')}</SecondaryButton>
            )}
            <SecondaryButton
              onClick={() =>
                void launch('fix_mismatch', 'fix_mismatch', {
                  base: boothRoot || null,
                  ids: picked.length ? picked : null,
                })
              }
              disabled={fixingMismatch || !effectiveRoot}
            >
              {fixingMismatch
                ? t('audit.mismatch.fixing')
                : picked.length
                  ? t('audit.mismatch.fixSelected', { count: picked.length })
                  : t('audit.mismatch.fixAll')}
            </SecondaryButton>
            {fixingMismatch && fixingMis && (
              <SecondaryButton onClick={() => void cancelTask(fixingMis.id)}>{t('audit.cancel')}</SecondaryButton>
            )}
            <Muted>
              {fixMisTask?.status === 'done'
                ? t('audit.mismatch.fixDone', { count: fixMisTask.done })
                : misTask?.status === 'done'
                  ? misTask.failed > 0
                    ? t('audit.mismatch.found', { count: misTask.failed })
                    : t('audit.mismatch.none')
                  : ''}
            </Muted>
          </Row>
          <ScanList>
            {misItems.map((it, i) => {
              const id = it.id;
              return (
                <ListRow key={`${it.id}-${i}`}>
                  {id && (
                    <Checkbox
                      checked={picked.includes(id)}
                      onChange={() => togglePick(id)}
                      aria-label={t('audit.mismatch.selectAria', { id })}
                    />
                  )}
                  <Badge kind={badgeKind(it.status || 'warn')}>
                    {it.status === 'ok' ? t('audit.mismatch.rowFixed') : badgeLabel(it.status || 'warn')}
                  </Badge>
                  <span>{it.id}</span>
                  <span className="msg">{it.message}</span>
                  <QueueActions id={it.id} path={it.path} />
                </ListRow>
              );
            })}
            {misItems.length === 0 && (
              <EmptyState title={t('audit.mismatch.emptyTitle')} hint={t('audit.mismatch.emptyHint')} />
            )}
          </ScanList>
        </Section>
      )}

      {showVer && (
        <Section>
          <PanelLabel>{t('audit.version.title')}</PanelLabel>
          <Muted>{t('audit.version.desc')}</Muted>
          <Row>
            <AccentButton
              onClick={() => void launch('version_audit', 'version_audit', { base: boothRoot || null })}
              disabled={versioning || !effectiveRoot}
            >
              {versioning ? t('audit.version.running') : t('audit.version.start')}
            </AccentButton>
            {versioning && version && (
              <SecondaryButton onClick={() => void cancelTask(version.id)}>{t('audit.cancel')}</SecondaryButton>
            )}
            <SecondaryButton
              onClick={() => {
                const folders = verItems.map((i) => i.path).filter((p): p is string => Boolean(p));
                if (folders.length === 0) return;
                if (!cookie.trim()) {
                  void information(t('audit.cookieRequiredTitle'), t('audit.cookieRequiredBody'));
                  return;
                }
                void launch('backfill_free', 'backfill_free', {
                  folders,
                  cookie: cookie || null,
                });
              }}
              disabled={backfilling || verItems.length === 0}
            >
              {backfilling
                ? t('audit.version.backfilling')
                : t('audit.version.backfillAll', { count: verItems.length })}
            </SecondaryButton>
            {backfilling && backfill && (
              <SecondaryButton onClick={() => void cancelTask(backfill.id)}>{t('audit.cancel')}</SecondaryButton>
            )}
            <Muted>
              {verTask?.status === 'done'
                ? (verTask.updateable || verItems.length) > 0
                  ? t('audit.version.found', { count: verTask.updateable || verItems.length })
                  : t('audit.version.none')
                : versioning
                  ? t('audit.version.running')
                  : ''}
            </Muted>
          </Row>
          <ProgressBar>
            <div style={{ width: `${verPct}%` }} />
          </ProgressBar>
          <ScanList>
            {verItems.map((it, i) => (
              <ListRow key={`${it.id}-${i}`}>
                <Badge kind="warn">{t('audit.version.badgeUpdateable')}</Badge>
                <span>{it.id}</span>
                <span className="msg">{it.message}</span>
                <QueueActions id={it.id} path={it.path} />
                {it.path && (
                  <SecondaryButton
                    onClick={() => {
                      if (!cookie.trim()) {
                        void information(t('audit.cookieRequiredTitle'), t('audit.cookieRequiredBody'));
                        return;
                      }
                      void launch('backfill_free', 'backfill_free', {
                        folders: [it.path],
                        cookie: cookie || null,
                      });
                    }}
                    disabled={backfilling}
                  >
                    {t('audit.version.backfillOne')}
                  </SecondaryButton>
                )}
              </ListRow>
            ))}
            {verItems.length === 0 && (
              <EmptyState title={t('audit.version.emptyTitle')} hint={t('audit.version.emptyHint')} />
            )}
          </ScanList>
        </Section>
      )}
    </PageShell>
  );
}
