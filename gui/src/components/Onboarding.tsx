import { useEffect, useRef } from 'react';
import { driver, type Driver, type DriverHook, type PopoverDOM } from 'driver.js';
import 'driver.js/dist/driver.css';
import { createGlobalStyle } from 'styled-components';
import { useUiStore } from '../store/uiStore';
import { useDeeplinkStore } from '../store/deeplinkStore';
import { ONBOARDING_VERSION, usePreferences } from '../store/preferences';

const TARGETS = [
  '[data-tour="archive-root"]',
  '[data-tour="extension-deeplink"]',
  '[data-tour="optional-preferences"]',
  '[data-tour="intake"]',
] as const;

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

  .bvt-onboarding-skip {
    appearance: none;
    border: 0;
    border-bottom: 1px solid var(--bvt-border);
    background: transparent;
    color: var(--bvt-text3);
    font: inherit;
    font-size: var(--bvt-fz-sm);
    cursor: pointer;
    margin-top: var(--bvt-s3);
    padding: var(--bvt-s1) 0;
  }

  .bvt-onboarding-skip:hover,
  .bvt-onboarding-skip:focus-visible {
    color: var(--bvt-accent);
    border-color: var(--bvt-accent);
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
    .bvt-onboarding-popover .driver-popover-footer {
      flex-wrap: wrap;
    }
    .bvt-onboarding-popover .driver-popover-progress-text {
      width: 100%;
      margin-bottom: var(--bvt-s1);
    }
  }
