import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import styled from 'styled-components';
import { List, Sparkles, X } from 'lucide-react';
import { newListId, useListStore, type VaultList } from '../store/listStore';
import { useUiStore } from '../store/uiStore';
import { AccentButton, Input, SecondaryButton } from './ui';

const PRESET_QUERIES = [
  { key: 'outdated', token: 'status:outdated' },
  { key: 'missing', token: 'status:missing' },
  { key: 'unindexed', token: 'status:unindexed' },
  { key: 'vrchat', token: 'tag:VRChat' },
] as const;

const Overlay = styled.div`
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.34);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--bvt-s4);
  z-index: var(--bvt-z-modal, 980);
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
  gap: var(--bvt-s2);
  padding: var(--bvt-s1);
  border: 1px solid var(--bvt-border);
  border-radius: var(--bvt-radius);
  background: var(--bvt-surface2);
`;

const KindBtn = styled.button<{ $active: boolean }>`
  height: 30px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--bvt-s2);
  border: none;
  border-radius: var(--bvt-radius-sm);
  background: ${({ $active }) => ($active ? 'var(--bvt-surface)' : 'transparent')};
  color: ${({ $active }) => ($active ? 'var(--bvt-text)' : 'var(--bvt-text2)')};
  font-size: var(--bvt-fz-sm);
  font-weight: ${({ $active }) => ($active ? 600 : 400)};
  box-shadow: ${({ $active }) => ($active ? 'var(--bvt-shadow-1)' : 'none')};
  cursor: pointer;
  transition: background-color 0.14s var(--bvt-ease), color 0.14s var(--bvt-ease),
    transform 0.08s var(--bvt-ease);
  &:hover:not(:disabled) {
    background: ${({ $active }) => ($active ? 'var(--bvt-surface)' : 'var(--bvt-hover)')};
    color: var(--bvt-text);
  }
  &:active:not(:disabled) {
    transform: scale(0.985);
  }
  &:disabled {
    cursor: default;
  }
`;

const Field = styled.label`
  display: flex;
  flex-direction: column;
  gap: var(--bvt-s2);
  font-size: var(--bvt-fz-xs);
  color: var(--bvt-text2);
`;

const ChipRow = styled.div`
  display: flex;
  flex-wrap: wrap;
  gap: var(--bvt-s2);
`;

const PresetChip = styled.button<{ $active: boolean }>`
  height: 24px;
  padding: 0 var(--bvt-s3);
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
  const { t } = useTranslation(['gallery', 'common']);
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
      setError(t('gallery:listDialog.errorNameRequired'));
      nameRef.current?.focus();
      return;
    }
    const trimmedQuery = query.trim();
    if (kind === 'smart' && !trimmedQuery) {
      setError(t('gallery:listDialog.errorQueryRequired'));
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
      setStatus(
        isEdit
          ? t('gallery:listDialog.updatedStatus', { name: trimmedName })
          : t('gallery:listDialog.createdStatus', { name: trimmedName }),
      );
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
          <Title id="bvt-list-dialog-title">
            {isEdit ? t('gallery:listDialog.editTitle') : t('gallery:listDialog.createTitle')}
          </Title>
          <CloseBtn
            type="button"
            aria-label={t('common:actions.close')}
            disabled={saving}
            onClick={close}
          >
            <X size={15} />
          </CloseBtn>
        </Head>

        {!isEdit && (
          <KindTabs role="tablist" aria-label={t('gallery:listDialog.kindAria')}>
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
              {t('gallery:listDialog.manual')}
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
              {t('gallery:listDialog.smart')}
            </KindBtn>
          </KindTabs>
        )}

        <Field>
          <span>{t('gallery:listDialog.nameLabel')}</span>
          <Input
            ref={nameRef}
            value={name}
            disabled={saving}
            maxLength={80}
            placeholder={
              kind === 'smart'
                ? t('gallery:listDialog.namePlaceholderSmart')
                : t('gallery:listDialog.namePlaceholderManual')
            }
            onChange={(e) => {
              setName(e.target.value);
              if (error) setError(null);
            }}
          />
        </Field>

        <Field>
          <span>{t('gallery:listDialog.descLabel')}</span>
          <Input
            value={description}
            disabled={saving}
            maxLength={160}
            placeholder={t('gallery:listDialog.descPlaceholder')}
            onChange={(e) => setDescription(e.target.value)}
          />
        </Field>

        {kind === 'smart' ? (
          <Field as="div">
            <span>{t('gallery:listDialog.queryLabel')}</span>
            <Input
              value={query}
              disabled={saving}
              placeholder={t('gallery:listDialog.queryPlaceholder')}
              style={{ fontFamily: 'var(--bvt-mono)' }}
              onChange={(e) => {
                setQuery(e.target.value);
                if (error) setError(null);
              }}
            />
            <ChipRow aria-label={t('gallery:listDialog.presetsAria')}>
              {PRESET_QUERIES.map((preset) => (
                <PresetChip
                  key={preset.token}
                  type="button"
                  $active={hasToken(query, preset.token)}
                  title={`${t(`gallery:listDialog.presets.${preset.key}`)} · ${t('gallery:listDialog.presetTitle', { token: preset.token })}`}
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
              {t('gallery:listDialog.smartHint')}
            </Hint>
          </Field>
        ) : (
          <Hint>
            {isEdit && editingList?.kind.type === 'manual'
              ? t('gallery:listDialog.manualEditHint', { count: editingList.kind.item_ids.length })
              : t('gallery:listDialog.manualCreateHint')}
          </Hint>
        )}

        {error && <ErrorBox role="alert">{error}</ErrorBox>}

        <Footer>
          <SecondaryButton type="button" disabled={saving} onClick={close}>
            {t('common:actions.cancel')}
          </SecondaryButton>
          <AccentButton type="submit" disabled={saving}>
            {saving
              ? t('common:actions.saving')
              : isEdit
                ? t('common:actions.save')
                : t('gallery:listDialog.submitCreate')}
          </AccentButton>
        </Footer>
      </Panel>
    </Overlay>,
    document.body,
  );
}
