import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { invoke } from '@tauri-apps/api/core';
import styled from 'styled-components';
import { ExternalLink, Undo2 } from 'lucide-react';
import { AccentButton, Input, SecondaryButton } from './ui';

type ChromiumBrowser = 'edge' | 'chrome';
type BrowserTarget = ChromiumBrowser | 'firefox';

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

type FeedbackState = {
  tone: 'ok' | 'err';
  text: string;
};

const EXTENSION_ID_RE = /^[a-p]{32}$/;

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

const ActionRow = styled.div`
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--bvt-s2);
  flex-shrink: 0;
`;

const Feedback = styled.div<{ $tone: 'ok' | 'err' }>`
  color: ${({ $tone }) => ($tone === 'ok' ? 'var(--bvt-success)' : 'var(--bvt-danger)')};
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
  const [policyStatus, setPolicyStatus] = useState<ExtensionPolicyStatus | null>(null);
  const [modalBrowser, setModalBrowser] = useState<ChromiumBrowser | null>(null);
  const [extensionIdInput, setExtensionIdInput] = useState('');
  const [modalError, setModalError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [card1Feedback, setCard1Feedback] = useState<FeedbackState | null>(null);
  const [card2Feedback, setCard2Feedback] = useState<FeedbackState | null>(null);
  const [card3Feedback, setCard3Feedback] = useState<FeedbackState | null>(null);
  const modalPanelRef = useRef<HTMLDivElement>(null);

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
    void refreshPolicyStatus();
  }, [refreshPolicyStatus]);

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

  function openAllowlistModal(browser: ChromiumBrowser) {
    setExtensionIdInput(policyStatus?.defaultExtensionId ?? '');
    setModalError(null);
    setModalBrowser(browser);
  }

  async function copyAndOpen(
    browser: BrowserTarget,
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
      const launched = await invoke<boolean>('open_browser_extensions_page', { browser });
      parts.push(
        launched
          ? `已打开 ${meta.label} 扩展页`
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
    try {
      if (policyStatus?.supported && trimmed.length > 0) {
        const res = await invoke<AllowlistWriteResult>('write_extension_allowlist', {
          browser,
          extensionId: trimmed,
        });
        await refreshPolicyStatus();
        prefix = res.alreadyPresent
          ? `${meta.label} 白名单已包含该扩展 ID`
          : `已写入 ${meta.label} 白名单${res.valueName ? `（项 ${res.valueName}）` : ''}`;
      }
      setModalBrowser(null);
      await copyAndOpen(browser, setCard1Feedback, prefix);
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

  const activeMeta = modalBrowser ? BROWSER_META[modalBrowser] : null;

  return (
    <>
      <Guide>
        <Option>
          <OptionRow>
            <OptionInfo>
              <OptionTitle>Edge / Chrome · 离线 CRX</OptionTitle>
              <Description>自动写入当前用户白名单，重启浏览器后拖入 CRX</Description>
            </OptionInfo>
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
            <ActionRow>
              <SecondaryButton
                type="button"
                disabled={busy}
                onClick={() => void copyAndOpen('edge', setCard2Feedback)}
              >
                <ExternalLink aria-hidden />
                前往 Edge
              </SecondaryButton>
              <SecondaryButton
                type="button"
                disabled={busy}
                onClick={() => void copyAndOpen('chrome', setCard2Feedback)}
              >
                <ExternalLink aria-hidden />
                前往 Chrome
              </SecondaryButton>
            </ActionRow>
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
            <ActionRow>
              <SecondaryButton
                type="button"
                disabled={busy}
                onClick={() => void copyAndOpen('firefox', setCard3Feedback)}
              >
                <ExternalLink aria-hidden />
                前往附加组件
              </SecondaryButton>
            </ActionRow>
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
          </OptionRow>
        </Option>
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
