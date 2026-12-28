import { useEffect, useRef, useState } from 'react';
import styled from 'styled-components';
import { createPortal } from 'react-dom';
import { useDndContext, useDndMonitor } from '@dnd-kit/core';
import { Tag, Wrench, X } from 'lucide-react';
import { filterVaultItems, useVaultStore } from '../store/vaultStore';
import { addTag } from '../lib/overrides';
import { repairItems } from '../lib/repair';
import { SecondaryButton, Input } from './ui';

const Bar = styled.div.attrs({ className: 'bvt-glass' })`
  position: fixed;
  z-index: var(--bvt-z-batch);
  bottom: 44px;
  left: 50%;
  display: flex;
  align-items: center;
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
  .hint { color: var(--bvt-text3); font-size: var(--bvt-fz-xs); white-space: nowrap; }
`;

export function BatchActionBar() {
  const selectedIds = useVaultStore((s) => s.selectedIds);
  const setSelection = useVaultStore((s) => s.setSelection);
  const { active } = useDndContext();
  const [tagOpen, setTagOpen] = useState(false);
  const [tag, setTag] = useState('');
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (tagOpen) inputRef.current?.focus();
  }, [tagOpen]);
  useDndMonitor({
    onDragStart() { setTagOpen(false); },
    onDragEnd() { setBusy(false); },
    onDragCancel() { setBusy(false); },
  });
  if (selectedIds.length < 2 || active || busy) return null;
  const state = useVaultStore.getState();
  const visible = new Set(filterVaultItems(state.items, state).map((item) => item.meta.item_id));
  const items = state.items.filter((item) => visible.has(item.meta.item_id) && selectedIds.includes(item.meta.item_id));
  if (items.length < 2) return null;
  const run = (action: () => Promise<void>) => {
    setBusy(true);
    void action().finally(() => setBusy(false));
  };
  return createPortal(
    <Bar role="toolbar" aria-label="批量藏品操作">
      <span>已选 {items.length} 项</span>
      {tagOpen ? (
        <Input ref={inputRef} value={tag} aria-label="批量添加标签" placeholder="自定义标签" style={{ width: 140 }} onChange={(event) => setTag(event.target.value)} onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === 'Enter' && tag.trim()) {
            run(() => addTag(items, tag.trim()).then(() => { setTag(''); setTagOpen(false); }));
          }
          if (event.key === 'Escape') setTagOpen(false);
        }} />
      ) : <SecondaryButton type="button" onClick={() => setTagOpen(true)}><Tag size={13} />批量加标签</SecondaryButton>}
      <SecondaryButton type="button" onClick={() => run(() => repairItems(items))}><Wrench size={13} />修复三件套</SecondaryButton>
      <SecondaryButton type="button" onClick={() => { setSelection([], null); setTagOpen(false); }}><X size={13} />取消选择</SecondaryButton>
      <span className="hint">聚焦卡片按 D 归类</span>
    </Bar>,
    document.body,
  );
}
