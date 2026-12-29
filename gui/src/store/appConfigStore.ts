/**
 * 应用配置（归档根目录 / 代理 / Cookie）。
 * 单一事实源：用户目录 config.toml（与 CLI / MCP 共用）。
 * 旧版 Tauri plugin-store 仅作一次性迁移。
 */

import { create } from 'zustand';
import { invoke } from '@tauri-apps/api/core';

interface AppConfigState {
  boothRoot: string;
  defaultBoothRoot: string;
  proxy: boolean;
  proxyUrl: string;
  cookie: string;
  keepFailedDownloads: boolean;
  descWordBonus: number;
  descMaxWords: number;
  hydrated: boolean;
  setBoothRoot: (v: string) => void;
  setProxy: (v: boolean) => void;
  setProxyUrl: (v: string) => void;
  setCookie: (v: string) => void;
  setKeepFailedDownloads: (v: boolean) => void;
  setDescWordBonus: (v: number) => void;
  setDescMaxWords: (v: number) => void;
  save: () => Promise<void>;
  hydrate: () => Promise<void>;
}

interface TomlSettings {
  boothRoot: string;
  defaultBoothRoot?: string;
  proxy: boolean;
  proxyUrl: string;
  cookie: string;
  keepFailedDownloads: boolean;
  descWordBonus: number;
  descMaxWords: number;
}

async function loadLegacyStore(): Promise<Partial<AppConfigState> | null> {
  try {
    const { load } = await import('@tauri-apps/plugin-store');
    const store = await load('appconfig.json', { autoSave: false });
    const boothRoot = (await store.get<string>('booth_root')) ?? '';
    const proxy = (await store.get<boolean>('proxy')) ?? true;
    const proxyUrl = (await store.get<string>('proxy_url')) ?? '';
    const cookie = (await store.get<string>('cookie')) ?? '';
    if (!boothRoot && !proxyUrl && !cookie) return null;
    return { boothRoot, proxy, proxyUrl, cookie };
  } catch {
    return null;
  }
}

export const useAppConfigStore = create<AppConfigState>((set, get) => ({
  boothRoot: '',
  defaultBoothRoot: '',
  proxy: true,
  proxyUrl: '',
  cookie: '',
  keepFailedDownloads: false,
  descWordBonus: 0,
  descMaxWords: 0,
  hydrated: false,

  setBoothRoot: (v) => set({ boothRoot: v }),
  setProxy: (v) => set({ proxy: v }),
  setProxyUrl: (v) => set({ proxyUrl: v }),
  setCookie: (v) => set({ cookie: v }),
  setKeepFailedDownloads: (v) => set({ keepFailedDownloads: v }),
  setDescWordBonus: (v) => set({ descWordBonus: v }),
  setDescMaxWords: (v) => set({ descMaxWords: v }),

  save: async () => {
    const s = get();
    await invoke('save_app_config', {
      boothRoot: s.boothRoot,
      proxy: s.proxy,
      proxyUrl: s.proxyUrl,
      cookie: s.cookie,
      keepFailedDownloads: s.keepFailedDownloads,
      descWordBonus: s.descWordBonus,
      descMaxWords: s.descMaxWords,
    });
  },
  hydrate: async () => {
    try {
      const cfg = await invoke<TomlSettings>('load_app_config');
      const defaultBoothRoot = cfg.defaultBoothRoot ?? '';
      set({ defaultBoothRoot, hydrated: true });
      const empty = !cfg.boothRoot && !cfg.proxyUrl && !cfg.cookie;
      if (!empty) {
        set({
          boothRoot: cfg.boothRoot ?? '',
          defaultBoothRoot,
          proxy: cfg.proxy ?? true,
          proxyUrl: cfg.proxyUrl ?? '',
          cookie: cfg.cookie ?? '',
          keepFailedDownloads: cfg.keepFailedDownloads ?? false,
          descWordBonus: cfg.descWordBonus ?? 0,
          descMaxWords: cfg.descMaxWords ?? 0,
        });
        return;
      }
    } catch {
      // 非 Tauri 或命令未就绪
    }
    const legacy = await loadLegacyStore();
    set({ hydrated: true });
    if (!legacy) return;
    set({
      boothRoot: legacy.boothRoot ?? '',
      proxy: legacy.proxy ?? true,
      proxyUrl: legacy.proxyUrl ?? '',
      cookie: legacy.cookie ?? '',
    });
    try {
      await get().save();
    } catch {
      // 迁移失败下次再试
    }
  },
}));
