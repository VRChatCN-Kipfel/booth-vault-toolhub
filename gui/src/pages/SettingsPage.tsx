/**
 * 设置页：主题四选 + 明暗 + 归档根目录 + 代理 + Cookie + 守护进程 + 保存。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import styled from 'styled-components';
import { open, save as saveDialog } from '@tauri-apps/plugin-dialog';
import { invoke } from '@tauri-apps/api/core';
import {
  AccentButton, Badge, SecondaryButton, Input, PanelLabel, SegSlider, PageShell,
  Section, Row, Checkbox, ToggleSwitch, CheckLabel, Muted,
} from '../components/ui';
import { SpeedSlider } from '../components/SpeedSlider';
import { MotifSetting } from '../components/MotifSetting';
import { SupportSection } from '../components/SupportSection';
import { PageTitle } from '../components/PageTitle';
import { useThemeStore, resolveMode } from '../store/themeStore';
import { useAppConfigStore } from '../store/appConfigStore';
import { useUpdateStore } from '../store/updateStore';
import { brandMark } from '../theme/chrome';
import { APP_ICON_ORDER, APP_ICON_SRC, FONTS, motifSidebarSrc, THEME_ORDER, THEMES } from '../theme/themes';
import { formatBytes } from '../lib/format';
import { openUrl } from '@tauri-apps/plugin-opener';
import { confirmation, error, information } from '../components/Dialog';
import { ExtensionInstallGuide } from '../components/ExtensionGuide';
import type { AppLocaleSetting } from '../i18n';
import {
  usePreferences,
  type OnboardingMode,
} from '../store/preferences';

/** Cookie 获取说明：多行、可读性优先；代码字样等宽突出。 */
const CookieHelp = styled.div`
  color: var(--bvt-text3);
  font-size: var(--bvt-fz-sm);
  line-height: 1.75;
  b { font-weight: 600; }
  code {
    font-family: var(--bvt-mono);
    font-size: var(--bvt-fz-xs);
    background: var(--bvt-surface2);
    border: 1px solid var(--bvt-border);
    border-radius: var(--bvt-radius-sm);
    padding: 0 4px;
    white-space: nowrap;
  }
`;

/** Cookie 检测结论：成败着色。 */
const CkResult = styled.span<{ $ok: boolean }>`
  color: ${({ $ok }) => ($ok ? 'var(--bvt-success)' : 'var(--bvt-danger)')};
  font-size: var(--bvt-fz-sm);
  line-height: 1.5;
`;

const ThemeGrid = styled.div`
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: var(--bvt-s3);
  @media (max-width: 960px) {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  @media (max-width: 560px) {
    grid-template-columns: 1fr;
  }
`;

const ThemeCard = styled.button<{ $active: boolean; $bg: string; $border: string; $motif: string }>`
  text-align: left;
  padding: 0;
  overflow: hidden;
  border: 1px solid ${({ $active, $border }) => ($active ? 'var(--bvt-accent)' : $border)};
  background-color: ${({ $bg }) => $bg};
  background-image: linear-gradient(${({ $bg }) => $bg}e0, ${({ $bg }) => $bg}f2), url(${({ $motif }) => $motif});
  background-size: cover;
  background-position: center;
  background-repeat: no-repeat;
  border-radius: var(--bvt-radius);
  cursor: pointer;
  font-family: inherit;
  transition: box-shadow 160ms var(--bvt-ease), border-color 160ms var(--bvt-ease);
  box-shadow: var(--bvt-shadow-1);
  &:hover { border-color: color-mix(in srgb, var(--bvt-accent) 45%, var(--bvt-border)); }
`;

const CardHead = styled.div`
  display: flex;
  align-items: center;
  gap: var(--bvt-s2);
  padding: var(--bvt-s3) var(--bvt-s3) var(--bvt-s2);
  min-width: 0;
  .mark {
    width: 26px;
    height: 26px;
    flex: none;
    border-radius: 6px;
    object-fit: cover;
  }
  .mark svg { width: 100%; height: 100%; display: block; }
  & > div { min-width: 0; }
  .name {
    font-family: ${FONTS.serif};
    font-size: var(--bvt-fz-lg);
    line-height: 1.3;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .hint {
    font-size: var(--bvt-fz-xs);
    line-height: 1.4;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
`;

/** 色板条：纸 / 朱 / 按钮填色，一眼看出这套主题的三个主色。 */
const IconGrid = styled.div`
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: var(--bvt-s3);
  @media (max-width: 720px) {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
`;

const IconCard = styled.button<{ $active: boolean; $bg: string; $border: string }>`
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--bvt-s2);
  padding: var(--bvt-s3) var(--bvt-s2);
  border: 1px solid ${({ $active, $border }) => ($active ? 'var(--bvt-accent)' : $border)};
  background: ${({ $bg }) => $bg};
  border-radius: var(--bvt-radius);
  cursor: pointer;
  font-family: inherit;
  transition: border-color 160ms var(--bvt-ease);
  &:hover { border-color: color-mix(in srgb, var(--bvt-accent) 45%, var(--bvt-border)); }
  .preview {
    width: 48px;
    height: 48px;
    border-radius: 8px;
    object-fit: cover;
  }
  .name {
    font-family: ${FONTS.serif};
    font-size: var(--bvt-fz-sm);
  }
`;

const Swatches = styled.div`
  display: grid;
  grid-template-columns: 1.4fr 0.8fr 0.6fr;
  height: 8px;
`;

const VersionCard = styled.div`
  padding: var(--bvt-s4);
  background: var(--bvt-surface2);
  border: 1px solid var(--bvt-border);
  border-radius: var(--bvt-radius);
  .ver {
    font-family: ${FONTS.serif};
    font-size: var(--bvt-fz-title);
    line-height: 1.3;
    font-variant-numeric: tabular-nums;
  }
  .sub { margin-top: var(--bvt-s1); color: var(--bvt-text2); font-size: var(--bvt-fz-sm); }
  .notes {
    margin-top: var(--bvt-s3);
    padding-top: var(--bvt-s3);
    border-top: 1px solid var(--bvt-border2);
    color: var(--bvt-text2);
    font-size: var(--bvt-fz-sm);
    line-height: 1.7;
    white-space: pre-wrap;
    max-height: 160px;
    overflow: auto;
  }
`;

