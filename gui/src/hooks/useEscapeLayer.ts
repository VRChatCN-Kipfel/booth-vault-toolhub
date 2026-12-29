import { useEffect, useRef } from 'react';
import { isDialogOpen } from '../components/Dialog';
import { useDeeplinkStore } from '../store/deeplinkStore';

type EscapeLayer = 'popover' | 'drawer' | 'lightbox';

function modalOpen(): boolean {
  return (
    isDialogOpen() ||
    useDeeplinkStore.getState().queue.length > 0 ||
    document.querySelector('[data-bvt-modal="true"]') !== null
  );
}

function topLayer(): EscapeLayer | null {
  if (document.querySelector('[data-bvt-lightbox="true"]')) return 'lightbox';
  if (document.querySelector('[data-bvt-drawer="true"]')) return 'drawer';
  if (document.querySelector('[data-bvt-popover="true"]')) return 'popover';
  return null;
}

export function useEscapeLayer(layer: EscapeLayer, open: boolean, close: () => void) {
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return;
      if (modalOpen() || document.querySelector('.driver-active') || document.body.dataset.dragging) return;
      if (topLayer() !== layer) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      closeRef.current();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [layer, open]);
}
