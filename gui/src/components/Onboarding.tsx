import { useEffect, useRef } from 'react';
import { driver, type DriveStep, type Driver, type DriverHook, type PopoverDOM, type Side } from 'driver.js';
import 'driver.js/dist/driver.css';
import { createGlobalStyle } from 'styled-components';
import { useUiStore } from '../store/uiStore';
import { useDeeplinkStore } from '../store/deeplinkStore';
import { useAppConfigStore } from '../store/appConfigStore';
import { useVaultStore } from '../store/vaultStore';
import {
  formatExtensionClient,
  ONBOARDING_FEATURES_VERSION,
  ONBOARDING_SETUP_VERSION,
  usePreferences,
  type OnboardingMode,
} from '../store/preferences';

type TourPage = 'settings' | 'gallery' | 'links' | 'audit';
type SoftGateCase = 'extension' | 'cookie' | 'none';

interface PhaseStepDef {
  page: TourPage;
  element: string;
  fallbackElement?: string;
  title: string;
  description: string;
  side: Side;
  align?: 'start' | 'center' | 'end';
  popoverClass?: string;
  scrollBlock?: ScrollLogicalPosition;
  skipScroll?: boolean;
  allowedSelector?: string;
  beforeEnter?: () => number;
}

const SETUP_STEPS: readonly PhaseStepDef[] = [
  {
    page: 'settings',
    element: '[data-tour="archive-root"]',
    title: '先选好你的资产老家（重要）',
    description:
      'VRChat 素材动辄占用数十 GB，若保留默认的 Documents\\BOOTH Vault 容易占满系统 C 盘，建议选择大容量非系统盘或已有老库。指向已有老库只会建立索引，绝不会移动或覆盖你的原有文件。修改后会自动保存。',
    side: 'left',
    align: 'start',
    popoverClass: 'bvt-onboarding-popover bvt-onboarding-popover--left',
    scrollBlock: 'start',
    allowedSelector:
      '[data-tour="archive-root"], [data-tour="archive-root"] input, [data-tour="archive-root"] button',
  },
  {
    page: 'settings',
    element: '[data-tour="extension-deeplink"]',
    title: '启用浏览器扩展（强烈推荐 · 免 Cookie 一键入库）',
    description:
      '这是最省心的核心入口：装好后，逛 BOOTH 商品页时点击按钮即可借浏览器登录态直接下载并自动分类归档，全程无需手动提取或维护易过期的 Cookie。在右侧任选一种方式安装，然后点击该行「等待扩展连接」即可实时检测。',
    side: 'left',
    align: 'start',
    popoverClass: 'bvt-onboarding-popover bvt-onboarding-popover--left',
    scrollBlock: 'start',
    allowedSelector:
      '[data-tour="extension-deeplink"], [data-tour="extension-deeplink"] button, [data-tour="extension-deeplink"] input, [data-tour="extension-deeplink"] a',
  },
  {
    page: 'settings',
    element: '[data-tour="optional-preferences"]',
    title: 'Cookie（备选）、代理与交互偏好',
    description:
      '可在此配置网络代理、双击与窄屏侧栏偏好，以及备选的 BOOTH Cookie。所有设置均可随时在设置页调整。',
    side: 'left',
    align: 'start',
    popoverClass: 'bvt-onboarding-popover bvt-onboarding-popover--left',
    scrollBlock: 'start',
    allowedSelector:
      '[data-tour="optional-preferences"], [data-tour="optional-preferences"] input, [data-tour="optional-preferences"] textarea, [data-tour="optional-preferences"] button, [data-tour="optional-preferences"] select',
  },
];

