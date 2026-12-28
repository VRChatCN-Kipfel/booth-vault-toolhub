import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import styled, { keyframes } from 'styled-components';
import { ExternalLink, GripVertical, Undo2 } from 'lucide-react';
import { AccentButton, Input, SecondaryButton } from './ui';
import {
  formatExtensionClient,
  usePreferences,
  type ExtensionClientInfo,
  type ExtensionClientKind,
} from '../store/preferences';
import { useVaultStore } from '../store/vaultStore';

type ChromiumBrowser = 'edge' | 'chrome';
type BrowserTarget = ChromiumBrowser | 'firefox';
type InstallGuideMode = 'crx' | 'unpacked' | 'firefox' | 'userscript';
type AllowlistState = 'written' | 'already' | 'skipped';
type PingState = 'idle' | 'waiting' | 'timeout' | 'error';
type RowKey = 'crx' | 'unpacked' | 'firefox' | 'userscript';

type ExtensionPolicyStatus = {
  platform: string;
  supported: boolean;
  defaultExtensionId: string | null;
  edgeWritten: boolean;
  chromeWritten: boolean;
};

type AllowlistWriteResult = {
  browser: string;
  extensionId: string;
  valueName: string | null;
  alreadyPresent: boolean;
  written: boolean;
};

type UserscriptUrlInfo = {
  url: string;
  available: boolean;
  sourcePath: string | null;
};

type InstallGuideOpenResult = {
  url: string;
  launched: boolean;
};

type StartExtensionPingResponse = {
  nonce: string;
  url: string;
  expiresInMs: number;
};

type ExtensionPingOkPayload = {
  nonce: string;
  client: ExtensionClientInfo;
  elapsedMs: number;
  receivedAt: number;
};

type FeedbackState = {
  tone: 'ok' | 'err';
  text: string;
};

const EXTENSION_ID_RE = /^[a-p]{32}$/;
const PING_TIMEOUT_MS = 15_000;

const BROWSER_META: Record<
  BrowserTarget,
  { label: string; url: string; policyKey?: string }
> = {
  edge: {
    label: 'Edge',
    url: 'edge://extensions',
    policyKey: 'HKCU\\Software\\Policies\\Microsoft\\Edge\\ExtensionInstallAllowlist',
  },
  chrome: {
    label: 'Chrome',
    url: 'chrome://extensions',
    policyKey: 'HKCU\\Software\\Policies\\Google\\Chrome\\ExtensionInstallAllowlist',
  },
  firefox: {
    label: 'Firefox',
    url: 'about:addons',
  },
};

const pulse = keyframes`
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
`;

const Guide = styled.div`
  display: flex;
  flex-direction: column;
  gap: var(--bvt-s2);
`;

const Option = styled.article`
  min-width: 0;
  padding: var(--bvt-s2) var(--bvt-s3);
  border: 1px solid var(--bvt-border2);
  border-radius: var(--bvt-radius-card);
  background: var(--bvt-surface2);
  display: flex;
  flex-direction: column;
  gap: var(--bvt-s1);
`;

const OptionRow = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--bvt-s3);
  flex-wrap: wrap;
`;

const OptionInfo = styled.div`
  min-width: 0;
  flex: 1 1 260px;
  display: flex;
  flex-direction: column;
  gap: 2px;
`;

const OptionTitle = styled.h3`
  color: var(--bvt-text);
  font-size: var(--bvt-fz-sm);
  font-weight: 600;
  line-height: 1.4;
`;

const Description = styled.div`
  color: var(--bvt-text2);
  font-size: var(--bvt-fz-xs);
  line-height: 1.5;
  overflow-wrap: anywhere;
`;

const RowControls = styled.div`
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: var(--bvt-s2);
  flex-shrink: 0;
`;

const ActionRow = styled.div`
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--bvt-s2);
  flex-shrink: 0;
