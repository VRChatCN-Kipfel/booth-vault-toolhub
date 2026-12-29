import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useDroppable } from '@dnd-kit/core';
import styled, { css, keyframes } from 'styled-components';
import {
  Bell,
  Clock,
  Folder,
  LayoutGrid,
  List,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Plus,
  Sparkles,
  Trash2,
  type LucideIcon,
} from 'lucide-react';
import { useThemeStore, resolveMode } from '../store/themeStore';
import { detectPlatform } from '../lib/platform';
import {
  effectiveCategory,
  isItemOutdated,
  useVaultStore,
} from '../store/vaultStore';
import { useListStore, type VaultList } from '../store/listStore';
import { confirmation } from './Dialog';
import { ListDialog } from './ListDialog';
import { APP_ICON_SRC, FONTS, motifSidebarSrc, THEMES } from '../theme/themes';
import { brandMark } from '../theme/chrome';
import { ModeToggle } from './ModeToggle';
import { usePreferences } from '../store/preferences';

const RAIL = 860;
const WIDE_W = 220;
const RAIL_W = 56;
const NAV_H = 34;
const RECENT_WINDOW_SECS = 30 * 24 * 3600;

const Wrap = styled.aside<{ $collapsed: boolean; $hidden: boolean }>`
  width: ${({ $collapsed, $hidden }) => ($hidden ? '0px' : $collapsed ? `${RAIL_W}px` : `${WIDE_W}px`)};
  flex: none;
  position: relative;
  display: flex;
  flex-direction: column;
  background: var(--bvt-rail-bg);
  border-right: 1px solid var(--bvt-border);
  overflow: hidden;
  transition: width calc(220ms / var(--bvt-anim)) var(--bvt-ease-in-out);
  @media (max-width: ${RAIL}px) {
    width: ${RAIL_W}px;
  }
`;

const Motif = styled.div<{ $src: string }>`
  position: absolute;
  inset: 0;
  pointer-events: none;
  background: url("${({ $src }) => $src}") center / cover no-repeat;
  opacity: var(--bvt-motif-opacity);
  mask-image: linear-gradient(to bottom, transparent, #000 45%);
`;

const Inner = styled.div`
  position: relative;
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
`;

const BrandRow = styled.div<{ $collapsed: boolean }>`
  flex: none;
  display: flex;
  align-items: center;
  justify-content: ${({ $collapsed }) => ($collapsed ? 'center' : 'space-between')};
  flex-direction: ${({ $collapsed }) => ($collapsed ? 'column' : 'row')};
  gap: var(--bvt-s2);
  padding: ${({ $collapsed }) =>
    $collapsed ? 'var(--bvt-s3) 0 var(--bvt-s2)' : 'var(--bvt-s4) var(--bvt-s3) var(--bvt-s3)'};
  @media (max-width: ${RAIL}px) {
    flex-direction: column;
    justify-content: center;
    padding: var(--bvt-s3) 0;
  }
`;

const BrandLeft = styled.div`
  display: flex;
  align-items: center;
  gap: var(--bvt-s2);
  min-width: 0;
`;

const Seal = styled.img`
  width: 26px;
  height: 26px;
  flex: none;
  border-radius: 6px;
  object-fit: cover;
`;

const BrandText = styled.div<{ $collapsed: boolean }>`
  display: ${({ $collapsed }) => ($collapsed ? 'none' : 'flex')};
  flex-direction: column;
  min-width: 0;
  .zh {
    font-family: ${FONTS.serif};
    font-size: var(--bvt-fz-lg);
    font-weight: 600;
    line-height: 1.2;
    letter-spacing: var(--bvt-title-track);
    color: var(--bvt-text);
    white-space: nowrap;
  }
  .en {
    margin-top: 2px;
    font-size: 9px;
    line-height: 1;
    letter-spacing: 0.18em;
    color: var(--bvt-text3);
    white-space: nowrap;
  }
  @media (max-width: ${RAIL}px) {
    display: none;
  }
`;

const CollapseBtn = styled.button`
  flex: none;
  width: 26px;
  height: 26px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: var(--bvt-radius);
  background: transparent;
  color: var(--bvt-text3);
  cursor: pointer;
  transition: background-color 0.15s var(--bvt-ease), color 0.15s var(--bvt-ease);
  &:hover {
    background: var(--bvt-hover);
    color: var(--bvt-text);
  }
  svg {
    width: 15px;
    height: 15px;
  }
  @media (max-width: ${RAIL}px) {
    display: none;
  }
`;

const Nav = styled.nav`
  position: relative;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: var(--bvt-s1) var(--bvt-s2) var(--bvt-s3);
  display: flex;
  flex-direction: column;
  gap: var(--bvt-s3);
`;

