import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import styled, { css, keyframes } from 'styled-components';
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual';
import { useDndMonitor, useDraggable } from '@dnd-kit/core';
import { openUrl } from '@tauri-apps/plugin-opener';
import {
  AlertTriangle,
  ExternalLink,
  FolderOpen,
  ImageOff,
  PanelRight,
  RotateCw,
} from 'lucide-react';
import { AccentButton, EmptyState, SecondaryButton } from './ui';
import { coverUrl } from '../lib/coverUrl';
import { boothItemUrl } from '../lib/booth';
import { openItemFolder } from '../lib/itemActions';
import { useAppConfigStore } from '../store/appConfigStore';
import { useListStore } from '../store/listStore';
import { openQuickLook } from '../store/quickLookStore';
import { useUiStore } from '../store/uiStore';
import {
  filterVaultItems,
  isItemOutdated,
  useVaultStore,
  type EffectiveItem,
} from '../store/vaultStore';
import { GalleryListRow, LIST_ROW_HEIGHT } from './GalleryListRow';

export interface GalleryGridProps {
  base?: string | null;
  topInset?: number;
  onRetry?: () => void;
  onItemDoubleClick?: (item: EffectiveItem) => void;
  onOpenIntake?: () => void;
}

const GRID_GAP = 16;
const GRID_PAD_X = 20;
const CARD_META_HEIGHT = 66;
const MAX_FLIP_NODES = 48;

const skeletonPulse = keyframes`
  0%, 100% { opacity: 0.45; }
  50% { opacity: 0.85; }
`;

const breatheHighlight = keyframes`
  0% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--bvt-accent) 0%, transparent); }
  25% { box-shadow: 0 0 0 4px color-mix(in srgb, var(--bvt-accent) 42%, transparent); }
  50% { box-shadow: 0 0 0 1px color-mix(in srgb, var(--bvt-accent) 18%, transparent); }
  75% { box-shadow: 0 0 0 4px color-mix(in srgb, var(--bvt-accent) 38%, transparent); }
  100% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--bvt-accent) 0%, transparent); }
`;

const Container = styled.div`
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
`;

const ErrorBanner = styled.div`
  flex: none;
  margin: var(--bvt-s3) ${GRID_PAD_X}px 0;
  padding: var(--bvt-s3) var(--bvt-s4);
  display: flex;
  align-items: center;
  gap: var(--bvt-s3);
  border-radius: var(--bvt-radius);
  border: 1px solid var(--bvt-danger);
  background: var(--bvt-danger-l);
  color: var(--bvt-danger);
  font-size: var(--bvt-fz-sm);

  .msg {
    flex: 1;
    min-width: 0;
    word-break: break-word;
  }
`;

const InfoStrip = styled.div`
  flex: none;
  margin: var(--bvt-s2) ${GRID_PAD_X}px 0;
  padding: 6px var(--bvt-s3);
  display: flex;
  align-items: center;
  gap: var(--bvt-s2);
  border-radius: var(--bvt-radius);
  border: 1px solid var(--bvt-border);
  background: var(--bvt-surface2);
  color: var(--bvt-text2);
  font-size: var(--bvt-fz-xs);
  font-variant-numeric: tabular-nums;
`;

const ScrollViewport = styled.div<{ $topInset: number }>`
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: calc(${({ $topInset }) => $topInset}px + var(--bvt-s4)) ${GRID_PAD_X}px var(--bvt-s6);
  outline: none;
`;

const VirtualCanvas = styled.div`
  position: relative;
  width: 100%;
`;

const VirtualGridRow = styled.div<{ $cols: number }>`
  position: absolute;
  top: 0;
  left: 0;
  width: 100%;
  display: grid;
  grid-template-columns: repeat(${({ $cols }) => $cols}, minmax(0, 1fr));
  gap: ${GRID_GAP}px;
`;

const HoverBar = styled.div`
  position: absolute;
  left: 8px;
  right: 8px;
  bottom: 8px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 5px 6px;
  border-radius: var(--bvt-radius);
  background: color-mix(in srgb, var(--bvt-surface) 88%, transparent);
  border: 1px solid var(--bvt-glass-edge);
  opacity: 0;
  transform: translateY(4px);
  pointer-events: none;
  transition: opacity calc(160ms / var(--bvt-anim)) var(--bvt-ease-out) 40ms,
    transform calc(160ms / var(--bvt-anim)) var(--bvt-ease-out) 40ms;
`;

const CardShell = styled.article<{
  $active: boolean;
  $selected: boolean;
  $highlight: boolean;
  $dragging: boolean;
}>`
  position: relative;
  display: flex;
  flex-direction: column;
  border-radius: var(--bvt-radius-card);
  background: var(--bvt-surface);
  border: 1px solid
    ${({ $active, $selected }) =>
      $active || $selected ? 'var(--bvt-accent)' : 'var(--bvt-border)'};
  box-shadow: ${({ $active, $selected }) =>
    $active
      ? '0 0 0 1px var(--bvt-accent)'
      : $selected
        ? '0 0 0 1px color-mix(in srgb, var(--bvt-accent) 60%, transparent)'
        : 'none'};
  overflow: hidden;
  cursor: pointer;
  opacity: ${({ $dragging }) => ($dragging ? 0.35 : 1)};
  will-change: transform;
  transition: transform calc(160ms / var(--bvt-anim)) var(--bvt-ease-out),
    border-color calc(140ms / var(--bvt-anim)) var(--bvt-ease-out),
    box-shadow calc(140ms / var(--bvt-anim)) var(--bvt-ease-out);

  ${({ $highlight }) =>
    $highlight &&
    css`
      animation: ${breatheHighlight} 1200ms ease-in-out 1;
    `}

  &:hover {
    transform: translateY(-2px);
    border-color: ${({ $active, $selected }) =>
      $active || $selected
        ? 'var(--bvt-accent)'
        : 'color-mix(in srgb, var(--bvt-text3) 55%, var(--bvt-border))'};
  }

  &:active {
    transform: scale(0.985);
    transition-duration: calc(80ms / var(--bvt-anim));
  }

  &:hover .bvt-cover-img {
    transform: scale(1.025);
  }

  &:hover ${HoverBar}, &:focus-within ${HoverBar} {
    opacity: 1;
    transform: translateY(0);
    pointer-events: auto;
  }
`;