`;

const StatusPill = styled.button<{ $state: 'idle' | 'waiting' | 'connected' }>`
  height: 26px;
  padding: 0 10px;
  border-radius: var(--bvt-pill);
  display: inline-flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
  flex-shrink: 0;
  font-family: inherit;
  font-size: var(--bvt-fz-xs);
  line-height: 1;
  cursor: pointer;
  transition: background-color 0.16s var(--bvt-ease), border-color 0.16s var(--bvt-ease),
    color 0.16s var(--bvt-ease);
  border: 1px solid
    ${({ $state }) =>
      $state === 'connected'
        ? 'color-mix(in srgb, var(--bvt-success) 38%, transparent)'
        : $state === 'waiting'
          ? 'color-mix(in srgb, var(--bvt-accent) 45%, transparent)'
          : 'var(--bvt-border)'};
  background: ${({ $state }) =>
    $state === 'connected'
      ? 'var(--bvt-success-l)'
      : $state === 'waiting'
        ? 'var(--bvt-surface)'
        : 'transparent'};
  color: ${({ $state }) =>
    $state === 'connected'
      ? 'var(--bvt-success)'
      : $state === 'waiting'
        ? 'var(--bvt-accent)'
        : 'var(--bvt-text3)'};

  &:hover:not(:disabled) {
    border-color: ${({ $state }) =>
      $state === 'connected' ? 'var(--bvt-success)' : 'var(--bvt-accent)'};
    color: ${({ $state }) =>
      $state === 'connected' ? 'var(--bvt-success)' : 'var(--bvt-text)'};
    background: ${({ $state }) =>
      $state === 'connected' ? 'var(--bvt-success-l)' : 'var(--bvt-hover)'};
  }

  &:disabled {
    cursor: progress;
    opacity: 0.9;
  }
`;

const StatusDot = styled.span<{ $pulse?: boolean }>`
  display: inline-block;
  font-size: 10px;
  line-height: 1;
  ${({ $pulse }) => ($pulse ? `animation: ${pulse} 1.2s ease-in-out infinite;` : '')}
`;

const DragInstallLink = styled.a<{ $disabled: boolean }>`
  height: var(--bvt-h-ctl);
  padding: 0 var(--bvt-s4);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--bvt-s2);
  white-space: nowrap;
  font-size: var(--bvt-fz-md);
  line-height: 1;
  text-decoration: none;
  border-radius: var(--bvt-radius);
  background: transparent;
  color: var(--bvt-text);
  border: 1px solid var(--bvt-border);
  cursor: ${({ $disabled }) => ($disabled ? 'not-allowed' : 'grab')};
  opacity: ${({ $disabled }) => ($disabled ? 0.4 : 1)};
  transition: background-color 0.16s var(--bvt-ease), border-color 0.16s var(--bvt-ease),
    color 0.16s var(--bvt-ease);

  &:hover {
    ${({ $disabled }) =>
      $disabled
        ? ''
        : `
      background: var(--bvt-hover);
      border-color: color-mix(in srgb, var(--bvt-text3) 60%, var(--bvt-border));
    `}
  }

  &:active {
    ${({ $disabled }) =>
      $disabled
        ? ''
        : `
      background: var(--bvt-surface2);
      cursor: grabbing;
    `}
  }

  svg {
    width: 14px;
    height: 14px;
    flex-shrink: 0;
  }
`;

const Feedback = styled.div<{ $tone: 'ok' | 'err' }>`
  color: ${({ $tone }) => ($tone === 'ok' ? 'var(--bvt-success)' : 'var(--bvt-danger)')};
  font-size: var(--bvt-fz-xs);
  line-height: 1.6;
  overflow-wrap: anywhere;
`;

const WarnBanner = styled.div`
  color: var(--bvt-text2);
  background: var(--bvt-warn-l);
  border-left: 3px solid var(--bvt-warn);
  border-radius: var(--bvt-radius-sm);
  padding: var(--bvt-s1) var(--bvt-s3);
  font-size: var(--bvt-fz-xs);
  line-height: 1.6;
  overflow-wrap: anywhere;
`;

const ModalOverlay = styled.div`
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.36);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--bvt-s4);
  z-index: 1000000010;
`;

const ModalPanel = styled.div`
  width: min(560px, 100%);
  max-height: calc(100vh - 32px);
  overflow-y: auto;
  background: var(--bvt-surface);
  border: 1px solid var(--bvt-border);
  border-radius: var(--bvt-radius-overlay);
  padding: var(--bvt-s5);
  box-shadow: var(--bvt-shadow-2);
  display: flex;
  flex-direction: column;
  gap: var(--bvt-s3);