const ActiveIndicator = styled.div<{
  $top: number;
  $left: number;
  $width: number;
  $height: number;
  $ready: boolean;
  $suppressBar: boolean;
}>`
  position: absolute;
  top: 0;
  left: 0;
  z-index: 0;
  pointer-events: none;
  border-radius: var(--bvt-radius);
  background: var(--bvt-sel-bg);
  border-left: var(--bvt-mark-w) solid
    ${({ $suppressBar }) => ($suppressBar ? 'transparent' : 'var(--bvt-accent)')};
  width: ${({ $width }) => `${$width}px`};
  height: ${({ $height }) => `${$height}px`};
  transform: translate3d(${({ $left }) => `${$left}px`}, ${({ $top }) => `${$top}px`}, 0);
  transition: ${({ $ready }) =>
    $ready
      ? `transform calc(220ms / var(--bvt-anim)) cubic-bezier(0.22, 1, 0.36, 1),
         height calc(220ms / var(--bvt-anim)) cubic-bezier(0.22, 1, 0.36, 1),
         width calc(220ms / var(--bvt-anim)) cubic-bezier(0.22, 1, 0.36, 1),
         opacity calc(160ms / var(--bvt-anim)) var(--bvt-ease)`
      : 'none'};
  @media (prefers-reduced-motion: reduce) {
    transition: opacity 80ms linear;
  }
`;

const Section = styled.div`
  position: relative;
  z-index: 1;
  display: flex;
  flex-direction: column;
  gap: 2px;
`;

const CategorySection = styled(Section)<{ $collapsed: boolean }>`
  display: ${({ $collapsed }) => ($collapsed ? 'none' : 'flex')};
  @media (max-width: ${RAIL}px) {
    display: none;
  }
`;

const SectionLabel = styled.div<{ $collapsed: boolean }>`
  display: ${({ $collapsed }) => ($collapsed ? 'none' : 'flex')};
  align-items: center;
  justify-content: space-between;
  padding: 2px var(--bvt-s2) 4px;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.08em;
  color: var(--bvt-text3);
  white-space: nowrap;
  @media (max-width: ${RAIL}px) {
    display: none;
  }
`;

const RailDivider = styled.div<{ $collapsed: boolean }>`
  display: ${({ $collapsed }) => ($collapsed ? 'block' : 'none')};
  height: 1px;
  margin: 0 var(--bvt-s2);
  background: var(--bvt-border2);
  @media (max-width: ${RAIL}px) {
    display: block;
  }
`;

const NavKbd = styled.span<{ $collapsed: boolean }>`
  display: ${({ $collapsed }) => ($collapsed ? 'none' : 'inline')};
  flex: none;
  font-size: 10px;
  color: var(--bvt-text3);
  opacity: 0;
  transition: opacity 0.15s var(--bvt-ease);
  @media (max-width: ${RAIL}px) {
    display: none;
  }
`;

const NavLabel = styled.span<{ $collapsed: boolean }>`
  display: ${({ $collapsed }) => ($collapsed ? 'none' : 'block')};
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: left;
  @media (max-width: ${RAIL}px) {
    display: none;
  }
`;

const NavIconWrap = styled.span`
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
`;

export type NavTone = 'accent' | 'warn' | 'danger' | 'success';
export type NavGlow = 'sweep' | 'pulse' | 'soft';

function toneColor(tone?: NavTone): string {
  switch (tone) {
    case 'warn':
      return 'var(--bvt-warn)';
    case 'danger':
      return 'var(--bvt-danger)';
    case 'success':
      return 'var(--bvt-success)';
    default:
      return 'var(--bvt-accent)';
  }
}

const navStripSweep = keyframes`
  0% { transform: translateY(-100%); }
  100% { transform: translateY(100%); }
`;

const navStripPulse = keyframes`
  0%, 100% { opacity: 0.55; }
  50% { opacity: 1; }
`;

const dotRipple = keyframes`
  0% { transform: scale(1); opacity: 0.65; }
  75%, 100% { transform: scale(2.1); opacity: 0; }
`;

const NavBadge = styled.span<{ $collapsed: boolean; $tone?: NavTone }>`
  display: ${({ $collapsed }) => ($collapsed ? 'none' : 'inline-flex')};
  flex: none;
  min-width: 20px;
  height: 20px;
  padding: 0 8px;
  align-items: center;
  justify-content: center;
  border-radius: 9999px;
  background: ${({ $tone }) => toneColor($tone)};
  color: var(--bvt-on-btn);
  font-size: 11px;
  font-weight: 500;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  @media (max-width: ${RAIL}px) {
    display: none;
  }
`;

const NavStatusPill = styled.span<{ $collapsed: boolean }>`
  display: ${({ $collapsed }) => ($collapsed ? 'none' : 'inline-flex')};
  flex: none;
  height: 20px;
  padding: 0 8px;
  gap: 4px;
  align-items: center;
  justify-content: center;
  border-radius: 9999px;
  background: var(--bvt-surface2);
  border: 1px solid var(--bvt-border);
  color: var(--bvt-text);
  font-size: 11px;
  font-weight: 500;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  @media (max-width: ${RAIL}px) {
    display: none;
  }
`;

