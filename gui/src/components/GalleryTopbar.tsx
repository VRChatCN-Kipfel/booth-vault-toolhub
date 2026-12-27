import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import styled, { keyframes } from 'styled-components';
import { invoke } from '@tauri-apps/api/core';
import {
  AlertCircle,
  EyeOff,
  Info,
  LayoutGrid,
  List,
  PanelRight,
  PanelRightClose,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { AccentButton, RangeInput } from './ui';
import { glassSurface } from '../theme/global';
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
  base?: string | null;
  onOpenIntake?: () => void;
  onRefresh?: () => void;
  filteredCount?: number;
  className?: string;
}

interface CompletionItem {
  kind: string;
  value: string;
  label: string;
  count: number;
  insert_text: string;
}

interface SyntaxTip {
  label: string;
  example: string;
  insert: string;
  hint?: string;
}

const SYNTAX_TIPS: SyntaxTip[] = [
  { label: '与 (AND)', example: 'term1 term2', insert: ' ', hint: '空格默认且' },
  { label: '或 (OR)', example: 'term1 OR term2', insert: 'OR ', hint: '必须大写 OR' },
  { label: '排除', example: '-term', insert: '-' },
  { label: '商品名', example: 'name:振袖', insert: 'name:' },
  { label: '店铺名', example: 'shop:Memem', insert: 'shop:' },
  { label: '分类', example: 'cat:3Dモデル', insert: 'cat:', hint: '支持中文/日文/自定义' },
  { label: '小类', example: 'sub:3D衣装', insert: 'sub:' },
  { label: '标签', example: 'tag:キプフェル', insert: 'tag:' },
  { label: '简介', example: 'desc:lilToon', insert: 'desc:' },
  { label: '年龄分级', example: 'age:all / age:adult', insert: 'age:all' },
  { label: '商品 ID', example: 'id:9502788', insert: 'id:' },
  { label: '文件格式', example: 'ext:unitypackage', insert: 'ext:' },
  { label: '库健康状态', example: 'status:ok / missing / unindexed', insert: 'status:' },
  { label: '含空格短语', example: '"white make up"', insert: '""' },
  { label: '括号组合', example: 'A -(B OR C)', insert: '-()' },
];

const popoverIn = keyframes`
  from {
    opacity: 0;
    transform: translateY(-4px) scale(0.98);
  }
  to {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
`;

function replaceTokenAtCursor(
  input: string,
  cursor: number,
  insertText: string,
): { next: string; nextCursor: number } {
  const safeCursor = Math.max(0, Math.min(cursor, input.length));
  let start = safeCursor;
  while (start > 0 && !/\s|\(|\)/.test(input[start - 1])) start -= 1;
  let end = safeCursor;
  while (end < input.length && !/\s|\(|\)/.test(input[end])) end += 1;
  const suffix = insertText.endsWith(':') ? '' : ' ';
  const next = `${input.slice(0, start)}${insertText}${suffix}${input.slice(end)}`;
  return { next, nextCursor: start + insertText.length + suffix.length };
}