`;

function mountSkip(popover: PopoverDOM, onSkip: () => void) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'bvt-onboarding-skip';
  button.textContent = '跳过引导';
  button.addEventListener('click', onSkip);
  popover.wrapper.appendChild(button);
}

function prefersReducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

async function navigateAndScroll(
  page: 'settings' | 'gallery',
  target: string,
  signal: AbortSignal,
): Promise<boolean> {
  useUiStore.getState().goTo(page);
  await new Promise<void>((resolve) => {
    let raf = 0;
    const deadline = Date.now() + 10000;
    const find = () => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const element = document.querySelector<HTMLElement>(target);
      if (element && element.getClientRects().length > 0) {
        element.scrollIntoView({
          behavior: prefersReducedMotion() ? 'auto' : 'smooth',
          block: 'center',
          inline: 'nearest',
        });
        window.setTimeout(resolve, prefersReducedMotion() ? 0 : 220);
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
  return !signal.aborted && Boolean(document.querySelector(target));
}

export function Onboarding({ ready }: { ready: boolean }) {
  const hydrated = usePreferences((s) => s.hydrated);
  const onboardingVersion = usePreferences((s) => s.onboardingVersion);
  const onboardingRun = usePreferences((s) => s.onboardingRun);
  const setOnboardingVersion = usePreferences((s) => s.setOnboardingVersion);
  const pendingDeeplinks = useDeeplinkStore((s) => s.queue.length);
  const driverRef = useRef<Driver | null>(null);
  const runRef = useRef(0);
  const versionRef = useRef(onboardingVersion);
  const setVersionRef = useRef(setOnboardingVersion);
  versionRef.current = onboardingVersion;
  setVersionRef.current = setOnboardingVersion;

  useEffect(() => {
    return useDeeplinkStore.subscribe((state, previous) => {
      if (state.queue.length <= previous.queue.length || state.queue === previous.queue) return;
      runRef.current += 1;
      driverRef.current?.destroy();
    });
  }, []);

  useEffect(() => {
    if (!ready || !hydrated || pendingDeeplinks > 0 || onboardingVersion >= ONBOARDING_VERSION) return;
    if (useDeeplinkStore.getState().queue.length > 0) return;
    if (driverRef.current) return;

    const run = ++runRef.current;
    const abort = new AbortController();
    let settling = false;
    let currentStep = 0;

    const finish = async (version: number) => {
      if (settling || versionRef.current >= version) return;
      settling = true;
      try {
        await setVersionRef.current(version);
      } catch {
        settling = false;
      }
    };

    const skip = () => {
      void finish(ONBOARDING_VERSION);
      driverRef.current?.destroy();
    };

    const move = async (
      direction: 1 | -1,
      index: number | undefined,
      controller: Driver,
    ) => {
      const from = index ?? currentStep;
      const target = from + direction;
      if (target < 0 || target >= TARGETS.length) return;
      const page = target === TARGETS.length - 1 ? 'gallery' : 'settings';
      const found = await navigateAndScroll(page, TARGETS[target], abort.signal);
      if (runRef.current !== run || abort.signal.aborted) return;
      if (!found) {
        controller.nudge('页面尚未就绪，请再试一次；也可以跳过引导。');
        return;
      }
      controller.moveTo(target);
    };

    const onNextClick: DriverHook = (_element, _step, { driver: controller, index }) => {
      void move(1, index, controller);
    };
    const onPrevClick: DriverHook = (_element, _step, { driver: controller, index }) => {
      void move(-1, index, controller);
    };

    const instance = driver({
      allowKeyboardControl: false,
      animate: !prefersReducedMotion(),
      smoothScroll: !prefersReducedMotion(),
      showProgress: true,
      progressText: '第 {{current}} 步，共 {{total}} 步',
      nextBtnText: '下一步',
      prevBtnText: '上一步',
      doneBtnText: '开始使用',
      closeBtnLabel: '暂时关闭引导',
      popoverClass: 'bvt-onboarding-popover',
      stagePadding: 8,
      stageRadius: 12,
      overlayClickBehavior: 'none',
      waitForElement: 3000,
      onElementMissing: (_element, _step, { driver: controller, cause }) => {
        if (cause === 'timeout') controller.nudge('页面尚未就绪，请再试一次；也可以跳过引导。');
      },
      onNextClick,
      onPrevClick,
      onDoneClick: () => {
        void finish(ONBOARDING_VERSION);
        instance.destroy();
      },
      onCloseClick: () => {
        instance.destroy();
      },
      onPopoverRender: (popover) => mountSkip(popover, skip),
      onHighlighted: (_element, _step, { index }) => {
        currentStep = index ?? 0;
      },
      onDestroyed: (_element, _step, { reason }) => {
        abort.abort();
        delete document.body.dataset.bvtOnboarding;
        if (reason === 'done') void finish(ONBOARDING_VERSION);
        if (driverRef.current === instance) driverRef.current = null;
      },
      steps: [
        {
          element: TARGETS[0],
          popover: {
            title: '先确认素材放在哪里',
            description:
              'VRChat 素材可能占用大量空间。请确认下方生效目录，建议指向已有老库或大容量非系统盘；也可以保留默认目录。浏览、修改后会自动保存。',
            side: 'bottom',
          },
          allowedElements: () =>
            Array.from(
              document.querySelectorAll('[data-tour="archive-root"], [data-tour="archive-root"] input, [data-tour="archive-root"] button'),
            ),
        },
        {
          element: TARGETS[1],
          popover: {
            title: '手动安装浏览器扩展',
            description:
              '从下方四种方式中选择一种。本应用不会代写浏览器策略或承诺一键安装。装好后，在 BOOTH 商品页点一次扩展主按钮；收到免 Cookie 回传即确认整条链路连通。',
            side: 'top',
          },
          allowedElements: () =>
            Array.from(
              document.querySelectorAll('[data-tour="extension-deeplink"], [data-tour="extension-deeplink"] button, [data-tour="extension-deeplink"] input'),
            ),
        },
        {
          element: TARGETS[2],
          popover: {
            title: '按需配置下载与交互',
            description:
              '扩展成功回传时，单文件免费下载无需应用 Cookie。整店、油猴降级和元数据补齐仍可能需要 Cookie。现在可以检测 Cookie、设置代理，并选择双击动作与窄屏侧栏形态；都可稍后修改。',
            side: 'top',
          },
          allowedElements: () =>
            Array.from(
              document.querySelectorAll('[data-tour="optional-preferences"], [data-tour="optional-preferences"] input, [data-tour="optional-preferences"] button'),
            ),
        },
        {
          element: TARGETS[3],
          popover: {
            title: '开始整理你的藏品',
            description:
              '点「入库」粘贴 BOOTH 链接，或在非输入状态下按 Ctrl+V。也可以把压缩包和文件夹直接拖入窗口。Enter 始终打开目录，空格打开资产预览。',
            side: 'bottom',
          },
        },
      ],
    });
    driverRef.current = instance;
    document.body.dataset.bvtOnboarding = 'true';

    void navigateAndScroll('settings', TARGETS[0], abort.signal).then((found) => {
      if (runRef.current !== run || abort.signal.aborted) return;
      if (!found) {
        driverRef.current?.destroy();
        return;
      }
      if (useDeeplinkStore.getState().queue.length > 0) {
        instance.destroy();
        return;
      }
      instance.drive(0);
    });

    return () => {
      abort.abort();
      delete document.body.dataset.bvtOnboarding;
      if (driverRef.current === instance) driverRef.current = null;
      instance.destroy();
    };
  }, [ready, hydrated, onboardingVersion, onboardingRun, pendingDeeplinks]);

  return <DriverStyle />;
}
