import { useEffect, useMemo, useRef, useState } from 'react';
import styled from 'styled-components';
import {
  AlertCircle,
  EyeOff,
  LayoutGrid,
  List,
  PanelRight,
  PanelRightClose,
  Plus,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { AccentButton, RangeInput } from './ui';
import {
  CARD_WIDTH_MAX,
  CARD_WIDTH_MIN,
  SORT_OPTIONS,
  effectiveTags,
  useVaultStore,
  type SortOrder,
} from '../store/vaultStore';
import { isDownloadKind, useTaskStore } from '../store/taskStore';

export interface GalleryTopbarProps {
  onOpenIntake?: () => void;
  filteredCount?: number;
  className?: string;
}

const MAX_TOP_TAGS = 8;

function formatTagToken(tag: string): string {
  if (/[\s"()]/.test(tag)) {
    return `tag:"${tag.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return `tag:${tag}`;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasQueryToken(query: string, token: string): boolean {
  const re = new RegExp(`(?:^|\\s)${escapeRegExp(token)}(?=\\s|$)`, 'i');
  return re.test(query);
}

function toggleQueryToken(query: string, token: string): string {
  const re = new RegExp(`(?:^|\\s)${escapeRegExp(token)}(?=\\s|$)`, 'gi');
  if (re.test(query)) {
    return query.replace(re, ' ').replace(/\s+/g, ' ').trim();
  }
  const base = query.trim();
  return base ? `${base} ${token}` : token;
}

function isEditableTarget(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

const Bar = styled.header`
  position: sticky;
  top: 0;
  z-index: var(--bvt-z-topbar, 20);
  flex: none;
  display: flex;
  flex-direction: column;
  gap: var(--bvt-s2);
  padding: var(--bvt-s3) var(--bvt-s4);
  border-top: none;
  border-left: none;
  border-right: none;
`;

const MainRow = styled.div`
  display: flex;
  align-items: center;
  gap: var(--bvt-s2);
  flex-wrap: wrap;
`;

const SearchWrap = styled.div<{ $invalid: boolean }>`
  position: relative;
  flex: 1 1 220px;
  min-width: 180px;
  display: flex;
  align-items: center;
  height: var(--bvt-h-ctl);
  background: var(--bvt-input-bg);
  border: 1px solid ${({ $invalid }) => ($invalid ? 'var(--bvt-danger)' : 'var(--bvt-border)')};
  border-radius: var(--bvt-radius);
  padding: 0 var(--bvt-s2);
  gap: var(--bvt-s2);
  transition: border-color 0.16s var(--bvt-ease), box-shadow 0.16s var(--bvt-ease);

  &:focus-within {
    border-color: ${({ $invalid }) => ($invalid ? 'var(--bvt-danger)' : 'var(--bvt-accent)')};
    box-shadow: 0 0 0 3px
      color-mix(
        in srgb,
        ${({ $invalid }) => ($invalid ? 'var(--bvt-danger)' : 'var(--bvt-accent)')} 14%,
        transparent
      );
  }

  .search-icon {
    flex: none;
    color: var(--bvt-text3);
  }
`;

const SearchInput = styled.input`
  flex: 1;
  min-width: 0;
  height: 100%;
  border: none;
  background: transparent;
  color: var(--bvt-text);
  font-size: var(--bvt-fz-md);
  outline: none;

  &::placeholder {
    color: var(--bvt-text3);
  }
`;

const KbdHint = styled.kbd`
  flex: none;
  padding: 1px 5px;
  border-radius: var(--bvt-radius-sm);
  border: 1px solid var(--bvt-border);
  background: var(--bvt-surface2);
  color: var(--bvt-text3);
  font-family: var(--bvt-mono);
  font-size: 10px;
  line-height: 1.4;
  pointer-events: none;
`;

const ClearBtn = styled.button`
  flex: none;
  width: 20px;
  height: 20px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: var(--bvt-radius-sm);
  background: transparent;
  color: var(--bvt-text3);
  cursor: pointer;

  &:hover {
    background: var(--bvt-hover);
    color: var(--bvt-text);
  }
`;

const ControlsGroup = styled.div`
  display: flex;
  align-items: center;
  gap: var(--bvt-s2);
  flex-wrap: wrap;
`;

const SortSelect = styled.select`
  height: var(--bvt-h-ctl);
  padding: 0 var(--bvt-s3) 0 var(--bvt-s2);
  background: var(--bvt-input-bg);
  color: var(--bvt-text);
  border: 1px solid var(--bvt-border);
  border-radius: var(--bvt-radius);
  font-size: var(--bvt-fz-sm);
  cursor: pointer;
  outline: none;
  transition: border-color 0.16s var(--bvt-ease);

  &:hover {
    border-color: color-mix(in srgb, var(--bvt-text3) 55%, var(--bvt-border));
  }
  &:focus {
    border-color: var(--bvt-accent);
  }
`;

const SegGroup = styled.div`
  display: inline-flex;
  align-items: center;
  height: var(--bvt-h-ctl);
  padding: 2px;
  background: var(--bvt-surface2);
  border: 1px solid var(--bvt-border);
  border-radius: var(--bvt-radius);
`;

const SegBtn = styled.button<{ $active: boolean }>`
  width: 28px;
  height: 26px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: var(--bvt-radius-sm);
  cursor: pointer;
  background: ${({ $active }) => ($active ? 'var(--bvt-surface)' : 'transparent')};
  color: ${({ $active }) => ($active ? 'var(--bvt-accent)' : 'var(--bvt-text2)')};
  box-shadow: ${({ $active }) => ($active ? 'var(--bvt-shadow-1)' : 'none')};
  transition: background-color 0.14s var(--bvt-ease), color 0.14s var(--bvt-ease);

  &:hover {
    color: var(--bvt-text);
  }
`;

const ZoomWrap = styled.div<{ $disabled: boolean }>`
  display: inline-flex;
  align-items: center;
  gap: 6px;
  width: 96px;
  opacity: ${({ $disabled }) => ($disabled ? 0.4 : 1)};
  pointer-events: ${({ $disabled }) => ($disabled ? 'none' : 'auto')};

  @media (max-width: 860px) {
    display: none;
  }
`;

const IconToggleBtn = styled.button<{ $active?: boolean }>`
  position: relative;
  height: var(--bvt-h-ctl);
  min-width: var(--bvt-h-ctl);
  padding: 0 var(--bvt-s2);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  border-radius: var(--bvt-radius);
  border: 1px solid ${({ $active }) => ($active ? 'var(--bvt-accent)' : 'var(--bvt-border)')};
  background: ${({ $active }) => ($active ? 'var(--bvt-accent-light)' : 'transparent')};
  color: ${({ $active }) => ($active ? 'var(--bvt-accent-deep)' : 'var(--bvt-text2)')};
  font-size: var(--bvt-fz-xs);
  cursor: pointer;
  transition: background-color 0.16s var(--bvt-ease), border-color 0.16s var(--bvt-ease),
    color 0.16s var(--bvt-ease);

  &:hover {
    background: ${({ $active }) => ($active ? 'var(--bvt-accent-light)' : 'var(--bvt-hover)')};
    color: ${({ $active }) => ($active ? 'var(--bvt-accent-deep)' : 'var(--bvt-text)')};
  }
`;

const ActiveDot = styled.span`
  position: absolute;
  top: 4px;
  right: 4px;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--bvt-accent);
`;

const CountBadge = styled.span`
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  border-radius: var(--bvt-pill);
  background: var(--bvt-accent);
  color: var(--bvt-on-accent);
  font-size: 10px;
  font-weight: 600;
  line-height: 16px;
  text-align: center;
  font-variant-numeric: tabular-nums;
`;

const QueryErrorRow = styled.div`
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: var(--bvt-fz-xs);
  color: var(--bvt-danger);
  line-height: 1.4;
`;

const PillStrip = styled.div`
  display: flex;
  align-items: center;
  gap: 6px;
  overflow-x: auto;
  padding-bottom: 2px;
  scrollbar-width: none;

  &::-webkit-scrollbar {
    display: none;
  }
`;

const Pill = styled.button<{ $active: boolean; $tone?: 'default' | 'warn' }>`
  flex: none;
  height: 24px;
  padding: 0 10px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border-radius: var(--bvt-pill);
  font-size: var(--bvt-fz-xs);
  white-space: nowrap;
  cursor: pointer;
  border: 1px solid
    ${({ $active, $tone }) =>
      $active
        ? $tone === 'warn'
          ? 'var(--bvt-warn)'
          : 'var(--bvt-accent)'
        : 'var(--bvt-border)'};
  background: ${({ $active, $tone }) =>
    $active
      ? $tone === 'warn'
        ? 'var(--bvt-warn-l)'
        : 'var(--bvt-accent-light)'
      : 'transparent'};
  color: ${({ $active, $tone }) =>
    $active
      ? $tone === 'warn'
        ? 'var(--bvt-warn)'
        : 'var(--bvt-accent-deep)'
      : 'var(--bvt-text2)'};
  transition: background-color 0.14s var(--bvt-ease), border-color 0.14s var(--bvt-ease),
    color 0.14s var(--bvt-ease);

  &:hover {
    background: ${({ $active, $tone }) =>
      $active
        ? $tone === 'warn'
          ? 'var(--bvt-warn-l)'
          : 'var(--bvt-accent-light)'
        : 'var(--bvt-hover)'};
    color: ${({ $active, $tone }) =>
      $active
        ? $tone === 'warn'
          ? 'var(--bvt-warn)'
          : 'var(--bvt-accent-deep)'
        : 'var(--bvt-text)'};
  }

  .cnt {
    opacity: 0.72;
    font-variant-numeric: tabular-nums;
  }
`;

const StripDivider = styled.span`
  flex: none;
  width: 1px;
  height: 14px;
  background: var(--bvt-border2);
  margin: 0 2px;
`;

const CountMeta = styled.span`
  margin-left: auto;
  flex: none;
  font-size: var(--bvt-fz-xs);
  color: var(--bvt-text3);
  font-variant-numeric: tabular-nums;
`;

export function GalleryTopbar({ onOpenIntake, filteredCount, className }: GalleryTopbarProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [stripOpen, setStripOpen] = useState(true);
  const [focused, setFocused] = useState(false);

  const items = useVaultStore((s) => s.items);
  const query = useVaultStore((s) => s.query);
  const queryError = useVaultStore((s) => s.queryError);
  const sortOrder = useVaultStore((s) => s.sortOrder);
  const viewMode = useVaultStore((s) => s.viewMode);
  const cardWidth = useVaultStore((s) => s.cardWidth);
  const categoryFilter = useVaultStore((s) => s.categoryFilter);
  const hideAdult = useVaultStore((s) => s.hideAdult);
  const quickFilter = useVaultStore((s) => s.quickFilter);
  const inspectorOpen = useVaultStore((s) => s.inspectorOpen);

  const setQuery = useVaultStore((s) => s.setQuery);
  const setSortOrder = useVaultStore((s) => s.setSortOrder);
  const setViewMode = useVaultStore((s) => s.setViewMode);
  const setCardWidth = useVaultStore((s) => s.setCardWidth);
  const setCategoryFilter = useVaultStore((s) => s.setCategoryFilter);
  const toggleHideAdult = useVaultStore((s) => s.toggleHideAdult);
  const setQuickFilter = useVaultStore((s) => s.setQuickFilter);
  const toggleInspector = useVaultStore((s) => s.toggleInspector);

  const activeDownloads = useTaskStore((s) => {
    let n = 0;
    for (const t of Object.values(s.tasks)) {
      if (isDownloadKind(t.kind) && t.status === 'running') n += 1;
    }
    return n;
  });

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.target instanceof Element && e.target.closest('[role=dialog]')) return;
      const isCtrlK = (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k';
      const isSlash = e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !isEditableTarget(e.target);
      if (isCtrlK || isSlash) {
        e.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const { missingCount, unindexedCount, topTags } = useMemo(() => {
    let missing = 0;
    let unindexed = 0;
    const tagCounts = new Map<string, number>();

    for (const item of items) {
      if (item.meta.missing_three_piece.length > 0) missing += 1;
      if (item.meta.meta_fetched_at === null) unindexed += 1;
      for (const tag of effectiveTags(item)) {
        tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
      }
    }

    const sortedTags = [...tagCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, MAX_TOP_TAGS);

    return {
      missingCount: missing,
      unindexedCount: unindexed,
      topTags: sortedTags,
    };
  }, [items]);

  const allAgeActive = hasQueryToken(query, 'age:all');
  const hasAnyQuickFilter =
    allAgeActive || hideAdult || quickFilter !== 'all' || categoryFilter !== null;

  return (
    <Bar className={className ? `bvt-glass ${className}` : 'bvt-glass'}>
      <MainRow>
        <SearchWrap $invalid={Boolean(queryError)}>
          <Search size={14} className="search-icon" aria-hidden />
          <SearchInput
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                if (query) {
                  e.stopPropagation();
                  setQuery('');
                } else {
                  e.currentTarget.blur();
                }
              }
            }}
            placeholder="搜索标题、店铺或语法：tag:衣装 shop:xxx status:missing"
            aria-label="搜索藏品"
            aria-invalid={Boolean(queryError)}
          />
          {query ? (
            <ClearBtn
              type="button"
              onClick={() => {
                setQuery('');
                inputRef.current?.focus();
              }}
              aria-label="清空搜索"
              title="清空搜索"
            >
              <X size={13} />
            </ClearBtn>
          ) : (
            !focused && <KbdHint>Ctrl+K</KbdHint>
          )}
        </SearchWrap>

        <ControlsGroup>
          <AccentButton type="button" onClick={onOpenIntake} disabled={!onOpenIntake}>
            <Plus size={14} />
            入库
          </AccentButton>

          <SortSelect
            value={sortOrder}
            onChange={(e) => setSortOrder(e.target.value as SortOrder)}
            aria-label="排序方式"
            title="排序方式"
          >
            {SORT_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </SortSelect>

          <SegGroup role="group" aria-label="视图模式">
            <SegBtn
              type="button"
              $active={viewMode === 'grid'}
              onClick={() => setViewMode('grid')}
              aria-label="封面网格"
              title="封面网格"
            >
              <LayoutGrid size={14} />
            </SegBtn>
            <SegBtn
              type="button"
              $active={viewMode === 'list'}
              onClick={() => setViewMode('list')}
              aria-label="紧凑列表"
              title="紧凑列表"
            >
              <List size={14} />
            </SegBtn>
          </SegGroup>

          <ZoomWrap $disabled={viewMode !== 'grid'} title={`卡片宽度 ${cardWidth}px`}>
            <RangeInput
              min={CARD_WIDTH_MIN}
              max={CARD_WIDTH_MAX}
              step={4}
              value={cardWidth}
              onChange={(e) => setCardWidth(Number(e.target.value))}
              aria-label="封面缩放"
            />
          </ZoomWrap>

          <IconToggleBtn
            type="button"
            $active={stripOpen}
            onClick={() => setStripOpen((v) => !v)}
            aria-label={stripOpen ? '收起快捷筛选' : '展开快捷筛选'}
            title={stripOpen ? '收起快捷筛选' : '展开快捷筛选'}
          >
            <SlidersHorizontal size={14} />
            {!stripOpen && hasAnyQuickFilter && <ActiveDot aria-hidden />}
          </IconToggleBtn>

          <IconToggleBtn
            type="button"
            $active={inspectorOpen}
            onClick={toggleInspector}
            aria-label={inspectorOpen ? '收起右侧检视栏' : '展开右侧检视栏'}
            title={inspectorOpen ? '收起右侧检视栏' : '展开右侧检视栏'}
          >
            {inspectorOpen ? <PanelRightClose size={15} /> : <PanelRight size={15} />}
            {activeDownloads > 0 && <CountBadge>{activeDownloads}</CountBadge>}
          </IconToggleBtn>
        </ControlsGroup>
      </MainRow>

      {queryError && (
        <QueryErrorRow role="alert">
          <AlertCircle size={13} aria-hidden />
          <span>查询语法错误：{queryError}</span>
        </QueryErrorRow>
      )}

      {stripOpen && (
        <PillStrip aria-label="快捷筛选">
          <Pill
            type="button"
            $active={allAgeActive}
            onClick={() => setQuery(toggleQueryToken(query, 'age:all'))}
          >
            <ShieldCheck size={12} />
            全年龄
          </Pill>

          <Pill type="button" $active={hideAdult} onClick={toggleHideAdult}>
            <EyeOff size={12} />
            隐藏 R-18
          </Pill>

          <Pill
            type="button"
            $active={quickFilter === 'missing'}
            $tone="warn"
            onClick={() => setQuickFilter(quickFilter === 'missing' ? 'all' : 'missing')}
          >
            缺三件套
            {missingCount > 0 && <span className="cnt">{missingCount}</span>}
          </Pill>

          <Pill
            type="button"
            $active={quickFilter === 'unindexed'}
            onClick={() => setQuickFilter(quickFilter === 'unindexed' ? 'all' : 'unindexed')}
          >
            待补齐
            {unindexedCount > 0 && <span className="cnt">{unindexedCount}</span>}
          </Pill>

          {categoryFilter && (
            <Pill type="button" $active onClick={() => setCategoryFilter(null)}>
              类目：{categoryFilter}
              <X size={11} />
            </Pill>
          )}

          {topTags.length > 0 && (
            <>
              <StripDivider aria-hidden />
              {topTags.map(([tag, count]) => {
                const token = formatTagToken(tag);
                const active = hasQueryToken(query, token);
                return (
                  <Pill
                    key={tag}
                    type="button"
                    $active={active}
                    onClick={() => setQuery(toggleQueryToken(query, token))}
                    title={`切换筛选 ${token}`}
                  >
                    #{tag}
                    <span className="cnt">{count}</span>
                  </Pill>
                );
              })}
            </>
          )}

          {filteredCount !== undefined && (
            <CountMeta>
              {filteredCount} / {items.length} 件
            </CountMeta>
          )}
        </PillStrip>
      )}
    </Bar>
  );
}
