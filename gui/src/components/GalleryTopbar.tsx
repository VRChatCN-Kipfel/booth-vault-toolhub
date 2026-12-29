import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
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
import { useEscapeLayer } from '../hooks/useEscapeLayer';
import { usePreferences } from '../store/preferences';

import {
  completionCanPin,
  displayFromSource,
  hasFieldToken,
  isImeEvent,
  pinFieldAt,
  projectText,
  reconcilePins,
  removeFieldToken,
  replaceCompletion,
  replaceVisibleText,
  sourceFromDisplay,
  toggleFieldToken,
  type QueryChip,
} from '../lib/queryChips';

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

type SyntaxKey =
  | 'and'
  | 'or'
  | 'exclude'
  | 'name'
  | 'shop'
  | 'cat'
  | 'sub'
  | 'tag'
  | 'desc'
  | 'age'
  | 'id'
  | 'ext'
  | 'status'
  | 'phrase'
  | 'group';

interface SyntaxTip {
  key: SyntaxKey;
  example: string;
  insert: string;
}

const SYNTAX_TIPS: SyntaxTip[] = [
  { key: 'and', example: 'term1 term2', insert: ' ' },
  { key: 'or', example: 'term1 OR term2', insert: 'OR ' },
  { key: 'exclude', example: '-term', insert: '-' },
  { key: 'name', example: 'name:振袖', insert: 'name:' },
  { key: 'shop', example: 'shop:Memem', insert: 'shop:' },
  { key: 'cat', example: 'cat:3Dモデル', insert: 'cat:' },
  { key: 'sub', example: 'sub:3D衣装', insert: 'sub:' },
  { key: 'tag', example: 'tag:キプフェル', insert: 'tag:' },
  { key: 'desc', example: 'desc:lilToon', insert: 'desc:' },
  { key: 'age', example: 'age:all / age:adult', insert: 'age:all' },
  { key: 'id', example: 'id:9502788', insert: 'id:' },
  { key: 'ext', example: 'ext:unitypackage', insert: 'ext:' },
  { key: 'status', example: 'status:ok / missing / unindexed', insert: 'status:' },
  { key: 'phrase', example: '"white make up"', insert: '""' },
  { key: 'group', example: 'A -(B OR C)', insert: '-()' },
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
  top: calc(100% + var(--bvt-s2));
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
  padding: var(--bvt-s1) var(--bvt-s2) var(--bvt-s2);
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
  padding: var(--bvt-s1) var(--bvt-s2);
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
    font-size: var(--bvt-fz-xs);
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
  padding: var(--bvt-s2);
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
    gap: var(--bvt-s2);
    min-width: 0;
  }

  .kind {
    flex: none;
    padding: 1px var(--bvt-s1);
    border-radius: var(--bvt-radius-sm);
    background: var(--bvt-surface2);
    color: var(--bvt-text3);
    font-family: var(--bvt-mono);
    font-size: var(--bvt-fz-xs);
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

const QueryChipList = styled.div`
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  padding-top: 2px;
`;

const QueryChip = styled.div`
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: min(280px, 80vw);
  height: 24px;
  padding: 0 var(--bvt-s1) 0 var(--bvt-s2);
  border: 1px solid color-mix(in srgb, var(--bvt-accent) 50%, var(--bvt-border));
  border-radius: var(--bvt-pill);
  background: var(--bvt-accent-light);
  color: var(--bvt-accent-deep);
  font-size: var(--bvt-fz-xs);
  cursor: pointer;

  .label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .field {
    opacity: 0.72;
    font-family: var(--bvt-mono);
  }

  &:hover {
    border-color: var(--bvt-accent);
    background: color-mix(in srgb, var(--bvt-accent-light) 82%, var(--bvt-surface));
  }
`;

const QueryChipRestore = styled.button`
  display: inline-flex;
  min-width: 0;
  align-items: center;
  gap: 4px;
  border: 0;
  background: transparent;
  color: inherit;
  font-size: inherit;
  cursor: pointer;

  .label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
`;

const QueryChipRemove = styled.button`
  display: inline-flex;
  width: 16px;
  height: 16px;
  flex: none;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: var(--bvt-pill);
  background: transparent;
  color: inherit;
  cursor: pointer;

  &:hover {
    background: color-mix(in srgb, var(--bvt-accent) 16%, transparent);
  }
`;

const KbdHint = styled.kbd`
  flex: none;
  padding: 1px var(--bvt-s1);
  border-radius: var(--bvt-radius-sm);
  border: 1px solid var(--bvt-border);
  background: var(--bvt-surface2);
  color: var(--bvt-text3);
  font-family: var(--bvt-mono);
  font-size: var(--bvt-fz-xs);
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
  gap: var(--bvt-s2);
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
  gap: var(--bvt-s1);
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
  font-size: var(--bvt-fz-xs);
  font-weight: 600;
  line-height: 16px;
  text-align: center;
  font-variant-numeric: tabular-nums;
`;

const QueryErrorRow = styled.div`
  display: flex;
  align-items: center;
  gap: var(--bvt-s2);
  font-size: var(--bvt-fz-xs);
  color: var(--bvt-danger);
  line-height: 1.4;
`;

const PillStrip = styled.div`
  display: flex;
  align-items: center;
  gap: var(--bvt-s2);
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
  padding: 0 var(--bvt-s3);
  display: inline-flex;
  align-items: center;
  gap: var(--bvt-s1);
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
  const { t } = useTranslation('gallery');
  const anchorRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [stripOpen, setStripOpen] = useState(true);
  const [focused, setFocused] = useState(false);
  const [syntaxOpen, setSyntaxOpen] = useState(false);
  const [completions, setCompletions] = useState<CompletionItem[]>([]);
  const [compIndex, setCompIndex] = useState(0);
  const [cursorPos, setCursorPos] = useState(0);
  const [queryChips, setQueryChips] = useState<QueryChip[]>([]);
  const composingRef = useRef(false);
  const latestQueryRef = useRef({ query: '', chips: queryChips });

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
  const setHideAdult = usePreferences((s) => s.setHideAdult);
  const setQuickFilter = useVaultStore((s) => s.setQuickFilter);
  const toggleInspector = useVaultStore((s) => s.toggleInspector);
  latestQueryRef.current = { query, chips: queryChips };
  const visibleQuery = useMemo(() => projectText(query, queryChips), [query, queryChips]);
  const closePopover = useCallback(() => {
    setSyntaxOpen(false);
    setCompletions([]);
  }, []);
  useEscapeLayer('popover', syntaxOpen || completions.length > 0, closePopover);

  const focusInput = useCallback((sourcePos: number, source: string, pins: QueryChip[]) => {
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      const next = displayFromSource(sourcePos, source, pins);
      el.focus();
      el.setSelectionRange(next, next);
      setCursorPos(sourcePos);
    });
  }, []);

  const restoreChip = useCallback((chip: QueryChip) => {
    const next = queryChips.filter((entry) => entry.id !== chip.id);
    setQueryChips(next);
    closePopover();
    const previousSpace = /\s/.test(query[chip.start - 1] ?? '');
    focusInput(chip.start + (previousSpace ? 0 : 1), query, next);
  }, [queryChips, closePopover, focusInput, query]);

  const removeChip = useCallback((chip: QueryChip) => {
    setQuery(removeFieldToken(query, chip));
    setQueryChips((current) => current.filter((entry) => entry.id !== chip.id));
    closePopover();
  }, [closePopover, query, setQuery]);

  useEffect(() => {
    setQueryChips((current) => {
      const next = reconcilePins(query, current);
      return next.length === current.length && next.every((pin, i) => pin.id === current[i]?.id)
        ? current
        : next;
    });
  }, [query]);

  const activeDownloads = useTaskStore((s) => {
    let n = 0;
    for (const t of Object.values(s.tasks)) {
      if (isDownloadKind(t.kind) && t.status === 'running') n += 1;
    }
    return n;
  });

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented || isImeEvent(e) ||
        (document.body.dataset.dragging !== undefined && document.body.dataset.dragging !== 'false') ||
        document.body.classList.contains('driver-active') ||
        document.querySelector('[aria-modal="true"]')
      ) return;
      const isCtrlK = (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k';
      const isSlash = e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !isEditableTarget(e.target);
      if (isCtrlK || isSlash) {
        e.preventDefault();
        const input = inputRef.current;
        if (!input) return;
        input.focus();
        if (visibleQuery) {
          if (queryChips.length === 0) input.select();
          else input.setSelectionRange(visibleQuery.length, visibleQuery.length);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [visibleQuery, queryChips.length]);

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
    const trimmed = visibleQuery.trim();
    if (!trimmed) {
      setCompletions([]);
      return;
    }
    let cancelled = false;
    const tid = window.setTimeout(() => {
      const byteOffset = utf8ByteOffset(query, cursorPos);
      const requestQuery = query;
      const requestCursor = cursorPos;
      void invoke<CompletionItem[]>('vault_suggest_completions', {
        base: base ?? null,
        input: query,
        cursor: byteOffset,
        limit: 10,
      })
        .then((res) => {
          const latest = latestQueryRef.current;
          const latestCursor = sourceFromDisplay(
            inputRef.current?.selectionStart ?? 0,
            latest.query,
            latest.chips,
          );
          if (cancelled || latest.query !== requestQuery || latestCursor !== requestCursor) return;
          setCompletions(res.filter((item) => !completionCanPin(item) || item.kind !== 'field'));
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
  }, [focused, syntaxOpen, visibleQuery, query, cursorPos, base]);

  const applyCompletion = useCallback(
    (item: CompletionItem) => {
      const pos = inputRef.current?.selectionStart ?? query.length;
      const cursor = sourceFromDisplay(pos, query, queryChips);
      const result = replaceCompletion(query, cursor, item);
      const nextPins = result.chip
        ? [...queryChips.filter((pin) => pin.end <= result.chip!.start || pin.start >= result.chip!.end), result.chip]
            .sort((a, b) => a.start - b.start)
        : reconcilePins(result.query, queryChips);
      setQuery(result.query);
      setQueryChips(nextPins);
      setCompletions([]);
      focusInput(result.cursor, result.query, nextPins);
    },
    [query, queryChips, setQuery, focusInput],
  );

  const pinAtCursor = useCallback(() => {
    const el = inputRef.current;
    if (!el) return false;
    const cursor = sourceFromDisplay(el.selectionStart ?? visibleQuery.length, query, queryChips);
    const next = pinFieldAt(query, queryChips, cursor);
    if (!next) return false;
    setQueryChips(next);
    closePopover();
    focusInput(cursor, query, next);
    return true;
  }, [visibleQuery, query, queryChips, closePopover, focusInput]);

  const insertSyntaxSnippet = useCallback(
    (snippet: string) => {
      const trimmed = query.trim();
      const next = trimmed ? `${trimmed} ${snippet}` : snippet;
      const nextPins = reconcilePins(next, queryChips);
      setQuery(next);
      setQueryChips(nextPins);
      setSyntaxOpen(false);
      const pos = snippet === '""' || snippet === '-()' ? next.length - 1 : next.length;
      focusInput(pos, next, nextPins);
    },
    [query, queryChips, setQuery, focusInput],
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

  const allAgeActive = hasFieldToken(query, 'age:all');
  const hasAnyQuickFilter =
    allAgeActive || hideAdult || quickFilter !== 'all' || categoryFilter !== null;

  return (
    <Bar className={className ? `bvt-glass ${className}` : 'bvt-glass'}>
      <MainRow>
        <SearchAnchor ref={anchorRef}>
          <SearchWrap data-tour="search-bar" $invalid={Boolean(queryError)}>
            <Search size={14} className="search-icon" aria-hidden />
            <SearchInput
              ref={inputRef}
              type="text"
              value={visibleQuery}
              onChange={(e) => {
                const result = replaceVisibleText(
                  query,
                  queryChips,
                  visibleQuery,
                  e.target.value,
                  e.target.selectionEnd ?? e.target.value.length,
                );
                setQuery(result.query);
                setQueryChips(result.pins);
                setCursorPos(result.cursor);
                requestAnimationFrame(() => {
                  const el = inputRef.current;
                  if (!el) return;
                  const next = displayFromSource(result.cursor, result.query, result.pins);
                  el.setSelectionRange(next, next);
                });
                if (syntaxOpen) setSyntaxOpen(false);
              }}
              onCompositionStart={() => {
                composingRef.current = true;
              }}
              onCompositionEnd={() => {
                composingRef.current = false;
              }}
              onSelect={(e) => {
                const el = e.currentTarget;
                setCursorPos(sourceFromDisplay(el.selectionStart ?? el.value.length, query, queryChips));
              }}
              onFocus={(e) => {
                setFocused(true);
                setCursorPos(sourceFromDisplay(
                  e.currentTarget.selectionStart ?? e.currentTarget.value.length,
                  query,
                  queryChips,
                ));
              }}
              onBlur={() => setFocused(false)}
              onKeyDown={(e) => {
                if (composingRef.current || isImeEvent(e)) return;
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
                if (e.key === 'Tab' || (e.key === 'Enter' && !e.ctrlKey && !e.metaKey && !e.altKey)) {
                  if (pinAtCursor()) {
                    e.preventDefault();
                    return;
                  }
                }
                if (e.key === 'Backspace' && e.currentTarget.selectionStart === 0 &&
                  e.currentTarget.selectionEnd === 0 && !e.ctrlKey && !e.metaKey && !e.altKey) {
                  const last = queryChips[queryChips.length - 1];
                  if (last) {
                    e.preventDefault();
                    restoreChip(last);
                    return;
                  }
                }
                if (e.key === 'Escape') {
                  if (syntaxOpen || completions.length > 0) return;
                  if (visibleQuery) {
                    e.stopPropagation();
                    setQuery('');
                    setQueryChips([]);
                  } else {
                    e.currentTarget.blur();
                  }
                }
              }}
              placeholder={t('topbar.searchPlaceholder')}
              aria-label={t('topbar.searchAria')}
              aria-invalid={Boolean(queryError)}
            />
            {visibleQuery ? (
              <ClearBtn
                type="button"
                onClick={() => {
                  setQuery('');
                  setQueryChips([]);
                  setCompletions([]);
                  inputRef.current?.focus();
                }}
                aria-label={t('topbar.clearSearch')}
                title={t('topbar.clearSearch')}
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
              aria-label={t('topbar.syntaxHelp')}
              title={t('topbar.syntaxHelp')}
            >
              <Info size={14} />
            </HelpBtn>
          </SearchWrap>

          {queryChips.length > 0 && (
            <QueryChipList aria-label={t('topbar.pinnedChipsAria')}>
              {queryChips.map((chip) => (
                <QueryChip
                  key={chip.id}
                  title={t('topbar.chipTitle', { token: chip.token })}
                >
                  <QueryChipRestore
                    type="button"
                    onClick={() => restoreChip(chip)}
                    aria-label={t('topbar.chipRestoreAria', { token: chip.token })}
                  >
                    <span className="label">
                      <span className="field">{chip.negated ? `-${chip.field}` : chip.field}:</span>
                      {chip.value}
                    </span>
                  </QueryChipRestore>
                  <QueryChipRemove
                    type="button"
                    onClick={() => removeChip(chip)}
                    aria-label={t('topbar.chipRemoveAria', { token: chip.token })}
                    title={t('topbar.chipRemoveTitle')}
                  >
                    <X size={11} aria-hidden />
                  </QueryChipRemove>
                </QueryChip>
              ))}
            </QueryChipList>
          )}

          {syntaxOpen && (
            <GlassPopover role="dialog" data-bvt-popover="true" aria-label={t('topbar.syntaxHelp')}>
              <PopoverHead>
                <span>{t('topbar.syntaxHeader')}</span>
                <span>{t('topbar.syntaxClose')}</span>
              </PopoverHead>
              {SYNTAX_TIPS.map((tip) => (
                <SyntaxRow
                  key={tip.key}
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => insertSyntaxSnippet(tip.insert)}
                >
                  <span className="lbl">{t(`syntax.${tip.key}.label`)}</span>
                  <span className="code">{tip.example}</span>
                  <span className="hint">{t(`syntax.${tip.key}.hint`, { defaultValue: '' })}</span>
                </SyntaxRow>
              ))}
            </GlassPopover>
          )}

          {!syntaxOpen && completions.length > 0 && (
            <GlassPopover role="listbox" data-bvt-popover="true" aria-label={t('topbar.completionsAria')}>
              <PopoverHead>
                <span>{t('topbar.completionsHeader')}</span>
                <span>{t('topbar.completionsCount', { count: completions.length })}</span>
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
          <AccentButton type="button" data-tour="intake" onClick={onOpenIntake} disabled={!onOpenIntake}>
            <Plus size={14} />
            {t('topbar.intake')}
          </AccentButton>

          {onRefresh && (
            <IconToggleBtn
              type="button"
              onClick={onRefresh}
              disabled={migrationRunning}
              aria-label={t('topbar.rescanAria')}
              title={t('topbar.rescanTitle')}
            >
              <RefreshCw size={14} />
            </IconToggleBtn>
          )}

          <SortSelect
            value={sortOrder}
            onChange={(e) => setSortOrder(e.target.value as SortOrder)}
            aria-label={t('topbar.sortAria')}
            title={t('topbar.sortAria')}
          >
            {SORT_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {t(`sort.${opt.value}`)}
              </option>
            ))}
          </SortSelect>

          <SegGroup role="group" aria-label={t('topbar.viewModeAria')}>
            <SegBtn
              type="button"
              $active={viewMode === 'grid'}
              onClick={() => setViewMode('grid')}
              aria-label={t('topbar.viewGrid')}
              title={t('topbar.viewGrid')}
            >
              <LayoutGrid size={14} />
            </SegBtn>
            <SegBtn
              type="button"
              $active={viewMode === 'list'}
              onClick={() => setViewMode('list')}
              aria-label={t('topbar.viewList')}
              title={t('topbar.viewList')}
            >
              <List size={14} />
            </SegBtn>
          </SegGroup>

          <ZoomWrap $disabled={viewMode !== 'grid'} title={t('topbar.cardWidthTitle', { width: cardWidth })}>
            <RangeInput
              min={CARD_WIDTH_MIN}
              max={CARD_WIDTH_MAX}
              step={4}
              value={cardWidth}
              onChange={(e) => setCardWidth(Number(e.target.value))}
              aria-label={t('topbar.cardZoomAria')}
            />
          </ZoomWrap>

          <IconToggleBtn
            type="button"
            $active={stripOpen}
            onClick={() => setStripOpen((v) => !v)}
            aria-label={stripOpen ? t('topbar.collapseFilters') : t('topbar.expandFilters')}
            title={stripOpen ? t('topbar.collapseFilters') : t('topbar.expandFilters')}
          >
            <SlidersHorizontal size={14} />
            {!stripOpen && hasAnyQuickFilter && <ActiveDot aria-hidden />}
          </IconToggleBtn>

          <IconToggleBtn
            type="button"
            $active={inspectorOpen}
            onClick={toggleInspector}
            aria-label={inspectorOpen ? t('topbar.collapseInspector') : t('topbar.expandInspector')}
            title={inspectorOpen ? t('topbar.collapseInspector') : t('topbar.expandInspector')}
          >
            {inspectorOpen ? <PanelRightClose size={15} /> : <PanelRight size={15} />}
            {activeDownloads > 0 && <CountBadge>{activeDownloads}</CountBadge>}
          </IconToggleBtn>
        </ControlsGroup>
      </MainRow>

      {queryError && (
        <QueryErrorRow role="alert">
          <AlertCircle size={13} aria-hidden />
          <span>{t('topbar.queryError', { error: queryError })}</span>
        </QueryErrorRow>
      )}

      {stripOpen && (
        <PillStrip aria-label={t('topbar.quickFiltersAria')}>
          <Pill
            type="button"
            $active={allAgeActive}
            onClick={() => setQuery(toggleFieldToken(query, 'age:all'))}
          >
            <ShieldCheck size={12} />
            {t('topbar.filterAllAges')}
          </Pill>

          <Pill type="button" $active={hideAdult} onClick={() => setHideAdult(!hideAdult)}>
            <EyeOff size={12} />
            {t('topbar.filterHideAdult')}
          </Pill>

          <Pill
            type="button"
            $active={quickFilter === 'missing'}
            $tone="warn"
            onClick={() => setQuickFilter(quickFilter === 'missing' ? 'all' : 'missing')}
          >
            {t('topbar.filterMissing')}
            {missingCount > 0 && <span className="cnt">{missingCount}</span>}
          </Pill>

          <Pill
            type="button"
            $active={quickFilter === 'unindexed'}
            onClick={() => setQuickFilter(quickFilter === 'unindexed' ? 'all' : 'unindexed')}
          >
            {t('topbar.filterUnindexed')}
            {unindexedCount > 0 && <span className="cnt">{unindexedCount}</span>}
          </Pill>

          {categoryFilter && (
            <Pill type="button" $active onClick={() => setCategoryFilter(null)}>
              {t('topbar.filterCategory', { category: categoryFilter })}
              <X size={11} />
            </Pill>
          )}

          {topTags.length > 0 && (
            <>
              <StripDivider aria-hidden />
              {topTags.map(([tag, count]) => {
                const token = formatTagToken(tag);
                const active = hasFieldToken(query, token);
                return (
                  <Pill
                    key={tag}
                    type="button"
                    $active={active}
                    onClick={() => setQuery(toggleFieldToken(query, token))}
                    title={t('topbar.tagToggleTitle', { token })}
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
              {t('topbar.filteredCount', { filtered: filteredCount, total: items.length })}
            </CountMeta>
          )}
        </PillStrip>
      )}
    </Bar>
  );
}
