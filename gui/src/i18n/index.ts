import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';

import zhCNCommon from './locales/zh-CN/common.json';
import zhCNNav from './locales/zh-CN/nav.json';
import zhCNGallery from './locales/zh-CN/gallery.json';
import zhCNTasks from './locales/zh-CN/tasks.json';
import zhCNSettings from './locales/zh-CN/settings.json';

import jaCommon from './locales/ja/common.json';
import jaNav from './locales/ja/nav.json';
import jaGallery from './locales/ja/gallery.json';
import jaTasks from './locales/ja/tasks.json';
import jaSettings from './locales/ja/settings.json';

import enCommon from './locales/en/common.json';
import enNav from './locales/en/nav.json';
import enGallery from './locales/en/gallery.json';
import enTasks from './locales/en/tasks.json';
import enSettings from './locales/en/settings.json';

export type AppLocaleSetting = 'system' | 'zh-CN' | 'ja' | 'en';
export type ResolvedLocale = 'zh-CN' | 'ja' | 'en';

export const SUPPORTED_LOCALES: readonly ResolvedLocale[] = ['zh-CN', 'ja', 'en'];
export const I18N_NAMESPACES = ['common', 'nav', 'gallery', 'tasks', 'settings'] as const;

export function isAppLocaleSetting(raw: unknown): raw is AppLocaleSetting {
  return raw === 'system' || raw === 'zh-CN' || raw === 'ja' || raw === 'en';
}

export function resolveLocale(setting: AppLocaleSetting): ResolvedLocale {
  if (setting === 'zh-CN' || setting === 'ja' || setting === 'en') {
    return setting;
  }
  const raw =
    typeof navigator !== 'undefined'
      ? (navigator.languages?.[0] ?? navigator.language ?? 'zh-CN')
      : 'zh-CN';
  const tag = raw.toLowerCase();
  if (tag.startsWith('ja')) return 'ja';
  if (tag.startsWith('en')) return 'en';
  if (tag.startsWith('zh')) return 'zh-CN';
  return 'zh-CN';
}

export const resources = {
  'zh-CN': {
    common: zhCNCommon,
    nav: zhCNNav,
    gallery: zhCNGallery,
    tasks: zhCNTasks,
    settings: zhCNSettings,
  },
  ja: {
    common: jaCommon,
    nav: jaNav,
    gallery: jaGallery,
    tasks: jaTasks,
    settings: jaSettings,
  },
  en: {
    common: enCommon,
    nav: enNav,
    gallery: enGallery,
    tasks: enTasks,
    settings: enSettings,
  },
} as const;

declare module 'i18next' {
  interface CustomTypeOptions {
    defaultNS: 'common';
    returnNull: false;
    resources: {
      common: typeof zhCNCommon;
      nav: typeof zhCNNav;
      gallery: typeof zhCNGallery;
      tasks: typeof zhCNTasks;
      settings: typeof zhCNSettings;
    };
  }
}

const initialLocale = resolveLocale('system');
if (typeof document !== 'undefined') {
  document.documentElement.lang = initialLocale;
}

void i18n.use(initReactI18next).init({
  resources,
  lng: initialLocale,
  fallbackLng: 'zh-CN',
  defaultNS: 'common',
  ns: I18N_NAMESPACES,
  interpolation: { escapeValue: false },
  returnNull: false,
});

export async function setAppLocale(
  setting: AppLocaleSetting,
  opts?: { syncRust?: boolean },
): Promise<ResolvedLocale> {
  const resolved = resolveLocale(setting);
  await i18n.changeLanguage(resolved);
  if (typeof document !== 'undefined') {
    document.documentElement.lang = resolved;
  }
  if (opts?.syncRust !== false) {
    void invoke('set_locale', { locale: resolved }).catch(() => undefined);
  }
  return resolved;
}

export default i18n;
