import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import styled from 'styled-components';
import { List, Sparkles, X } from 'lucide-react';
import { newListId, useListStore, type VaultList } from '../store/listStore';
import { useUiStore } from '../store/uiStore';
import { AccentButton, Input, SecondaryButton } from './ui';

const PRESET_QUERIES = [
  { label: '可更新', token: 'status:outdated' },
  { label: '缺三件套', token: 'status:missing' },
  { label: '待补齐', token: 'status:unindexed' },
  { label: 'VRChat 标签', token: 'tag:VRChat' },
] as const;

const Overlay = styled.div`
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.34);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--bvt-s4);
  z-index: 980;
  animation: bvtListOverlayIn calc(0.16s / var(--bvt-anim)) ease both;
  @keyframes bvtListOverlayIn {
    from { opacity: 0; }
    to { opacity: 1; }
  }
`;

const Panel = styled.form`
  width: min(460px, 100%);
  background: var(--bvt-surface);
  border: 1px solid var(--bvt-border);
  border-radius: var(--bvt-radius-overlay);
  box-shadow: var(--bvt-shadow-2);
  padding: var(--bvt-s5);
  display: flex;
  flex-direction: column;
  gap: var(--bvt-s4);
  animation: bvtListDialogIn calc(0.18s / var(--bvt-anim)) var(--bvt-ease-out) both;
  @keyframes bvtListDialogIn {
    from { opacity: 0; transform: translateY(-8px) scale(0.985); }
    to { opacity: 1; transform: translateY(0) scale(1); }
  }
`;

const Head = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--bvt-s3);
`;

const Title = styled.h3`
  font-family: var(--bvt-serif);
  font-size: var(--bvt-fz-lg);
  font-weight: 600;
  letter-spacing: var(--bvt-title-track);
  color: var(--bvt-text);
  border-left: var(--bvt-mark-w) solid var(--bvt-accent);
  padding-left: var(--bvt-s3);
`;

const CloseBtn = styled.button`
  width: 28px;
  height: 28px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: var(--bvt-radius);
  background: transparent;
  color: var(--bvt-text3);
  cursor: pointer;
  &:hover {
    background: var(--bvt-hover);
    color: var(--bvt-text);
  }
`;

const KindTabs = styled.div`
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
  padding: 3px;
  border: 1px solid var(--bvt-border);
  border-radius: var(--bvt-radius);
  background: var(--bvt-surface2);
`;

const KindBtn = styled.button<{ $active: boolean }>`
  height: 30px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border: none;
  border-radius: var(--bvt-radius-sm);
  background: ${({ $active }) => ($active ? 'var(--bvt-surface)' : 'transparent')};
  color: ${({ $active }) => ($active ? 'var(--bvt-text)' : 'var(--bvt-text2)')};
  font-size: var(--bvt-fz-sm);
  font-weight: ${({ $active }) => ($active ? 600 : 400)};
  box-shadow: ${({ $active }) => ($active ? 'var(--bvt-shadow-1)' : 'none')};
  cursor: pointer;
  transition: background-color 0.14s var(--bvt-ease), color 0.14s var(--bvt-ease);
  &:disabled {
    cursor: default;
  }
`;

const Field = styled.label`
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: var(--bvt-fz-xs);
  color: var(--bvt-text2);
`;

const ChipRow = styled.div`
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
`;

const PresetChip = styled.button<{ $active: boolean }>`
  height: 24px;
  padding: 0 10px;
  border-radius: var(--bvt-pill);
  border: 1px solid ${({ $active }) => ($active ? 'var(--bvt-accent)' : 'var(--bvt-border)')};
  background: ${({ $active }) => ($active ? 'var(--bvt-accent-light)' : 'var(--bvt-surface2)')};
  color: ${({ $active }) => ($active ? 'var(--bvt-accent-deep)' : 'var(--bvt-text2)')};
  font-family: var(--bvt-mono);
  font-size: var(--bvt-fz-xs);
  cursor: pointer;
  transition: background-color 0.14s var(--bvt-ease), border-color 0.14s var(--bvt-ease);
  &:hover {
    border-color: var(--bvt-accent);
    color: var(--bvt-text);
  }