const NavCount = styled.span<{ $collapsed: boolean }>`
  display: ${({ $collapsed }) => ($collapsed ? 'none' : 'inline')};
  flex: none;
  font-size: var(--bvt-fz-xs);
  color: var(--bvt-text3);
  font-variant-numeric: tabular-nums;
  @media (max-width: ${RAIL}px) {
    display: none;
  }
`;

const NavDot = styled.span<{ $collapsed: boolean; $tone?: NavTone; $pulse?: boolean }>`
  display: ${({ $collapsed }) => ($collapsed ? 'block' : 'none')};
  position: absolute;
  top: -2px;
  right: -3px;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: ${({ $tone }) => toneColor($tone)};
  box-shadow: 0 0 6px color-mix(in srgb, ${({ $tone }) => toneColor($tone)} 65%, transparent);
  ${({ $pulse, $tone }) =>
    $pulse &&
    css`
      &::after {
        content: '';
        position: absolute;
        inset: 0;
        border-radius: 50%;
        background: ${toneColor($tone)};
        animation: ${dotRipple} calc(1.8s / var(--bvt-anim)) ease-out infinite;
      }
      @media (prefers-reduced-motion: reduce) {
        &::after {
          animation: none;
          opacity: 0;
        }
      }
    `}
  @media (max-width: ${RAIL}px) {
    display: block;
  }
`;

const NavInlineDot = styled.span<{ $collapsed: boolean; $tone?: NavTone; $pulse?: boolean }>`
  display: ${({ $collapsed }) => ($collapsed ? 'none' : 'inline-block')};
  position: relative;
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: ${({ $tone }) => toneColor($tone)};
  box-shadow: 0 0 6px color-mix(in srgb, ${({ $tone }) => toneColor($tone)} 65%, transparent);
  ${({ $pulse, $tone }) =>
    $pulse &&
    css`
      &::after {
        content: '';
        position: absolute;
        inset: 0;
        border-radius: 50%;
        background: ${toneColor($tone)};
        animation: ${dotRipple} calc(1.8s / var(--bvt-anim)) ease-out infinite;
      }
      @media (prefers-reduced-motion: reduce) {
        &::after {
          animation: none;
          opacity: 0;
        }
      }
    `}
  @media (max-width: ${RAIL}px) {
    display: none;
  }
`;

const NavItem = styled.button<{
  $active: boolean;
  $collapsed: boolean;
  $glow?: NavGlow;
  $glowTone?: NavTone;
  $indicatorActive?: boolean;
}>`
  position: relative;
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: ${({ $collapsed }) => ($collapsed ? 'center' : 'flex-start')};
  gap: 8px;
  width: 100%;
  height: ${NAV_H}px;
  padding: ${({ $collapsed }) => ($collapsed ? '0' : '0 8px 0 24px')};
  background: ${({ $active, $indicatorActive }) =>
    $active && !$indicatorActive ? 'var(--bvt-sel-bg)' : 'transparent'};
  border: none;
  border-left: var(--bvt-mark-w) solid
    ${({ $active, $glow, $indicatorActive }) =>
      $active && !$glow && !$indicatorActive ? 'var(--bvt-accent)' : 'transparent'};
  border-radius: var(--bvt-radius);
  font-size: var(--bvt-fz-md);
  cursor: pointer;
  color: ${({ $active }) => ($active ? 'var(--bvt-sel-text)' : 'var(--bvt-text2)')};
  font-weight: ${({ $active }) => ($active ? 600 : 400)};
  transition:
    background-color 160ms var(--bvt-ease),
    border-color 160ms var(--bvt-ease),
    color 160ms var(--bvt-ease),
    transform 160ms var(--bvt-ease),
    opacity 160ms var(--bvt-ease);
  & > * {
    position: relative;
    z-index: 1;
  }
  ${({ $glow, $glowTone }) =>
    $glow &&
    css`
      &::before {
        content: '';
        position: absolute;
        left: 0;
        top: 6px;
        bottom: 6px;
        width: 2px;
        border-radius: 9999px;
        overflow: hidden;
        pointer-events: none;
        background: ${$glow === 'sweep'
          ? `color-mix(in srgb, ${toneColor($glowTone)} 32%, transparent)`
          : toneColor($glowTone)};
        box-shadow: 0 0 8px color-mix(in srgb, ${toneColor($glowTone)} 55%, transparent);
        ${$glow === 'pulse' &&
        css`
          animation: ${navStripPulse} calc(2s / var(--bvt-anim)) ease-in-out infinite;
        `}
      }
    `}
  ${({ $glow, $glowTone }) =>
    $glow === 'sweep' &&
    css`
      &::after {
        content: '';
        position: absolute;
        left: 0;
        top: 6px;
        bottom: 6px;
        width: 2px;
        border-radius: 9999px;
        pointer-events: none;
        background: linear-gradient(
          180deg,
          transparent 0%,
          ${toneColor($glowTone)} 50%,
          transparent 100%
        );
        animation: ${navStripSweep} calc(1.8s / var(--bvt-anim)) ease-in-out infinite;
      }
    `}
  @media (prefers-reduced-motion: reduce) {
    &::before,
    &::after {
      animation: none;
    }
    &::after {
      opacity: 0;
    }
  }
  svg {
    width: 15px;
    height: 15px;
    flex: none;
  }
  &:hover {
    background: ${({ $active, $indicatorActive }) =>
      $active ? ($indicatorActive ? 'transparent' : 'var(--bvt-sel-bg)') : 'var(--bvt-hover)'};
    color: ${({ $active }) => ($active ? 'var(--bvt-sel-text)' : 'var(--bvt-text)')};
  }
  &:active {
    transform: scale(0.985);
  }
  &:focus-visible {
    outline: 2px solid var(--bvt-accent);
    outline-offset: -2px;
  }
  &:hover ${NavKbd}, &:focus-visible ${NavKbd} {
    opacity: 1;
  }
  @media (max-width: ${RAIL}px) {
    justify-content: center;
    padding: 0;
  }
`;