const CoverBox = styled.div`
  position: relative;
  width: 100%;
  aspect-ratio: 1 / 1;
  background: var(--bvt-surface2);
  overflow: hidden;
`;

const CoverSkeleton = styled.div`
  position: absolute;
  inset: 0;
  background: var(--bvt-surface2);
  animation: ${skeletonPulse} 1.6s ease-in-out infinite;
`;

const CoverImg = styled.img<{ $loaded: boolean }>`
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
  opacity: ${({ $loaded }) => ($loaded ? 1 : 0)};
  transition: opacity calc(180ms / var(--bvt-anim)) var(--bvt-ease-out),
    transform calc(280ms / var(--bvt-anim)) var(--bvt-ease-out);
`;

const CoverPlaceholder = styled.div`
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  color: var(--bvt-text3);
  font-family: var(--bvt-mono);
  font-size: var(--bvt-fz-xs);
`;

const StatusDots = styled.div`
  position: absolute;
  top: 8px;
  right: 8px;
  display: flex;
  align-items: center;
  gap: 4px;
  pointer-events: none;
`;

const SemanticDot = styled.span<{ $tone: 'warn' | 'accent' | 'ok' }>`
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: ${({ $tone }) =>
    $tone === 'warn'
      ? 'var(--bvt-warn)'
      : $tone === 'accent'
        ? 'var(--bvt-accent)'
        : 'var(--bvt-success)'};
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--bvt-surface) 88%, transparent);
`;

const QuickIconBtn = styled.button`
  width: 26px;
  height: 26px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: var(--bvt-radius-sm);
  background: transparent;
  color: var(--bvt-text2);
  cursor: pointer;
  transition: background-color 0.14s var(--bvt-ease), color 0.14s var(--bvt-ease);

  &:hover {
    background: var(--bvt-hover);
    color: var(--bvt-text);
  }
`;

const CardMeta = styled.div`
  padding: 8px 10px 10px;
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-height: ${CARD_META_HEIGHT}px;
`;

const CardTitle = styled.div`
  font-size: var(--bvt-fz-sm);
  font-weight: 500;
  line-height: 1.38;
  color: var(--bvt-text);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
`;

const CardShop = styled.div`
  font-size: var(--bvt-fz-xs);
  color: var(--bvt-text3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`;

const ListHeader = styled.div`
  display: grid;
  grid-template-columns: 24px 86px minmax(140px, 1.8fr) minmax(90px, 1fr) 100px 76px 92px;
  align-items: center;
  gap: var(--bvt-s2);
  padding: 0 var(--bvt-s3) var(--bvt-s2);
  border-bottom: 1px solid var(--bvt-border);
  font-size: var(--bvt-fz-xs);
  font-weight: 600;
  color: var(--bvt-text3);
  margin-bottom: var(--bvt-s1);

  @media (max-width: 860px) {
    grid-template-columns: 20px 76px minmax(100px, 1fr) 70px 84px;
    .col-shop,
    .col-cat {
      display: none;
    }
  }
`;

const SkeletonGrid = styled.div<{ $cols: number }>`
  display: grid;
  grid-template-columns: repeat(${({ $cols }) => $cols}, minmax(0, 1fr));
  gap: ${GRID_GAP}px;
`;

const SkeletonCard = styled.div`
  border-radius: var(--bvt-radius-card);
  border: 1px solid var(--bvt-border2);
  background: var(--bvt-surface);
  overflow: hidden;

  .img {
    width: 100%;
    aspect-ratio: 1 / 1;
    background: var(--bvt-surface2);
    animation: ${skeletonPulse} 1.6s ease-in-out infinite;
  }
  .meta {
    padding: 10px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .line {
    height: 11px;
    border-radius: 4px;
    background: var(--bvt-surface2);
    animation: ${skeletonPulse} 1.6s ease-in-out infinite;
  }
  .line.short {
    width: 58%;
  }
`;

const EmptyActions = styled.div`
  margin-top: var(--bvt-s2);
  display: flex;
  justify-content: center;
  gap: var(--bvt-s2);
`;

const Marquee = styled.div`
  position: fixed;
  z-index: 10;
  pointer-events: none;
  border: 1px solid var(--bvt-accent);
  border-radius: var(--bvt-radius-sm);
  background: color-mix(in srgb, var(--bvt-accent) 12%, transparent);
`;

interface SelectionModifiers {
  toggle?: boolean;
  range?: boolean;
}

interface MarqueeState {
  pointerId: number;
  startX: number;
  startY: number;
  currentX: number;
  currentY: number;
  baseIds: string[];
  selecting: boolean;
}

interface MarqueeRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

function rangeIds(items: EffectiveItem[], from: number, to: number): string[] {
  const start = Math.max(0, Math.min(from, to));
  const end = Math.min(items.length - 1, Math.max(from, to));
  return items.slice(start, end + 1).map((item) => item.meta.item_id);
}

function marqueeRect(startX: number, startY: number, endX: number, endY: number): MarqueeRect {
  return {
    left: Math.min(startX, endX),
    top: Math.min(startY, endY),
    width: Math.abs(endX - startX),
    height: Math.abs(endY - startY),
  };
}

