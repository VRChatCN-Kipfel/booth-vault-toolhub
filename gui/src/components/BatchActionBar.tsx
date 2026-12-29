import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import styled from 'styled-components';
import { createPortal } from 'react-dom';
import { useDndContext, useDndMonitor } from '@dnd-kit/core';
import { FolderPlus, Plus, Tag, Wrench, X } from 'lucide-react';
import { filterVaultItems, useVaultStore } from '../store/vaultStore';
import { useListStore, type ManualVaultList } from '../store/listStore';
import { addTag } from '../lib/overrides';
import { repairItems } from '../lib/repair';
import { SecondaryButton, Input } from './ui';

const Bar = styled.div.attrs({ className: 'bvt-glass' })`
  position: fixed;
  z-index: var(--bvt-z-batch);
  bottom: 48px;
  left: 50%;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: var(--bvt-s2);
  max-width: calc(100vw - 32px);
  padding: var(--bvt-s2) var(--bvt-s3);
  border-radius: var(--bvt-radius-overlay);
  box-shadow: var(--bvt-shadow-2);
  transform: translateX(-50%);
  animation: bvtBatchIn calc(200ms / var(--bvt-anim)) var(--bvt-ease-out) both;
  @keyframes bvtBatchIn {
    from { opacity: 0; transform: translate(-50%, 14px); }
    to { opacity: 1; transform: translate(-50%, 0); }
  }
  button { white-space: nowrap; }
  .hint {
    color: var(--bvt-text3);
    font-size: var(--bvt-fz-xs);
    white-space: nowrap;
    @media (max-width: 960px) {
      display: none;
    }
  }
`;

const PickerWrap = styled.div`
  position: relative;
  display: inline-flex;
`;

const PickerMenu = styled.div.attrs({ className: 'bvt-glass' })`
  position: absolute;
  bottom: calc(100% + 8px);
  left: 0;
  min-width: 180px;
  max-width: 240px;
  max-height: 240px;
  overflow-y: auto;
  padding: 4px;
  border-radius: var(--bvt-radius);
  box-shadow: var(--bvt-shadow-2);
  display: flex;
  flex-direction: column;
  gap: 2px;
`;

const PickerItem = styled.button`
  width: 100%;
  height: 30px;
  padding: 0 8px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  border: none;
  border-radius: var(--bvt-radius-sm);
  background: transparent;
  color: var(--bvt-text);
  font-size: var(--bvt-fz-xs);
  text-align: left;
  cursor: pointer;
  &:hover {
    background: var(--bvt-hover);
  }
  .label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .cnt {
    flex: none;
    color: var(--bvt-text3);
    font-variant-numeric: tabular-nums;
  }
`;

export function BatchActionBar() {
  const { t } = useTranslation('gallery');
  const selectedIds = useVaultStore((s) => s.selectedIds);
  const setSelection = useVaultStore((s) => s.setSelection);
  const lists = useListStore((s) => s.lists);
  const activeListId = useListStore((s) => s.activeListId);
  const addItemsToManualList = useListStore((s) => s.addItemsToManualList);
  const openCreateDialog = useListStore((s) => s.openCreateDialog);
  const manualLists = useMemo(
    () => lists.filter((l): l is ManualVaultList => l.kind.type === 'manual'),
    [lists],
  );
  const { active } = useDndContext();
  const [tagOpen, setTagOpen] = useState(false);
  const [listPickerOpen, setListPickerOpen] = useState(false);
  const [tag, setTag] = useState('');
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const pickerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (tagOpen) inputRef.current?.focus();
  }, [tagOpen]);
  useEffect(() => {
    if (!listPickerOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(e.target as Node)) {
        setListPickerOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setListPickerOpen(false);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [listPickerOpen]);
  useDndMonitor({
    onDragStart() {
      setTagOpen(false);
      setListPickerOpen(false);
    },
    onDragEnd() { setBusy(false); },
    onDragCancel() { setBusy(false); },
  });
  if (selectedIds.length < 2 || active || busy) return null;
  const state = useVaultStore.getState();
  const baseVisible = filterVaultItems(state.items, state);
  const currentList = activeListId ? lists.find((l) => l.id === activeListId) : undefined;
  const manualIdSet =
    currentList?.kind.type === 'manual' ? new Set(currentList.kind.item_ids) : null;
  const visible = new Set(
    (manualIdSet ? baseVisible.filter((item) => manualIdSet.has(item.meta.item_id)) : baseVisible)
      .map((item) => item.meta.item_id),
  );
  const items = state.items.filter((item) => visible.has(item.meta.item_id) && selectedIds.includes(item.meta.item_id));
  if (items.length < 2) return null;
  const run = (action: () => Promise<void>) => {
    setBusy(true);
    void action().finally(() => setBusy(false));
  };
  const itemIds = items.map((item) => item.meta.item_id);
  return createPortal(
    <Bar role="toolbar" aria-label={t('batch.toolbarAria')}>
      <span>{t('batch.selectedCount', { count: items.length })}</span>
      <PickerWrap ref={pickerRef}>
        <SecondaryButton
          type="button"
          onClick={() => {
            setTagOpen(false);
            setListPickerOpen((v) => !v);
          }}
        >
          <FolderPlus size={13} />
          {t('batch.addToList')}
        </SecondaryButton>
        {listPickerOpen && (
          <PickerMenu role="menu" aria-label={t('batch.pickListAria')}>
            {manualLists.map((list) => (
              <PickerItem
                key={list.id}
                type="button"
                role="menuitem"
                onClick={() => {
                  setListPickerOpen(false);
                  void addItemsToManualList(list.id, itemIds);
                }}
              >
                <span className="label">{list.name}</span>
                <span className="cnt">{list.kind.item_ids.length}</span>
              </PickerItem>
            ))}
            <PickerItem
              type="button"
              role="menuitem"
              onClick={() => {
                setListPickerOpen(false);
                openCreateDialog('manual');
              }}
            >
              <span className="label" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <Plus size={12} aria-hidden />
                {t('batch.newManualList')}
              </span>
            </PickerItem>
          </PickerMenu>
        )}
      </PickerWrap>
      {tagOpen ? (
        <Input ref={inputRef} value={tag} aria-label={t('batch.addTagAria')} placeholder={t('batch.tagPlaceholder')} style={{ width: 140 }} onChange={(event) => setTag(event.target.value)} onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === 'Enter' && tag.trim()) {
            run(() => addTag(items, tag.trim()).then(() => { setTag(''); setTagOpen(false); }));
          }
          if (event.key === 'Escape') setTagOpen(false);
        }} />
      ) : <SecondaryButton type="button" onClick={() => { setListPickerOpen(false); setTagOpen(true); }}><Tag size={13} />{t('batch.addTag')}</SecondaryButton>}
      <SecondaryButton type="button" onClick={() => run(() => repairItems(items))}><Wrench size={13} />{t('batch.repairThreePiece')}</SecondaryButton>
      <SecondaryButton type="button" onClick={() => { setSelection([], null); setTagOpen(false); setListPickerOpen(false); }}><X size={13} />{t('batch.clearSelection')}</SecondaryButton>
      <span className="hint">{t('batch.shortcutHint')}</span>
    </Bar>,
    document.body,
  );
}