const CategoryDrop = styled.div<{ $over: boolean }>`
  border-radius: var(--bvt-radius);
  outline: ${({ $over }) => ($over ? '2px solid var(--bvt-accent)' : 'none')};
  outline-offset: -2px;
  background: ${({ $over }) => ($over ? 'var(--bvt-sel-bg)' : 'transparent')};
`;

function CategoryDropTarget({ category, children }: { category: string; children: ReactNode }) {
  const { setNodeRef, isOver } = useDroppable({ id: `category:${category}`, data: { category } });
  return <CategoryDrop ref={setNodeRef} data-drop-category={category} $over={isOver}>{children}</CategoryDrop>;
}

const CategoryItem = styled.button<{ $active: boolean; $indicatorActive?: boolean }>`
  display: flex;
  align-items: center;
  gap: var(--bvt-s2);
  width: 100%;
  height: 30px;
  padding: 0 8px 0 24px;
  background: ${({ $active, $indicatorActive }) =>
    $active && !$indicatorActive ? 'var(--bvt-sel-bg)' : 'transparent'};
  border: none;
  border-left: var(--bvt-mark-w) solid
    ${({ $active, $indicatorActive }) =>
      $active && !$indicatorActive ? 'var(--bvt-accent)' : 'transparent'};
  border-radius: var(--bvt-radius);
  font-size: var(--bvt-fz-sm);
  cursor: pointer;
  color: ${({ $active }) => ($active ? 'var(--bvt-sel-text)' : 'var(--bvt-text2)')};
  font-weight: ${({ $active }) => ($active ? 600 : 400)};
  transition:
    background-color 0.14s var(--bvt-ease),
    border-color 0.14s var(--bvt-ease),
    color 0.14s var(--bvt-ease);
  svg {
    width: 13px;
    height: 13px;
    flex: none;
    opacity: ${({ $active }) => ($active ? 1 : 0.72)};
  }
  &:hover {
    background: ${({ $active, $indicatorActive }) =>
      $active ? ($indicatorActive ? 'transparent' : 'var(--bvt-sel-bg)') : 'var(--bvt-hover)'};
    color: ${({ $active }) => ($active ? 'var(--bvt-sel-text)' : 'var(--bvt-text)')};
  }
  .name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    text-align: left;
  }
  .cnt {
    flex: none;
    font-size: var(--bvt-fz-xs);
    color: var(--bvt-text3);
    font-variant-numeric: tabular-nums;
  }
`;

const EmptyCategoryHint = styled.div`
  padding: 4px 8px 4px 24px;
  font-size: var(--bvt-fz-xs);
  color: var(--bvt-text3);
`;

const SectionAddBtn = styled.button`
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

const ListActions = styled.span`
  flex: none;
  display: none;
  align-items: center;
  gap: 2px;
`;

const ListRowWrap = styled.div<{ $over?: boolean }>`
  position: relative;
  display: flex;
  align-items: center;
  border-radius: var(--bvt-radius);
  outline: ${({ $over }) => ($over ? '2px solid var(--bvt-accent)' : 'none')};
  outline-offset: -2px;
  background: ${({ $over }) => ($over ? 'var(--bvt-sel-bg)' : 'transparent')};
  &:hover ${ListActions}, &:focus-within ${ListActions} {
    display: inline-flex;
  }
  &:hover .list-cnt, &:focus-within .list-cnt {
    display: none;
  }
`;

const ListActionBtn = styled.button`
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
  &.danger:hover {
    background: var(--bvt-danger-l);
    color: var(--bvt-danger);
  }
