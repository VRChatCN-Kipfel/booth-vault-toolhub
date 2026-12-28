import { create } from 'zustand';
import { useVaultStore } from './vaultStore';

export const ONBOARDING_VERSION = 1;

export type DoubleClickAction = 'preview' | 'folder';
export type SidebarCollapseMode = 'rail' | 'hidden';

interface PreferencesState {
  doubleClick: DoubleClickAction;
  collapseMode: SidebarCollapseMode;
  onboardingVersion: number;
  onboardingRun: number;
  lastHandoffAt: number | null;
  hydrated: boolean;
  hydrate: () => Promise<void>;
  setDoubleClick: (value: DoubleClickAction) => void;
  setCollapseMode: (value: SidebarCollapseMode) => void;
  setOnboardingVersion: (value: number) => Promise<void>;
  rerunOnboarding: () => void;
  setHideAdult: (value: boolean) => void;
  recordHandoff: (value?: number) => void;
}

let hydratePromise: Promise<void> | null = null;
let onboardingWrite: Promise<void> = Promise.resolve();

async function openStore() {
  const { load } = await import('@tauri-apps/plugin-store');
  return load('preferences.json', { autoSave: false });
}

export const usePreferences = create<PreferencesState>((set, get) => ({
  doubleClick: 'preview',
  collapseMode: 'rail',
  onboardingVersion: 0,
  onboardingRun: 0,
  lastHandoffAt: null,
  hydrated: false,

  hydrate: () => {
    if (hydratePromise) return hydratePromise;
    hydratePromise = (async () => {
      try {
        const store = await openStore();
        const [doubleClick, collapseMode, onboardingVersion, lastHandoffAt, hideAdult] = await Promise.all([
          store.get<unknown>('doubleClick'),
          store.get<unknown>('collapseMode'),
          store.get<unknown>('onboardingVersion'),
          store.get<unknown>('lastHandoffAt'),
          store.get<unknown>('hideAdult'),
        ]);
        set({
          doubleClick: doubleClick === 'folder' ? 'folder' : 'preview',
          collapseMode: collapseMode === 'hidden' ? 'hidden' : 'rail',
          onboardingVersion:
            typeof onboardingVersion === 'number' && Number.isInteger(onboardingVersion)
              ? Math.max(0, onboardingVersion)
              : 0,
          lastHandoffAt:
            typeof lastHandoffAt === 'number' && Number.isFinite(lastHandoffAt) && lastHandoffAt > 0
              ? lastHandoffAt
              : null,
          hydrated: true,
        });
        useVaultStore.getState().setHideAdult(hideAdult === true);
      } catch {
        set({ hydrated: true });
      }
    })();
    return hydratePromise;
  },

  setDoubleClick: (doubleClick) => {
    set({ doubleClick });
    void openStore()
      .then(async (store) => {
        await store.set('doubleClick', doubleClick);
        await store.save();
      })
      .catch(() => undefined);
  },

  setCollapseMode: (collapseMode) => {
    set({ collapseMode });
    void openStore()
      .then(async (store) => {
        await store.set('collapseMode', collapseMode);
        await store.save();
      })
      .catch(() => undefined);
  },

  setOnboardingVersion: (onboardingVersion) => {
    set({ onboardingVersion });
    onboardingWrite = onboardingWrite
      .catch(() => undefined)
      .then(async () => {
        const store = await openStore();
        await store.set('onboardingVersion', onboardingVersion);
        await store.save();
      });
    return onboardingWrite;
  },

  rerunOnboarding: () => set((state) => ({
    onboardingVersion: 0,
    onboardingRun: state.onboardingRun + 1,
  })),

  setHideAdult: (value) => {
    useVaultStore.getState().setHideAdult(value);
    void openStore().then(async (store) => {
      await store.set('hideAdult', value);
      await store.save();
    }).catch(() => undefined);
  },

  recordHandoff: (value = Date.now()) => {
    if (get().lastHandoffAt === value) return;
    set({ lastHandoffAt: value });
    void openStore()
      .then(async (store) => {
        await store.set('lastHandoffAt', value);
        await store.save();
      })
      .catch(() => undefined);
  },
}));
