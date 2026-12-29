import { create } from 'zustand';
import type { EffectiveItem } from './vaultStore';

interface QuickLookState {
  item: EffectiveItem | null;
  close: () => void;
}

export const useQuickLookStore = create<QuickLookState>((set) => ({
  item: null,
  close: () => set({ item: null }),
}));

export function openQuickLook(item: EffectiveItem) {
  if (document.querySelector('[data-bvt-lightbox="true"]')) return;
  useQuickLookStore.setState({ item });
}