`;

function ListDropTarget({ listId, children }: { listId: string; children: ReactNode }) {
  const { setNodeRef, isOver } = useDroppable({ id: `list:${listId}`, data: { listId } });
  return (
    <ListRowWrap ref={setNodeRef} data-drop-list={listId} $over={isOver}>
      {children}
    </ListRowWrap>
  );
}

const Footer = styled.div<{ $collapsed: boolean }>`
  flex: none;
  display: flex;
  flex-direction: column;
  align-items: ${({ $collapsed }) => ($collapsed ? 'center' : 'stretch')};
  gap: var(--bvt-s2);
  padding: ${({ $collapsed }) => ($collapsed ? 'var(--bvt-s2) 0' : 'var(--bvt-s3)')};
  border-top: 1px solid var(--bvt-border2);
  @media (max-width: ${RAIL}px) {
    align-items: center;
    padding: var(--bvt-s2) 0;
  }
`;

const ThemeSwitch = styled.button<{ $collapsed: boolean }>`
  display: flex;
  align-items: center;
  justify-content: ${({ $collapsed }) => ($collapsed ? 'center' : 'flex-start')};
  gap: var(--bvt-s2);
  height: 28px;
  padding: 0 var(--bvt-s2);
  background: transparent;
  border: none;
  border-radius: var(--bvt-radius);
  color: var(--bvt-text2);
  font-size: var(--bvt-fz-sm);
  cursor: pointer;
  &:hover {
    background: var(--bvt-hover);
    color: var(--bvt-text);
  }
  .mark {
    width: 14px;
    height: 14px;
    flex: none;
  }
  .mark svg {
    width: 100%;
    height: 100%;
    display: block;
  }
  .name {
    display: ${({ $collapsed }) => ($collapsed ? 'none' : 'inline')};
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    @media (max-width: ${RAIL}px) {
      display: none;
    }
  }
`;

const ModeSlot = styled.div<{ $collapsed: boolean }>`
  display: flex;
  justify-content: ${({ $collapsed }) => ($collapsed ? 'center' : 'flex-start')};
  ${({ $collapsed }) =>
    $collapsed &&
    css`
      button {
        width: 28px;
        padding: 0;
      }
      button > div {
        display: none;
      }
      button > span {
        transform: none;
      }
    `}
  @media (max-width: ${RAIL}px) {
    justify-content: center;
  }
