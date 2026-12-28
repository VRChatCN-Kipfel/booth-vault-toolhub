/**
 * 设置页：主题四选 + 明暗 + 归档根目录 + 代理 + Cookie + 守护进程 + 保存。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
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
import { APP_ICON_NAMES, APP_ICON_ORDER, APP_ICON_SRC, FONTS, motifSidebarSrc, THEME_HINTS, THEME_NAMES, THEME_ORDER, THEMES } from '../theme/themes';
import { formatBytes } from '../lib/format';
import { openUrl } from '@tauri-apps/plugin-opener';
import { confirmation, error, information } from '../components/Dialog';
import { ExtensionInstallGuide } from '../components/ExtensionGuide';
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
  transition: box-shadow 0.15s ease, border-color 0.15s ease;
  box-shadow: ${({ $active }) => ($active ? '0 0 0 1px var(--bvt-accent)' : 'var(--bvt-shadow-1)')};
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
  box-shadow: ${({ $active }) => ($active ? '0 0 0 1px var(--bvt-accent)' : 'none')};
  &:hover { border-color: color-mix(in srgb, var(--bvt-accent) 45%, var(--bvt-border)); }
  .preview {
    width: 48px;
    height: 48px;
    border-radius: 11px;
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
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: var(--bvt-s2);
  @media (max-width: 820px) {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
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

export function SettingsPage() {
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
  const doubleClick = usePreferences((s) => s.doubleClick);
  const collapseMode = usePreferences((s) => s.collapseMode);
  const trayEnabled = usePreferences((s) => s.trayEnabled);
  const closeToTray = usePreferences((s) => s.closeToTray);
  const clipboardEnabled = usePreferences((s) => s.clipboardEnabled);
  const lastHandoffAt = usePreferences((s) => s.lastHandoffAt);
  const extensionConnection = usePreferences((s) => s.extensionConnection);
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
      if (notify) await information('已保存', '设置已写入本地配置。');
    } catch (e) {
      if (!mountedRef.current) return;
      setSaveState('error');
      if (notify) await error('保存失败', String(e));
    } finally {
      savingRef.current = false;
    }
  }, [save]);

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
        title: '导出元数据备份',
        defaultPath: 'booth-vault-backup.json',
        filters: [{ name: 'JSON', extensions: ['json'] }],
      });
    } catch (e) {
      await error('无法打开保存对话框', String(e));
      return;
    }
    if (!destPath) return;
    setVaultBusy('export');
    try {
      await invoke('vault_export_backup', { destPath });
      setVaultBanner({
        kind: 'ok',
        badge: '已导出',
        detail: `备份已保存至 ${destPath}`,
      });
      await information('导出成功', `元数据备份已写入：\n${destPath}`);
    } catch (e) {
      setVaultBanner({
        kind: 'err',
        badge: '导出失败',
        detail: String(e),
      });
      await error('导出备份失败', String(e));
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
        title: '选择元数据备份 JSON',
        filters: [{ name: 'JSON', extensions: ['json'] }],
      });
    } catch (e) {
      await error('无法打开文件对话框', String(e));
      return;
    }
    const srcPath = typeof selected === 'string' ? selected : selected?.[0] ?? null;
    if (!srcPath) return;
    const ok = await confirmation(
      '导入元数据备份',
      '将导入备份中的自定义覆写与清单数据，不会移动或删除本地归档文件。\n\n是否继续导入？',
    );
    if (!ok) return;
    setVaultBusy('import');
    try {
      const res = await invoke<VaultImportResult>('vault_import_backup', { srcPath });
      await refreshVaultStats();
      window.dispatchEvent(new CustomEvent('bvt:vault-imported', { detail: res }));
      const summary = `已导入 ${res.overrides} 条覆写记录与 ${res.lists} 个清单。`;
      setVaultBanner({
        kind: 'ok',
        badge: '已导入',
        detail: summary,
      });
      await information('导入成功', summary);
    } catch (e) {
      setVaultBanner({
        kind: 'err',
        badge: '导入失败',
        detail: String(e),
      });
      await error('导入备份失败', String(e));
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
        badge: res.ok ? '完整' : '异常',
        detail: res.detail || (res.ok ? '索引库完整性校验通过。' : '索引库完整性校验未通过。'),
      });
    } catch (e) {
      setVaultBanner({
        kind: 'err',
        badge: '校验失败',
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
        badge: compacted ? '已压缩' : '未压缩',
        detail: compacted ? '索引库已完成压缩与空间回收。' : '索引库当前无需压缩或暂未执行。',
      });
    } catch (e) {
      setVaultBanner({
        kind: 'err',
        badge: '压缩失败',
        detail: String(e),
      });
    } finally {
      setVaultBusy(null);
    }
  }

  async function toggleOfficialTakeover(next: boolean) {
    if (next) {
      const ok = await confirmation(
        '开启官方协议接管',
        '开启后 BOOTH 页面官方 BLM 按钮将由本工具打开，关闭后恢复原设置。\n\n开启前会备份当前用户（HKCU）原协议键值，是否继续？',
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
        next ? '已开启官方协议接管' : '已关闭官方协议接管',
        next
          ? '已备份原 HKCU 注册表项并将 booth-library-manager:// 指向本工具。'
          : updated.registryChanged === false
            ? '已关闭接管开关。检测到当前 HKCU 协议项已指向其他程序，未改动注册表，原备份已保留。'
            : '已按备份恢复原 HKCU 协议设置。',
      );
    } catch (e) {
      await error('协议设置失败', String(e));
    } finally {
      setProtoBusy(false);
    }
  }

  async function togglePortableToolScheme(next: boolean) {
    if (next) {
      const ok = await confirmation(
        '注册便携版自建协议',
        '将仅在当前用户（HKCU）注册 booth-vault-toolhub:// 指向当前便携版程序，并备份原值；取消注册时仅清理本便携版写入的项，不影响安装版。是否继续？',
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
        next ? '已注册便携版协议' : '已取消便携版协议注册',
        next
          ? '已将当前用户（HKCU）的 booth-vault-toolhub:// 指向本便携版。'
          : updated.registryChanged === false
            ? '检测到当前 HKCU 自建协议项已指向其他程序，未改动注册表，原备份已保留。'
            : '已恢复或清理当前用户（HKCU）的自建协议项。',
      );
    } catch (e) {
      await error('便携版协议操作失败', String(e));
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
        title: '选择 BOOTH 归档根目录',
        defaultPath: effectiveRoot || undefined,
      });
      if (dir) setBoothRoot(String(dir));
    } catch (e) {
      await error('无法选择目录', String(e));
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
        title="设置"
        desc="目录、连接和交互修改后自动保存。"
        actions={
          <Row>
            <SecondaryButton type="button" onClick={() => rerunOnboarding('setup')}>
              重跑初始配置
            </SecondaryButton>
            <SecondaryButton type="button" onClick={() => rerunOnboarding('features')}>
              功能导览（6 步）
            </SecondaryButton>
          </Row>
        }
      />

      <Section>
        <PanelLabel>主题</PanelLabel>
        <ThemeGrid>
        {THEME_ORDER.map((t) => {
          const pal = THEMES[t][resolved];
          const active = theme === t;
          return (
            <ThemeCard
              key={t}
              type="button"
              $active={active}
              $bg={pal.surface}
              $border={pal.border}
              $motif={motifSidebarSrc(t, resolved)}
              onClick={() => setTheme(t)}
            >
              <CardHead>
                <span className="mark" dangerouslySetInnerHTML={{ __html: brandMark(t, pal.accent) }} />
                <div>
                  <div className="name" style={{ color: pal.text }}>{THEME_NAMES[t]}</div>
                  <div className="hint" style={{ color: pal.text3 }}>{THEME_HINTS[t]}</div>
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
        <PanelLabel>明暗</PanelLabel>
        <SegSlider
          options={['亮色', '系统', '深色']}
          value={mode === 'dark' ? 2 : mode === 'system' ? 1 : 0}
          accent={THEMES[theme][resolved].accent}
          onChange={(i) => {
            if (i === 1) setMode('system');
            else setMode(i === 0 ? 'light' : 'dark');
          }}
        />
      </Section>

      <Section>
        <PanelLabel>程序图标</PanelLabel>
        <Muted>和主题分开选，侧栏主印和窗口图标用这一张。</Muted>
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
                <div className="name" style={{ color: pal.text }}>{APP_ICON_NAMES[id]}</div>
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
        <PanelLabel>归档目录</PanelLabel>
        <Notice>
          请先选好素材保存位置（非常重要）。VRChat 素材动辄占用数十 GB，若保留默认的 Documents\BOOTH Vault 容易占满系统 C 盘，建议选择大容量非系统盘或已有老库。指向已有老库只会建立索引，绝不会移动或覆盖你的原有文件。
        </Notice>
        <Row>
          <Input
            value={boothRoot}
            onChange={(e) => setBoothRoot(e.target.value)}
            aria-label="归档目录"
            style={{ flex: 1, minWidth: 200 }}
            placeholder={defaultBoothRoot || 'BOOTH 归档根目录'}
          />
          <SecondaryButton onClick={() => void pickRoot()}>浏览</SecondaryButton>
        </Row>
        <div>
          <Muted>当前生效目录{boothRoot ? '' : '（默认）'}</Muted>
          <PathValue>{effectiveRoot || '尚未读取到归档目录'}</PathValue>
        </div>
        <Muted style={{ fontVariantNumeric: 'tabular-nums' }}>
          当前存储目录所在磁盘剩余空间：
          {diskFreeBytes !== null ? formatBytes(diskFreeBytes) : '暂不可用，请确认目录或磁盘可访问'}
        </Muted>
      </Section>

      <Section data-tour="extension-deeplink">
        <PanelLabel>浏览器扩展与深链</PanelLabel>
        {proto ? (
          <>
            <Muted>{proto.platformNote}</Muted>
            <Row style={{ marginTop: 'var(--bvt-s2)', flexWrap: 'wrap', gap: 'var(--bvt-s3)' }}>
              <Muted>
                自建协议 <code>{proto.toolScheme}://</code>：
                {proto.runtimeRegistrationSupported
                  ? proto.toolSchemeRegistered
                    ? '已关联到当前程序'
                    : '未关联'
                  : proto.platform === 'macos'
                    ? proto.toolSchemeRegistered
                      ? '由打包产物 Info.plist 提供，未在运行期校验'
                      : '由打包产物 Info.plist 提供，未在运行期校验（当前非 .app 路径）'
                    : '当前平台暂不支持'}
              </Muted>
              {proto.runtimeRegistrationSupported && proto.isPortable && (
                <SecondaryButton
                  disabled={protoBusy}
                  onClick={() => void togglePortableToolScheme(!proto.toolSchemeHkcuRegistered)}
                >
                  {proto.toolSchemeHkcuRegistered
                    ? '取消便携版协议注册'
                    : '注册便携版自建协议（HKCU）'}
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
                  接管官方协议 <code>{proto.officialScheme}://</code>（默认关闭，免应用 Cookie）
                </CheckLabel>
              </Row>
            )}
          </>
        ) : (
          <Muted>正在读取协议关联状态…</Muted>
        )}
        <ExtensionInstallGuide />
      </Section>

      <Section data-tour="optional-preferences">
        <PanelLabel>Cookie（备选）、代理与交互偏好</PanelLabel>
        <PrefList>
          <PrefRow>
            <PrefInfo>
              <strong>双击卡片动作</strong>
              <span>Enter 始终打开所在文件夹，空格始终打开预览灯箱</span>
            </PrefInfo>
            <SegSlider
              options={['预览灯箱', '所在文件夹']}
              value={doubleClick === 'folder' ? 1 : 0}
              accent={pal.accent}
              itemWidth={96}
              onChange={(i) => setDoubleClick(i === 1 ? 'folder' : 'preview')}
            />
          </PrefRow>
          <PrefRow>
            <PrefInfo>
              <strong>窄屏侧栏形态</strong>
              <span>窗口较窄时保留图标栏或完全收起侧栏，把空间留给画廊</span>
            </PrefInfo>
            <SegSlider
              options={['保留图标栏', '完全收起']}
              value={collapseMode === 'hidden' ? 1 : 0}
              accent={pal.accent}
              itemWidth={96}
              onChange={(i) => setCollapseMode(i === 1 ? 'hidden' : 'rail')}
            />
          </PrefRow>
        </PrefList>
        <PanelLabel extra={
          <CheckLabel>
            <Checkbox checked={proxy} onChange={(e) => setProxy(e.target.checked)} />
            启用
          </CheckLabel>
        }>
          网络代理
        </PanelLabel>
        <Muted>留空则按系统代理走。修改后会自动保存，Cookie 检测也使用当前输入。</Muted>
        <Input
          value={proxyUrl}
          onChange={(e) => setProxyUrl(e.target.value)}
          disabled={!proxy}
          placeholder="http://127.0.0.1:7890"
          aria-label="代理地址"
        />
        <PanelLabel>Booth Cookie</PanelLabel>
        {Boolean(extensionConnection?.at || lastHandoffAt) ? (
          <StatusHint $tone="ok">
            ✓ 浏览器扩展已连通，常规单文件免费下载免填 Cookie；仅整店下载、CLI 调用或批量补全时需要填写。
          </StatusHint>
        ) : cookie.trim().length > 0 ? (
          <StatusHint $tone="info">
            已填写 Cookie，可用于 BOOTH 下载；之后随时可在上方启用浏览器扩展以体验免 Cookie 下载。
          </StatusHint>
        ) : (
          <Notice>
            当前既未连通扩展，也未填写 Cookie。你仍可浏览与整理本地库，但无法从 BOOTH 下载商品；请在上方启用扩展，或在此填写 Cookie。
          </Notice>
        )}
        <CookieHelp>
          没有使用扩展回传时，免费文件下载也需要登录 Cookie，只存本地。可跳过此步。
          <br />
          <b>获取方式</b>：在 BOOTH 任意页面按 <b>F12</b> → <b>Application</b> →
          <b> Storage → Cookies → https://booth.pm</b>，全选复制表格并粘贴到这里。
          也支持 Network 请求中的 <code>Cookie</code> 行或 <b>Copy as cURL</b> 整段。
          <br />
          登录态依赖 <code>_plaza_session_nktz7u</code>。Cookie 会过期，下载报错时可重新检测。
        </CookieHelp>
        <Input
          type="password"
          value={cookie}
          onChange={(e) => {
            setCookie(e.target.value);
            setCk(null);
          }}
          placeholder="可选：从浏览器复制 BOOTH 登录 Cookie"
          aria-label="BOOTH Cookie"
        />
        <Row style={{ marginTop: 'var(--bvt-s2)' }}>
          <SecondaryButton onClick={() => void doCheckCookie()} disabled={ckBusy}>
            {ckBusy ? '检测中…' : '检测 Cookie'}
          </SecondaryButton>
          {ck && (
            <CkResult $ok={ck.ok}>
              {ck.ok ? '✓ ' : '✗ '}
              {ck.detail}
            </CkResult>
          )}
        </Row>
      </Section>

      <Section>
        <PanelLabel extra={
          <CheckLabel>
            <ToggleSwitch
              checked={keepFailedDownloads}
              onChange={(e) => setKeepFailedDownloads(e.target.checked)}
            />
            保留
          </CheckLabel>
        }>
          失败临时文件
        </PanelLabel>
        <Muted>下载失败时保留 .part 供取证，只存本地。</Muted>
      </Section>

      <Section>
        <PanelLabel>说明文加权</PanelLabel>
        <Row>
          <Input
            type="number"
            min={0}
            value={descWordBonus}
            onChange={(e) => setDescWordBonus(Number(e.target.value) || 0)}
            style={{ maxWidth: 120 }}
            placeholder="每命中词加分"
          />
          <Input
            type="number"
            min={0}
            max={100}
            value={descMaxWords}
            onChange={(e) => setDescMaxWords(Number(e.target.value) || 0)}
            style={{ maxWidth: 120 }}
            placeholder="最多计词数"
          />
        </Row>
        <Muted>
          均为 0 = 不参与评分（默认）。开启后说明文中命中的检索词参与选优；加分 × 词数不得超过 100。
        </Muted>
      </Section>

      <Section>
        <PanelLabel>托盘常驻与剪贴板识别</PanelLabel>
        <PrefList>
          <PrefRow>
            <PrefInfo>
              <strong>启用系统托盘常驻</strong>
              <span>在系统通知区域显示托盘图标，提供快捷打开与暂停识别菜单（默认关闭）</span>
            </PrefInfo>
            <ToggleSwitch
              checked={trayEnabled}
              aria-label="启用系统托盘常驻"
              onChange={(e) => setDesktopPrefs({ trayEnabled: e.target.checked })}
            />
          </PrefRow>
          <PrefRow $disabled={!trayEnabled}>
            <PrefInfo>
              <strong>关闭窗口时最小化到托盘</strong>
              <span>点击主窗口关闭按钮时隐藏至托盘而非退出；仅在启用托盘常驻后可用</span>
            </PrefInfo>
            <ToggleSwitch
              checked={closeToTray}
              disabled={!trayEnabled}
              aria-label="关闭窗口时最小化到托盘"
              onChange={(e) => setDesktopPrefs({ closeToTray: e.target.checked })}
            />
          </PrefRow>
          <PrefRow>
            <PrefInfo>
              <strong>监听剪贴板中的 BOOTH 链接</strong>
              <span>复制 BOOTH 商品、店铺或深链 URL 时在右下角弹出无焦点提示条（默认关闭）</span>
            </PrefInfo>
            <ToggleSwitch
              checked={clipboardEnabled}
              aria-label="监听剪贴板中的 BOOTH 链接"
              onChange={(e) => setDesktopPrefs({ clipboardEnabled: e.target.checked })}
            />
          </PrefRow>
        </PrefList>
        <StatusHint $tone="info">
          隐私说明：剪贴板识别默认关闭，启用后仅在本地内存中解析链接，不会上传、落盘或记录剪贴板内容；非 BOOTH 链接会立即丢弃，应用自身复制的链接也会自动忽略，且绝不自动触发下载。
        </StatusHint>
      </Section>

      <Section>
        <PanelLabel>Vault 守护进程</PanelLabel>
        <DaemonRow>
          <DaemonMeta>
            {daemonState === 'loading' && (
              <>
                <Badge kind="wait">检测中</Badge>
                <Muted>正在读取守护进程状态…</Muted>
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
                    {errMsg || !vaultReady ? '异常' : '运行中'}
                  </Badge>
                  {daemon.pid !== undefined && <span>PID {daemon.pid}</span>}
                  {daemon.version && <Muted>v{daemon.version}</Muted>}
                  <Muted>Vault {vaultReady ? '就绪' : '未就绪'}</Muted>
                  <Muted>缓存 {cacheReady ? '就绪' : '未就绪'}</Muted>
                  {activeJobs > 0 && <Muted>活跃任务 {activeJobs}</Muted>}
                  {uptime !== undefined && <Muted>已运行 {formatUptime(uptime)}</Muted>}
                  {errMsg && <CkResult $ok={false}>{errMsg}</CkResult>}
                </>
              );
            })()}
            {daemonState === 'stopped' && (
              <>
                <Badge kind="wait">未运行</Badge>
                <Muted>Vault 守护进程暂未启动</Muted>
              </>
            )}
            {daemonState === 'unavailable' && (
              <>
                <Badge kind="wait">不可用</Badge>
                <Muted>当前环境未连接 Vault 守护进程</Muted>
              </>
            )}
          </DaemonMeta>
          <SecondaryButton
            type="button"
            disabled={daemonBusy}
            onClick={() => void refreshDaemonStatus()}
          >
            {daemonBusy ? '刷新中…' : '刷新'}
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
              {vaultBusy === 'stats' ? '刷新中…' : '刷新统计'}
            </SecondaryButton>
          }
        >
          元数据备份与索引维护
        </PanelLabel>
        {vaultStatsState === 'ready' && vaultStats ? (
          <VaultStatsGrid>
            <VaultStatCard>
              <div className="label">已索引商品</div>
              <div className="value">{vaultStats.item_count}</div>
            </VaultStatCard>
            <VaultStatCard>
              <div className="label">自定义覆写</div>
              <div className="value">{vaultStats.override_count}</div>
            </VaultStatCard>
            <VaultStatCard>
              <div className="label">清单数量</div>
              <div className="value">{vaultStats.list_count}</div>
            </VaultStatCard>
            <VaultStatCard>
              <div className="label">未索引条目</div>
              <div className="value">{vaultStats.unindexed_count}</div>
            </VaultStatCard>
            <VaultStatCard>
              <div className="label">索引库大小</div>
              <div className="value">{formatBytes(vaultStats.db_bytes)}</div>
            </VaultStatCard>
          </VaultStatsGrid>
        ) : (
          <Muted>
            {vaultStatsState === 'loading'
              ? '正在读取索引统计…'
              : '暂未读取到索引统计，请确认 Vault 守护进程可用。'}
          </Muted>
        )}
        <Row>
          <SecondaryButton
            type="button"
            disabled={vaultBusy !== null}
            onClick={() => void handleExportBackup()}
          >
            {vaultBusy === 'export' ? '导出中…' : '导出备份 JSON'}
          </SecondaryButton>
          <SecondaryButton
            type="button"
            disabled={vaultBusy !== null}
            onClick={() => void handleImportBackup()}
          >
            {vaultBusy === 'import' ? '导入中…' : '导入备份 JSON'}
          </SecondaryButton>
          <SecondaryButton
            type="button"
            disabled={vaultBusy !== null}
            onClick={() => void handleVaultCheck()}
          >
            {vaultBusy === 'check' ? '检查中…' : '检查完整性'}
          </SecondaryButton>
          <SecondaryButton
            type="button"
            disabled={vaultBusy !== null}
            onClick={() => void handleVaultCompact()}
          >
            {vaultBusy === 'compact' ? '压缩中…' : '压缩索引库'}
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
        <PanelLabel>软件版本</PanelLabel>
        <VersionCard>
        <div className="ver">{info?.local_version || '…'}</div>
        <div className="sub">
          {checking && '正在查询 GitHub Releases…'}
          {!checking && info?.error && `查不到：${info.error}`}
          {!checking && info && !info.error && info.has_update && (
            <>有新版本 {info.remote_version}{info.release_title ? ` · ${info.release_title}` : ''}</>
          )}
          {!checking && info && !info.error && !info.has_update && '已是最新'}
        </div>
        {info?.release_body && info.has_update && (
          <div className="notes">{info.release_body}</div>
        )}
          <Row style={{ marginTop: 'var(--bvt-s3)' }}>
            <SecondaryButton onClick={() => void check(proxy)} disabled={checking}>
              {checking ? '检查中…' : '检查更新'}
            </SecondaryButton>
            {info?.url && (
              <SecondaryButton onClick={() => void openUrl(info.url)}>
                打开发布页
              </SecondaryButton>
            )}
          </Row>
        </VersionCard>
      </Section>

      <Section>
        <Muted>
          {saveState === 'saving' && '正在自动保存…'}
          {saveState === 'saved' && '更改已自动保存到本地配置。'}
          {saveState === 'error' && '自动保存失败，请检查目录权限后使用下方按钮重试。'}
          {saveState === 'idle' && '修改目录、代理或 Cookie 后会自动保存。'}
        </Muted>
        <AccentButton
          style={{ alignSelf: 'flex-start' }}
          disabled={saveState === 'saving'}
          onClick={() => void persistConfig(true)}
        >
          {saveState === 'saving' ? '保存中…' : '立即保存设置'}
        </AccentButton>
      </Section>

      <SupportSection />
    </PageShell>
  );
}
