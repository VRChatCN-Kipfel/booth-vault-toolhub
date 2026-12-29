import { useEffect, useRef, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import styled, { css, keyframes } from 'styled-components';
import { useDraggable } from '@dnd-kit/core';
import { ExternalLink, FolderOpen, PanelRight } from 'lucide-react';
import { effectiveCategory, isItemOutdated, type EffectiveItem } from '../store/vaultStore';
import { formatBytes } from '../lib/format';

const breatheHighlight = keyframes`
  0%, 100% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--bvt-accent) 0%, transparent); }
  25% { box-shadow: 0 0 0 4px color-mix(in srgb, var(--bvt-accent) 42%, transparent); }
  50% { box-shadow: 0 0 0 1px color-mix(in srgb, var(--bvt-accent) 18%, transparent); }
  75% { box-shadow: 0 0 0 4px color-mix(in srgb, var(--bvt-accent) 38%, transparent); }
`;

export const LIST_ROW_HEIGHT = 52;

const Row = styled.article<{
  $active: boolean;
  $selected: boolean;
  $highlight: boolean;
  $dragging: boolean;
}>`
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
  opacity: ${({ $dragging }) => ($dragging ? 0.35 : 1)};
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

const Dot = styled.span<{ $tone: 'warn' | 'accent' | 'ok' }>`
  width: 6px;
  height: 6px;
  border-radius: ${({ $tone }) => ($tone === 'warn' ? '1.5px' : '50%')};
  background: ${({ $tone }) =>
    $tone === 'warn'
      ? 'var(--bvt-warn)'
      : $tone === 'accent'
        ? 'transparent'
        : 'var(--bvt-success)'};
  border: ${({ $tone }) => ($tone === 'accent' ? '1.5px solid var(--bvt-accent)' : 'none')};
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--bvt-surface) 88%, transparent);
`;

const Action = styled.button`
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

  &:hover {
    background: var(--bvt-hover);
    color: var(--bvt-text);
  }
`;

export function GalleryListRow({
  item,
  active,
  selected,
  highlight,
  focusable,
  top,
  onSelect,
  onFocus,
  onDoubleClick,
  onOpenFolder,
  onOpenBooth,
  onInspect,
}: {
  item: EffectiveItem;
  active: boolean;
  selected: boolean;
  highlight: boolean;
  focusable: boolean;
  top: number;
  onSelect: (event: MouseEvent<HTMLElement>) => void;
  onFocus: (id: string) => void;
  onDoubleClick?: (item: EffectiveItem) => void;
  onOpenFolder: (item: EffectiveItem) => void;
  onOpenBooth: (id: string) => void;
  onInspect: (id: string) => void;
}) {
  const { t } = useTranslation(['gallery', 'common']);
  const rowRef = useRef<HTMLElement>(null);
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, isDragging } = useDraggable({
    id: item.meta.item_id,
    data: { item },
    attributes: {
      role: 'button',
      roleDescription: t('gallery:grid.dragRole'),
      tabIndex: focusable ? 0 : -1,
    },
  });
  const id = item.meta.item_id;
  const missing = item.meta.missing_three_piece.length > 0;
  const outdated = isItemOutdated(item);

  useEffect(() => {
    if (!isDragging) return;
    const frame = window.requestAnimationFrame(() => rowRef.current?.focus({ preventScroll: true }));
    return () => window.cancelAnimationFrame(frame);
  }, [isDragging]);

  return (
    <Row
      ref={(node) => {
        rowRef.current = node;
        setNodeRef(node);
        setActivatorNodeRef(node);
      }}
      {...attributes}
      {...listeners}
      data-item-id={id}
      data-gallery-item={id}
      aria-label={t('gallery:grid.rowAria', { title: item.meta.title || id })}
      aria-selected={selected}
      $active={active}
      $selected={selected}
      $highlight={highlight}
      $dragging={isDragging}
      style={{ transform: `translateY(${top}px)` }}
      onFocus={(event) => {
        if (event.target === event.currentTarget) onFocus(id);
      }}
      onClick={(event) => {
        if (event.defaultPrevented || event.button !== 0) return;
        if (event.target instanceof Element && event.target.closest('button, a')) return;
        event.currentTarget.focus({ preventScroll: true });
        onSelect(event);
      }}
      onDoubleClick={(event) => {
        if (event.target instanceof Element && event.target.closest('button, a')) return;
        onDoubleClick?.(item);
      }}
    >
      <Dot
        $tone={missing ? 'warn' : outdated ? 'accent' : 'ok'}
        title={
          missing
            ? t('gallery:grid.missingThreePiece', { items: item.meta.missing_three_piece.join(', ') })
            : outdated
              ? t('gallery:grid.outdated')
              : t('gallery:grid.threePieceOk')
        }
      />
      <span className="mono">{id}</span>
      <span className="ellipsis" title={item.meta.title || id}>{item.meta.title || id}</span>
      <span className="ellipsis muted col-shop" title={item.meta.shop_name}>{item.meta.shop_name || '—'}</span>
      <span className="ellipsis muted col-cat">{effectiveCategory(item) || t('common:status.uncategorized')}</span>
      <span className="size">{formatBytes(item.meta.size_bytes)}</span>
      <span className="actions" onClick={(event) => event.stopPropagation()}>
        <Action
          type="button"
          onClick={() => onOpenFolder(item)}
          title={t('gallery:grid.openFolder')}
          aria-label={t('gallery:grid.openFolder')}
        >
          <FolderOpen size={14} />
        </Action>
        <Action
          type="button"
          onClick={() => onOpenBooth(id)}
          title={t('gallery:grid.openBooth')}
          aria-label={t('gallery:grid.openBooth')}
        >
          <ExternalLink size={14} />
        </Action>
        <Action
          type="button"
          onClick={() => onInspect(id)}
          title={t('gallery:grid.inspect')}
          aria-label={t('gallery:grid.inspect')}
        >
          <PanelRight size={14} />
        </Action>
      </span>
    </Row>
  );
}