`;

export interface NavItemDef {
  key: string;
  label: string;
  icon: LucideIcon;
  badge?: number;
  badgeTone?: NavTone;
  dot?: boolean;
  glow?: NavGlow;
  statusTitle?: string;
}

export function Sidebar({
  items,
  active,
  onNavigate,
}: {
  items: NavItemDef[];
  active: string;
  onNavigate: (key: string) => void;
}) {
  const { t } = useTranslation(['nav', 'common']);
  const { theme, mode, systemTheme, motifImage, appIcon, cycleTheme } = useThemeStore();
  const vaultItems = useVaultStore((s) => s.items);
  const categoryFilter = useVaultStore((s) => s.categoryFilter);
  const quickFilter = useVaultStore((s) => s.quickFilter);
  const sidebarCollapsed = useVaultStore((s) => s.sidebarCollapsed);
  const setCategoryFilter = useVaultStore((s) => s.setCategoryFilter);
  const setQuickFilter = useVaultStore((s) => s.setQuickFilter);
  const setSortOrder = useVaultStore((s) => s.setSortOrder);
  const toggleSidebar = useVaultStore((s) => s.toggleSidebar);
  const lists = useListStore((s) => s.lists);
  const activeListId = useListStore((s) => s.activeListId);
  const loadLists = useListStore((s) => s.loadLists);
  const setActiveList = useListStore((s) => s.setActiveList);
  const openCreateDialog = useListStore((s) => s.openCreateDialog);
  const openEditDialog = useListStore((s) => s.openEditDialog);
  const deleteList = useListStore((s) => s.deleteList);
  const collapseMode = usePreferences((s) => s.collapseMode);
  const setCollapseMode = usePreferences((s) => s.setCollapseMode);
  const hidden = collapseMode === 'hidden' && sidebarCollapsed;
  const navRef = useRef<HTMLElement | null>(null);
  const [indicator, setIndicator] = useState<{
    top: number;
    left: number;
    width: number;
    height: number;
    suppressBar: boolean;
  } | null>(null);
  const [indicatorReady, setIndicatorReady] = useState(false);

  useEffect(() => {
    void loadLists();
  }, [loadLists]);

  const resolved = resolveMode(mode, systemTheme);
  const pal = THEMES[theme][resolved];
  const mod = detectPlatform() === 'mac' ? '⌘' : 'Ctrl ';

  const { categories, recentCount, alertCount } = useMemo(() => {
    const cutoff = Math.floor(Date.now() / 1000) - RECENT_WINDOW_SECS;
    const catMap = new Map<string, number>();
    let recent = 0;
    let alert = 0;

    for (const item of vaultItems) {
      const cat = effectiveCategory(item) || t('common:status.uncategorized');
      catMap.set(cat, (catMap.get(cat) ?? 0) + 1);
      if (item.meta.added_at >= cutoff) recent += 1;
      const isMissing = item.meta.missing_three_piece.length > 0;
      const isOut = isItemOutdated(item);
      if (isMissing || isOut) alert += 1;
    }

    const sortedCats = [...catMap.entries()].sort(
      (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
    );

    return {
      categories: sortedCats,
      recentCount: recent,
      alertCount: alert,
    };
  }, [vaultItems, t]);

  const isAllActive =
    active === 'gallery' && activeListId === null && categoryFilter === null && quickFilter === 'all';
  const isRecentActive =
    active === 'gallery' &&
    activeListId === null &&
    categoryFilter === null &&
    quickFilter === 'recent';
  const isAlertActive = active === 'updates';

  useLayoutEffect(() => {
    const navEl = navRef.current;
    if (!navEl) return;
    const measure = () => {
      const target = navEl.querySelector<HTMLElement>('[data-sidebar-active="true"]');
      if (!target) {
        setIndicator(null);
        return;
      }
      const navRect = navEl.getBoundingClientRect();
      const elRect = target.getBoundingClientRect();
      if (elRect.width === 0 || elRect.height === 0) {
        setIndicator(null);
        return;
      }
      setIndicator({
        top: elRect.top - navRect.top + navEl.scrollTop,
        left: elRect.left - navRect.left + navEl.scrollLeft,
        width: elRect.width,
        height: elRect.height,
        suppressBar: target.dataset.sidebarGlow === 'true',
      });
      requestAnimationFrame(() => setIndicatorReady(true));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(navEl);
    return () => ro.disconnect();
  }, [
    active,
    activeListId,
    categoryFilter,
    quickFilter,
    sidebarCollapsed,
    categories.length,
    lists.length,
    items,
  ]);

  const hasIndicator = indicator !== null;

  const handleDeleteList = async (list: VaultList) => {
    const ok = await confirmation(
      t('nav:sidebar.deleteListTitle'),
      t('nav:sidebar.deleteListConfirm', { name: list.name }),
    );
    if (!ok) return;
    try {
      await deleteList(list.id);
    } catch {
      return;
    }
  };

  const currentThemeName = t(`common:theme.names.${theme}`);
  const currentThemeLabel = t('common:theme.label', { name: currentThemeName });

  return (
    <Wrap $collapsed={sidebarCollapsed} $hidden={hidden} aria-hidden={hidden}>
      <Motif $src={motifImage ?? motifSidebarSrc(theme, resolved)} />
      <Inner>
        <BrandRow $collapsed={sidebarCollapsed}>
          <BrandLeft>
            <Seal src={APP_ICON_SRC[appIcon]} alt="" />
            <BrandText $collapsed={sidebarCollapsed}>
              <span className="zh">{t('common:brand.name')}</span>
              <span className="en">{t('common:brand.english').toUpperCase()}</span>
            </BrandText>
          </BrandLeft>
          <CollapseBtn
            type="button"
            onClick={() => {
              if (sidebarCollapsed && collapseMode === 'hidden') setCollapseMode('rail');
              toggleSidebar();
            }}
            title={sidebarCollapsed ? t('nav:sidebar.expand') : t('nav:sidebar.collapse')}
            aria-label={sidebarCollapsed ? t('nav:sidebar.expand') : t('nav:sidebar.collapse')}
          >
            {sidebarCollapsed ? <PanelLeftOpen /> : <PanelLeftClose />}
          </CollapseBtn>
        </BrandRow>

        <Nav ref={navRef} aria-label={t('nav:sidebar.ariaLabel')}>
          {indicator && (
            <ActiveIndicator
              aria-hidden
              $top={indicator.top}
              $left={indicator.left}
              $width={indicator.width}
              $height={indicator.height}
              $ready={indicatorReady}
              $suppressBar={indicator.suppressBar}
            />
          )}
          <Section>
            <SectionLabel $collapsed={sidebarCollapsed}>{t('nav:sidebar.sections.vault')}</SectionLabel>

            <NavItem
              type="button"
              $active={isAllActive}
              $indicatorActive={hasIndicator}
              $collapsed={sidebarCollapsed}
              data-sidebar-active={isAllActive ? 'true' : undefined}
              aria-current={isAllActive ? 'page' : undefined}
              title={t('nav:sidebar.items.allTitle', { count: vaultItems.length })}
              onClick={() => {
                setActiveList(null);
                setCategoryFilter(null);
                setQuickFilter('all');
                onNavigate('gallery');
              }}
            >
              <NavIconWrap>
                <LayoutGrid />
              </NavIconWrap>
              <NavLabel $collapsed={sidebarCollapsed}>{t('nav:sidebar.items.all')}</NavLabel>
              {vaultItems.length > 0 ? (
                <NavCount $collapsed={sidebarCollapsed}>{vaultItems.length}</NavCount>
              ) : (
                <NavKbd $collapsed={sidebarCollapsed}>{mod}1</NavKbd>
              )}
            </NavItem>

            <NavItem
              type="button"
              $active={isRecentActive}
              $indicatorActive={hasIndicator}
              $collapsed={sidebarCollapsed}
              data-sidebar-active={isRecentActive ? 'true' : undefined}
              aria-current={isRecentActive ? 'page' : undefined}
              title={t('nav:sidebar.items.recent')}
              onClick={() => {
                setActiveList(null);
                setCategoryFilter(null);
                setQuickFilter('recent');
                setSortOrder('added_desc');
                onNavigate('gallery');
              }}
            >
              <NavIconWrap>
                <Clock />
              </NavIconWrap>
              <NavLabel $collapsed={sidebarCollapsed}>{t('nav:sidebar.items.recent')}</NavLabel>
              {recentCount > 0 && (
                <NavCount $collapsed={sidebarCollapsed}>{recentCount}</NavCount>
              )}
            </NavItem>

            <NavItem
              type="button"
              $active={isAlertActive}
              $indicatorActive={hasIndicator}
              $collapsed={sidebarCollapsed}
              data-sidebar-active={isAlertActive ? 'true' : undefined}
              aria-current={isAlertActive ? 'page' : undefined}
              title={
                alertCount > 0
                  ? t('nav:sidebar.items.updatesCountTitle', { count: alertCount })
                  : t('nav:sidebar.items.updates')
              }
              onClick={() => {
                onNavigate('updates');
              }}
            >
              <NavIconWrap>
                <Bell />
                {alertCount > 0 && <NavDot $collapsed={sidebarCollapsed} $tone="warn" aria-hidden />}
              </NavIconWrap>
              <NavLabel $collapsed={sidebarCollapsed}>{t('nav:sidebar.items.updates')}</NavLabel>
              {alertCount > 0 && (
                <NavBadge $collapsed={sidebarCollapsed} $tone="warn">
                  {alertCount > 99 ? '99+' : alertCount}
                </NavBadge>
              )}
            </NavItem>
          </Section>

          <CategorySection $collapsed={sidebarCollapsed}>
            <SectionLabel $collapsed={sidebarCollapsed}>
              <span>{t('nav:sidebar.sections.categories')}</span>
              {categories.length > 0 && <span>{categories.length}</span>}
            </SectionLabel>
            {categories.length === 0 ? (
              <EmptyCategoryHint>{t('nav:sidebar.emptyCategories')}</EmptyCategoryHint>
            ) : (
              categories.map(([cat, count]) => {
                const catActive = active === 'gallery' && activeListId === null && categoryFilter === cat;
                return <CategoryDropTarget key={cat} category={cat}>
                  <CategoryItem
                    type="button"
                    $active={catActive}
                    $indicatorActive={hasIndicator}
                    data-sidebar-active={catActive ? 'true' : undefined}
                    title={t('nav:sidebar.countTitle', { name: cat, count })}
                    onClick={() => {
                      setActiveList(null);
                      if (categoryFilter === cat && activeListId === null) {
                        setCategoryFilter(null);
                      } else {
                        setCategoryFilter(cat);
                        setQuickFilter('all');
                      }
                      onNavigate('gallery');
                    }}
                  >
                    <Folder aria-hidden />
                    <span className="name">{cat}</span>
                    <span className="cnt">{count}</span>
                  </CategoryItem>
                </CategoryDropTarget>;
              })
            )}
          </CategorySection>

          <CategorySection $collapsed={sidebarCollapsed}>
            <SectionLabel $collapsed={sidebarCollapsed}>
              <span>{t('nav:sidebar.sections.lists')}</span>
              <SectionAddBtn
                type="button"
                aria-label={t('nav:sidebar.createList')}
                title={t('nav:sidebar.createList')}
                onClick={() => openCreateDialog('manual')}
              >
                <Plus size={12} aria-hidden />
              </SectionAddBtn>
            </SectionLabel>
            {lists.length === 0 ? (
              <EmptyCategoryHint>{t('nav:sidebar.emptyLists')}</EmptyCategoryHint>
            ) : (
              lists.map((list) => {
                const listActive = active === 'gallery' && activeListId === list.id;
                const isSmart = list.kind.type === 'smart';
                const rowContent = (
                  <CategoryItem
                    type="button"
                    $active={listActive}
                    $indicatorActive={hasIndicator}
                    data-sidebar-active={listActive ? 'true' : undefined}
                    title={
                      isSmart && list.kind.type === 'smart'
                        ? `${list.name} · ${list.kind.query}`
                        : t('nav:sidebar.countTitle', {
                            name: list.name,
                            count: list.kind.type === 'manual' ? list.kind.item_ids.length : 0,
                          })
                    }
                    onClick={() => {
                      setCategoryFilter(null);
                      setQuickFilter('all');
                      setActiveList(list.id);
                      onNavigate('gallery');
                    }}
                  >
                    {isSmart ? <Sparkles aria-hidden /> : <List aria-hidden />}
                    <span className="name">{list.name}</span>
                    {!isSmart && list.kind.type === 'manual' && (
                      <span className="cnt list-cnt">{list.kind.item_ids.length}</span>
                    )}
                    <ListActions onClick={(e) => e.stopPropagation()}>
                      <ListActionBtn
                        type="button"
                        aria-label={t('nav:sidebar.editListLabel', { name: list.name })}
                        title={t('nav:sidebar.editList')}
                        onClick={() => openEditDialog(list)}
                      >
                        <Pencil size={11} aria-hidden />
                      </ListActionBtn>
                      <ListActionBtn
                        type="button"
                        className="danger"
                        aria-label={t('nav:sidebar.deleteListLabel', { name: list.name })}
                        title={t('nav:sidebar.deleteList')}
                        onClick={() => void handleDeleteList(list)}
                      >
                        <Trash2 size={11} aria-hidden />
                      </ListActionBtn>
                    </ListActions>
                  </CategoryItem>
                );

                return isSmart ? (
                  <ListRowWrap key={list.id}>{rowContent}</ListRowWrap>
                ) : (
                  <ListDropTarget key={list.id} listId={list.id}>
                    {rowContent}
                  </ListDropTarget>
                );
              })
            )}
          </CategorySection>

          <RailDivider $collapsed={sidebarCollapsed} />

          <Section>
            <SectionLabel $collapsed={sidebarCollapsed}>{t('nav:sidebar.sections.tools')}</SectionLabel>
            {items.map((it, i) => {
              const hasBadge = Boolean(it.badge && it.badge > 0);
              const showDot = hasBadge || Boolean(it.dot);
              const pulseDot = it.glow === 'sweep' || it.glow === 'pulse';
              return (
                <NavItem
                  key={it.key}
                  type="button"
                  $active={active === it.key}
                  $indicatorActive={hasIndicator}
                  $collapsed={sidebarCollapsed}
                  $glow={it.glow}
                  $glowTone={it.badgeTone}
                  data-sidebar-active={active === it.key ? 'true' : undefined}
                  data-sidebar-glow={it.glow ? 'true' : undefined}
                  aria-current={active === it.key ? 'page' : undefined}
                  title={it.statusTitle ?? it.label}
                  onClick={() => onNavigate(it.key)}
                >
                  <NavIconWrap>
                    <it.icon />
                    {showDot && (
                      <NavDot
                        $collapsed={sidebarCollapsed}
                        $tone={it.badgeTone}
                        $pulse={pulseDot}
                        aria-hidden
                      />
                    )}
                  </NavIconWrap>
                  <NavLabel $collapsed={sidebarCollapsed}>{it.label}</NavLabel>
                  {hasBadge ? (
                    it.glow ? (
                      <NavStatusPill $collapsed={sidebarCollapsed}>
                        <NavInlineDot
                          $collapsed={sidebarCollapsed}
                          $tone={it.badgeTone}
                          $pulse={pulseDot}
                          aria-hidden
                        />
                        <span>{it.badge! > 99 ? '99+' : it.badge}</span>
                      </NavStatusPill>
                    ) : (
                      <NavBadge $collapsed={sidebarCollapsed} $tone={it.badgeTone}>
                        {it.badge! > 99 ? '99+' : it.badge}
                      </NavBadge>
                    )
                  ) : it.dot ? (
                    <NavInlineDot
                      $collapsed={sidebarCollapsed}
                      $tone={it.badgeTone}
                      $pulse={pulseDot}
                      aria-hidden
                    />
                  ) : (
                    <NavKbd $collapsed={sidebarCollapsed}>{mod}{i + 2}</NavKbd>
                  )}
                </NavItem>
              );
            })}
          </Section>
        </Nav>

        <Footer $collapsed={sidebarCollapsed}>
          <ThemeSwitch
            type="button"
            $collapsed={sidebarCollapsed}
            onClick={cycleTheme}
            title={currentThemeLabel}
          >
            <span
              className="mark"
              dangerouslySetInnerHTML={{ __html: brandMark(theme, pal.accent) }}
            />
            <span className="name">{currentThemeLabel}</span>
          </ThemeSwitch>
          <ModeSlot $collapsed={sidebarCollapsed}>
            <ModeToggle />
          </ModeSlot>
        </Footer>
      </Inner>
      <ListDialog />
    </Wrap>
  );
}
