import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
} from 'react';
import styled, { css, keyframes } from 'styled-components';
import { useVirtualizer } from '@tanstack/react-virtual';
import { openPath, openUrl, revealItemInDir } from '@tauri-apps/plugin-opener';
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
import { formatBytes } from '../lib/format';
import { useAppConfigStore } from '../store/appConfigStore';
import { useUiStore } from '../store/uiStore';
import {
  effectiveCategory,
  filterVaultItems,
  isItemOutdated,
  itemAbsPath,
  useVaultStore,
  type EffectiveItem,
} from '../store/vaultStore';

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
const LIST_ROW_HEIGHT = 52;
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

const CardShell = styled.article<{ $active: boolean; $selected: boolean; $highlight: boolean }>`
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

const VirtualListRow = styled.div<{ $active: boolean; $selected: boolean; $highlight: boolean }>`
  position: absolute;
  top: 0;
  left: 0;
  width: 100%;
  height: ${LIST_ROW_HEIGHT - 4}px;
  display: grid;
  grid-template-columns: 24px 86px minmax(140px, 1.8fr) minmax(90px, 1fr) 100px 76px 92px;
  align-items: center;
  gap: var(--bvt-s2);
  padding: 0 var(--bvt-s3);
  border-radius: var(--bvt-radius);
  border: 1px solid
    ${({ $active, $selected }) => ($active || $selected ? 'var(--bvt-accent)' : 'transparent')};
  background: ${({ $active, $selected }) =>
    $active || $selected ? 'var(--bvt-sel-bg)' : 'var(--bvt-surface)'};
  color: var(--bvt-text);
  font-size: var(--bvt-fz-sm);
  cursor: pointer;
  transition: background-color 0.14s var(--bvt-ease), border-color 0.14s var(--bvt-ease);

  ${({ $highlight }) =>
    $highlight &&
    css`
      animation: ${breatheHighlight} 1200ms ease-in-out 1;
    `}

  &:hover {
    background: ${({ $active, $selected }) =>
      $active || $selected ? 'var(--bvt-sel-bg)' : 'var(--bvt-hover)'};
  }

  .mono {
    font-family: var(--bvt-mono);
    font-size: var(--bvt-fz-xs);
    color: var(--bvt-text2);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .ellipsis {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .muted {
    color: var(--bvt-text2);
    font-size: var(--bvt-fz-xs);
  }

  .size {
    text-align: right;
    font-variant-numeric: tabular-nums;
    font-size: var(--bvt-fz-xs);
    color: var(--bvt-text2);
  }

  .actions {
    display: inline-flex;
    align-items: center;
    justify-content: flex-end;
    gap: 2px;
  }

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

function isEditableTarget(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

interface CardItemProps {
  item: EffectiveItem;
  active: boolean;
  selected: boolean;
  highlight: boolean;
  onSelect: (id: string, multi: boolean) => void;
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
  onSelect,
  onDoubleClick,
  onOpenFolder,
  onOpenBooth,
  onInspect,
}: CardItemProps) {
  const imgRef = useRef<HTMLImageElement>(null);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);

  const itemId = item.meta.item_id;
  const coverVer = item.meta.modified_at;
  const src = useMemo(
    () => (item.meta.has_cover ? coverUrl(itemId, coverVer) : ''),
    [item.meta.has_cover, itemId, coverVer],
  );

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

  const handleClick = (e: MouseEvent) => {
    onSelect(itemId, e.ctrlKey || e.metaKey);
  };

  return (
    <CardShell
      data-item-id={itemId}
      $active={active}
      $selected={selected}
      $highlight={highlight}
      onClick={handleClick}
      onDoubleClick={() => onDoubleClick?.(item)}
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
                title={`缺三件套：${item.meta.missing_three_piece.join('、')}`}
              />
            )}
            {outdated && <SemanticDot $tone="accent" title="有可用更新或待补免费文件" />}
          </StatusDots>
        )}

        <HoverBar onClick={(e) => e.stopPropagation()}>
          <QuickIconBtn
            type="button"
            onClick={() => onOpenFolder(item)}
            title="打开目录"
            aria-label="打开目录"
          >
            <FolderOpen size={14} />
          </QuickIconBtn>
          <QuickIconBtn
            type="button"
            onClick={() => onOpenBooth(itemId)}
            title="打开 BOOTH 页面"
            aria-label="打开 BOOTH 页面"
          >
            <ExternalLink size={14} />
          </QuickIconBtn>
          <QuickIconBtn
            type="button"
            onClick={() => onInspect(itemId)}
            title="检视详情"
            aria-label="检视详情"
          >
            <PanelRight size={14} />
          </QuickIconBtn>
        </HoverBar>
      </CoverBox>

      <CardMeta>
        <CardTitle title={item.meta.title || itemId}>{item.meta.title || itemId}</CardTitle>
        <CardShop title={item.meta.shop_name || '未知店铺'}>
          {item.meta.shop_name || '未知店铺'}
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
  const scrollRef = useRef<HTMLDivElement>(null);
  const [containerWidth, setContainerWidth] = useState(960);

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
  const selectItem = useVaultStore((s) => s.selectItem);
  const openInspector = useVaultStore((s) => s.openInspector);
  const setQuery = useVaultStore((s) => s.setQuery);
  const setCategoryFilter = useVaultStore((s) => s.setCategoryFilter);
  const setQuickFilter = useVaultStore((s) => s.setQuickFilter);

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);

  const filteredItems = useMemo(
    () => filterVaultItems(items, { categoryFilter, hideAdult, quickFilter }),
    [items, categoryFilter, hideAdult, quickFilter],
  );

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

  const rowVirtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => estimatedRowHeight,
    overscan: 4,
  });

  useEffect(() => {
    rowVirtualizer.measure();
  }, [rowVirtualizer, estimatedRowHeight, cols, viewMode]);

  const openFolder = useCallback(
    (item: EffectiveItem) => {
      const root = effectiveBase || '';
      const target = itemAbsPath(root, item);
      if (!target) {
        setStatus('未配置归档根目录，无法打开目录');
        return;
      }
      void revealItemInDir(target).catch(() =>
        openPath(target).catch((err) => {
          setStatus(`打开目录失败：${String(err)}`);
        }),
      );
    },
    [effectiveBase, setStatus],
  );

  const openBoothPage = useCallback(
    (id: string) => {
      void openUrl(boothItemUrl(id)).catch((err) => {
        setStatus(`打开链接失败：${String(err)}`);
      });
    },
    [setStatus],
  );

  const inspectItem = useCallback(
    (id: string) => {
      selectItem(id, false);
      openInspector('detail');
    },
    [selectItem, openInspector],
  );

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
    return `${viewMode}|${cols}|${sortOrder}|${query}|${categoryFilter ?? ''}|${hideAdult}|${quickFilter}|${filteredItems.length}|${sample}`;
  }, [viewMode, cols, sortOrder, query, categoryFilter, hideAdult, quickFilter, filteredItems]);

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

  // Keyboard arrow navigation & Enter to open folder.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.target instanceof Element && e.target.closest('[role=dialog]')) return;
      if (isEditableTarget(e.target)) return;
      if (filteredItems.length === 0) return;

      const curIdx = activeId
        ? filteredItems.findIndex((it) => it.meta.item_id === activeId)
        : -1;

      if (e.key === 'Enter' && curIdx >= 0) {
        e.preventDefault();
        openFolder(filteredItems[curIdx]);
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
      selectItem(target.meta.item_id, false);
      const targetRow = viewMode === 'list' ? nextIdx : Math.floor(nextIdx / cols);
      rowVirtualizer.scrollToIndex(targetRow, { align: 'auto' });
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeId, filteredItems, cols, viewMode, selectItem, openFolder, rowVirtualizer]);

  const handleRetry = () => {
    if (onRetry) onRetry();
    else void loadItems(effectiveBase);
  };

  const resetFilters = () => {
    setQuery('');
    setCategoryFilter(null);
    setQuickFilter('all');
  };

  const virtualRows = rowVirtualizer.getVirtualItems();

  return (
    <Container>
      <ScrollViewport ref={scrollRef} tabIndex={-1} $topInset={topInset}>
        {error && (
          <ErrorBanner role="alert" style={{ margin: '0 0 var(--bvt-s3)' }}>
            <AlertTriangle size={16} aria-hidden />
            <span className="msg">索引服务异常：{error}</span>
            <SecondaryButton type="button" onClick={handleRetry}>
              <RotateCw size={13} />
              重试
            </SecondaryButton>
          </ErrorBanner>
        )}

        {(migration.running || fallbackFromIndex) && !error && (
          <InfoStrip style={{ margin: '0 0 var(--bvt-s3)' }}>
            {migration.running ? (
              <span>
                正在增量同步本地索引：已迁移 {migration.migrated} 项
                {migration.remaining > 0 ? `，剩余 ${migration.remaining} 项…` : '…'}
              </span>
            ) : (
              <span>当前正展示兼容索引，主索引完成同步后将自动切换。</span>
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
                title="没有符合筛选条件的商品"
                hint="尝试清除搜索词、切换类目或调整快捷筛选条件。"
              />
              <EmptyActions>
                <SecondaryButton type="button" onClick={resetFilters}>
                  清除全部筛选
                </SecondaryButton>
              </EmptyActions>
            </div>
          ) : (
            <div>
              <EmptyState
                title="画廊暂无藏品"
                hint="请先在设置中确认 BOOTH 归档目录，或点击「入库」导入已有素材。"
              />
              {onOpenIntake && (
                <EmptyActions>
                  <AccentButton type="button" onClick={onOpenIntake}>
                    立即入库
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
                <span>ID</span>
                <span>标题</span>
                <span className="col-shop">店铺</span>
                <span className="col-cat">分类</span>
                <span style={{ textAlign: 'right' }}>体积</span>
                <span style={{ textAlign: 'right' }}>操作</span>
              </ListHeader>
            )}

            <VirtualCanvas style={{ height: `${rowVirtualizer.getTotalSize()}px` }}>
              {virtualRows.map((vRow) => {
                if (viewMode === 'list') {
                  const item = filteredItems[vRow.index];
                  if (!item) return null;
                  const itemId = item.meta.item_id;
                  const missing = item.meta.missing_three_piece.length > 0;
                  const outdated = isItemOutdated(item);
                  return (
                    <VirtualListRow
                      key={itemId}
                      data-item-id={itemId}
                      $active={activeId === itemId}
                      $selected={selectedSet.has(itemId)}
                      $highlight={highlightItemId === itemId}
                      style={{ transform: `translateY(${vRow.start}px)` }}
                      onClick={(e) => selectItem(itemId, e.ctrlKey || e.metaKey)}
                      onDoubleClick={() => onItemDoubleClick?.(item)}
                    >
                      <SemanticDot
                        $tone={missing ? 'warn' : outdated ? 'accent' : 'ok'}
                        title={
                          missing
                            ? `缺三件套：${item.meta.missing_three_piece.join('、')}`
                            : outdated
                              ? '有可用更新'
                              : '三件套完整'
                        }
                      />
                      <span className="mono">{itemId}</span>
                      <span className="ellipsis" title={item.meta.title || itemId}>
                        {item.meta.title || itemId}
                      </span>
                      <span className="ellipsis muted col-shop" title={item.meta.shop_name}>
                        {item.meta.shop_name || '—'}
                      </span>
                      <span className="ellipsis muted col-cat">
                        {effectiveCategory(item) || '未分类'}
                      </span>
                      <span className="size">{formatBytes(item.meta.size_bytes)}</span>
                      <span className="actions" onClick={(e) => e.stopPropagation()}>
                        <QuickIconBtn
                          type="button"
                          onClick={() => openFolder(item)}
                          title="打开目录"
                          aria-label="打开目录"
                        >
                          <FolderOpen size={14} />
                        </QuickIconBtn>
                        <QuickIconBtn
                          type="button"
                          onClick={() => openBoothPage(itemId)}
                          title="打开 BOOTH 页面"
                          aria-label="打开 BOOTH 页面"
                        >
                          <ExternalLink size={14} />
                        </QuickIconBtn>
                        <QuickIconBtn
                          type="button"
                          onClick={() => inspectItem(itemId)}
                          title="检视详情"
                          aria-label="检视详情"
                        >
                          <PanelRight size={14} />
                        </QuickIconBtn>
                      </span>
                    </VirtualListRow>
                  );
                }

                const startIdx = vRow.index * cols;
                const rowItems = filteredItems.slice(startIdx, startIdx + cols);
                return (
                  <VirtualGridRow
                    key={vRow.key}
                    $cols={cols}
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
                          onSelect={selectItem}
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
    </Container>
  );
}
