import { create } from 'zustand';

export type IntakeTab = 'links' | 'drag' | 'search';

export interface IntakeScanRow {
  path: string;
  kind: string;
  id: string;
  reason: string;
}

export interface PendingIntakePaths {
  paths: string[];
  scanned?: {
    paths: string[];
    rows: IntakeScanRow[];
  };
}

export interface PendingDownloadInput {
  text: string;
  shop: string;
}

export function isIntakePage(page: string): page is IntakeTab {
  return page === 'links' || page === 'drag' || page === 'search';
}

interface UiState {
  status: string;
  busy: boolean;
  pendingPage: string | null;
  pendingSearchPaths: string[];
  pendingIntakePaths: PendingIntakePaths | null;
  pendingDownloadInput: PendingDownloadInput | null;
  setStatus: (msg: string) => void;
  setBusy: (b: boolean) => void;
  goTo: (page: string) => void;
  consumePage: () => void;
  sendToSearch: (paths: string[]) => void;
  consumeSearchPaths: () => string[];
  stageIntakePaths: (paths: string[], scanned?: PendingIntakePaths['scanned']) => void;
  consumeIntakePaths: () => PendingIntakePaths | null;
  sendToLinks: (input: PendingDownloadInput) => void;
  consumeDownloadInput: () => PendingDownloadInput | null;
}

export const useUiStore = create<UiState>((set, get) => ({
  status: '',
  busy: false,
  pendingPage: null,
  pendingSearchPaths: [],
  pendingIntakePaths: null,
  pendingDownloadInput: null,
  setStatus: (msg) => set({ status: msg }),
  setBusy: (b) => set({ busy: b }),
  goTo: (page) => set({ pendingPage: page }),
  consumePage: () => set({ pendingPage: null }),
  sendToSearch: (paths) => set({ pendingPage: 'search', pendingSearchPaths: paths }),
  consumeSearchPaths: () => {
    const paths = get().pendingSearchPaths;
    set({ pendingSearchPaths: [] });
    return paths;
  },
  stageIntakePaths: (paths, scanned) =>
    set({ pendingPage: 'drag', pendingIntakePaths: { paths, scanned } }),
  consumeIntakePaths: () => {
    const pending = get().pendingIntakePaths;
    set({ pendingIntakePaths: null });
    return pending;
  },
  sendToLinks: (input) => set({ pendingPage: 'links', pendingDownloadInput: input }),
  consumeDownloadInput: () => {
    const pending = get().pendingDownloadInput;
    set({ pendingDownloadInput: null });
    return pending;
  },
}));
