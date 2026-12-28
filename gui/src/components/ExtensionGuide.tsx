import { useState, type ReactNode } from 'react';
import styled from 'styled-components';
import { Check, Copy } from 'lucide-react';
import { Muted, SecondaryButton, TextButton } from './ui';

const Guide = styled.div`
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--bvt-s3);

  @media (max-width: 1100px) {
    grid-template-columns: 1fr;
  }
`;

const Option = styled.article`
  min-width: 0;
  padding: var(--bvt-s3);
  border: 1px solid var(--bvt-border2);
  border-radius: var(--bvt-radius-card);
  background: var(--bvt-surface2);
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--bvt-s2);
`;

const OptionTitle = styled.h3`
  color: var(--bvt-text);
  font-size: var(--bvt-fz-md);
  font-weight: 600;
  line-height: 1.5;
`;

const Description = styled.div`
  color: var(--bvt-text2);
  font-size: var(--bvt-fz-sm);
  line-height: 1.7;
  overflow-wrap: anywhere;

  code {
    color: var(--bvt-text);
    font-family: var(--bvt-mono);
    font-size: var(--bvt-fz-xs);
  }
`;

const Address = styled.div`
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--bvt-s2);
`;

const InternalAddress = styled.code`
  color: var(--bvt-accent);
  font-family: var(--bvt-mono);
  font-size: var(--bvt-fz-xs);
  overflow-wrap: anywhere;
  user-select: text;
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

function CopyAddress({ value }: { value: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  return (
    <Address>
      <InternalAddress>{value}</InternalAddress>
      <TextButton
        type="button"
        onClick={() => {
          void copyText(value)
            .then(() => setState('copied'))
            .catch(() => setState('failed'));
        }}
      >
        {state === 'copied' ? '已复制' : state === 'failed' ? '请手动复制' : '复制地址'}
      </TextButton>
    </Address>
  );
}

function InstallOption({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Option>
      <OptionTitle>{title}</OptionTitle>
      {children}
    </Option>
  );
}

export function ExtensionInstallGuide() {
  const [copyAllState, setCopyAllState] = useState(false);
  const addresses = [
    'edge://extensions',
    'chrome://extensions',
    'about:addons',
    'about:debugging#/runtime/this-firefox',
  ];
  return (
    <>
      <Muted>
        非官方辅助扩展，离线手动安装。复制内部页地址到浏览器地址栏；本应用不会代写浏览器策略注册表。
      </Muted>
      <Guide>
        <InstallOption title="1. Edge / Chrome：离线 CRX + 用户策略">
          <Description>
            在 <code>HKCU\Software\Policies\Microsoft\Edge\ExtensionInstallAllowlist</code>（Chrome 对应
            <code> Google\Chrome</code>）添加扩展 ID，重启后打开扩展页拖入 CRX。Edge 160 已实测；Chrome 正式版尚未实测。
          </Description>
          <CopyAddress value="edge://extensions" />
          <CopyAddress value="chrome://extensions" />
        </InstallOption>
        <InstallOption title="2. Chromium：开发者模式加载解压目录">
          <Description>
            解压 <code>chromium-unpacked.zip</code>，打开扩展页并启用开发者模式，选择「加载解压缩的扩展」，选中包含
            <code> manifest.json</code> 的目录。此方式无需修改注册表。
          </Description>
          <CopyAddress value="edge://extensions" />
        </InstallOption>
        <InstallOption title="3. Firefox：签名 XPI 或临时调试">
          <Description>
            正式版永久安装需 AMO Unlisted 签名 XPI，再从附加组件页安装；开发测试可在调试页选择「临时载入附加组件」，重启后会移除。
          </Description>
          <CopyAddress value="about:addons" />
          <CopyAddress value="about:debugging#/runtime/this-firefox" />
        </InstallOption>
        <InstallOption title="4. 通用备选：油猴用户脚本">
          <Description>
            安装 Tampermonkey 或 Violentmonkey，再打开
            <code> booth-vault-toolhub-helper.user.js</code> 确认安装。无需浏览器扩展白名单；若免 Cookie 回传被拦截，会降级为需应用 Cookie 的深链。
          </Description>
        </InstallOption>
      </Guide>
      <SecondaryButton
        type="button"
        style={{ alignSelf: 'flex-start' }}
        onClick={() => {
          void copyText(addresses.join('\n'))
            .then(() => setCopyAllState(true))
            .catch(() => setCopyAllState(false));
        }}
      >
        {copyAllState ? <Check aria-hidden /> : <Copy aria-hidden />}
        {copyAllState ? '四个地址已复制' : '复制全部内部页地址'}
      </SecondaryButton>
    </>
  );
}
