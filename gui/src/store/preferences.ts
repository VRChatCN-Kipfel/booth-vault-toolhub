import { create } from 'zustand';
import { useVaultStore } from './vaultStore';

export const ONBOARDING_VERSION = 1;

export type DoubleClickAction = 'preview' | 'folder';
export type SidebarCollapseMode = 'rail' | 'hidden';
export type ExtensionClientKind = 'chromium' | 'firefox' | 'userscript';

export interface ExtensionClientInfo {
  kind: ExtensionClientKind;
  version?: string | null;
  handler?: string | null;
}

export interface ExtensionConnectionRecord {
  at: number;
  via: 'ping' | 'handoff';
  elapsedMs?: number | null;
  nonce?: string | null;
  clients: ExtensionClientInfo[];
}

export function formatExtensionClient(client: ExtensionClientInfo): string {
  const kindLabel =
    client.kind === 'firefox'
      ? 'Firefox 扩展'
      : client.kind === 'userscript'
        ? '油猴脚本'
        : 'Chromium 扩展';
  const parts = [kindLabel];
  if (client.handler) parts.push(client.handler);
  if (client.version) parts.push(`v${client.version}`);
  return parts.join(' · ');
}

function isValidClientKind(raw: unknown): raw is ExtensionClientKind {
  return raw === 'chromium' || raw === 'firefox' || raw === 'userscript';
}

function sanitizeClientInfo(raw: unknown): ExtensionClientInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (!isValidClientKind(obj.kind)) return null;
  const version = typeof obj.version === 'string' && obj.version.trim() ? obj.version.trim() : null;
  const handler = typeof obj.handler === 'string' && obj.handler.trim() ? obj.handler.trim() : null;
  return { kind: obj.kind, version, handler };
}

function clientEquals(a: ExtensionClientInfo, b: ExtensionClientInfo): boolean {
  return (
    a.kind === b.kind &&
    (a.version ?? null) === (b.version ?? null) &&
    (a.handler ?? null) === (b.handler ?? null)
  );
}

function sanitizeExtensionConnection(raw: unknown): ExtensionConnectionRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.at !== 'number' || !Number.isFinite(obj.at) || obj.at <= 0) return null;
  if (obj.via !== 'ping' && obj.via !== 'handoff') return null;
  const clients: ExtensionClientInfo[] = [];
  if (Array.isArray(obj.clients)) {
    for (const item of obj.clients) {
      const parsed = sanitizeClientInfo(item);
      if (parsed && !clients.some((c) => clientEquals(c, parsed))) {
        clients.push(parsed);
      }
    }
  }
  return {
    at: obj.at,
    via: obj.via,
    elapsedMs:
      typeof obj.elapsedMs === 'number' && Number.isFinite(obj.elapsedMs) && obj.elapsedMs >= 0
        ? obj.elapsedMs
        : null,
    nonce: typeof obj.nonce === 'string' && obj.nonce ? obj.nonce : null,
    clients,
  };
}

interface ExtensionContactInput {
  client?: ExtensionClientInfo | null;
  via: 'ping' | 'handoff';
  elapsedMs?: number | null;
  nonce?: string | null;
  at?: number;
}

interface PreferencesState {
  doubleClick: DoubleClickAction;
  collapseMode: SidebarCollapseMode;
  onboardingVersion: number;
  onboardingRun: number;
  lastHandoffAt: number | null;
  extensionConnection: ExtensionConnectionRecord | null;
  hydrated: boolean;
  hydrate: () => Promise<void>;
  setDoubleClick: (value: DoubleClickAction) => void;
  setCollapseMode: (value: SidebarCollapseMode) => void;
  setOnboardingVersion: (value: number) => Promise<void>;
  rerunOnboarding: () => void;
  setHideAdult: (value: boolean) => void;
  recordHandoff: (value?: number) => void;
  recordExtensionContact: (input: ExtensionContactInput) => void;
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
  extensionConnection: null,
  hydrated: false,

  hydrate: () => {
    if (hydratePromise) return hydratePromise;
    hydratePromise = (async () => {
      try {
        const store = await openStore();
        const [
          doubleClick,
          collapseMode,
          onboardingVersion,
          lastHandoffAt,
          extensionConnection,
          hideAdult,
        ] = await Promise.all([
          store.get<unknown>('doubleClick'),
          store.get<unknown>('collapseMode'),
          store.get<unknown>('onboardingVersion'),
          store.get<unknown>('lastHandoffAt'),
          store.get<unknown>('extensionConnection'),
          store.get<unknown>('hideAdult'),
        ]);
        const validLastHandoff =
          typeof lastHandoffAt === 'number' && Number.isFinite(lastHandoffAt) && lastHandoffAt > 0
            ? lastHandoffAt
            : null;
        set({
          doubleClick: doubleClick === 'folder' ? 'folder' : 'preview',
          collapseMode: collapseMode === 'hidden' ? 'hidden' : 'rail',
          onboardingVersion:
            typeof onboardingVersion === 'number' && Number.isInteger(onboardingVersion)
              ? Math.max(0, onboardingVersion)
              : 0,
          lastHandoffAt: validLastHandoff,
          extensionConnection: sanitizeExtensionConnection(extensionConnection),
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

  recordExtensionContact: ({ client, via, elapsedMs = null, nonce = null, at = Date.now() }) => {
    const cleanClient = sanitizeClientInfo(client);
    const prev = get().extensionConnection;
    const sameActiveNonce =
      nonce !== null &&
      prev !== null &&
      prev.via === 'ping' &&
      via === 'ping' &&
      prev.nonce === nonce;

    let nextClients: ExtensionClientInfo[];
    if (sameActiveNonce) {
      nextClients = [...prev.clients];
      if (cleanClient && !nextClients.some((c) => clientEquals(c, cleanClient))) {
        nextClients.push(cleanClient);
      }
    } else {
      nextClients = cleanClient ? [cleanClient] : [];
    }

    const nextRecord: ExtensionConnectionRecord = {
      at,
      via,
      elapsedMs: sameActiveNonce ? (prev.elapsedMs ?? elapsedMs) : elapsedMs,
      nonce,
      clients: nextClients,
    };

    const nextLastHandoffAt = via === 'handoff' ? at : get().lastHandoffAt;
    set({
      extensionConnection: nextRecord,
      lastHandoffAt: nextLastHandoffAt,
    });

    void openStore()
      .then(async (store) => {
        await store.set('extensionConnection', nextRecord);
        if (via === 'handoff') {
          await store.set('lastHandoffAt', at);
        }
        await store.save();
      })
      .catch(() => undefined);
  },
}));