function isNativeDragActive(): boolean {
  const value = document.body.dataset.dragging;
  return value !== undefined && value !== 'false';
}

function isEditableTarget(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  return Boolean(el.closest('input, textarea, select, [contenteditable="true"], [role="textbox"]'));
}

function keyboardBlocked(e: KeyboardEvent): boolean {
  if (
    e.defaultPrevented ||
    e.isComposing ||
    e.keyCode === 229 ||
    isNativeDragActive() ||
    document.body.classList.contains('driver-active') ||
    document.querySelector('[aria-modal="true"]')
  ) {
    return true;
  }
  if (!(e.target instanceof Element)) return false;
  if (isEditableTarget(e.target)) return true;
  const item = e.target.closest('[data-gallery-item]');
  const control = e.target.closest('button, a, [role="button"], [role="menu"], [role="dialog"]');
  return control !== null && control !== item;
}

interface CardItemProps {
  item: EffectiveItem;
  active: boolean;
  selected: boolean;
  highlight: boolean;
  focusable: boolean;
  onSelect: (id: string, modifiers: SelectionModifiers) => void;
  onFocus: (id: string) => void;
  onDoubleClick?: (item: EffectiveItem) => void;
  onOpenFolder: (item: EffectiveItem) => void;
  onOpenBooth: (id: string) => void;
  onInspect: (id: string) => void;
}

const CoverCard = memo(function CoverCard({
  item,
  active,
  selected,
  highlight,
  focusable,
  onSelect,
  onFocus,
  onDoubleClick,
  onOpenFolder,
  onOpenBooth,
  onInspect,
}: CardItemProps) {
  const { t } = useTranslation(['gallery', 'common']);
  const imgRef = useRef<HTMLImageElement>(null);
  const cardRef = useRef<HTMLElement>(null);
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, isDragging } = useDraggable({
    id: item.meta.item_id,
    data: { item },
    attributes: {
      role: 'button',
      roleDescription: t('gallery:grid.dragRole'),
      tabIndex: focusable ? 0 : -1,
    },
  });
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);

  const itemId = item.meta.item_id;
  const coverVer = item.meta.modified_at;
  const src = useMemo(
    () => (item.meta.has_cover ? coverUrl(itemId, coverVer) : ''),
    [item.meta.has_cover, itemId, coverVer],
  );

  useEffect(() => {
    if (!isDragging) return;
    const frame = window.requestAnimationFrame(() => cardRef.current?.focus({ preventScroll: true }));
    return () => window.cancelAnimationFrame(frame);
  }, [isDragging]);

  useEffect(() => {
    setFailed(false);
    const img = imgRef.current;
    if (img && img.complete && img.naturalWidth > 0) {
      setLoaded(true);
    } else {
      setLoaded(false);
    }
  }, [src]);

  const missingCount = item.meta.missing_three_piece.length;
  const outdated = isItemOutdated(item);

  const handleClick = (e: MouseEvent<HTMLElement>) => {
    if (e.defaultPrevented || e.button !== 0) return;
    if (e.target instanceof Element && e.target.closest('button, a, input, textarea, select')) return;
    e.currentTarget.focus({ preventScroll: true });
    onSelect(itemId, {
      toggle: e.ctrlKey || e.metaKey,
      range: e.shiftKey,
    });
  };

  return (
    <CardShell
      ref={(node) => {
        cardRef.current = node;
        setNodeRef(node);
        setActivatorNodeRef(node);
      }}
      {...attributes}
      {...listeners}
      data-item-id={itemId}
      data-gallery-item={itemId}
      aria-label={t('gallery:grid.cardAria', {
        title: item.meta.title || itemId,
        shop: item.meta.shop_name || t('common:status.unknownShop'),
      })}
      aria-selected={selected}
      $active={active}
      $selected={selected}
      $highlight={highlight}
      $dragging={isDragging}
      onFocus={(e) => {
        if (e.target === e.currentTarget) onFocus(itemId);
      }}
      onClick={handleClick}
      onDoubleClick={(e) => {
        if (e.target instanceof Element && e.target.closest('button, a')) return;
        onDoubleClick?.(item);
      }}
    >
      <CoverBox>
        {src && !failed ? (
          <>
            {!loaded && <CoverSkeleton aria-hidden />}
            <CoverImg
              ref={imgRef}
              className="bvt-cover-img"
              src={src}
              alt={item.meta.title || itemId}
              loading="lazy"
              decoding="async"
              $loaded={loaded}
              onLoad={() => setLoaded(true)}
              onError={() => setFailed(true)}
            />
          </>
        ) : (
          <CoverPlaceholder>
            <ImageOff size={20} strokeWidth={1.6} aria-hidden />
            <span>#{itemId}</span>
          </CoverPlaceholder>
        )}

        {(missingCount > 0 || outdated) && (
          <StatusDots>
            {missingCount > 0 && (
              <SemanticDot
                $tone="warn"
                title={t('gallery:grid.missingThreePiece', {
                  items: item.meta.missing_three_piece.join(', '),
                })}
              />
            )}
            {outdated && <SemanticDot $tone="accent" title={t('gallery:grid.outdatedOrFree')} />}
          </StatusDots>
        )}

        <HoverBar onClick={(e) => e.stopPropagation()}>
          <QuickIconBtn
            type="button"
            onClick={() => onOpenFolder(item)}
            title={t('gallery:grid.openFolder')}
            aria-label={t('gallery:grid.openFolder')}
          >
            <FolderOpen size={14} />
          </QuickIconBtn>
          <QuickIconBtn
            type="button"
            onClick={() => onOpenBooth(itemId)}
            title={t('gallery:grid.openBooth')}
            aria-label={t('gallery:grid.openBooth')}
          >
            <ExternalLink size={14} />
          </QuickIconBtn>
          <QuickIconBtn
            type="button"
            onClick={() => onInspect(itemId)}
            title={t('gallery:grid.inspect')}
            aria-label={t('gallery:grid.inspect')}
          >
            <PanelRight size={14} />
          </QuickIconBtn>
        </HoverBar>
      </CoverBox>

      <CardMeta>
        <CardTitle title={item.meta.title || itemId}>{item.meta.title || itemId}</CardTitle>
        <CardShop title={item.meta.shop_name || t('common:status.unknownShop')}>
          {item.meta.shop_name || t('common:status.unknownShop')}
        </CardShop>
      </CardMeta>
    </CardShell>
  );
});