`;

const ModalTitle = styled.h2`
  font-family: var(--bvt-serif);
  font-size: var(--bvt-fz-lg);
  font-weight: 600;
  color: var(--bvt-text);
  border-left: var(--bvt-mark-w) solid var(--bvt-accent);
  padding-left: var(--bvt-s3);
`;

const ModalWarning = styled.div`
  color: var(--bvt-text2);
  background: var(--bvt-warn-l);
  border-left: 3px solid var(--bvt-warn);
  border-radius: var(--bvt-radius-sm);
  padding: var(--bvt-s2) var(--bvt-s3);
  font-size: var(--bvt-fz-sm);
  line-height: 1.7;
  overflow-wrap: anywhere;

  code {
    color: var(--bvt-text);
    font-family: var(--bvt-mono);
    font-size: var(--bvt-fz-xs);
  }
`;

const FieldLabel = styled.label`
  display: flex;
  flex-direction: column;
  gap: var(--bvt-s1);
  color: var(--bvt-text);
  font-size: var(--bvt-fz-sm);
`;

const ModalButtons = styled.div`
  display: flex;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: var(--bvt-s2);
  margin-top: var(--bvt-s2);
`;

function formatPillClient(client: ExtensionClientInfo): string {
  const defaultLabel =
    client.kind === 'firefox'
      ? 'Firefox'
      : client.kind === 'userscript'
        ? '油猴脚本'
        : 'Chromium';
  return client.handler?.trim() || defaultLabel;
}

async function copyText(value: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(value);
    return;
  }
  const field = document.createElement('textarea');
  field.value = value;
  field.readOnly = true;
  field.style.position = 'fixed';
  field.style.opacity = '0';
  document.body.appendChild(field);
  field.select();
  const copied = document.execCommand('copy');
  field.remove();
  if (!copied) throw new Error('浏览器未允许复制');
}

export function ExtensionInstallGuide() {
  const extensionConnection = usePreferences((s) => s.extensionConnection);
  const lastHandoffAt = usePreferences((s) => s.lastHandoffAt);

  const [policyStatus, setPolicyStatus] = useState<ExtensionPolicyStatus | null>(null);
  const [userscriptInfo, setUserscriptInfo] = useState<UserscriptUrlInfo | null>(null);
  const [modalBrowser, setModalBrowser] = useState<ChromiumBrowser | null>(null);
  const [extensionIdInput, setExtensionIdInput] = useState('');
  const [modalError, setModalError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pingState, setPingState] = useState<PingState>('idle');
  const [pingError, setPingError] = useState<string | null>(null);
  const [card1Feedback, setCard1Feedback] = useState<FeedbackState | null>(null);
  const [card2Feedback, setCard2Feedback] = useState<FeedbackState | null>(null);
  const [card3Feedback, setCard3Feedback] = useState<FeedbackState | null>(null);
  const [card4Feedback, setCard4Feedback] = useState<FeedbackState | null>(null);
  const modalPanelRef = useRef<HTMLDivElement>(null);
  const activePingNonceRef = useRef<string | null>(null);
  const pingTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  const clearPingTimer = useCallback(() => {
    if (pingTimerRef.current !== null) {
      window.clearTimeout(pingTimerRef.current);
      pingTimerRef.current = null;
    }
  }, []);

  const refreshPolicyStatus = useCallback(async () => {
    try {
      const status = await invoke<ExtensionPolicyStatus>('get_extension_policy_status');
      setPolicyStatus(status);
      return status;
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void refreshPolicyStatus();
    void invoke<UserscriptUrlInfo>('get_userscript_install_url')
      .then((info) => {
        if (mountedRef.current) setUserscriptInfo(info);
      })
      .catch(() => {
        if (mountedRef.current) setUserscriptInfo(null);
      });

    let disposed = false;
    let unlisten: (() => void) | null = null;

    void listen<ExtensionPingOkPayload>('extension://ping-ok', (event) => {
      const payload = event.payload;
      if (!payload) return;
      usePreferences.getState().recordExtensionContact({
        client: payload.client,
        via: 'ping',
        elapsedMs: payload.elapsedMs,
        nonce: payload.nonce,
        at: payload.receivedAt,
      });
      if (activePingNonceRef.current === payload.nonce) {
        clearPingTimer();
        activePingNonceRef.current = null;
        if (mountedRef.current) {
          setPingState('idle');
          setPingError(null);
        }
      }
    })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => undefined);

    return () => {
      mountedRef.current = false;
      disposed = true;
      clearPingTimer();
      activePingNonceRef.current = null;
      unlisten?.();
    };
  }, [clearPingTimer, refreshPolicyStatus]);

  useEffect(() => {
    if (!modalBrowser) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault();
        setModalBrowser(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [modalBrowser, busy]);

  async function triggerPing() {
    if (pingState === 'waiting') return;
    clearPingTimer();
    activePingNonceRef.current = null;
    setPingState('waiting');
    setPingError(null);

    const itemId = useVaultStore.getState().items[0]?.meta.item_id ?? null;
    try {
      const res = await invoke<StartExtensionPingResponse>('start_extension_ping', {
        itemId,
      });
      if (!mountedRef.current) return;
      activePingNonceRef.current = res.nonce;
      pingTimerRef.current = window.setTimeout(() => {
        if (activePingNonceRef.current === res.nonce) {
          activePingNonceRef.current = null;
          pingTimerRef.current = null;
          if (mountedRef.current) setPingState('timeout');
        }
      }, PING_TIMEOUT_MS);
    } catch (e) {
      if (!mountedRef.current) return;
      setPingState('error');
      setPingError(String(e));
    }
  }

  function openAllowlistModal(browser: ChromiumBrowser) {
    setExtensionIdInput(policyStatus?.defaultExtensionId ?? '');
    setModalError(null);
    setModalBrowser(browser);
  }

  async function copyAndOpen(
    browser: BrowserTarget,
    mode: InstallGuideMode,
    allowlistState: AllowlistState | null,
    setFeedback: (f: FeedbackState) => void,
    prefix?: string,
  ) {
    const meta = BROWSER_META[browser];
    const parts: string[] = [];
    if (prefix) parts.push(prefix);
    try {
      await copyText(meta.url);
      parts.push(`已复制 ${meta.url}`);
    } catch {
      parts.push(`未能自动复制，请手动输入 ${meta.url}`);
    }
    try {
      const res = await invoke<InstallGuideOpenResult>('open_extension_install_guide', {
        browser,
        mode,
        allowlistState,
      });
      parts.push(
        res.launched
          ? `已在 ${meta.label} 打开安装引导页`
          : `未检测到 ${meta.label}，请在地址栏手动粘贴打开`,
      );
      setFeedback({ tone: 'ok', text: `${parts.join('，')}。` });
    } catch (e) {
      parts.push(`打开 ${meta.label} 失败（${String(e)}），请手动粘贴地址`);
      setFeedback({ tone: 'err', text: `${parts.join('，')}。` });
    }
  }

  async function confirmAllowlistAndOpen() {
    if (!modalBrowser) return;
    const browser = modalBrowser;
    const meta = BROWSER_META[browser];
    const trimmed = extensionIdInput.trim();
    if (trimmed.length > 0 && !EXTENSION_ID_RE.test(trimmed)) {
      setModalError('扩展 ID 格式无效，须为 32 位小写字母 a-p。');
      return;
    }

    setBusy(true);
    setModalError(null);
    let prefix: string | undefined;
    let allowlistState: AllowlistState = 'skipped';
    try {
      if (policyStatus?.supported && trimmed.length > 0) {
        const res = await invoke<AllowlistWriteResult>('write_extension_allowlist', {
          browser,
          extensionId: trimmed,
        });
        await refreshPolicyStatus();
        allowlistState = res.written
          ? 'written'
          : res.alreadyPresent
            ? 'already'
            : 'skipped';
        prefix = res.alreadyPresent
          ? `${meta.label} 白名单已包含该扩展 ID`
          : `已写入 ${meta.label} 白名单${res.valueName ? `（项 ${res.valueName}）` : ''}`;
      }
      setModalBrowser(null);
      await copyAndOpen(browser, 'crx', allowlistState, setCard1Feedback, prefix);
    } catch (e) {
      setModalError(`写入白名单失败：${String(e)}`);
    } finally {
      setBusy(false);
    }
  }

  async function revokeAllowlist(browser: ChromiumBrowser) {
    const meta = BROWSER_META[browser];
    setBusy(true);
    try {
      const removed = await invoke<boolean>('remove_extension_allowlist', { browser });
      await refreshPolicyStatus();
      setCard1Feedback({
        tone: 'ok',
        text: removed
          ? `已撤销本应用写入的 ${meta.label} 白名单项。`
          : `未发现需撤销的 ${meta.label} 白名单项（外部策略未被改动）。`,
      });
    } catch (e) {
      setCard1Feedback({
        tone: 'err',
        text: `撤销 ${meta.label} 白名单失败：${String(e)}`,
      });
    } finally {
      setBusy(false);
    }
  }

  function renderStatusPill(row: RowKey) {
    const clients = extensionConnection?.clients ?? [];
    const targetKind: ExtensionClientKind =
      row === 'firefox' ? 'firefox' : row === 'userscript' ? 'userscript' : 'chromium';
    const matchedClient = clients.find((c) => c.kind === targetKind) ?? null;
    const legacyConnected =
      (row === 'crx' || row === 'unpacked') &&
      clients.length === 0 &&
      Boolean(lastHandoffAt);
    const connected = Boolean(matchedClient) || legacyConnected;

    const pillState: 'idle' | 'waiting' | 'connected' =
      pingState === 'waiting' ? 'waiting' : connected ? 'connected' : 'idle';

    let label = '等待扩展连接';
    if (pillState === 'waiting') {
      label = '检测中…';
    } else if (matchedClient) {
      label = `已连通 · ${formatPillClient(matchedClient)}`;
    } else if (legacyConnected) {
      label = '已连通';
    }

    let title = '点击发起零副作用连通检测';
    if (pillState === 'waiting') {
      title = '正在等待浏览器扩展回传，请留意浏览器新标签页或协议弹窗。';
    } else if (connected) {
      const detailParts: string[] = [];
      detailParts.push(
        matchedClient ? formatExtensionClient(matchedClient) : '旧版扩展（未上报身份）',
      );
      if (extensionConnection) {
        detailParts.push(extensionConnection.via === 'ping' ? '主动握手' : '商品页回传');
        if (typeof extensionConnection.elapsedMs === 'number') {
          detailParts.push(`${extensionConnection.elapsedMs}ms`);
        }
      }
      const connectedAt = extensionConnection?.at ?? lastHandoffAt;
      if (connectedAt) {
        detailParts.push(new Date(connectedAt).toLocaleString('zh-CN'));
      }
      title = `${detailParts.join(' · ')}\n点击重新检测`;
    }

    return (
      <StatusPill
        type="button"
        $state={pillState}
        disabled={pingState === 'waiting'}
        aria-label={`${label}（点击检测扩展连通性）`}
        title={title}
        onClick={() => void triggerPing()}
      >
        <StatusDot aria-hidden $pulse={pillState === 'waiting'}>
          {pillState === 'connected' ? '●' : pillState === 'waiting' ? '◌' : '○'}
        </StatusDot>
        {label}
      </StatusPill>
    );
  }

  const userscriptAvailable = Boolean(userscriptInfo?.available && userscriptInfo.url);
  const userscriptUrl = userscriptAvailable ? userscriptInfo!.url : '#';
  const activeMeta = modalBrowser ? BROWSER_META[modalBrowser] : null;
  const multiClientCount = extensionConnection?.clients.length ?? 0;

  return (
    <>
      <Guide>
        <Option>
          <OptionRow>
            <OptionInfo>
              <OptionTitle>Edge / Chrome · 离线 CRX</OptionTitle>
              <Description>自动写入当前用户白名单，重启浏览器后拖入 CRX</Description>
            </OptionInfo>
            <RowControls>
              {renderStatusPill('crx')}
              <ActionRow>
                <SecondaryButton
                  type="button"
                  disabled={busy}
                  onClick={() => openAllowlistModal('edge')}
                >
                  <ExternalLink aria-hidden />
                  前往 Edge
                </SecondaryButton>
                <SecondaryButton
                  type="button"
                  disabled={busy}
                  onClick={() => openAllowlistModal('chrome')}
                >
                  <ExternalLink aria-hidden />
                  前往 Chrome
                </SecondaryButton>
                {policyStatus?.edgeWritten && (
                  <SecondaryButton
                    type="button"
                    disabled={busy}
                    onClick={() => void revokeAllowlist('edge')}
                  >
                    <Undo2 aria-hidden />
                    撤销 Edge
                  </SecondaryButton>
                )}
                {policyStatus?.chromeWritten && (
                  <SecondaryButton
                    type="button"
                    disabled={busy}
                    onClick={() => void revokeAllowlist('chrome')}
                  >
                    <Undo2 aria-hidden />
                    撤销 Chrome
                  </SecondaryButton>
                )}
              </ActionRow>
            </RowControls>
          </OptionRow>
          {card1Feedback && (
            <Feedback $tone={card1Feedback.tone}>{card1Feedback.text}</Feedback>
          )}
        </Option>
        <Option>
          <OptionRow>
            <OptionInfo>
              <OptionTitle>Edge / Chrome · 开发者模式加载</OptionTitle>
              <Description>解压 chromium-unpacked.zip，开启开发者模式加载已解压缩的扩展（免注册表）</Description>
            </OptionInfo>
            <RowControls>
              {renderStatusPill('unpacked')}
              <ActionRow>
                <SecondaryButton
                  type="button"
                  disabled={busy}
                  onClick={() => void copyAndOpen('edge', 'unpacked', null, setCard2Feedback)}
                >
                  <ExternalLink aria-hidden />
                  前往 Edge
                </SecondaryButton>
                <SecondaryButton
                  type="button"
                  disabled={busy}
                  onClick={() => void copyAndOpen('chrome', 'unpacked', null, setCard2Feedback)}
                >
                  <ExternalLink aria-hidden />
                  前往 Chrome
                </SecondaryButton>
              </ActionRow>
            </RowControls>
          </OptionRow>
          {card2Feedback && (
            <Feedback $tone={card2Feedback.tone}>{card2Feedback.text}</Feedback>
          )}
        </Option>
        <Option>
          <OptionRow>
            <OptionInfo>
              <OptionTitle>Firefox · XPI / 临时调试</OptionTitle>
              <Description>正式版安装签名 XPI，开发测试可在调试页临时载入</Description>
            </OptionInfo>
            <RowControls>
              {renderStatusPill('firefox')}
              <ActionRow>
                <SecondaryButton
                  type="button"
                  disabled={busy}
                  onClick={() => void copyAndOpen('firefox', 'firefox', null, setCard3Feedback)}
                >
                  <ExternalLink aria-hidden />
                  前往附加组件
                </SecondaryButton>
              </ActionRow>
            </RowControls>
          </OptionRow>
          {card3Feedback && (
            <Feedback $tone={card3Feedback.tone}>{card3Feedback.text}</Feedback>
          )}
        </Option>
        <Option>
          <OptionRow>
            <OptionInfo>
              <OptionTitle>油猴用户脚本</OptionTitle>
              <Description>安装 Tampermonkey / Violentmonkey 后打开 .user.js（免白名单）</Description>
            </OptionInfo>
            <RowControls>
              {renderStatusPill('userscript')}
              <ActionRow>
                <DragInstallLink
                  href={userscriptUrl}
                  draggable={userscriptAvailable}
                  $disabled={!userscriptAvailable}
                  aria-disabled={!userscriptAvailable}
                  title={
                    userscriptAvailable
                      ? '拖进浏览器标签栏直装，或点击打开安装引导页'
                      : '未找到已打包的 booth-vault-toolhub-helper.user.js'
                  }
                  onDragStart={(e) => {
                    if (!userscriptAvailable || !userscriptInfo) {
                      e.preventDefault();
                      return;
                    }
                    e.dataTransfer.setData('text/uri-list', userscriptInfo.url);
                    e.dataTransfer.setData('text/plain', userscriptInfo.url);
                    e.dataTransfer.effectAllowed = 'copyLink';
                  }}
                  onClick={(e) => {
                    e.preventDefault();
                    if (!userscriptAvailable || !userscriptInfo) {
                      setCard4Feedback({
                        tone: 'err',
                        text: '未找到已打包的 booth-vault-toolhub-helper.user.js，请先运行打包脚本。',
                      });
                      return;
                    }
                    void invoke<InstallGuideOpenResult>('open_extension_install_guide', {
                      browser: 'edge',
                      mode: 'userscript',
                      allowlistState: null,
                    })
                      .then((res) => {
                        setCard4Feedback({
                          tone: 'ok',
                          text: res.launched
                            ? '已在 Edge 打开油猴脚本安装引导页。'
                            : '未检测到 Edge，请将此按钮拖进浏览器标签栏直装。',
                        });
                      })
                      .catch((err) => {
                        setCard4Feedback({
                          tone: 'err',
                          text: `打开安装引导页失败（${String(err)}）。`,
                        });
                      });
                  }}
                >
                  <GripVertical aria-hidden />
                  把我拖进浏览器
                </DragInstallLink>
              </ActionRow>
            </RowControls>
          </OptionRow>
          {card4Feedback && (
            <Feedback $tone={card4Feedback.tone}>{card4Feedback.text}</Feedback>
          )}
        </Option>
        {pingState === 'timeout' && (
          <WarnBanner>
            15 秒内未收到扩展回传。请确认扩展已启用、允许在 booth.pm 运行、已接受浏览器外部协议弹窗（便携版需先在上方注册 HKCU 协议）。
          </WarnBanner>
        )}
        {pingState === 'error' && pingError && (
          <Feedback $tone="err">检测发起失败：{pingError}</Feedback>
        )}
        {extensionConnection && multiClientCount > 1 && (
          <WarnBanner>
            检测到多个扩展或脚本同时回传（
            {extensionConnection.clients.map(formatExtensionClient).join('、')}
            ），建议仅保留一个启用以避免重复触发。
          </WarnBanner>
        )}
      </Guide>
      {modalBrowser && activeMeta &&
        createPortal(
          <ModalOverlay
            data-bvt-modal="true"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget && !busy) setModalBrowser(null);
            }}
          >
            <ModalPanel
              ref={modalPanelRef}
              role="dialog"
              aria-modal="true"
              aria-labelledby="bvt-ext-allowlist-title"
            >
              <ModalTitle id="bvt-ext-allowlist-title">
                前往 {activeMeta.label} 安装离线扩展
              </ModalTitle>
              <ModalWarning>
                点击「复制并继续前往」将把扩展 ID 写入{' '}
                <code>{activeMeta.policyKey}</code>，复制{' '}
                <code>{activeMeta.url}</code> 并尝试打开 {activeMeta.label} 扩展页。
                <br />
                写入后浏览器会显示「由你的组织管理」，可随时通过「撤销 {activeMeta.label}{' '}
                白名单」一键恢复。非域控 Windows 上的 Chrome 仍可能忽略 HKCU 策略。
              </ModalWarning>
              <FieldLabel>
                <span>扩展 ID（可选）</span>
                <Input
                  value={extensionIdInput}
                  onChange={(e) => {
                    setExtensionIdInput(e.target.value);
                    setModalError(null);
                  }}
                  placeholder="32 位扩展 ID（a-p，正式版自动填充；留空则仅复制并打开扩展页）"
                  spellCheck={false}
                  autoComplete="off"
                />
              </FieldLabel>
              {modalError && <Feedback $tone="err">{modalError}</Feedback>}
              <ModalButtons>
                <SecondaryButton
                  type="button"
                  disabled={busy}
                  onClick={() => setModalBrowser(null)}
                >
                  取消
                </SecondaryButton>
                <AccentButton
                  type="button"
                  disabled={busy}
                  onClick={() => void confirmAllowlistAndOpen()}
                >
                  {busy ? '处理中…' : '复制并继续前往'}
                </AccentButton>
              </ModalButtons>
            </ModalPanel>
          </ModalOverlay>,
          document.body,
        )}
    </>
  );
}