type CookieCheck = {
  state: string;
  ok: boolean;
  detail: string;
  pair_count: number;
  dropped_count: number;
  has_session: boolean;
};

type ProtocolStatus = {
  platform: string;
  runtimeRegistrationSupported: boolean;
  isPortable: boolean;
  toolScheme: string;
  officialScheme: string;
  toolSchemeRegistered: boolean;
  toolSchemeHkcuRegistered: boolean;
  officialTakeoverEnabled: boolean;
  officialSchemeRegistered: boolean;
  platformNote: string;
  registryChanged?: boolean | null;
};

type VaultDaemonStatus = {
  running?: boolean;
  pid?: number;
  protocol_version?: number;
  protocolVersion?: number;
  version?: string;
  endpoint?: string;
  vault_ready?: boolean;
  vaultReady?: boolean;
  cache_ready?: boolean;
  cacheReady?: boolean;
  vault_error?: string | null;
  vaultError?: string | null;
  cache_error?: string | null;
  cacheError?: string | null;
  write_queue_len?: number;
  writeQueueLen?: number;
  write_queue_cap?: number;
  writeQueueCap?: number;
  active_jobs?: number;
  activeJobs?: number;
  uptime_secs?: number;
  uptimeSecs?: number;
  error?: string | null;
};

function formatUptime(secs: number): string {
  if (!Number.isFinite(secs) || secs < 0) return '';
  if (secs < 60) return `${Math.floor(secs)}s`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem > 0 ? `${hrs}h ${rem}m` : `${hrs}h`;
}

const DaemonRow = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--bvt-s3);
  flex-wrap: wrap;
  padding: var(--bvt-s2) var(--bvt-s3);
  background: var(--bvt-surface2);
  border: 1px solid var(--bvt-border);
  border-radius: var(--bvt-radius);
  font-variant-numeric: tabular-nums;
`;

const DaemonMeta = styled.div`
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--bvt-s2);
  min-width: 0;
  font-size: var(--bvt-fz-sm);
  color: var(--bvt-text2);
`;

const PathValue = styled.code`
  display: block;
  padding: var(--bvt-s2) var(--bvt-s3);
  color: var(--bvt-text);
  background: var(--bvt-surface2);
  border: 1px solid var(--bvt-border2);
  border-radius: var(--bvt-radius);
  font-family: var(--bvt-mono);
  font-size: var(--bvt-fz-sm);
  line-height: 1.6;
  overflow-wrap: anywhere;
  user-select: text;
`;

const Notice = styled.div`
  color: var(--bvt-text2);
  background: var(--bvt-warn-l);
  border-left: 3px solid var(--bvt-warn);
  border-radius: var(--bvt-radius-sm);
  padding: var(--bvt-s2) var(--bvt-s3);
  font-size: var(--bvt-fz-sm);
  line-height: 1.7;
`;

const StatusHint = styled.div<{ $tone: 'ok' | 'info' }>`
  color: ${({ $tone }) => ($tone === 'ok' ? 'var(--bvt-success)' : 'var(--bvt-text2)')};
  background: ${({ $tone }) => ($tone === 'ok' ? 'var(--bvt-success-l)' : 'var(--bvt-surface2)')};
  border-left: 3px solid ${({ $tone }) => ($tone === 'ok' ? 'var(--bvt-success)' : 'var(--bvt-border)')};
  border-radius: var(--bvt-radius-sm);
  padding: var(--bvt-s2) var(--bvt-s3);
  font-size: var(--bvt-fz-sm);
  line-height: 1.7;
`;

const PrefList = styled.div`
  display: flex;
  flex-direction: column;
  gap: var(--bvt-s2);
`;

type VaultStats = {
  item_count: number;
  override_count: number;
  list_count: number;
  unindexed_count: number;
  db_bytes: number;
};

type VaultCheckResult = {
  ok: boolean;
  detail: string;
};

type VaultImportResult = {
  overrides: number;
  lists: number;
};

type VaultBannerState = {
  kind: 'ok' | 'warn' | 'err';
  badge: string;
  detail: string;
};

const VaultStatsGrid = styled.div`
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(112px, 1fr));
  gap: var(--bvt-s2);
`;

const OptionalSection = styled(Section)`
  gap: var(--bvt-s5);
`;

const SubGroup = styled.div`
  display: flex;
  flex-direction: column;
  gap: var(--bvt-s3);
`;

const VaultStatCard = styled.div`
  padding: var(--bvt-s2) var(--bvt-s3);
  background: var(--bvt-surface2);
  border: 1px solid var(--bvt-border2);
  border-radius: var(--bvt-radius);
  font-variant-numeric: tabular-nums;
  .label {
    color: var(--bvt-text3);
    font-size: var(--bvt-fz-xs);
    line-height: 1.4;
  }
  .value {
    margin-top: 2px;
    color: var(--bvt-text);
    font-size: var(--bvt-fz-lg);
    font-weight: 600;
    line-height: 1.3;
  }
`;

const PrefRow = styled.div<{ $disabled?: boolean }>`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--bvt-s3);
  flex-wrap: wrap;
  padding: var(--bvt-s2) var(--bvt-s3);
  background: var(--bvt-surface2);
  border: 1px solid var(--bvt-border2);
  border-radius: var(--bvt-radius-card);
  opacity: ${({ $disabled }) => ($disabled ? 0.6 : 1)};
`;

const PrefInfo = styled.div`
  min-width: 0;
  flex: 1 1 220px;
  display: flex;
  flex-direction: column;
  gap: 2px;

  strong {
    color: var(--bvt-text);
    font-size: var(--bvt-fz-sm);
    font-weight: 600;
    line-height: 1.4;
  }

  span {
    color: var(--bvt-text2);
    font-size: var(--bvt-fz-xs);
    line-height: 1.5;
  }
