import { create } from 'zustand';
import { usePreferences } from './preferences';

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
  source?: 'handoff' | 'deeplink' | null;
}

export type DeeplinkNotice =
  | { type: 'pending'; summary: DeeplinkSummary }
  | { type: 'rejected'; message: string };

export function isExtensionHandoff(notice: DeeplinkNotice): boolean {
  return notice.type === 'pending' && notice.summary.source === 'handoff';
}

interface DeeplinkState {
  queue: DeeplinkNotice[];
  enqueue: (items: DeeplinkNotice[]) => void;
  shift: () => void;
}

export const useDeeplinkStore = create<DeeplinkState>((set) => ({
  queue: [],
  enqueue: (items) => {
    if (items.length === 0) return;
    if (items.some(isExtensionHandoff)) {
      usePreferences.getState().recordHandoff();
    }
    set((s) => ({ queue: [...s.queue, ...items] }));
  },
  shift: () => set((s) => ({ queue: s.queue.slice(1) })),
}));