const FEATURE_STEPS: readonly PhaseStepDef[] = [
  {
    page: 'gallery',
    element: '[data-tour="search-bar"]',
    title: '结构化检索',
    description:
      '按 Ctrl+K 或 / 快速聚焦搜索栏；支持筛选胶囊与 tag: / shop: / status: 等语法。在空输入开头按 Backspace 可还原上一个胶囊，点击 (i) 随时查语法与补全。',
    side: 'bottom',
  },
  {
    page: 'gallery',
    element: '[data-tour="intake"]',
    title: '极速入库入口',
    description:
      '点击「入库」打开工作台；非输入状态下全局按 Ctrl+V 可直接解析剪贴板里的链接或聊天记录，也可以把压缩包或文件夹直接拖入窗口。',
    side: 'bottom',
  },
  {
    page: 'links',
    element: '[data-tour="intake-tabs"]',
    fallbackElement: '[data-tour="intake-workbench"]',
    title: '统一入库三标签工作台',
    description:
      '在「批量链接」粘贴商品或店铺地址，在「文件入库」归档本地压缩包与文件夹，在「实验检索」按名称人工消歧没有 ID 的文件。',
    side: 'bottom',
  },
  {
    page: 'gallery',
    element: '[data-tour="gallery-viewport"]',
    title: '画廊浏览与 Space 资产灯箱',
    description:
      '单击选中卡片，双击打开或预览（可在设置中切换）。按 Space 预览压缩包文件树与贴图缩放；当前若为空库，先入库几件藏品即可体验。',
    side: 'left',
    align: 'start',
    popoverClass: 'bvt-onboarding-popover bvt-onboarding-popover--left',
    skipScroll: true,
  },
  {
    page: 'gallery',
    element: '[data-tour="inspector-panel"]',
    title: '右侧检视与传输双模栏',
    description:
      '在「详情」覆写分类、标签、R-18 等个人元数据（不覆盖官方信息），在「传输」查看实时下载。顶部标题栏右侧胶囊也会随时展示活跃下载进度。',
    side: 'left',
    beforeEnter: () => {
      useVaultStore.getState().openInspector('detail');
      return prefersReducedMotion() ? 0 : 280;
    },
  },
  {
    page: 'audit',
    element: '[data-tour="audit-shell"]',
    title: '批量整理与目录巡检',
    description:
      '画廊支持多选、拖拽卡片到左侧分类并附带 4 秒撤销。在「目录巡检」可一键修复封面/图标三件套、纠正错位并检测远程版本更新。',
    side: 'left',
    align: 'start',
    popoverClass: 'bvt-onboarding-popover bvt-onboarding-popover--left',
    skipScroll: true,
  },
];

