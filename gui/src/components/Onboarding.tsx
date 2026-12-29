import { useEffect, useRef } from 'react';
import { driver, type DriveStep, type Driver, type DriverHook, type PopoverDOM, type Side } from 'driver.js';
import 'driver.js/dist/driver.css';
import { createGlobalStyle } from 'styled-components';
import i18n from '../i18n';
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

type OnboardingTitleKey =
  | 'nav:onboarding.setup.archiveRootTitle'
  | 'nav:onboarding.setup.extensionTitle'
  | 'nav:onboarding.setup.optionalTitle'
  | 'nav:onboarding.features.searchTitle'
  | 'nav:onboarding.features.intakeTitle'
  | 'nav:onboarding.features.intakeTabsTitle'
  | 'nav:onboarding.features.galleryTitle'
  | 'nav:onboarding.features.inspectorTitle'
  | 'nav:onboarding.features.auditTitle';

type OnboardingDescKey =
  | 'nav:onboarding.setup.archiveRootDesc'
  | 'nav:onboarding.setup.extensionDesc'
  | 'nav:onboarding.setup.optionalDesc'
  | 'nav:onboarding.features.searchDesc'
  | 'nav:onboarding.features.intakeDesc'
  | 'nav:onboarding.features.intakeTabsDesc'
  | 'nav:onboarding.features.galleryDesc'
  | 'nav:onboarding.features.inspectorDesc'
  | 'nav:onboarding.features.auditDesc';

