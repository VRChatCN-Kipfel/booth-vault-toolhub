import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import styled, { keyframes } from 'styled-components';
import { createPortal, flushSync } from 'react-dom';
import { useUndoStore } from '../store/undoStore';
import { useUiStore } from '../store/uiStore';
import { SecondaryButton, TextButton } from './ui';

const Toast = styled.div.attrs({ className: 'bvt-glass' })`
  position: fixed;
  left: 50%;
  bottom: 46px;
  z-index: var(--bvt-z-toast);
  display: flex;
  align-items: center;
  gap: var(--bvt-s3);
  width: min(460px, calc(100vw - 32px));
  min-height: 48px;
  padding: var(--bvt-s2) var(--bvt-s3);
  border-radius: var(--bvt-radius-overlay);
  box-shadow: var(--bvt-shadow-2);
  transform: translateX(-50%);
  animation: bvtUndoIn calc(200ms / var(--bvt-anim)) var(--bvt-ease-out) both;
  @keyframes bvtUndoIn {
    from { opacity: 0; transform: translate(-50%, 14px); }
    to { opacity: 1; transform: translate(-50%, 0); }
  }
  button { flex: none; }
`;

const Message = styled.div`
  flex: 1;
  min-width: 0;
  color: var(--bvt-text);
  font-size: var(--bvt-fz-sm);
  overflow-wrap: anywhere;
`;

const Countdown = styled.div`
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 2px;
  overflow: hidden;
  background: var(--bvt-accent);
  transform-origin: left;
  animation: ${keyframes`to { transform: scaleX(0); }`} 4000ms linear forwards;
  animation-play-state: paused;
`;

export function UndoToast() {
  const { t } = useTranslation('common');
  const state = useUndoStore();
  const [busy, setBusy] = useState(false);
  const [closed, setClosed] = useState(0);
  const [paused, setPaused] = useState(false);
  const endRef = useRef(0);
  const pausedRef = useRef(false);
  const leftRef = useRef(4000);
  const lineRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!state) return;
    setClosed(0);
    setBusy(false);
    setPaused(false);
    pausedRef.current = false;
    leftRef.current = 4000;
    if (lineRef.current) {
      lineRef.current.style.animation = 'none';
      lineRef.current.style.transform = 'scaleX(1)';
      void lineRef.current.offsetWidth;
      lineRef.current.style.animation = '';
    }
    endRef.current = performance.now() + leftRef.current;
    const timer = window.setInterval(() => {
      if (!pausedRef.current && endRef.current <= performance.now()) {
        window.clearInterval(timer);
        setClosed(state.id);
      }
    }, 50);
    return () => window.clearInterval(timer);
  }, [state]);

  if (!state || state.id === closed) return null;
  const pause = () => {
    leftRef.current = Math.max(0, endRef.current - performance.now());
    pausedRef.current = true;
    flushSync(() => { setPaused(true); });
  };
  const resume = () => {
    endRef.current = performance.now() + leftRef.current;
    pausedRef.current = false;
    flushSync(() => { setPaused(false); });
  };
  const dismiss = () => setClosed(state.id);
  return createPortal(
    <Toast role="status" onMouseEnter={pause} onMouseLeave={resume} onFocus={pause} onBlur={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) resume();
    }}>
      <Message>{state.message}</Message>
      <SecondaryButton type="button" disabled={busy} onClick={() => {
        setBusy(true);
        void Promise.resolve(state.undo()).catch((error) => {
          useUiStore.getState().setStatus(t('toast.undoFailed', { error: String(error) }));
        }).finally(() => setClosed(state.id));
      }}>{t('actions.undo')}</SecondaryButton>
      <TextButton type="button" aria-label={t('toast.dismissUndo')} onClick={dismiss}>{t('actions.close')}</TextButton>
      <Countdown ref={lineRef} style={{ animationPlayState: paused ? 'paused' : 'running' }} />
    </Toast>,
    document.body,
  );
}