export function GalleryGrid({
  base,
  topInset = 0,
  onRetry,
  onItemDoubleClick,
  onOpenIntake,
}: GalleryGridProps) {
  const { t } = useTranslation(['gallery', 'common']);
  const scrollRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const [containerWidth, setContainerWidth] = useState(960);
  const [marquee, setMarquee] = useState<MarqueeState | null>(null);
  const pinnedRowRef = useRef<number | null>(null);
  const marqueeRef = useRef<MarqueeState | null>(null);
  const selectionAnchorRef = useRef<number | null>(null);
  const focusIdRef = useRef<string | null>(null);

  const setSelection = useVaultStore((s) => s.setSelection);

  const boothRoot = useAppConfigStore((s) => s.boothRoot);
  const defaultBoothRoot = useAppConfigStore((s) => s.defaultBoothRoot);
  const effectiveBase = base !== undefined ? base : boothRoot || defaultBoothRoot || null;

  const setStatus = useUiStore((s) => s.setStatus);

  const items = useVaultStore((s) => s.items);
  const loading = useVaultStore((s) => s.loading);
  const fallbackFromIndex = useVaultStore((s) => s.fallbackFromIndex);
  const error = useVaultStore((s) => s.error);
  const query = useVaultStore((s) => s.query);
  const sortOrder = useVaultStore((s) => s.sortOrder);
  const viewMode = useVaultStore((s) => s.viewMode);
  const cardWidth = useVaultStore((s) => s.cardWidth);
  const categoryFilter = useVaultStore((s) => s.categoryFilter);
  const hideAdult = useVaultStore((s) => s.hideAdult);
  const quickFilter = useVaultStore((s) => s.quickFilter);
  const activeId = useVaultStore((s) => s.activeId);
  const selectedIds = useVaultStore((s) => s.selectedIds);
  const highlightItemId = useVaultStore((s) => s.highlightItemId);
  const migration = useVaultStore((s) => s.migration);

  const loadItems = useVaultStore((s) => s.loadItems);
  const openInspector = useVaultStore((s) => s.openInspector);
  const setQuery = useVaultStore((s) => s.setQuery);
  const setCategoryFilter = useVaultStore((s) => s.setCategoryFilter);
  const setQuickFilter = useVaultStore((s) => s.setQuickFilter);

  const lists = useListStore((s) => s.lists);
  const activeListId = useListStore((s) => s.activeListId);

  const activeList = useMemo(
    () => (activeListId ? lists.find((l) => l.id === activeListId) ?? null : null),
    [lists, activeListId],
  );

  const manualItemIdsKey =
    activeList?.kind.type === 'manual' ? activeList.kind.item_ids.join(',') : null;

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);

  const filteredItems = useMemo(() => {
    const baseFiltered = filterVaultItems(items, { categoryFilter, hideAdult, quickFilter });
    if (manualItemIdsKey !== null) {
      const idSet = new Set(manualItemIdsKey ? manualItemIdsKey.split(',') : []);
      return baseFiltered.filter((item) => idSet.has(item.meta.item_id));
    }
    return baseFiltered;
  }, [items, categoryFilter, hideAdult, quickFilter, manualItemIdsKey]);

  useEffect(() => {
    const visibleIds = new Set(filteredItems.map((item) => item.meta.item_id));
    const { selectedIds: currentIds, activeId: currentActiveId } = useVaultStore.getState();
    const nextIds = currentIds.filter((id) => visibleIds.has(id));
    const nextActiveId = currentActiveId && visibleIds.has(currentActiveId) ? currentActiveId : null;
    if (nextIds.length !== currentIds.length || nextActiveId !== currentActiveId) {
      setSelection(nextIds, nextActiveId);
    }
  }, [filteredItems, setSelection]);

  useEffect(() => {
    const anchor = selectionAnchorRef.current;
    if (anchor !== null && anchor >= filteredItems.length) selectionAnchorRef.current = null;
  }, [filteredItems]);

  const selectFromList = useCallback(
    (id: string, modifiers: SelectionModifiers) => {
      const state = useVaultStore.getState();
      const baseVisible = filterVaultItems(state.items, {
        categoryFilter: state.categoryFilter,
        hideAdult: state.hideAdult,
        quickFilter: state.quickFilter,
      });
      const listState = useListStore.getState();
      const currentList = listState.activeListId
        ? listState.lists.find((l) => l.id === listState.activeListId)
        : undefined;
      const visible =
        currentList?.kind.type === 'manual'
          ? (() => {
              const idSet = new Set(currentList.kind.item_ids);
              return baseVisible.filter((item) => idSet.has(item.meta.item_id));
            })()
          : baseVisible;
      const index = visible.findIndex((item) => item.meta.item_id === id);
      if (index < 0) return;
      const anchor = selectionAnchorRef.current;
      if (modifiers.range && anchor !== null && anchor < visible.length) {
        const ids = rangeIds(visible, anchor, index);
        if (modifiers.toggle) {
          setSelection([...new Set([...state.selectedIds, ...ids])], id);
        } else {
          setSelection(ids, id);
        }
        focusIdRef.current = id;
        return;
      }
      selectionAnchorRef.current = index;
      if (modifiers.toggle) {
        state.selectItem(id, true);
      } else {
        state.setSelection([id], id);
      }
      focusIdRef.current = useVaultStore.getState().activeId;
    },
    [setSelection],
  );

  const updateFocusId = useCallback((id: string) => {
    focusIdRef.current = id;
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => {
      setContainerWidth(Math.max(240, el.clientWidth - GRID_PAD_X * 2));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const cols = useMemo(() => {
    if (viewMode === 'list') return 1;
    return Math.max(1, Math.floor((containerWidth + GRID_GAP) / (cardWidth + GRID_GAP)));
  }, [containerWidth, cardWidth, viewMode]);

  const actualCardWidth = useMemo(() => {
    if (viewMode === 'list') return containerWidth;
    return Math.max(100, (containerWidth - GRID_GAP * (cols - 1)) / cols);
  }, [containerWidth, cols, viewMode]);

  const rowCount = useMemo(() => {
    if (filteredItems.length === 0) return 0;
    return viewMode === 'list' ? filteredItems.length : Math.ceil(filteredItems.length / cols);
  }, [filteredItems.length, cols, viewMode]);

  const estimatedRowHeight = useMemo(() => {
    if (viewMode === 'list') return LIST_ROW_HEIGHT;
    return Math.ceil(actualCardWidth + CARD_META_HEIGHT + GRID_GAP + 2);
  }, [actualCardWidth, viewMode]);

  const rowIds = useMemo(
    () =>
      Array.from({ length: rowCount }, (_, row) => {
        const start = viewMode === 'list' ? row : row * cols;
        return filteredItems.slice(start, start + (viewMode === 'list' ? 1 : cols)).map((item) => item.meta.item_id).join(':');
      }),
    [filteredItems, rowCount, cols, viewMode],
  );

  const keepActiveRow =
    (range: { startIndex: number; endIndex: number; overscan: number; count: number }) => {
      const indexes = defaultRangeExtractor(range);
      const pinned = pinnedRowRef.current;
      if (pinned !== null && pinned < rowCount && !indexes.includes(pinned)) {
        indexes.push(pinned);
        indexes.sort((a, b) => a - b);
      }
      return indexes;
    };

  const clearPinnedRow = useCallback(() => {
    pinnedRowRef.current = null;
  }, []);

  useDndMonitor({
    onDragStart({ active }) {
      const index = filteredItems.findIndex((item) => item.meta.item_id === String(active.id));
      if (index < 0) return;
      const row = viewMode === 'list' ? index : Math.floor(index / cols);
      pinnedRowRef.current = row;
    },
    onDragEnd: clearPinnedRow,
    onDragCancel: clearPinnedRow,
    onDragAbort: clearPinnedRow,
  });

  const rowVirtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => estimatedRowHeight,
    overscan: 4,
    getItemKey: (index) => rowIds[index] ?? index,
    rangeExtractor: keepActiveRow,
  });

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      const id = focusIdRef.current;
      if (!id) return;
      const card = scrollRef.current?.querySelector<HTMLElement>(`[data-gallery-item="${CSS.escape(id)}"]`);
      if (!card) return;
      if (document.activeElement?.closest('[data-gallery-item]') !== card && activeId === id) {
        card.focus({ preventScroll: true });
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activeId, filteredItems, cols, viewMode]);

  useEffect(() => {
    rowVirtualizer.measure();
  }, [rowVirtualizer, estimatedRowHeight, cols, viewMode]);

  const openFolder = useCallback((item: EffectiveItem) => {
    void openItemFolder(item);
  }, []);

  const openBoothPage = useCallback(
    (id: string) => {
      void openUrl(boothItemUrl(id)).catch((err) => {
        setStatus(t('gallery:grid.openLinkFailed', { error: String(err) }));
      });
    },
    [setStatus, t],
  );

  const inspectItem = useCallback((id: string) => {
    useVaultStore.getState().selectItem(id, false);
    openInspector('detail');
  }, [openInspector]);

  // Scroll highlighted card into view when triggered via locateItem.
  useEffect(() => {
    if (!highlightItemId) return;
    const idx = filteredItems.findIndex((it) => it.meta.item_id === highlightItemId);
    if (idx < 0) return;
    const rowIdx = viewMode === 'list' ? idx : Math.floor(idx / cols);
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    rowVirtualizer.scrollToIndex(rowIdx, {
      align: 'center',
      behavior: reduced ? 'auto' : 'smooth',
    });
  }, [highlightItemId, filteredItems, cols, viewMode, rowVirtualizer]);

  // Viewport-Scoped FLIP animation (§6.3): only visible mounted cards (<= 48) animate on reorder.
  const prevPositionsRef = useRef<Map<string, { left: number; top: number }>>(new Map());
  const prevOrderKeyRef = useRef<string>('');
  const flipCleanupTimersRef = useRef<number[]>([]);

  const orderKey = useMemo(() => {
    const sample = filteredItems
      .slice(0, 64)
      .map((it) => it.meta.item_id)
      .join(',');
    return `${viewMode}|${cols}|${sortOrder}|${query}|${categoryFilter ?? ''}|${hideAdult}|${quickFilter}|${activeListId ?? ''}|${manualItemIdsKey ?? ''}|${filteredItems.length}|${sample}`;
  }, [viewMode, cols, sortOrder, query, categoryFilter, hideAdult, quickFilter, activeListId, manualItemIdsKey, filteredItems]);

  const snapshotVisiblePositions = useCallback(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const cRect = scroller.getBoundingClientRect();
    const scrollTop = scroller.scrollTop;
    const nodes = scroller.querySelectorAll<HTMLElement>('[data-item-id]');
    const next = new Map<string, { left: number; top: number }>();
    for (const el of nodes) {
      const id = el.dataset.itemId;
      if (!id) continue;
      const r = el.getBoundingClientRect();
      next.set(id, {
        left: r.left - cRect.left,
        top: r.top - cRect.top + scrollTop,
      });
    }
    prevPositionsRef.current = next;
  }, []);

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    let raf = 0;
    const onScroll = () => {
      if (raf) return;
      raf = window.requestAnimationFrame(() => {
        raf = 0;
        snapshotVisiblePositions();
      });
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      scroller.removeEventListener('scroll', onScroll);
      if (raf) window.cancelAnimationFrame(raf);
    };
  }, [snapshotVisiblePositions]);

  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;

    for (const tid of flipCleanupTimersRef.current) {
      window.clearTimeout(tid);
    }
    flipCleanupTimersRef.current = [];

    const cRect = scroller.getBoundingClientRect();
    const scrollTop = scroller.scrollTop;
    const allNodes = Array.from(scroller.querySelectorAll<HTMLElement>('[data-item-id]'));

    const currentPos = new Map<string, { left: number; top: number; el: HTMLElement; visible: boolean }>();
    for (const el of allNodes) {
      const id = el.dataset.itemId;
      if (!id) continue;
      const r = el.getBoundingClientRect();
      const visible = r.bottom >= cRect.top - 40 && r.top <= cRect.bottom + 40;
      currentPos.set(id, {
        left: r.left - cRect.left,
        top: r.top - cRect.top + scrollTop,
        el,
        visible,
      });
    }

    const shouldAnimate =
      viewMode === 'grid' &&
      prevOrderKeyRef.current !== '' &&
      prevOrderKeyRef.current !== orderKey &&
      prevPositionsRef.current.size > 0;

    if (shouldAnimate) {
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      const visibleEntries: Array<{
        id: string;
        el: HTMLElement;
        left: number;
        top: number;
        prev?: { left: number; top: number };
      }> = [];

      for (const [id, info] of currentPos.entries()) {
        if (!info.visible) continue;
        visibleEntries.push({
          id,
          el: info.el,
          left: info.left,
          top: info.top,
          prev: prevPositionsRef.current.get(id),
        });
        if (visibleEntries.length >= MAX_FLIP_NODES) break;
      }

      if (visibleEntries.length > 0) {
        if (reduced) {
          for (const entry of visibleEntries) {
            entry.el.style.transition = 'none';
            entry.el.style.opacity = entry.prev ? '0.65' : '0';
          }
          void scroller.offsetHeight;
          for (const entry of visibleEntries) {
            entry.el.style.transition = 'opacity 80ms linear';
            entry.el.style.opacity = '1';
          }
          const tid = window.setTimeout(() => {
            for (const entry of visibleEntries) {
              entry.el.style.transition = '';
              entry.el.style.opacity = '';
            }
          }, 110);
          flipCleanupTimersRef.current.push(tid);
        } else {
          const moving: HTMLElement[] = [];
          const entering: HTMLElement[] = [];

          for (const entry of visibleEntries) {
            if (entry.prev) {
              const dx = entry.prev.left - entry.left;
              const dy = entry.prev.top - entry.top;
              if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
                entry.el.style.transition = 'none';
                entry.el.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
                moving.push(entry.el);
              }
            } else {
              entry.el.style.transition = 'none';
              entry.el.style.opacity = '0';
              entry.el.style.transform = 'scale(0.96)';
              entering.push(entry.el);
            }
          }

          if (moving.length > 0 || entering.length > 0) {
            void scroller.offsetHeight;

            for (const el of moving) {
              el.style.transition = 'transform calc(260ms / var(--bvt-anim)) var(--bvt-ease-in-out)';
              el.style.transform = 'translate3d(0, 0, 0)';
            }
            for (const el of entering) {
              el.style.transition =
                'transform calc(200ms / var(--bvt-anim)) var(--bvt-ease-out), opacity calc(200ms / var(--bvt-anim)) var(--bvt-ease-out)';
              el.style.opacity = '1';
              el.style.transform = 'scale(1)';
            }

            const rawAnim = Number.parseFloat(
              getComputedStyle(document.documentElement).getPropertyValue('--bvt-anim') || '1',
            );
            const animSpeed = Number.isFinite(rawAnim) && rawAnim > 0 ? rawAnim : 1;
            const cleanupMs = Math.ceil(280 / animSpeed) + 40;

            const tid = window.setTimeout(() => {
              for (const el of moving) {
                el.style.transition = '';
                el.style.transform = '';
              }
              for (const el of entering) {
                el.style.transition = '';
                el.style.transform = '';
                el.style.opacity = '';
              }
            }, cleanupMs);
            flipCleanupTimersRef.current.push(tid);
          }
        }
      }
    }

    const nextSnapshot = new Map<string, { left: number; top: number }>();
    for (const [id, info] of currentPos.entries()) {
      nextSnapshot.set(id, { left: info.left, top: info.top });
    }
    prevPositionsRef.current = nextSnapshot;
    prevOrderKeyRef.current = orderKey;
  }, [orderKey, viewMode]);

  useEffect(() => {
    return () => {
      for (const tid of flipCleanupTimersRef.current) {
        window.clearTimeout(tid);
      }
    };
  }, []);

  const updateMarquee = useCallback(
    (clientX: number, clientY: number) => {
      const current = marqueeRef.current;
      const canvas = canvasRef.current;
      if (!current || !canvas) return;
      const next = {
        ...current,
        currentX: clientX,
        currentY: clientY,
        selecting:
          current.selecting ||
          Math.abs(clientX - current.startX) >= 4 ||
          Math.abs(clientY - current.startY) >= 4,
      };
      marqueeRef.current = next;
      setMarquee(next);
      if (!next.selecting) return;

      const bounds = canvas.getBoundingClientRect();
      const selection = marqueeRect(
        current.startX - bounds.left,
        current.startY - bounds.top,
        clientX - bounds.left,
        clientY - bounds.top,
      );
      const hits: string[] = [];
      for (let index = 0; index < filteredItems.length; index += 1) {
        const row = viewMode === 'list' ? index : Math.floor(index / cols);
        const col = viewMode === 'list' ? 0 : index % cols;
        const left = col * (actualCardWidth + GRID_GAP);
        const top = row * estimatedRowHeight;
        const width = viewMode === 'list' ? bounds.width : actualCardWidth;
        const height = viewMode === 'list' ? LIST_ROW_HEIGHT - 4 : estimatedRowHeight - GRID_GAP;
        if (
          selection.left < left + width &&
          selection.left + selection.width > left &&
          selection.top < top + height &&
          selection.top + selection.height > top
        ) {
          hits.push(filteredItems[index].meta.item_id);
        }
      }
      const ids = [...new Set([...next.baseIds, ...hits])];
      const anchor = selectionAnchorRef.current;
      const anchorId = anchor !== null ? filteredItems[anchor]?.meta.item_id : undefined;
      const active = anchorId && ids.includes(anchorId) ? anchorId : (ids[ids.length - 1] ?? null);
      setSelection(ids, active);
    },
    [filteredItems, viewMode, cols, actualCardWidth, estimatedRowHeight, setSelection],
  );

  const startMarquee = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || isNativeDragActive()) return;
    if (!(e.target instanceof Element)) return;
    if (e.target.closest('button, a, input, textarea, select, [data-no-marquee]')) return;
    const item = e.target.closest('[data-gallery-item]');
    if (item) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (e.target !== e.currentTarget && e.target !== canvas && !e.target.hasAttribute('data-gallery-row')) {
      return;
    }
    const additive = e.ctrlKey || e.metaKey;
    const initial: MarqueeState = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      currentX: e.clientX,
      currentY: e.clientY,
      baseIds: additive ? useVaultStore.getState().selectedIds : [],
      selecting: false,
    };
    marqueeRef.current = initial;
    setMarquee(initial);
    selectionAnchorRef.current = null;
    e.currentTarget.setPointerCapture(e.pointerId);
    e.currentTarget.focus({ preventScroll: true });
    e.preventDefault();
  }, []);

  const finishMarquee = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      const current = marqueeRef.current;
      if (!current || current.pointerId !== e.pointerId) return;
      if (!current.selecting) setSelection(current.baseIds, current.baseIds[current.baseIds.length - 1] ?? null);
      marqueeRef.current = null;
      setMarquee(null);
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    },
    [setSelection],
  );

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const onScroll = () => {
      const current = marqueeRef.current;
      if (current?.selecting) updateMarquee(current.currentX, current.currentY);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !marqueeRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      marqueeRef.current = null;
      setMarquee(null);
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('keydown', onKey, true);
    return () => {
      scroller.removeEventListener('scroll', onScroll);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [updateMarquee]);

  // Arrow-key selection uses the same anchor as pointer range selection.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (keyboardBlocked(e) || document.querySelector('[data-bvt-quick-look="true"]') || filteredItems.length === 0) return;

      const curIdx = activeId
        ? filteredItems.findIndex((it) => it.meta.item_id === activeId)
        : -1;

      if ((e.key === 'Enter' || e.key === ' ') && curIdx >= 0) {
        if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
        e.preventDefault();
        const item = filteredItems[curIdx];
        if (e.key === ' ') {
          openQuickLook(item);
        } else {
          void openItemFolder(item);
        }
        return;
      }

      let delta = 0;
      if (e.key === 'ArrowRight') delta = 1;
      else if (e.key === 'ArrowLeft') delta = -1;
      else if (e.key === 'ArrowDown') delta = viewMode === 'list' ? 1 : cols;
      else if (e.key === 'ArrowUp') delta = viewMode === 'list' ? -1 : -cols;
      else return;

      e.preventDefault();
      const nextIdx =
        curIdx < 0
          ? 0
          : Math.max(0, Math.min(filteredItems.length - 1, curIdx + delta));
      const target = filteredItems[nextIdx];
      if (!target) return;
      focusIdRef.current = target.meta.item_id;
      if (e.shiftKey) {
        const anchor = selectionAnchorRef.current ?? (curIdx >= 0 ? curIdx : nextIdx);
        setSelection(rangeIds(filteredItems, anchor, nextIdx), target.meta.item_id);
      } else if (e.ctrlKey || e.metaKey) {
        setSelection(useVaultStore.getState().selectedIds, target.meta.item_id);
        selectionAnchorRef.current = nextIdx;
      } else {
        setSelection([target.meta.item_id], target.meta.item_id);
        selectionAnchorRef.current = nextIdx;
      }
      const targetRow = viewMode === 'list' ? nextIdx : Math.floor(nextIdx / cols);
      rowVirtualizer.scrollToIndex(targetRow, { align: 'auto' });
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeId, filteredItems, cols, viewMode, setSelection, rowVirtualizer]);

  const handleRetry = () => {
    if (onRetry) onRetry();
    else void loadItems(effectiveBase);
  };

  const resetFilters = () => {
    setQuery('');
    setCategoryFilter(null);
    setQuickFilter('all');
    useListStore.getState().setActiveList(null);
  };

  const virtualRows = rowVirtualizer.getVirtualItems();
  const marqueeStyle = marquee?.selecting
    ? marqueeRect(marquee.startX, marquee.startY, marquee.currentX, marquee.currentY)
    : null;

  return (
    <Container data-tour="gallery-viewport">
      <ScrollViewport
        ref={scrollRef}
        tabIndex={-1}
        $topInset={topInset}
        onPointerDown={startMarquee}
        onPointerMove={(e) => {
          if (marqueeRef.current?.pointerId === e.pointerId) updateMarquee(e.clientX, e.clientY);
        }}
        onPointerUp={finishMarquee}
        onPointerCancel={finishMarquee}
        onLostPointerCapture={(e) => {
          if (marqueeRef.current?.pointerId === e.pointerId) {
            marqueeRef.current = null;
            setMarquee(null);
          }
        }}
      >
        {error && (
          <ErrorBanner role="alert" style={{ margin: '0 0 var(--bvt-s3)' }}>
            <AlertTriangle size={16} aria-hidden />
            <span className="msg">{t('gallery:grid.indexError', { error })}</span>
            <SecondaryButton type="button" onClick={handleRetry}>
              <RotateCw size={13} />
              {t('common:actions.retry')}
            </SecondaryButton>
          </ErrorBanner>
        )}

        {(migration.running || fallbackFromIndex) && !error && (
          <InfoStrip style={{ margin: '0 0 var(--bvt-s3)' }}>
            {migration.running ? (
              <span>
                {migration.remaining > 0
                  ? t('gallery:grid.migratingWithRemaining', {
                      migrated: migration.migrated,
                      remaining: migration.remaining,
                    })
                  : t('gallery:grid.migrating', { migrated: migration.migrated })}
              </span>
            ) : (
              <span>{t('gallery:grid.fallbackIndex')}</span>
            )}
          </InfoStrip>
        )}
        {loading && items.length === 0 ? (
          <SkeletonGrid $cols={viewMode === 'list' ? 1 : cols}>
            {Array.from({ length: Math.min(18, Math.max(6, cols * 2)) }).map((_, i) => (
              <SkeletonCard key={i}>
                <div className="img" />
                <div className="meta">
                  <div className="line" />
                  <div className="line short" />
                </div>
              </SkeletonCard>
            ))}
          </SkeletonGrid>
        ) : filteredItems.length === 0 ? (
          error ? null : items.length > 0 ? (
            <div>
              <EmptyState
                title={t('gallery:grid.emptyFilteredTitle')}
                hint={t('gallery:grid.emptyFilteredHint')}
              />
              <EmptyActions>
                <SecondaryButton type="button" onClick={resetFilters}>
                  {t('gallery:grid.clearFilters')}
                </SecondaryButton>
              </EmptyActions>
            </div>
          ) : (
            <div>
              <EmptyState
                title={t('gallery:grid.emptyLibraryTitle')}
                hint={t('gallery:grid.emptyLibraryHint')}
              />
              {onOpenIntake && (
                <EmptyActions>
                  <AccentButton type="button" onClick={onOpenIntake}>
                    {t('gallery:grid.goToIntake')}
                  </AccentButton>
                </EmptyActions>
              )}
            </div>
          )
        ) : (
          <>
            {viewMode === 'list' && (
              <ListHeader>
                <span />
                <span>{t('gallery:grid.headers.id')}</span>
                <span>{t('gallery:grid.headers.title')}</span>
                <span className="col-shop">{t('gallery:grid.headers.shop')}</span>
                <span className="col-cat">{t('gallery:grid.headers.category')}</span>
                <span style={{ textAlign: 'right' }}>{t('gallery:grid.headers.size')}</span>
                <span style={{ textAlign: 'right' }}>{t('gallery:grid.headers.actions')}</span>
              </ListHeader>
            )}

            <VirtualCanvas ref={canvasRef} style={{ height: `${rowVirtualizer.getTotalSize()}px` }}>
              {virtualRows.map((vRow) => {
                if (viewMode === 'list') {
                  const item = filteredItems[vRow.index];
                  if (!item) return null;
                  const itemId = item.meta.item_id;
                  return (
                    <GalleryListRow
                      key={itemId}
                      item={item}
                      active={activeId === itemId}
                      selected={selectedSet.has(itemId)}
                      highlight={highlightItemId === itemId}
                      focusable={activeId === itemId || (activeId === null && vRow.index === 0)}
                      top={vRow.start}
                      onFocus={updateFocusId}
                      onSelect={(e) => selectFromList(itemId, {
                        toggle: e.ctrlKey || e.metaKey,
                        range: e.shiftKey,
                      })}
                      onDoubleClick={onItemDoubleClick}
                      onOpenFolder={openFolder}
                      onOpenBooth={openBoothPage}
                      onInspect={inspectItem}
                    />
                  );
                }

                const startIdx = vRow.index * cols;
                const rowItems = filteredItems.slice(startIdx, startIdx + cols);
                return (
                  <VirtualGridRow
                    key={vRow.key}
                    $cols={cols}
                    data-gallery-row={vRow.index}
                    style={{ transform: `translateY(${vRow.start}px)` }}
                  >
                    {rowItems.map((item) => {
                      const itemId = item.meta.item_id;
                      return (
                        <CoverCard
                          key={itemId}
                          item={item}
                          active={activeId === itemId}
                          selected={selectedSet.has(itemId)}
                          highlight={highlightItemId === itemId}
                          focusable={activeId === itemId || (activeId === null && startIdx === 0 && item === rowItems[0])}
                          onSelect={selectFromList}
                          onFocus={updateFocusId}
                          onDoubleClick={onItemDoubleClick}
                          onOpenFolder={openFolder}
                          onOpenBooth={openBoothPage}
                          onInspect={inspectItem}
                        />
                      );
                    })}
                  </VirtualGridRow>
                );
              })}
            </VirtualCanvas>
          </>
        )}
      </ScrollViewport>
      {marqueeStyle && <Marquee style={marqueeStyle} aria-hidden />}
    </Container>
  );
}