const DriverStyle = createGlobalStyle`
  .bvt-onboarding-popover.driver-popover {
    background: var(--bvt-glass-bg);
    backdrop-filter: blur(var(--bvt-glass-blur)) saturate(var(--bvt-glass-sat));
    -webkit-backdrop-filter: blur(var(--bvt-glass-blur)) saturate(var(--bvt-glass-sat));
    color: var(--bvt-text);
    border: 1px solid var(--bvt-border);
    border-radius: var(--bvt-radius-overlay);
    box-shadow: var(--bvt-shadow-2);
    width: min(360px, calc(100vw - 24px));
    max-width: min(360px, calc(100vw - 24px));
    padding: var(--bvt-s5);
    font-family: inherit;
  }

  .bvt-onboarding-popover .driver-popover-title {
    color: var(--bvt-text);
    font-family: var(--bvt-serif);
    font-size: var(--bvt-fz-lg);
    line-height: 1.5;
    padding-right: var(--bvt-s5);
  }

  .bvt-onboarding-popover .driver-popover-description {
    color: var(--bvt-text2);
    font-size: var(--bvt-fz-md);
    line-height: 1.75;
    margin-top: var(--bvt-s2);
  }

  .bvt-onboarding-status {
    margin-top: var(--bvt-s3);
    padding: var(--bvt-s2) var(--bvt-s3);
    border-radius: var(--bvt-radius-sm);
    font-size: var(--bvt-fz-xs);
    line-height: 1.6;
  }

  .bvt-onboarding-status[hidden] {
    display: none;
  }

  .bvt-onboarding-status--ok {
    background: var(--bvt-success-l);
    color: var(--bvt-success);
    border-left: 3px solid var(--bvt-success);
  }

  .bvt-onboarding-status--info {
    background: var(--bvt-surface2);
    color: var(--bvt-text2);
    border-left: 3px solid var(--bvt-border);
  }

  .bvt-onboarding-status--warn {
    background: var(--bvt-warn-l);
    color: var(--bvt-text2);
    border-left: 3px solid var(--bvt-warn);
  }

  .bvt-onboarding-popover .driver-popover-close-btn {
    color: var(--bvt-text3);
    width: 32px;
    height: 32px;
    display: grid;
    place-items: center;
    border-radius: var(--bvt-radius);
  }

  .bvt-onboarding-popover .driver-popover-close-btn:hover,
  .bvt-onboarding-popover .driver-popover-close-btn:focus-visible {
    color: var(--bvt-text);
    background: var(--bvt-hover);
  }

  .bvt-onboarding-popover .driver-popover-footer {
    gap: var(--bvt-s2);
    margin-top: var(--bvt-s4);
    flex-wrap: wrap;
  }

  .bvt-onboarding-popover .driver-popover-progress-text {
    color: var(--bvt-text3);
    font-size: var(--bvt-fz-xs);
    margin-right: auto;
  }

  .bvt-onboarding-popover .driver-popover-footer-btn {
    color: var(--bvt-text);
    background: transparent;
    border: 1px solid var(--bvt-border);
    border-radius: var(--bvt-radius);
    padding: 6px var(--bvt-s3);
    min-height: var(--bvt-h-ctl);
  }

  .bvt-onboarding-popover .driver-popover-footer-btn:hover,
  .bvt-onboarding-popover .driver-popover-footer-btn:focus-visible {
    color: var(--bvt-text);
    background: var(--bvt-hover);
    border-color: var(--bvt-accent);
  }

  .bvt-onboarding-popover .driver-popover-next-btn {
    color: var(--bvt-on-btn);
    background: var(--bvt-btn-fill);
    border-color: transparent;
  }

  .bvt-onboarding-popover .driver-popover-next-btn:hover,
  .bvt-onboarding-popover .driver-popover-next-btn:focus-visible {
    color: var(--bvt-on-btn);
    background: var(--bvt-btn-fill-hover);
  }

  .bvt-onboarding-extras {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--bvt-s2) var(--bvt-s4);
    margin-top: var(--bvt-s3);
  }

  .bvt-onboarding-extras[hidden] {
    display: none;
  }

  .bvt-onboarding-secondary {
    appearance: none;
    color: var(--bvt-text);
    background: transparent;
    border: 1px solid var(--bvt-border);
    border-radius: var(--bvt-radius);
    padding: 5px var(--bvt-s3);
    min-height: 30px;
    font: inherit;
    font-size: var(--bvt-fz-sm);
    cursor: pointer;
  }

  .bvt-onboarding-secondary:hover,
  .bvt-onboarding-secondary:focus-visible {
    background: var(--bvt-hover);
    border-color: var(--bvt-accent);
  }

  .bvt-onboarding-skip,
  .bvt-onboarding-link {
    appearance: none;
    border: 0;
    border-bottom: 1px solid var(--bvt-border);
    background: transparent;
    color: var(--bvt-text3);
    font: inherit;
    font-size: var(--bvt-fz-sm);
    cursor: pointer;
    padding: var(--bvt-s1) 0;
  }

  .bvt-onboarding-skip {
    margin-top: var(--bvt-s3);
  }

  .bvt-onboarding-skip:hover,
  .bvt-onboarding-skip:focus-visible,
  .bvt-onboarding-link:hover,
  .bvt-onboarding-link:focus-visible {
    color: var(--bvt-accent);
    border-color: var(--bvt-accent);
  }

  .driver-active .driver-active-element-raised {
    border-radius: var(--bvt-radius-overlay);
    outline: 2px solid var(--bvt-accent);
    outline-offset: 8px;
    box-shadow: 0 0 22px 8px color-mix(in srgb, var(--bvt-accent) 34%, transparent);
  }

  .driver-active [data-tour='gallery-viewport'].driver-active-element-raised,
  .driver-active [data-tour='audit-shell'].driver-active-element-raised,
  .driver-active [data-tour='inspector-panel'].driver-active-element-raised {
    outline-offset: -2px;
    box-shadow: inset 0 0 18px 0 color-mix(in srgb, var(--bvt-accent) 28%, transparent);
  }

  .driver-active [data-bvt-modal='true'],
  .driver-active [data-bvt-modal='true'] * {
    pointer-events: auto !important;
  }

  .bvt-onboarding-popover .driver-popover-arrow-side-left,
  .bvt-onboarding-popover .driver-popover-arrow-side-right,
  .bvt-onboarding-popover .driver-popover-arrow-side-top,
  .bvt-onboarding-popover .driver-popover-arrow-side-bottom {
    border-color: var(--bvt-border);
  }

  html[data-platform='mac'] .bvt-onboarding-popover.driver-popover {
    background: color-mix(in srgb, var(--bvt-surface) 92%, transparent);
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }

  @supports not (backdrop-filter: blur(1px)) {
    .bvt-onboarding-popover.driver-popover {
      background: color-mix(in srgb, var(--bvt-surface) 96%, transparent);
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
    }
  }

  @media (prefers-reduced-transparency: reduce), (prefers-contrast: more) {
    .bvt-onboarding-popover.driver-popover,
    html[data-platform='mac'] .bvt-onboarding-popover.driver-popover {
      background: color-mix(in srgb, var(--bvt-surface) 96%, transparent);
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
    }
  }

  @media (max-width: 560px) {
    .bvt-onboarding-popover.driver-popover {
      padding: var(--bvt-s4);
    }
    .bvt-onboarding-popover .driver-popover-progress-text {
      width: 100%;
      margin-bottom: var(--bvt-s1);
    }
  }

  .bvt-onboarding-popover--left.driver-popover {
    width: 208px;
    min-width: 200px;
    max-width: 208px;
    padding: var(--bvt-s4);
  }

  .bvt-onboarding-popover--left .driver-popover-title {
    font-size: var(--bvt-fz-md);
  }

  .bvt-onboarding-popover--left .driver-popover-description {
    font-size: var(--bvt-fz-sm);
    line-height: 1.65;
  }

  .bvt-onboarding-popover--left .driver-popover-footer {
    flex-direction: column;
    align-items: stretch;
    gap: var(--bvt-s2);
  }

  .bvt-onboarding-popover--left .driver-popover-progress-text {
    margin-right: 0;
  }

  .bvt-onboarding-popover--left .driver-popover-navigation-btns {
    display: flex;
    flex-direction: column-reverse;
    gap: var(--bvt-s2);
  }

  .bvt-onboarding-popover--left .driver-popover-navigation-btns button + button {
    margin-inline-start: 0;
  }

  .bvt-onboarding-popover--left .driver-popover-footer-btn {
    width: 100%;
    text-align: center;
    white-space: normal;
  }

  .bvt-onboarding-popover--left .bvt-onboarding-extras {
    flex-direction: column;
    align-items: flex-start;
    gap: var(--bvt-s2);
  }

  .bvt-onboarding-popover--left .bvt-onboarding-secondary {
    width: 100%;
    text-align: center;
  }

  @media (max-width: 860px) {
    .bvt-onboarding-popover--left.driver-popover {
      width: min(340px, calc(100vw - 24px));
      max-width: min(340px, calc(100vw - 24px));
    }
  }
`;

function prefersReducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function getExtensionState(): { connected: boolean; summary: string } {
  const { extensionConnection, lastHandoffAt } = usePreferences.getState();
  const connected = Boolean(extensionConnection?.at || lastHandoffAt);
  if (!connected) {
    return { connected: false, summary: '' };
  }
  const clients = extensionConnection?.clients ?? [];
  if (clients.length > 0) {
    return {
      connected: true,
      summary: `✓ 已连通：${clients.map(formatExtensionClient).join(' / ')}`,
    };
  }
  return {
    connected: true,
    summary: '✓ 已连通（旧版扩展未上报身份）',
  };
}

function getSoftGateCase(): SoftGateCase {
  if (getExtensionState().connected) return 'extension';
  if (useAppConfigStore.getState().cookie.trim().length > 0) return 'cookie';
  return 'none';
}

function resolveSelector(def: PhaseStepDef): string {
  if (document.querySelector(def.element)) return def.element;
  if (def.fallbackElement && document.querySelector(def.fallbackElement)) {
    return def.fallbackElement;
  }
  return def.element;
}

function waitMs(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const id = window.setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        window.clearTimeout(id);
        resolve();
      },
      { once: true },
    );
  });
}

async function navigateAndScroll(
  step: PhaseStepDef,
  signal: AbortSignal,
): Promise<boolean> {
  useUiStore.getState().goTo(step.page);
  const extraDelay = step.beforeEnter ? step.beforeEnter() : 0;
  if (extraDelay > 0) {
    await waitMs(extraDelay, signal);
    if (signal.aborted) return false;
  }
  await new Promise<void>((resolve) => {
    let raf = 0;
    const deadline = Date.now() + 10000;
    const find = () => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const selector = resolveSelector(step);
      const element = document.querySelector<HTMLElement>(selector);
      if (element && element.getClientRects().length > 0) {
        if (!step.skipScroll) {
          element.scrollIntoView({
            behavior: prefersReducedMotion() ? 'auto' : 'smooth',
            block: step.scrollBlock ?? 'center',
            inline: 'nearest',
          });
          window.setTimeout(resolve, prefersReducedMotion() ? 0 : 220);
        } else {
          resolve();
        }
        return;
      }
      if (Date.now() >= deadline) {
        resolve();
        return;
      }
      raf = window.requestAnimationFrame(find);
    };
    find();
    signal.addEventListener('abort', () => window.cancelAnimationFrame(raf), { once: true });
  });
  return (
    !signal.aborted &&
    Boolean(
      document.querySelector(step.element) ||
        (step.fallbackElement && document.querySelector(step.fallbackElement)),
    )
  );
}