interface PhaseStepDef {
  page: TourPage;
  element: string;
  fallbackElement?: string;
  titleKey: OnboardingTitleKey;
  descKey: OnboardingDescKey;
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
    titleKey: 'nav:onboarding.setup.archiveRootTitle',
    descKey: 'nav:onboarding.setup.archiveRootDesc',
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
    titleKey: 'nav:onboarding.setup.extensionTitle',
    descKey: 'nav:onboarding.setup.extensionDesc',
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
    titleKey: 'nav:onboarding.setup.optionalTitle',
    descKey: 'nav:onboarding.setup.optionalDesc',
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
    titleKey: 'nav:onboarding.features.searchTitle',
    descKey: 'nav:onboarding.features.searchDesc',
    side: 'bottom',
  },
  {
    page: 'gallery',
    element: '[data-tour="intake"]',
    titleKey: 'nav:onboarding.features.intakeTitle',
    descKey: 'nav:onboarding.features.intakeDesc',
    side: 'bottom',
  },
  {
    page: 'links',
    element: '[data-tour="intake-tabs"]',
    fallbackElement: '[data-tour="intake-workbench"]',
    titleKey: 'nav:onboarding.features.intakeTabsTitle',
    descKey: 'nav:onboarding.features.intakeTabsDesc',
    side: 'bottom',
  },
  {
    page: 'gallery',
    element: '[data-tour="gallery-viewport"]',
    titleKey: 'nav:onboarding.features.galleryTitle',
    descKey: 'nav:onboarding.features.galleryDesc',
    side: 'left',
    align: 'start',
    popoverClass: 'bvt-onboarding-popover bvt-onboarding-popover--left',
    skipScroll: true,
  },
  {
    page: 'gallery',
    element: '[data-tour="inspector-panel"]',
    titleKey: 'nav:onboarding.features.inspectorTitle',
    descKey: 'nav:onboarding.features.inspectorDesc',
    side: 'left',
    beforeEnter: () => {
      useVaultStore.getState().openInspector('detail');
      return prefersReducedMotion() ? 0 : 280;
    },
  },
  {
    page: 'audit',
    element: '[data-tour="audit-shell"]',
    titleKey: 'nav:onboarding.features.auditTitle',
    descKey: 'nav:onboarding.features.auditDesc',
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
      summary: i18n.t('nav:onboarding.live.extConnected', {
        clients: clients.map(formatExtensionClient).join(' / '),
      }),
    };
  }
  return {
    connected: true,
    summary: i18n.t('nav:onboarding.live.extConnectedLegacy'),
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
      title: i18n.t(def.titleKey),
      description: i18n.t(def.descKey),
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
          : i18n.t('nav:onboarding.live.extNotDetected');
        extrasEl.hidden = true;
        extrasEl.replaceChildren();
        activePopover.nextButton.textContent = ext.connected
          ? i18n.t('nav:onboarding.live.nextExtConnected')
          : i18n.t('nav:onboarding.live.nextExtSkipped');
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
          statusEl.textContent = i18n.t('nav:onboarding.live.gateExtension');
          activePopover.nextButton.textContent = i18n.t('nav:onboarding.doneSetup');

          const galleryBtn = document.createElement('button');
          galleryBtn.type = 'button';
          galleryBtn.className = 'bvt-onboarding-secondary';
          galleryBtn.textContent = i18n.t('nav:onboarding.live.goToGallery');
          galleryBtn.addEventListener('click', completeSetupToGallery);
          extrasEl.appendChild(galleryBtn);
        } else if (gate === 'cookie') {
          statusEl.className = 'bvt-onboarding-status bvt-onboarding-status--info';
          statusEl.textContent = i18n.t('nav:onboarding.live.gateCookie');
          activePopover.nextButton.textContent = i18n.t('nav:onboarding.doneSetup');

          const galleryBtn = document.createElement('button');
          galleryBtn.type = 'button';
          galleryBtn.className = 'bvt-onboarding-secondary';
          galleryBtn.textContent = i18n.t('nav:onboarding.live.goToGallery');
          galleryBtn.addEventListener('click', completeSetupToGallery);
          extrasEl.appendChild(galleryBtn);
        } else {
          statusEl.className = 'bvt-onboarding-status bvt-onboarding-status--warn';
          statusEl.textContent = i18n.t('nav:onboarding.live.gateNone');
          activePopover.nextButton.textContent = i18n.t('nav:onboarding.live.gateNoneNext');

          const localOnlyLink = document.createElement('button');
          localOnlyLink.type = 'button';
          localOnlyLink.className = 'bvt-onboarding-link';
          localOnlyLink.textContent = i18n.t('nav:onboarding.live.localOnlyLater');
          localOnlyLink.addEventListener('click', completeSetupToGallery);

          const laterTourLink = document.createElement('button');
          laterTourLink.type = 'button';
          laterTourLink.className = 'bvt-onboarding-link';
          laterTourLink.textContent = i18n.t('nav:onboarding.live.laterSeeTour');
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
        controller.nudge(i18n.t('nav:onboarding.notReady'));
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
      skipBtn.textContent = i18n.t('nav:onboarding.skip');
      skipBtn.addEventListener('click', skip);
      popover.wrapper.appendChild(skipBtn);

      syncLiveUI(false);
    };

    const instance = driver({
      allowKeyboardControl: false,
      animate: !prefersReducedMotion(),
      smoothScroll: !prefersReducedMotion(),
      showProgress: true,
      progressText: i18n.t(
        phase === 'setup' ? 'nav:onboarding.progressSetup' : 'nav:onboarding.progressFeatures',
        { interpolation: { prefix: '__BVT_RAW__' } },
      ),
      nextBtnText: i18n.t('common:actions.next'),
      prevBtnText: i18n.t('common:actions.prev'),
      doneBtnText:
        phase === 'setup'
          ? i18n.t('nav:onboarding.doneSetup')
          : i18n.t('nav:onboarding.doneFeatures'),
      closeBtnLabel: i18n.t('nav:onboarding.closeLabel'),
      popoverClass: 'bvt-onboarding-popover',
      stagePadding: 10,
      stageRadius: 12,
      overlayClickBehavior: 'none',
      waitForElement: 3000,
      onElementMissing: (_element, _step, { driver: controller, cause }) => {
        if (cause === 'timeout') controller.nudge(i18n.t('nav:onboarding.notReady'));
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
