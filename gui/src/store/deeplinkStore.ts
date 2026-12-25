import { create } from 'zustand';

export type DeeplinkKind = 'https_deeplink' | 'official_handoff' | 'tool_scheme';

export interface DeeplinkSummary {
  token: string;
  kind: DeeplinkKind;
  label: string;
  itemId?: string | null;
  variationId?: string | null;
  downloadableId?: string | null;
  filename?: string | null;
  requiresCookie: boolean;
}

export type DeeplinkNotice =
  | { type: 'pending'; summary: DeeplinkSummary }
  | { type: 'rejected'; message: string };

interface DeeplinkState {
  queue: DeeplinkNotice[];
  enqueue: (items: DeeplinkNotice[]) => void;
  shift: () => void;
}

export const useDeeplinkStore = create<DeeplinkState>((set) => ({
  queue: [],
  enqueue: (items) => {
    if (items.length === 0) return;
    set((s) => ({ queue: [...s.queue, ...items] }));
  },
  shift: () => set((s) => ({ queue: s.queue.slice(1) })),
}));