function buildSteps(defs: readonly PhaseStepDef[]): DriveStep[] {
  return defs.map((def) => ({
    element: () => {
      const target =
        document.querySelector(def.element) ??
        (def.fallbackElement ? document.querySelector(def.fallbackElement) : null);
      return target ?? document.body;
    },
    popover: {
      title: def.title,
      description: def.description,
      side: def.side,
      ...(def.align ? { align: def.align } : {}),
      popoverClass: def.popoverClass ?? 'bvt-onboarding-popover',
    },
    ...(def.allowedSelector
      ? {
          allowedElements: () =>
            Array.from(document.querySelectorAll(def.allowedSelector!)),
        }
      : {}),
  }));
}

export function Onboarding({ ready }: { ready: boolean }) {
  const hydrated = usePreferences((s) => s.hydrated);
  const onboardingSetupVersion = usePreferences((s) => s.onboardingSetupVersion);
  const onboardingFeaturesVersion = usePreferences((s) => s.onboardingFeaturesVersion);
  const onboardingMode = usePreferences((s) => s.onboardingMode);
  const onboardingRun = usePreferences((s) => s.onboardingRun);
  const setOnboardingSetupVersion = usePreferences((s) => s.setOnboardingSetupVersion);
  const setOnboardingFeaturesVersion = usePreferences((s) => s.setOnboardingFeaturesVersion);
  const clearOnboardingMode = usePreferences((s) => s.clearOnboardingMode);
  const pendingDeeplinks = useDeeplinkStore((s) => s.queue.length);

  const driverRef = useRef<Driver | null>(null);
  const runRef = useRef(0);
  const transitioningRef = useRef(false);
  const setupVersionRef = useRef(onboardingSetupVersion);
  const featuresVersionRef = useRef(onboardingFeaturesVersion);
  const setSetupVersionRef = useRef(setOnboardingSetupVersion);
  const setFeaturesVersionRef = useRef(setOnboardingFeaturesVersion);
  const clearModeRef = useRef(clearOnboardingMode);

  setupVersionRef.current = onboardingSetupVersion;
  featuresVersionRef.current = onboardingFeaturesVersion;
  setSetupVersionRef.current = setOnboardingSetupVersion;
  setFeaturesVersionRef.current = setOnboardingFeaturesVersion;
  clearModeRef.current = clearOnboardingMode;

  useEffect(() => {
    return useDeeplinkStore.subscribe((state, previous) => {
      if (state.queue.length <= previous.queue.length || state.queue === previous.queue) return;
      transitioningRef.current = false;
      runRef.current += 1;
      clearModeRef.current();
      driverRef.current?.destroy();
    });
  }, []);

  useEffect(() => {
    const phase: OnboardingMode | null =
      onboardingMode ??
      (onboardingSetupVersion < ONBOARDING_SETUP_VERSION ? 'setup' : null);

    if (!ready || !hydrated || !phase || pendingDeeplinks > 0) return;
    if (useDeeplinkStore.getState().queue.length > 0) return;
    if (driverRef.current) return;

    const defs = phase === 'setup' ? SETUP_STEPS : FEATURE_STEPS;
    const run = ++runRef.current;
    const abort = new AbortController();
    transitioningRef.current = false;
    let settling = false;
    let currentStep = 0;

    let activePopover: PopoverDOM | null = null;
    let statusEl: HTMLDivElement | null = null;
    let extrasEl: HTMLDivElement | null = null;
    let lastLayoutKey = '';
    let refreshRaf = 0;

    const finishSetup = () => {
      if (settling) return;
      settling = true;
      if (setupVersionRef.current < ONBOARDING_SETUP_VERSION) {
        void setSetupVersionRef.current(ONBOARDING_SETUP_VERSION).catch(() => {
          settling = false;
        });
      }
    };

    const finishFeatures = () => {
      if (settling) return;
      settling = true;
      if (featuresVersionRef.current < ONBOARDING_FEATURES_VERSION) {
        void setFeaturesVersionRef.current(ONBOARDING_FEATURES_VERSION).catch(() => {
          settling = false;
        });
      }
    };

    const completeSetupToGallery = () => {
      finishSetup();
      clearModeRef.current();
      useUiStore.getState().goTo('gallery');
      driverRef.current?.destroy();
    };

    const transitionSetupToFeatures = () => {
      transitioningRef.current = true;
      finishSetup();
      // Keep the overlay flag across the key={onboardingRun} remount so there is no gap.
      usePreferences.getState().rerunOnboarding('features');
    };

    const completeFeaturesToGallery = () => {
      finishFeatures();
      clearModeRef.current();
      useUiStore.getState().goTo('gallery');
      driverRef.current?.destroy();
    };

    const skip = () => {
      if (phase === 'setup') finishSetup();
      else finishFeatures();
      clearModeRef.current();
      driverRef.current?.destroy();
    };

    const scheduleRefresh = () => {
      if (refreshRaf) window.cancelAnimationFrame(refreshRaf);
      refreshRaf = window.requestAnimationFrame(() => {
        refreshRaf = 0;
        if (runRef.current === run && !abort.signal.aborted && driverRef.current?.isActive()) {
          driverRef.current.refresh();
        }
      });
    };

    const syncLiveUI = (allowRefresh: boolean) => {
      if (!activePopover || !statusEl || !extrasEl) return;
      if (phase !== 'setup') return;

      if (currentStep === 1) {
        const ext = getExtensionState();
        const layoutKey = `ext:${ext.connected ? '1' : '0'}:${ext.summary}`;
        statusEl.hidden = false;
        statusEl.className = `bvt-onboarding-status ${
          ext.connected ? 'bvt-onboarding-status--ok' : 'bvt-onboarding-status--info'
        }`;
        statusEl.textContent = ext.connected
          ? ext.summary
          : '尚未检测到扩展回传，安装后点击对应行的「等待扩展连接」即可实时测试。';
        extrasEl.hidden = true;
        extrasEl.replaceChildren();
        activePopover.nextButton.textContent = ext.connected
          ? '下一步（已连通 ✓）'
          : '暂不装扩展，去配 Cookie →';
        if (allowRefresh && lastLayoutKey && lastLayoutKey !== layoutKey) {
          scheduleRefresh();
        }
        lastLayoutKey = layoutKey;
        return;
      }

      if (currentStep === 2) {
        const gate = getSoftGateCase();
        const layoutKey = `gate:${gate}`;
        statusEl.hidden = false;
        extrasEl.hidden = false;
        extrasEl.replaceChildren();

        if (gate === 'extension') {
          statusEl.className = 'bvt-onboarding-status bvt-onboarding-status--ok';
          statusEl.textContent =
            '✓ 浏览器扩展已连通，常规单文件免费下载免填 Cookie（仅整店下载、CLI 或批量补全时需要）。';
          activePopover.nextButton.textContent = '继续功能导览（6 步）';

          const galleryBtn = document.createElement('button');
          galleryBtn.type = 'button';
          galleryBtn.className = 'bvt-onboarding-secondary';
          galleryBtn.textContent = '直接进入画廊';
          galleryBtn.addEventListener('click', completeSetupToGallery);
          extrasEl.appendChild(galleryBtn);
        } else if (gate === 'cookie') {
          statusEl.className = 'bvt-onboarding-status bvt-onboarding-status--info';
          statusEl.textContent =
            '已填写 Cookie，可用于 BOOTH 下载；之后随时可回到上方启用浏览器扩展以体验免 Cookie 下载。';
          activePopover.nextButton.textContent = '继续功能导览（6 步）';

          const galleryBtn = document.createElement('button');
          galleryBtn.type = 'button';
          galleryBtn.className = 'bvt-onboarding-secondary';
          galleryBtn.textContent = '直接进入画廊';
          galleryBtn.addEventListener('click', completeSetupToGallery);
          extrasEl.appendChild(galleryBtn);
        } else {
          statusEl.className = 'bvt-onboarding-status bvt-onboarding-status--warn';
          statusEl.textContent =
            '当前既未连通扩展也未填写 Cookie——你仍可浏览与整理本地库，但无法从 BOOTH 下载商品。推荐返回上一步启用扩展，或在此填写 Cookie。';
          activePopover.nextButton.textContent = '返回上一步启用扩展';

          const localOnlyLink = document.createElement('button');
          localOnlyLink.type = 'button';
          localOnlyLink.className = 'bvt-onboarding-link';
          localOnlyLink.textContent = '仅管理本地库，稍后再配';
          localOnlyLink.addEventListener('click', completeSetupToGallery);

          const laterTourLink = document.createElement('button');
          laterTourLink.type = 'button';
          laterTourLink.className = 'bvt-onboarding-link';
          laterTourLink.textContent = '稍后再配，先看功能导览';
          laterTourLink.addEventListener('click', transitionSetupToFeatures);

          extrasEl.append(localOnlyLink, laterTourLink);
        }

        if (allowRefresh && lastLayoutKey && lastLayoutKey !== layoutKey) {
          scheduleRefresh();
        }
        lastLayoutKey = layoutKey;
        return;
      }

      statusEl.hidden = true;
      extrasEl.hidden = true;
      extrasEl.replaceChildren();
      lastLayoutKey = 'plain';
    };

    const unsubPrefs = usePreferences.subscribe((state, prev) => {
      if (
        state.extensionConnection !== prev.extensionConnection ||
        state.lastHandoffAt !== prev.lastHandoffAt
      ) {
        syncLiveUI(true);
      }
    });

    const unsubConfig = useAppConfigStore.subscribe((state, prev) => {
      if (state.cookie !== prev.cookie) {
        syncLiveUI(true);
      }
    });

    const cleanupLive = () => {
      unsubPrefs();
      unsubConfig();
      if (refreshRaf) {
        window.cancelAnimationFrame(refreshRaf);
        refreshRaf = 0;
      }
      activePopover = null;
      statusEl = null;
      extrasEl = null;
    };

    const moveToIndex = async (target: number, controller: Driver) => {
      if (target < 0 || target >= defs.length) return;
      const found = await navigateAndScroll(defs[target], abort.signal);
      if (runRef.current !== run || abort.signal.aborted) return;
      if (!found) {
        controller.nudge('页面尚未就绪，请再试一次；也可以跳过引导。');
        return;
      }
      currentStep = target;
      controller.moveTo(target);
    };

    const onNextClick: DriverHook = (_element, _step, { driver: controller, index }) => {
      void moveToIndex((index ?? currentStep) + 1, controller);
    };

    const onPrevClick: DriverHook = (_element, _step, { driver: controller, index }) => {
      void moveToIndex((index ?? currentStep) - 1, controller);
    };

    const mountPopoverChrome = (popover: PopoverDOM, opts: { index?: number }) => {
      activePopover = popover;
      currentStep = opts.index ?? currentStep;
      lastLayoutKey = '';

      statusEl = document.createElement('div');
      statusEl.className = 'bvt-onboarding-status';
      statusEl.hidden = true;
      popover.wrapper.insertBefore(statusEl, popover.footer);

      extrasEl = document.createElement('div');
      extrasEl.className = 'bvt-onboarding-extras';
      extrasEl.hidden = true;
      popover.wrapper.appendChild(extrasEl);

      const skipBtn = document.createElement('button');
      skipBtn.type = 'button';
      skipBtn.className = 'bvt-onboarding-skip';
      skipBtn.textContent = '跳过引导';
      skipBtn.addEventListener('click', skip);
      popover.wrapper.appendChild(skipBtn);

      syncLiveUI(false);
    };

    const instance = driver({
      allowKeyboardControl: false,
      animate: !prefersReducedMotion(),
      smoothScroll: !prefersReducedMotion(),
      showProgress: true,
      progressText:
        phase === 'setup'
          ? '初始配置 · 第 {{current}} / {{total}} 步'
          : '功能导览 · 第 {{current}} / {{total}} 步',
      nextBtnText: '下一步',
      prevBtnText: '上一步',
      doneBtnText: phase === 'setup' ? '继续功能导览（6 步）' : '完成导览',
      closeBtnLabel: '暂时关闭引导',
      popoverClass: 'bvt-onboarding-popover',
      stagePadding: 10,
      stageRadius: 12,
      overlayClickBehavior: 'none',
      waitForElement: 3000,
      onElementMissing: (_element, _step, { driver: controller, cause }) => {
        if (cause === 'timeout') controller.nudge('页面尚未就绪，请再试一次；也可以跳过引导。');
      },
      onNextClick,
      onPrevClick,
      onDoneClick: (_element, _step, { driver: controller }) => {
        if (phase === 'setup') {
          if (getSoftGateCase() === 'none') {
            void moveToIndex(1, controller);
            return;
          }
          transitionSetupToFeatures();
          return;
        }
        completeFeaturesToGallery();
      },
      onCloseClick: () => {
        clearModeRef.current();
        instance.destroy();
      },
      onPopoverRender: mountPopoverChrome,
      onHighlighted: (_element, _step, { index }) => {
        currentStep = index ?? currentStep;
        syncLiveUI(false);
      },
      onDestroyed: () => {
        abort.abort();
        cleanupLive();
        if (!transitioningRef.current) {
          delete document.body.dataset.bvtOnboarding;
        }
        if (driverRef.current === instance) driverRef.current = null;
      },
      steps: buildSteps(defs),
    });
    driverRef.current = instance;
    document.body.dataset.bvtOnboarding = 'true';

    void navigateAndScroll(defs[0], abort.signal).then((found) => {
      if (runRef.current !== run || abort.signal.aborted) return;
      if (!found) {
        clearModeRef.current();
        driverRef.current?.destroy();
        return;
      }
      if (useDeeplinkStore.getState().queue.length > 0) {
        clearModeRef.current();
        instance.destroy();
        return;
      }
      instance.drive(0);
    });

    return () => {
      abort.abort();
      cleanupLive();
      if (!transitioningRef.current) {
        delete document.body.dataset.bvtOnboarding;
      }
      if (driverRef.current === instance) driverRef.current = null;
      instance.destroy();
    };
  }, [ready, hydrated, onboardingMode, onboardingSetupVersion, onboardingRun, pendingDeeplinks]);

  return <DriverStyle />;
}