`;

const Hint = styled.div`
  font-size: var(--bvt-fz-xs);
  color: var(--bvt-text3);
  line-height: 1.5;
`;

const ErrorBox = styled.div`
  padding: 8px var(--bvt-s3);
  border-radius: var(--bvt-radius);
  border: 1px solid var(--bvt-danger);
  background: var(--bvt-danger-l);
  color: var(--bvt-danger);
  font-size: var(--bvt-fz-xs);
  word-break: break-word;
`;

const Footer = styled.div`
  display: flex;
  justify-content: flex-end;
  gap: var(--bvt-s2);
  padding-top: var(--bvt-s1);
`;

export interface ListDialogProps {
  open?: boolean;
  editingList?: VaultList | null;
  initialKind?: 'manual' | 'smart';
  onClose?: () => void;
}

function hasToken(query: string, token: string): boolean {
  return query
    .trim()
    .split(/\s+/)
    .includes(token);
}

function appendOrToggleToken(query: string, token: string): string {
  const parts = query
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.includes(token)) {
    return parts.filter((p) => p !== token).join(' ');
  }
  return [...parts, token].join(' ');
}

export function ListDialog(props: ListDialogProps) {
  const storeDialog = useListStore((s) => s.dialogState);
  const storeClose = useListStore((s) => s.closeDialog);
  const upsertList = useListStore((s) => s.upsertList);
  const setStatus = useUiStore((s) => s.setStatus);

  const open = props.open ?? storeDialog.open;
  const editingList = props.editingList !== undefined ? props.editingList : storeDialog.editingList;
  const isEdit = Boolean(editingList);
  const initialKind = editingList?.kind.type ?? props.initialKind ?? storeDialog.initialKind;
  const close = props.onClose ?? storeClose;

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [kind, setKind] = useState<'manual' | 'smart'>(initialKind);
  const [query, setQuery] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const nameRef = useRef<HTMLInputElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const active = document.activeElement;
    openerRef.current = active instanceof HTMLElement ? active : null;
    setName(editingList?.name ?? '');
    setDescription(editingList?.description ?? '');
    setKind(editingList?.kind.type ?? initialKind);
    setQuery(editingList?.kind.type === 'smart' ? editingList.kind.query : '');
    setError(null);
    setSaving(false);
    const raf = window.requestAnimationFrame(() => nameRef.current?.focus());
    return () => {
      window.cancelAnimationFrame(raf);
      const opener = openerRef.current;
      openerRef.current = null;
      if (opener && document.contains(opener)) opener.focus();
    };
  }, [open, editingList, initialKind]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!saving) close();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, saving, close]);

  if (!open) return null;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (saving) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError('请输入合集名称');
      nameRef.current?.focus();
      return;
    }
    const trimmedQuery = query.trim();
    if (kind === 'smart' && !trimmedQuery) {
      setError('请输入智能合集的筛选表达式');
      return;
    }

    const now = Math.floor(Date.now() / 1000);
    const trimmedDesc = description.trim() || null;
    const nextList: VaultList = {
      id: editingList?.id ?? newListId(),
      name: trimmedName,
      description: trimmedDesc,
      kind:
        kind === 'smart'
          ? { type: 'smart', query: trimmedQuery }
          : {
              type: 'manual',
              item_ids: editingList?.kind.type === 'manual' ? [...editingList.kind.item_ids] : [],
            },
      created_at: editingList?.created_at ?? now,
      updated_at: now,
    };

    setSaving(true);
    setError(null);
    try {
      await upsertList(nextList);
      setStatus(isEdit ? `已更新合集「${trimmedName}」` : `已创建合集「${trimmedName}」`);
      close();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return createPortal(
    <Overlay
      data-bvt-modal="true"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !saving) close();
      }}
    >
      <Panel
        role="dialog"
        aria-modal="true"
        aria-labelledby="bvt-list-dialog-title"
        onSubmit={(e) => void handleSubmit(e)}
      >
        <Head>
          <Title id="bvt-list-dialog-title">{isEdit ? '编辑合集' : '新建合集'}</Title>
          <CloseBtn
            type="button"
            aria-label="关闭"
            disabled={saving}
            onClick={close}
          >
            <X size={15} />
          </CloseBtn>
        </Head>

        {!isEdit && (
          <KindTabs role="tablist" aria-label="合集类型">
            <KindBtn
              type="button"
              role="tab"
              aria-selected={kind === 'manual'}
              $active={kind === 'manual'}
              disabled={saving}
              onClick={() => {
                setKind('manual');
                setError(null);
              }}
            >
              <List size={14} aria-hidden />
              普通合集
            </KindBtn>
            <KindBtn
              type="button"
              role="tab"
              aria-selected={kind === 'smart'}
              $active={kind === 'smart'}
              disabled={saving}
              onClick={() => {
                setKind('smart');
                setError(null);
              }}
            >
              <Sparkles size={14} aria-hidden />
              智能合集
            </KindBtn>
          </KindTabs>
        )}

        <Field>
          <span>合集名称</span>
          <Input
            ref={nameRef}
            value={name}
            disabled={saving}
            maxLength={80}
            placeholder={kind === 'smart' ? '例如：待更新藏品' : '例如：常用服装搭配'}
            onChange={(e) => {
              setName(e.target.value);
              if (error) setError(null);
            }}
          />
        </Field>

        <Field>
          <span>描述（选填）</span>
          <Input
            value={description}
            disabled={saving}
            maxLength={160}
            placeholder="简短说明这个合集的用途"
            onChange={(e) => setDescription(e.target.value)}
          />
        </Field>

        {kind === 'smart' ? (
          <Field as="div">
            <span>查询表达式</span>
            <Input
              value={query}
              disabled={saving}
              placeholder="例如：tag:VRChat status:outdated"
              style={{ fontFamily: 'var(--bvt-mono)' }}
              onChange={(e) => {
                setQuery(e.target.value);
                if (error) setError(null);
              }}
            />
            <ChipRow aria-label="常用查询预设">
              {PRESET_QUERIES.map((preset) => (
                <PresetChip
                  key={preset.token}
                  type="button"
                  $active={hasToken(query, preset.token)}
                  title={`点击切换 ${preset.token}`}
                  onClick={() => {
                    setQuery((prev) => appendOrToggleToken(prev, preset.token));
                    if (error) setError(null);
                  }}
                >
                  {preset.token}
                </PresetChip>
              ))}
            </ChipRow>
            <Hint>
              支持空格 AND、大写 OR、-排除、引号短语与括号。结果随藏品库实时计算。
            </Hint>
          </Field>
        ) : (
          <Hint>
            {isEdit && editingList?.kind.type === 'manual'
              ? `当前包含 ${editingList.kind.item_ids.length} 项藏品。可在画廊拖拽卡片到侧栏合集，或在右侧详情栏勾选。`
              : '创建后可将画廊卡片拖入侧栏合集，或在批量操作栏与详情栏中快速加入。'}
          </Hint>
        )}

        {error && <ErrorBox role="alert">{error}</ErrorBox>}

        <Footer>
          <SecondaryButton type="button" disabled={saving} onClick={close}>
            取消
          </SecondaryButton>
          <AccentButton type="submit" disabled={saving}>
            {saving ? '保存中…' : isEdit ? '保存' : '创建'}
          </AccentButton>
        </Footer>
      </Panel>
    </Overlay>,
    document.body,
  );
}