`;

const LanguageSelect = styled.select`
  height: var(--bvt-h-ctl);
  min-width: 168px;
  max-width: 100%;
  background: var(--bvt-input-bg);
  color: var(--bvt-text);
  border: 1px solid var(--bvt-border);
  border-radius: var(--bvt-radius);
  padding: 0 var(--bvt-s3);
  font-family: inherit;
  font-size: var(--bvt-fz-md);
  cursor: pointer;
  outline: none;
  transition: border-color 0.16s var(--bvt-ease), box-shadow 0.16s var(--bvt-ease);
  &:hover:not(:disabled) { border-color: color-mix(in srgb, var(--bvt-text3) 55%, var(--bvt-border)); }
  &:focus {
    border-color: var(--bvt-accent);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--bvt-accent) 14%, transparent);
  }
`;

const LOCALE_OPTIONS: readonly AppLocaleSetting[] = ['system', 'zh-CN', 'ja', 'en'];

export function SettingsPage() {
  const { t } = useTranslation(['settings', 'common']);
  const { theme, mode, systemTheme, appIcon, setTheme, setMode, setAppIcon } = useThemeStore();
  const {
    boothRoot, setBoothRoot, defaultBoothRoot,
    proxy, setProxy, proxyUrl, setProxyUrl,
    cookie, setCookie, save,
    keepFailedDownloads, setKeepFailedDownloads,
    descWordBonus, setDescWordBonus,
    descMaxWords, setDescMaxWords,
  } = useAppConfigStore();
  const { checking, info, check } = useUpdateStore();
  const locale = usePreferences((s) => s.locale);
  const doubleClick = usePreferences((s) => s.doubleClick);
  const collapseMode = usePreferences((s) => s.collapseMode);
  const trayEnabled = usePreferences((s) => s.trayEnabled);
  const closeToTray = usePreferences((s) => s.closeToTray);
  const clipboardEnabled = usePreferences((s) => s.clipboardEnabled);
  const lastHandoffAt = usePreferences((s) => s.lastHandoffAt);
  const extensionConnection = usePreferences((s) => s.extensionConnection);
  const setLocale = usePreferences((s) => s.setLocale);
  const setDoubleClick = usePreferences((s) => s.setDoubleClick);
  const setCollapseMode = usePreferences((s) => s.setCollapseMode);
  const setDesktopPrefs = usePreferences((s) => s.setDesktopPrefs);
  const rerun = usePreferences((s) => s.rerunOnboarding);
  const [ck, setCk] = useState<CookieCheck | null>(null);
  const [ckBusy, setCkBusy] = useState(false);
  const [proto, setProto] = useState<ProtocolStatus | null>(null);
  const [protoBusy, setProtoBusy] = useState(false);
  const [diskFreeBytes, setDiskFreeBytes] = useState<number | null>(null);
  const [daemon, setDaemon] = useState<VaultDaemonStatus | null>(null);
  const [daemonState, setDaemonState] = useState<'loading' | 'ready' | 'stopped' | 'unavailable'>('loading');
  const [daemonBusy, setDaemonBusy] = useState(false);
  const [vaultStats, setVaultStats] = useState<VaultStats | null>(null);
  const [vaultStatsState, setVaultStatsState] = useState<'loading' | 'ready' | 'unavailable'>('loading');
  const [vaultBusy, setVaultBusy] = useState<null | 'stats' | 'export' | 'import' | 'check' | 'compact'>(null);
  const [vaultBanner, setVaultBanner] = useState<VaultBannerState | null>(null);
  const effectiveRoot = boothRoot.trim() || defaultBoothRoot;
  const configKey = JSON.stringify({
    boothRoot,
    proxy,
    proxyUrl,
    cookie,
    keepFailedDownloads,
    descWordBonus,
    descMaxWords,
  });
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const mountedRef = useRef(false);
  const lastConfigKeyRef = useRef(configKey);
  const autoSaveTimerRef = useRef<number | null>(null);
  const pendingAutoSaveRef = useRef(false);
  const savingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (autoSaveTimerRef.current !== null) window.clearTimeout(autoSaveTimerRef.current);
      if (pendingAutoSaveRef.current || savingRef.current) void useAppConfigStore.getState().save().catch(() => undefined);
    };
  }, []);

  const persistConfig = useCallback(async (notify: boolean) => {
    savingRef.current = true;
    pendingAutoSaveRef.current = false;
    setSaveState('saving');
    try {
      await save();
      if (!mountedRef.current) return;
      setSaveState('saved');
      if (notify) await information(t('settings:save.okTitle'), t('settings:save.okBody'));
    } catch (e) {
      if (!mountedRef.current) return;
      setSaveState('error');
      if (notify) await error(t('settings:save.errTitle'), String(e));
    } finally {
      savingRef.current = false;
    }
  }, [save, t]);

  useEffect(() => {
    if (lastConfigKeyRef.current === configKey) return;
    lastConfigKeyRef.current = configKey;
    pendingAutoSaveRef.current = true;
    if (autoSaveTimerRef.current !== null) window.clearTimeout(autoSaveTimerRef.current);
    autoSaveTimerRef.current = window.setTimeout(() => {
      autoSaveTimerRef.current = null;
      void persistConfig(false);
    }, 450);
    return () => {
      if (autoSaveTimerRef.current !== null) {
        window.clearTimeout(autoSaveTimerRef.current);
        autoSaveTimerRef.current = null;
      }
    };
  }, [configKey, persistConfig]);

  useEffect(() => () => {
    if (pendingAutoSaveRef.current || savingRef.current) void useAppConfigStore.getState().save().catch(() => undefined);
  }, [configKey]);

  useEffect(() => {
    void invoke<ProtocolStatus>('get_protocol_status')
      .then(setProto)
      .catch(() => {
        // 非 Tauri 环境跳过
      });
  }, []);

  useEffect(() => {
    if (!effectiveRoot) {
      setDiskFreeBytes(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void invoke<number | null>('get_disk_free_space', { path: effectiveRoot })
        .then((bytes) => {
          if (!cancelled) {
            setDiskFreeBytes(
              typeof bytes === 'number' && Number.isFinite(bytes) && bytes >= 0 ? bytes : null,
            );
          }
        })
        .catch(() => {
          if (!cancelled) setDiskFreeBytes(null);
        });
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [effectiveRoot]);

  const refreshDaemonStatus = useCallback(async () => {
    setDaemonBusy(true);
    try {
      const res = await invoke<VaultDaemonStatus | null>('vault_daemon_status');
      if (!res || res.running === false || (res.pid === undefined && !res.version)) {
        setDaemon(res ?? null);
        setDaemonState('stopped');
      } else {
        setDaemon(res);
        setDaemonState('ready');
      }
    } catch {
      setDaemon(null);
      setDaemonState('unavailable');
    } finally {
      setDaemonBusy(false);
    }
  }, []);

  useEffect(() => {
    void refreshDaemonStatus();
  }, [refreshDaemonStatus]);

  const refreshVaultStats = useCallback(async (trackBusy = false) => {
    if (trackBusy) setVaultBusy('stats');
    try {
      const stats = await invoke<VaultStats>('vault_stats');
      setVaultStats(stats);
      setVaultStatsState('ready');
    } catch {
      setVaultStats(null);
      setVaultStatsState('unavailable');
    } finally {
      if (trackBusy) setVaultBusy(null);
    }
  }, []);

  useEffect(() => {
    void refreshVaultStats();
  }, [refreshVaultStats]);

  async function handleExportBackup() {
    let destPath: string | null = null;
    try {
      destPath = await saveDialog({
        title: t('settings:vault.exportDialogTitle'),
        defaultPath: 'booth-vault-backup.json',
        filters: [{ name: 'JSON', extensions: ['json'] }],
      });
    } catch (e) {
      await error(t('settings:vault.exportDialogErrTitle'), String(e));
      return;
    }
    if (!destPath) return;
    setVaultBusy('export');
    try {
      await invoke('vault_export_backup', { destPath });
      setVaultBanner({
        kind: 'ok',
        badge: t('settings:vault.exportBadgeOk'),
        detail: t('settings:vault.exportSaved', { path: destPath }),
      });
      await information(
        t('settings:vault.exportOkTitle'),
        t('settings:vault.exportOkBody', { path: destPath }),
      );
    } catch (e) {
      setVaultBanner({
        kind: 'err',
        badge: t('settings:vault.exportBadgeErr'),
        detail: String(e),
      });
      await error(t('settings:vault.exportErrTitle'), String(e));
    } finally {
      setVaultBusy(null);
    }
  }

  async function handleImportBackup() {
    let selected: string | string[] | null = null;
    try {
      selected = await open({
        multiple: false,
        directory: false,
        title: t('settings:vault.importDialogTitle'),
        filters: [{ name: 'JSON', extensions: ['json'] }],
      });
    } catch (e) {
      await error(t('settings:vault.importDialogErrTitle'), String(e));
      return;
    }
    const srcPath = typeof selected === 'string' ? selected : selected?.[0] ?? null;
    if (!srcPath) return;
    const ok = await confirmation(
      t('settings:vault.importConfirmTitle'),
      t('settings:vault.importConfirmBody'),
    );
    if (!ok) return;
    setVaultBusy('import');
    try {
      const res = await invoke<VaultImportResult>('vault_import_backup', { srcPath });
      await refreshVaultStats();
      window.dispatchEvent(new CustomEvent('bvt:vault-imported', { detail: res }));
      const summary = t('settings:vault.importSummary', {
        overrides: res.overrides,
        lists: res.lists,
      });
      setVaultBanner({
        kind: 'ok',
        badge: t('settings:vault.importBadgeOk'),
        detail: summary,
      });
      await information(t('settings:vault.importOkTitle'), summary);
    } catch (e) {
      setVaultBanner({
        kind: 'err',
        badge: t('settings:vault.importBadgeErr'),
        detail: String(e),
      });
      await error(t('settings:vault.importErrTitle'), String(e));
    } finally {
      setVaultBusy(null);
    }
  }

  async function handleVaultCheck() {
    setVaultBusy('check');
    try {
      const res = await invoke<VaultCheckResult>('vault_check');
      setVaultBanner({
        kind: res.ok ? 'ok' : 'err',
        badge: res.ok
          ? t('settings:vault.checkBadgeOk')
          : t('settings:vault.checkBadgeErr'),
        detail:
          res.detail ||
          (res.ok
            ? t('settings:vault.checkOkDefault')
            : t('settings:vault.checkErrDefault')),
      });
    } catch (e) {
      setVaultBanner({
        kind: 'err',
        badge: t('settings:vault.checkBadgeFail'),
        detail: String(e),
      });
    } finally {
      setVaultBusy(null);
    }
  }

  async function handleVaultCompact() {
    setVaultBusy('compact');
    try {
      const compacted = await invoke<boolean>('vault_compact');
      await refreshVaultStats();
      setVaultBanner({
        kind: compacted ? 'ok' : 'warn',
        badge: compacted
          ? t('settings:vault.compactBadgeOk')
          : t('settings:vault.compactBadgeSkip'),
        detail: compacted
          ? t('settings:vault.compactOkDetail')
          : t('settings:vault.compactSkipDetail'),
      });
    } catch (e) {
      setVaultBanner({
        kind: 'err',
        badge: t('settings:vault.compactBadgeErr'),
        detail: String(e),
      });
    } finally {
      setVaultBusy(null);
    }
  }

  async function toggleOfficialTakeover(next: boolean) {
    if (next) {
      const ok = await confirmation(
        t('settings:protocol.confirmOfficialTitle'),
        t('settings:protocol.confirmOfficialBody'),
      );
      if (!ok) return;
    }
    setProtoBusy(true);
    try {
      const updated = await invoke<ProtocolStatus>('set_official_protocol_takeover', {
        enable: next,
      });
      setProto(updated);
      await information(
        next
          ? t('settings:protocol.officialEnabledTitle')
          : t('settings:protocol.officialDisabledTitle'),
        next
          ? t('settings:protocol.officialEnabledBody', { scheme: updated.officialScheme })
          : updated.registryChanged === false
            ? t('settings:protocol.officialDisabledChangedBody')
            : t('settings:protocol.officialDisabledUnchangedBody'),
      );
    } catch (e) {
      await error(t('settings:protocol.errTitle'), String(e));
    } finally {
      setProtoBusy(false);
    }
  }

  async function togglePortableToolScheme(next: boolean) {
    if (next) {
      const ok = await confirmation(
        t('settings:protocol.confirmPortableTitle'),
        t('settings:protocol.confirmPortableBody', {
          scheme: proto?.toolScheme ?? 'booth-vault-toolhub',
        }),
      );
      if (!ok) return;
    }
    setProtoBusy(true);
    try {
      const updated = await invoke<ProtocolStatus>('set_portable_protocol_registration', {
        register: next,
      });
      setProto(updated);
      await information(
        next
          ? t('settings:protocol.portableEnabledTitle')
          : t('settings:protocol.portableDisabledTitle'),
        next
          ? t('settings:protocol.portableEnabledBody', { scheme: updated.toolScheme })
          : updated.registryChanged === false
            ? t('settings:protocol.portableDisabledChangedBody')
            : t('settings:protocol.portableDisabledUnchangedBody'),
      );
    } catch (e) {
      await error(t('settings:protocol.portableErrTitle'), String(e));
    } finally {
      setProtoBusy(false);
    }
  }

  const resolved = resolveMode(mode, systemTheme);
  const pal = THEMES[theme][resolved];

  async function pickRoot() {
    try {
      const dir = await open({
        directory: true,
        title: t('settings:archive.pickTitle'),
        defaultPath: effectiveRoot || undefined,
      });
      if (dir) setBoothRoot(String(dir));
    } catch (e) {
      await error(t('settings:archive.pickErrTitle'), String(e));
    }
  }

  function rerunOnboarding(mode: OnboardingMode) {
    rerun(mode);
  }

  // 检测当前输入框的值（未保存也能测）；为空则让后端读已保存的配置。
  async function doCheckCookie() {
    setCkBusy(true);
    try {
      // 代理同样按界面当前值走：未保存也能测，避免首配用户拿到 unreachable 却不知原因。
      const r = await invoke<CookieCheck>('check_cookie', {
        cookie,
        proxy,
        proxyUrl,
      });
      setCk(r);
    } catch (e) {
      setCk({
        state: 'error',
        ok: false,
        detail: String(e),
        pair_count: 0,
        dropped_count: 0,
        has_session: false,
      });
    } finally {
      setCkBusy(false);
    }
  }

  return (
    <PageShell>
      <PageTitle
        title={t('settings:page.title')}
        desc={t('settings:page.desc')}
        actions={
          <Row>
            <SecondaryButton type="button" onClick={() => rerunOnboarding('setup')}>
              {t('settings:page.rerunSetup')}
            </SecondaryButton>
            <SecondaryButton type="button" onClick={() => rerunOnboarding('features')}>
              {t('settings:page.rerunTour')}
            </SecondaryButton>
          </Row>
        }
      />

      <Section>
        <PanelLabel>{t('settings:language.title')}</PanelLabel>
        <PrefRow>
          <PrefInfo>
            <strong>{t('settings:language.label')}</strong>
            <span>{t('settings:language.hint')}</span>
          </PrefInfo>
          <LanguageSelect
            value={locale}
            aria-label={t('settings:language.label')}
            onChange={(e) => setLocale(e.target.value as AppLocaleSetting)}
          >
            {LOCALE_OPTIONS.map((code) => (
              <option key={code} value={code}>
                {t(`settings:language.options.${code}`)}
              </option>
            ))}
          </LanguageSelect>
        </PrefRow>
      </Section>

      <Section>
        <PanelLabel>{t('settings:theme.title')}</PanelLabel>
        <ThemeGrid>
        {THEME_ORDER.map((themeKey) => {
          const pal = THEMES[themeKey][resolved];
          const active = theme === themeKey;
          return (
            <ThemeCard
              key={themeKey}
              type="button"
              $active={active}
              $bg={pal.surface}
              $border={pal.border}
              $motif={motifSidebarSrc(themeKey, resolved)}
              onClick={() => setTheme(themeKey)}
            >
              <CardHead>
                <span className="mark" dangerouslySetInnerHTML={{ __html: brandMark(themeKey, pal.accent) }} />
                <div>
                  <div className="name" style={{ color: pal.text }}>
                    {t(`settings:theme.names.${themeKey}`)}
                  </div>
                  <div className="hint" style={{ color: pal.text3 }}>
                    {t(`settings:theme.hints.${themeKey}`)}
                  </div>
                </div>
              </CardHead>
              <Swatches>
                <div style={{ background: pal.bg }} />
                <div style={{ background: pal.accent }} />
                <div style={{ background: pal.btnFill }} />
              </Swatches>
            </ThemeCard>
          );
        })}
        </ThemeGrid>
      </Section>

      <Section>
        <PanelLabel>{t('settings:appearance.modeTitle')}</PanelLabel>
        <SegSlider
          options={[
            t('settings:appearance.modeLight'),
            t('settings:appearance.modeSystem'),
            t('settings:appearance.modeDark'),
          ]}
          value={mode === 'dark' ? 2 : mode === 'system' ? 1 : 0}
          accent={THEMES[theme][resolved].accent}
          itemWidth={80}
          onChange={(i) => {
            if (i === 1) setMode('system');
            else setMode(i === 0 ? 'light' : 'dark');
          }}
        />
      </Section>

      <Section>
        <PanelLabel>{t('settings:appearance.iconTitle')}</PanelLabel>
        <Muted>{t('settings:appearance.iconHint')}</Muted>
        <IconGrid>
          {APP_ICON_ORDER.map((id) => (
              <IconCard
                key={id}
                type="button"
                $active={appIcon === id}
                $bg={pal.surface}
                $border={pal.border}
                onClick={() => setAppIcon(id)}
              >
                <img className="preview" src={APP_ICON_SRC[id]} alt="" />
                <div className="name" style={{ color: pal.text }}>
                  {t(`settings:appearance.iconNames.${id}`)}
                </div>
              </IconCard>
          ))}
        </IconGrid>
      </Section>

      <Section>
        <MotifSetting />
      </Section>

      <Section>
        <SpeedSlider />
      </Section>

      <Section data-tour="archive-root">
        <PanelLabel>{t('settings:archive.title')}</PanelLabel>
        <Notice>{t('settings:archive.notice')}</Notice>
        <Row>
          <Input
            value={boothRoot}
            onChange={(e) => setBoothRoot(e.target.value)}
            aria-label={t('settings:archive.ariaLabel')}
            style={{ flex: 1, minWidth: 200 }}
            placeholder={defaultBoothRoot || t('settings:archive.placeholder')}
          />
          <SecondaryButton onClick={() => void pickRoot()}>
            {t('settings:archive.browse')}
          </SecondaryButton>
        </Row>
        <div>
          <Muted>
            {boothRoot
              ? t('settings:archive.currentLabel')
              : t('settings:archive.currentDefaultLabel')}
          </Muted>
          <PathValue>{effectiveRoot || t('settings:archive.unset')}</PathValue>
        </div>
        <Muted style={{ fontVariantNumeric: 'tabular-nums' }}>
          {diskFreeBytes !== null
            ? t('settings:archive.diskFreeLabel', { size: formatBytes(diskFreeBytes) })
            : t('settings:archive.diskFreeUnavailable')}
        </Muted>
      </Section>

      <Section data-tour="extension-deeplink">
        <PanelLabel>{t('settings:protocol.sectionTitle')}</PanelLabel>
        {proto ? (
          <>
            <Muted>{proto.platformNote}</Muted>
            <Row style={{ marginTop: 'var(--bvt-s2)', flexWrap: 'wrap', gap: 'var(--bvt-s3)' }}>
              <Muted>
                {t('settings:protocol.toolSchemeLabel', { scheme: proto.toolScheme })}
                {proto.runtimeRegistrationSupported
                  ? proto.toolSchemeRegistered
                    ? t('settings:protocol.toolSchemeRegistered')
                    : t('settings:protocol.toolSchemeUnregistered')
                  : proto.platform === 'macos'
                    ? proto.toolSchemeRegistered
                      ? t('settings:protocol.toolSchemeMacos')
                      : t('settings:protocol.toolSchemeMacosNonApp')
                    : t('settings:protocol.toolSchemeUnsupported')}
              </Muted>
              {proto.runtimeRegistrationSupported && proto.isPortable && (
                <SecondaryButton
                  disabled={protoBusy}
                  onClick={() => void togglePortableToolScheme(!proto.toolSchemeHkcuRegistered)}
                >
                  {proto.toolSchemeHkcuRegistered
                    ? t('settings:protocol.portableUnregister')
                    : t('settings:protocol.portableRegister')}
                </SecondaryButton>
              )}
            </Row>
            {proto.runtimeRegistrationSupported && (
              <Row style={{ marginTop: 'var(--bvt-s2)', flexWrap: 'wrap', gap: 'var(--bvt-s3)' }}>
                <CheckLabel>
                  <ToggleSwitch
                    checked={proto.officialTakeoverEnabled}
                    disabled={protoBusy}
                    onChange={(e) => void toggleOfficialTakeover(e.target.checked)}
                  />
                  {t('settings:protocol.officialTakeoverLabel', { scheme: proto.officialScheme })}
                </CheckLabel>
              </Row>
            )}
          </>
        ) : (
          <Muted>{t('settings:protocol.loadingStatus')}</Muted>
        )}
        <ExtensionInstallGuide />
      </Section>

      <OptionalSection data-tour="optional-preferences">
        <SubGroup>
          <PanelLabel>{t('settings:preferences.sectionTitle')}</PanelLabel>
          <PrefList>
            <PrefRow>
              <PrefInfo>
                <strong>{t('settings:preferences.doubleClickTitle')}</strong>
                <span>{t('settings:preferences.doubleClickHint')}</span>
              </PrefInfo>
              <SegSlider
                options={[
                  t('settings:preferences.doubleClickPreview'),
                  t('settings:preferences.doubleClickFolder'),
                ]}
                value={doubleClick === 'folder' ? 1 : 0}
                accent={pal.accent}
                itemWidth={120}
                onChange={(i) => setDoubleClick(i === 1 ? 'folder' : 'preview')}
              />
            </PrefRow>
            <PrefRow>
              <PrefInfo>
                <strong>{t('settings:preferences.collapseTitle')}</strong>
                <span>{t('settings:preferences.collapseHint')}</span>
              </PrefInfo>
              <SegSlider
                options={[
                  t('settings:preferences.collapseRail'),
                  t('settings:preferences.collapseHidden'),
                ]}
                value={collapseMode === 'hidden' ? 1 : 0}
                accent={pal.accent}
                itemWidth={120}
                onChange={(i) => setCollapseMode(i === 1 ? 'hidden' : 'rail')}
              />
            </PrefRow>
          </PrefList>
        </SubGroup>
        <SubGroup>
          <PanelLabel extra={
            <CheckLabel>
              <Checkbox checked={proxy} onChange={(e) => setProxy(e.target.checked)} />
              {t('settings:proxy.enable')}
            </CheckLabel>
          }>
            {t('settings:proxy.title')}
          </PanelLabel>
          <Muted>{t('settings:proxy.hint')}</Muted>
          <Input
            value={proxyUrl}
            onChange={(e) => setProxyUrl(e.target.value)}
            disabled={!proxy}
            placeholder={t('settings:proxy.placeholder')}
            aria-label={t('settings:proxy.ariaLabel')}
          />
        </SubGroup>
        <SubGroup>
          <PanelLabel>{t('settings:cookie.title')}</PanelLabel>
          {Boolean(extensionConnection?.at || lastHandoffAt) ? (
            <StatusHint $tone="ok">
              ✓ {t('settings:cookie.statusConnected')}
            </StatusHint>
          ) : cookie.trim().length > 0 ? (
            <StatusHint $tone="info">
              {t('settings:cookie.statusFilled')}
            </StatusHint>
          ) : (
            <Notice>
              {t('settings:cookie.statusMissing')}
            </Notice>
          )}
          <CookieHelp>
            {t('settings:cookie.helpIntro')}
            <br />
            {t('settings:cookie.helpSteps')}
            <br />
            {t('settings:cookie.helpSessionNote')}
          </CookieHelp>
          <Input
            type="password"
            value={cookie}
            onChange={(e) => {
              setCookie(e.target.value);
              setCk(null);
            }}
            placeholder={t('settings:cookie.placeholder')}
            aria-label={t('settings:cookie.ariaLabel')}
          />
          <Row>
            <SecondaryButton onClick={() => void doCheckCookie()} disabled={ckBusy}>
              {ckBusy ? t('settings:cookie.checking') : t('settings:cookie.check')}
            </SecondaryButton>
            {ck && (
              <CkResult $ok={ck.ok}>
                {ck.ok ? '✓ ' : '✗ '}
                {ck.detail}
              </CkResult>
            )}
          </Row>
        </SubGroup>
      </OptionalSection>

      <Section>
        <PanelLabel extra={
          <CheckLabel>
            <ToggleSwitch
              checked={keepFailedDownloads}
              onChange={(e) => setKeepFailedDownloads(e.target.checked)}
            />
            {t('settings:failedDownloads.toggle')}
          </CheckLabel>
        }>
          {t('settings:failedDownloads.title')}
        </PanelLabel>
        <Muted>{t('settings:failedDownloads.hint')}</Muted>
      </Section>

      <Section>
        <PanelLabel>{t('settings:descBonus.title')}</PanelLabel>
        <Row>
          <Input
            type="number"
            min={0}
            value={descWordBonus}
            onChange={(e) => setDescWordBonus(Number(e.target.value) || 0)}
            style={{ maxWidth: 120 }}
            placeholder={t('settings:descBonus.wordBonusPlaceholder')}
            aria-label={t('settings:descBonus.wordBonusPlaceholder')}
          />
          <Input
            type="number"
            min={0}
            max={100}
            value={descMaxWords}
            onChange={(e) => setDescMaxWords(Number(e.target.value) || 0)}
            style={{ maxWidth: 120 }}
            placeholder={t('settings:descBonus.maxWordsPlaceholder')}
            aria-label={t('settings:descBonus.maxWordsPlaceholder')}
          />
        </Row>
        <Muted>{t('settings:descBonus.hint')}</Muted>
      </Section>

      <Section>
        <PanelLabel>{t('settings:desktop.title')}</PanelLabel>
        <PrefList>
          <PrefRow>
            <PrefInfo>
              <strong>{t('settings:desktop.trayTitle')}</strong>
              <span>{t('settings:desktop.trayHint')}</span>
            </PrefInfo>
            <ToggleSwitch
              checked={trayEnabled}
              aria-label={t('settings:desktop.trayTitle')}
              onChange={(e) => setDesktopPrefs({ trayEnabled: e.target.checked })}
            />
          </PrefRow>
          <PrefRow $disabled={!trayEnabled}>
            <PrefInfo>
              <strong>{t('settings:desktop.closeToTrayTitle')}</strong>
              <span>{t('settings:desktop.closeToTrayHint')}</span>
            </PrefInfo>
            <ToggleSwitch
              checked={closeToTray}
              disabled={!trayEnabled}
              aria-label={t('settings:desktop.closeToTrayTitle')}
              onChange={(e) => setDesktopPrefs({ closeToTray: e.target.checked })}
            />
          </PrefRow>
          <PrefRow>
            <PrefInfo>
              <strong>{t('settings:desktop.clipboardTitle')}</strong>
              <span>{t('settings:desktop.clipboardHint')}</span>
            </PrefInfo>
            <ToggleSwitch
              checked={clipboardEnabled}
              aria-label={t('settings:desktop.clipboardTitle')}
              onChange={(e) => setDesktopPrefs({ clipboardEnabled: e.target.checked })}
            />
          </PrefRow>
        </PrefList>
        <StatusHint $tone="info">{t('settings:desktop.privacyNote')}</StatusHint>
      </Section>

      <Section>
        <PanelLabel>{t('settings:daemon.title')}</PanelLabel>
        <DaemonRow>
          <DaemonMeta>
            {daemonState === 'loading' && (
              <>
                <Badge kind="wait">{t('settings:daemon.checking')}</Badge>
                <Muted>{t('settings:daemon.loading')}</Muted>
              </>
            )}
            {daemonState === 'ready' && daemon && (() => {
              const vaultReady = daemon.vault_ready ?? daemon.vaultReady ?? true;
              const cacheReady = daemon.cache_ready ?? daemon.cacheReady ?? true;
              const errMsg = daemon.vault_error ?? daemon.vaultError ?? daemon.cache_error ?? daemon.cacheError ?? daemon.error;
              const uptime = daemon.uptime_secs ?? daemon.uptimeSecs;
              const activeJobs = daemon.active_jobs ?? daemon.activeJobs ?? 0;
              return (
                <>
                  <Badge kind={errMsg || !vaultReady ? 'warn' : 'ok'}>
                    {errMsg || !vaultReady
                      ? t('settings:daemon.abnormal')
                      : t('settings:daemon.running')}
                  </Badge>
                  {daemon.pid !== undefined && (
                    <span>{t('settings:daemon.pid', { pid: daemon.pid })}</span>
                  )}
                  {daemon.version && (
                    <Muted>{t('settings:daemon.version', { version: daemon.version })}</Muted>
                  )}
                  <Muted>
                    {vaultReady
                      ? t('settings:daemon.vaultReady')
                      : t('settings:daemon.vaultNotReady')}
                  </Muted>
                  <Muted>
                    {cacheReady
                      ? t('settings:daemon.cacheReady')
                      : t('settings:daemon.cacheNotReady')}
                  </Muted>
                  {activeJobs > 0 && (
                    <Muted>{t('settings:daemon.activeJobs', { count: activeJobs })}</Muted>
                  )}
                  {uptime !== undefined && (
                    <Muted>{t('settings:daemon.uptime', { duration: formatUptime(uptime) })}</Muted>
                  )}
                  {errMsg && <CkResult $ok={false}>{errMsg}</CkResult>}
                </>
              );
            })()}
            {daemonState === 'stopped' && (
              <>
                <Badge kind="wait">{t('settings:daemon.stopped')}</Badge>
                <Muted>{t('settings:daemon.stoppedHint')}</Muted>
              </>
            )}
            {daemonState === 'unavailable' && (
              <>
                <Badge kind="wait">{t('settings:daemon.unavailable')}</Badge>
                <Muted>{t('settings:daemon.unavailableHint')}</Muted>
              </>
            )}
          </DaemonMeta>
          <SecondaryButton
            type="button"
            disabled={daemonBusy}
            onClick={() => void refreshDaemonStatus()}
          >
            {daemonBusy ? t('settings:daemon.refreshing') : t('settings:daemon.refresh')}
          </SecondaryButton>
        </DaemonRow>
      </Section>

      <Section>
        <PanelLabel
          extra={
            <SecondaryButton
              type="button"
              disabled={vaultBusy !== null}
              onClick={() => void refreshVaultStats(true)}
            >
              {vaultBusy === 'stats'
                ? t('settings:vault.refreshingStats')
                : t('settings:vault.refreshStats')}
            </SecondaryButton>
          }
        >
          {t('settings:vault.title')}
        </PanelLabel>
        {vaultStatsState === 'ready' && vaultStats ? (
          <VaultStatsGrid>
            <VaultStatCard>
              <div className="label">{t('settings:vault.statItems')}</div>
              <div className="value">{vaultStats.item_count}</div>
            </VaultStatCard>
            <VaultStatCard>
              <div className="label">{t('settings:vault.statOverrides')}</div>
              <div className="value">{vaultStats.override_count}</div>
            </VaultStatCard>
            <VaultStatCard>
              <div className="label">{t('settings:vault.statLists')}</div>
              <div className="value">{vaultStats.list_count}</div>
            </VaultStatCard>
            <VaultStatCard>
              <div className="label">{t('settings:vault.statUnindexed')}</div>
              <div className="value">{vaultStats.unindexed_count}</div>
            </VaultStatCard>
            <VaultStatCard>
              <div className="label">{t('settings:vault.statSize')}</div>
              <div className="value">{formatBytes(vaultStats.db_bytes)}</div>
            </VaultStatCard>
          </VaultStatsGrid>
        ) : (
          <Muted>
            {vaultStatsState === 'loading'
              ? t('settings:vault.statsLoading')
              : t('settings:vault.statsUnavailable')}
          </Muted>
        )}
        <Row>
          <SecondaryButton
            type="button"
            disabled={vaultBusy !== null}
            onClick={() => void handleExportBackup()}
          >
            {vaultBusy === 'export'
              ? t('settings:vault.exporting')
              : t('settings:vault.export')}
          </SecondaryButton>
          <SecondaryButton
            type="button"
            disabled={vaultBusy !== null}
            onClick={() => void handleImportBackup()}
          >
            {vaultBusy === 'import'
              ? t('settings:vault.importing')
              : t('settings:vault.import')}
          </SecondaryButton>
          <SecondaryButton
            type="button"
            disabled={vaultBusy !== null}
            onClick={() => void handleVaultCheck()}
          >
            {vaultBusy === 'check'
              ? t('settings:vault.checking')
              : t('settings:vault.check')}
          </SecondaryButton>
          <SecondaryButton
            type="button"
            disabled={vaultBusy !== null}
            onClick={() => void handleVaultCompact()}
          >
            {vaultBusy === 'compact'
              ? t('settings:vault.compacting')
              : t('settings:vault.compact')}
          </SecondaryButton>
        </Row>
        {vaultBanner && (
          <DaemonRow>
            <DaemonMeta>
              <Badge kind={vaultBanner.kind}>{vaultBanner.badge}</Badge>
              <span>{vaultBanner.detail}</span>
            </DaemonMeta>
          </DaemonRow>
        )}
      </Section>

      <Section>
        <PanelLabel>{t('settings:update.title')}</PanelLabel>
        <VersionCard>
        <div className="ver">{info?.local_version || '…'}</div>
        <div className="sub">
          {checking && t('settings:update.checking')}
          {!checking && info?.error && t('settings:update.error', { error: info.error })}
          {!checking && info && !info.error && info.has_update && (
            info.release_title
              ? t('settings:update.availableWithTitle', {
                  version: info.remote_version,
                  title: info.release_title,
                })
              : t('settings:update.available', { version: info.remote_version })
          )}
          {!checking && info && !info.error && !info.has_update && t('settings:update.upToDate')}
        </div>
        {info?.release_body && info.has_update && (
          <div className="notes">{info.release_body}</div>
        )}
          <Row style={{ marginTop: 'var(--bvt-s3)' }}>
            <SecondaryButton onClick={() => void check(proxy)} disabled={checking}>
              {checking ? t('settings:update.checkingBtn') : t('settings:update.check')}
            </SecondaryButton>
            {info?.url && (
              <SecondaryButton onClick={() => void openUrl(info.url)}>
                {t('settings:update.openRelease')}
              </SecondaryButton>
            )}
          </Row>
        </VersionCard>
      </Section>

      <Section>
        <Muted>
          {saveState === 'saving' && t('settings:save.saving')}
          {saveState === 'saved' && t('settings:save.saved')}
          {saveState === 'error' && t('settings:save.error')}
          {saveState === 'idle' && t('settings:save.idle')}
        </Muted>
        <AccentButton
          style={{ alignSelf: 'flex-start' }}
          disabled={saveState === 'saving'}
          onClick={() => void persistConfig(true)}
        >
          {saveState === 'saving'
            ? t('settings:save.buttonSaving')
            : t('settings:save.button')}
        </AccentButton>
      </Section>

      <SupportSection />
    </PageShell>
  );
}