function utf8ByteOffset(str: string, charIndex: number): number {
  return new TextEncoder().encode(str.slice(0, charIndex)).length;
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

const SearchAnchor = styled.div`
  position: relative;
  flex: 1 1 240px;
  min-width: 190px;
`;

const SearchWrap = styled.div<{ $invalid: boolean }>`
  position: relative;
  width: 100%;
  display: flex;
  align-items: center;
  height: var(--bvt-h-ctl);
  background: color-mix(in srgb, var(--bvt-input-bg) 86%, transparent);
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

const HelpBtn = styled.button<{ $active: boolean }>`
  flex: none;
  width: 22px;
  height: 22px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: var(--bvt-radius-sm);
  background: ${({ $active }) => ($active ? 'var(--bvt-accent-light)' : 'transparent')};
  color: ${({ $active }) => ($active ? 'var(--bvt-accent-deep)' : 'var(--bvt-text3)')};
  cursor: pointer;
  transition: background-color 0.14s var(--bvt-ease), color 0.14s var(--bvt-ease);

  &:hover {
    background: var(--bvt-hover);
    color: var(--bvt-text);
  }
`;

const GlassPopover = styled.div`
  ${glassSurface}
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  z-index: var(--bvt-z-popover, 80);
  min-width: min(440px, 92vw);
  max-width: min(520px, 94vw);
  max-height: min(460px, 68vh);
  overflow-y: auto;
  border-radius: var(--bvt-radius-overlay, 12px);
  box-shadow: var(--bvt-shadow-2);
  padding: var(--bvt-s2);
  transform-origin: top left;
  animation: ${popoverIn} calc(150ms / var(--bvt-anim)) var(--bvt-ease-out);
`;

const PopoverHead = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px var(--bvt-s2) 6px;
  font-size: var(--bvt-fz-xs);
  color: var(--bvt-text3);
  border-bottom: 1px solid var(--bvt-border2);
  margin-bottom: 4px;
`;

const SyntaxRow = styled.button`
  width: 100%;
  display: grid;
  grid-template-columns: 96px minmax(0, 1fr) auto;
  align-items: center;
  gap: var(--bvt-s2);
  padding: 5px var(--bvt-s2);
  border: none;
  border-radius: var(--bvt-radius-sm);
  background: transparent;
  text-align: left;
  cursor: pointer;
  transition: background-color 0.12s var(--bvt-ease);

  &:hover {
    background: var(--bvt-hover);
  }

  .lbl {
    font-size: var(--bvt-fz-xs);
    color: var(--bvt-text2);
    text-align: right;
  }

  .code {
    font-family: var(--bvt-mono);
    font-size: var(--bvt-fz-sm);
    color: var(--bvt-accent-deep);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .hint {
    font-size: 10px;
    color: var(--bvt-text3);
    white-space: nowrap;
  }
`;

const CompRow = styled.button<{ $active: boolean }>`
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--bvt-s2);
  padding: 6px var(--bvt-s2);
  border: none;
  border-radius: var(--bvt-radius-sm);
  background: ${({ $active }) => ($active ? 'var(--bvt-sel-bg)' : 'transparent')};
  color: ${({ $active }) => ($active ? 'var(--bvt-sel-text)' : 'var(--bvt-text)')};
  font-size: var(--bvt-fz-sm);
  text-align: left;
  cursor: pointer;

  &:hover {
    background: var(--bvt-hover);
  }

  .left {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }

  .kind {
    flex: none;
    padding: 1px 5px;
    border-radius: var(--bvt-radius-sm);
    background: var(--bvt-surface2);
    color: var(--bvt-text3);
    font-family: var(--bvt-mono);
    font-size: 10px;
  }

  .txt {
    font-family: var(--bvt-mono);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .cnt {
    flex: none;
    font-size: var(--bvt-fz-xs);
    color: var(--bvt-text3);
    font-variant-numeric: tabular-nums;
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

export function GalleryTopbar({
  base,
  onOpenIntake,
  onRefresh,
  filteredCount,
  className,
}: GalleryTopbarProps) {
  const anchorRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [stripOpen, setStripOpen] = useState(true);
  const [focused, setFocused] = useState(false);
  const [syntaxOpen, setSyntaxOpen] = useState(false);
  const [completions, setCompletions] = useState<CompletionItem[]>([]);
  const [compIndex, setCompIndex] = useState(0);
  const [cursorPos, setCursorPos] = useState(0);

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
  const migrationRunning = useVaultStore((s) => s.migration.running);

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

  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      if (anchorRef.current && !anchorRef.current.contains(e.target as Node)) {
        setSyntaxOpen(false);
        setCompletions([]);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    return () => window.removeEventListener('mousedown', onPointerDown);
  }, []);

  useEffect(() => {
    if (!focused || syntaxOpen) {
      setCompletions([]);
      return;
    }
    const trimmed = query.trim();
    if (!trimmed) {
      setCompletions([]);
      return;
    }
    let cancelled = false;
    const tid = window.setTimeout(() => {
      const byteOffset = utf8ByteOffset(query, cursorPos);
      void invoke<CompletionItem[]>('vault_suggest_completions', {
        base: base ?? null,
        input: query,
        cursor: byteOffset,
        limit: 10,
      })
        .then((res) => {
          if (cancelled) return;
          setCompletions(res);
          setCompIndex(0);
        })
        .catch(() => {
          if (!cancelled) setCompletions([]);
        });
    }, 80);
    return () => {
      cancelled = true;
      window.clearTimeout(tid);
    };
  }, [focused, syntaxOpen, query, cursorPos, base]);

  const applyCompletion = useCallback(
    (item: CompletionItem) => {
      const pos = inputRef.current?.selectionStart ?? query.length;
      const { next, nextCursor } = replaceTokenAtCursor(query, pos, item.insert_text);
      setQuery(next);
      setCompletions([]);
      requestAnimationFrame(() => {
        const el = inputRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(nextCursor, nextCursor);
        setCursorPos(nextCursor);
      });
    },
    [query, setQuery],
  );

  const insertSyntaxSnippet = useCallback(
    (snippet: string) => {
      const trimmed = query.trim();
      const next = trimmed ? `${trimmed} ${snippet}` : snippet;
      setQuery(next);
      setSyntaxOpen(false);
      requestAnimationFrame(() => {
        const el = inputRef.current;
        if (!el) return;
        el.focus();
        const pos = snippet === '""' || snippet === '-()' ? next.length - 1 : next.length;
        el.setSelectionRange(pos, pos);
        setCursorPos(pos);
      });
    },
    [query, setQuery],
  );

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
        <SearchAnchor ref={anchorRef}>
          <SearchWrap $invalid={Boolean(queryError)}>
            <Search size={14} className="search-icon" aria-hidden />
            <SearchInput
              ref={inputRef}
              type="text"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setCursorPos(e.target.selectionStart ?? e.target.value.length);
                if (syntaxOpen) setSyntaxOpen(false);
              }}
              onSelect={(e) => {
                const el = e.currentTarget;
                setCursorPos(el.selectionStart ?? el.value.length);
              }}
              onFocus={(e) => {
                setFocused(true);
                setCursorPos(e.currentTarget.selectionStart ?? e.currentTarget.value.length);
              }}
              onBlur={() => setFocused(false)}
              onKeyDown={(e) => {
                if (completions.length > 0) {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setCompIndex((i) => (i + 1) % completions.length);
                    return;
                  }
                  if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setCompIndex((i) => (i - 1 + completions.length) % completions.length);
                    return;
                  }
                  if (e.key === 'Tab' || e.key === 'Enter') {
                    e.preventDefault();
                    const picked = completions[compIndex];
                    if (picked) applyCompletion(picked);
                    return;
                  }
                }
                if (e.key === 'Escape') {
                  if (syntaxOpen) {
                    e.stopPropagation();
                    setSyntaxOpen(false);
                  } else if (completions.length > 0) {
                    e.stopPropagation();
                    setCompletions([]);
                  } else if (query) {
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
                  setCompletions([]);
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
            <HelpBtn
              type="button"
              $active={syntaxOpen}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setSyntaxOpen((v) => !v);
                setCompletions([]);
              }}
              aria-label="搜索语法速查"
              title="搜索语法速查"
            >
              <Info size={14} />
            </HelpBtn>
          </SearchWrap>

          {syntaxOpen && (
            <GlassPopover role="dialog" aria-label="搜索语法速查">
              <PopoverHead>
                <span>结构化搜索语法（点击示例可直接填入）</span>
                <span>Esc 关闭</span>
              </PopoverHead>
              {SYNTAX_TIPS.map((tip) => (
                <SyntaxRow
                  key={tip.label}
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => insertSyntaxSnippet(tip.insert)}
                >
                  <span className="lbl">{tip.label}</span>
                  <span className="code">{tip.example}</span>
                  <span className="hint">{tip.hint ?? ''}</span>
                </SyntaxRow>
              ))}
            </GlassPopover>
          )}

          {!syntaxOpen && completions.length > 0 && (
            <GlassPopover role="listbox" aria-label="搜索建议">
              <PopoverHead>
                <span>候选补全（↑↓ 选择 · Tab / Enter 填入）</span>
                <span>{completions.length} 项</span>
              </PopoverHead>
              {completions.map((c, idx) => (
                <CompRow
                  key={`${c.kind}:${c.value}`}
                  type="button"
                  $active={idx === compIndex}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    applyCompletion(c);
                  }}
                  onMouseEnter={() => setCompIndex(idx)}
                >
                  <span className="left">
                    <span className="kind">{c.kind}</span>
                    <span className="txt">{c.label}</span>
                  </span>
                  <span className="cnt">{c.count}</span>
                </CompRow>
              ))}
            </GlassPopover>
          )}
        </SearchAnchor>

        <ControlsGroup>
          <AccentButton type="button" onClick={onOpenIntake} disabled={!onOpenIntake}>
            <Plus size={14} />
            入库
          </AccentButton>

          {onRefresh && (
            <IconToggleBtn
              type="button"
              onClick={onRefresh}
              disabled={migrationRunning}
              aria-label="重扫本地目录索引"
              title="重扫本地目录索引（刷新封面、体积与三件套状态）"
            >
              <RefreshCw size={14} />
            </IconToggleBtn>
          )}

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
