/**
 * 全局样式：设计令牌 + reset。
 *
 * 令牌只有一套刻度，主题之间只换「纸墨色」。
 * 组件一律消费 var(--bvt-*)，不得再写死颜色或间距。
 */

import { createGlobalStyle, css } from 'styled-components';
import type { ThemeMode, ThemePalette } from './themes';
import { FONTS } from './themes';

export function paletteToVars(pal: ThemePalette, mode: ThemeMode = 'light'): Record<string, string> {
  const dark = mode === 'dark';
  return {
    '--bvt-bg': pal.bg,
    '--bvt-surface': pal.surface,
    '--bvt-surface2': pal.surface2,
    '--bvt-text': pal.text,
    '--bvt-text2': pal.text2,
    '--bvt-text3': pal.text3,
    '--bvt-border': pal.border,
    '--bvt-border2': pal.border2,
    '--bvt-hover': pal.hover,
    '--bvt-input-bg': pal.inputBg,
    '--bvt-accent': pal.accent,
    '--bvt-accent-deep': pal.accentDeep,
    '--bvt-accent-light': pal.accentLight,
    '--bvt-btn-fill': pal.btnFill,
    '--bvt-btn-fill-hover': pal.btnFillHover,
    '--bvt-btn-fill-press': pal.btnFillPress,
    '--bvt-on-accent': pal.onAccent,
    '--bvt-on-btn': pal.onBtn,
    '--bvt-success': pal.success,
    '--bvt-success-l': pal.successL,
    '--bvt-warn': pal.warn,
    '--bvt-warn-l': pal.warnL,
    '--bvt-danger': pal.danger,
    '--bvt-danger-l': pal.dangerL,
    '--bvt-sel-bg': pal.selBg,
    '--bvt-sel-text': pal.selText,
    '--bvt-shadow-1': dark ? '0 1px 2px rgba(0,0,0,0.45)' : '0 1px 2px rgba(28,26,23,0.06)',
    '--bvt-shadow-2': dark
      ? '0 12px 32px rgba(0,0,0,0.6), 0 2px 8px rgba(0,0,0,0.4)'
      : '0 12px 32px rgba(28,26,23,0.12), 0 2px 8px rgba(28,26,23,0.06)',
  };
}

/**
 * 毛玻璃渐进增强混入（§5.2）：
 * Win/Linux 用 backdrop-filter；mac 显式禁止自绘 blur（依赖原生材质，绝不靠 @supports 猜测）；
 * 无支持 / 降低透明度 / 高对比度统一回退为 96% 实色底 + 1px 边框。
 */
export const glassSurface = css`
  background: var(--bvt-glass-bg);
  backdrop-filter: blur(var(--bvt-glass-blur)) saturate(var(--bvt-glass-sat));
  -webkit-backdrop-filter: blur(var(--bvt-glass-blur)) saturate(var(--bvt-glass-sat));
  border: 1px solid var(--bvt-glass-edge);

  html[data-platform='mac'] & {
    background: var(--bvt-glass-bg);
    backdrop-filter: none !important;
    -webkit-backdrop-filter: none !important;
    border: 1px solid var(--bvt-glass-edge);
  }

  @supports not (backdrop-filter: blur(1px)) {
    background: color-mix(in srgb, var(--bvt-surface) 96%, transparent);
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
    border: 1px solid var(--bvt-border);
  }

  @media (prefers-reduced-transparency: reduce), (prefers-contrast: more) {
    &,
    html[data-platform='mac'] & {
      background: color-mix(in srgb, var(--bvt-surface) 96%, transparent);
      backdrop-filter: none !important;
      -webkit-backdrop-filter: none !important;
      border: 1px solid var(--bvt-border);
    }
  }
`;

export const GlobalStyle = createGlobalStyle`
  :root {
    /* 间距刻度：8 的倍数为主，4 用于行内 */
    --bvt-s1: 4px;
    --bvt-s2: 8px;
    --bvt-s3: 12px;
    --bvt-s4: 16px;
    --bvt-s5: 24px;
    --bvt-s6: 32px;
    --bvt-s7: 48px;

    /* 字号刻度 */
    --bvt-fz-xs: 11px;
    --bvt-fz-sm: 12px;
    --bvt-fz-md: 13px;
    --bvt-fz-lg: 15px;
    --bvt-fz-title: 20px;

    /* 控件高度 */
    --bvt-h-ctl: 32px;
    --bvt-h-row: 34px;

    --bvt-serif: ${FONTS.serif};
    --bvt-mono: ${FONTS.mono};

    /* 形制：圆角、字距、朱记宽度 */
    --bvt-radius: 6px;
    --bvt-radius-sm: 4px;
    --bvt-radius-card: 8px;
    --bvt-radius-overlay: 12px;
    --bvt-pill: 999px;
    --bvt-title-track: 0.1em;
    /* 朱记：页题与当前项左侧的那道竖线 */
    --bvt-mark-w: 3px;

    /* 层级阶梯（§5.3，置于 DeeplinkDialog 990 / Dialog 1000 之下） */
    --bvt-z-topbar: 20;
    --bvt-z-drawer: 40;
    --bvt-z-batch: 60;
    --bvt-z-popover: 80;
    --bvt-z-dropzone: 90;
    --bvt-z-lightbox: 100;
    --bvt-z-toast: 140;
    --bvt-z-modal: 980;
    --bvt-z-tour-modal: 1000000010;

    /* 动效与三条语义缓动曲线（§6.2） */
    --bvt-anim: 1;
    --bvt-fade-dur: 80ms;
    --bvt-ease-out: cubic-bezier(0.22, 1, 0.36, 1);
    --bvt-ease-in-out: cubic-bezier(0.32, 0.72, 0, 1);
    --bvt-ease-spring: cubic-bezier(0.34, 1.56, 0.64, 1);
    --bvt-ease: var(--bvt-ease-in-out);

    /* 背景花纹浓淡，设置页滑条覆写 */
    --bvt-motif-opacity: 0.5;

    /* 壳体底色：Windows/Linux 用实色，macOS 换成半透明让原生材质透上来 */
    --bvt-shell-bg: var(--bvt-surface);
    --bvt-rail-bg: var(--bvt-surface2);

    /* 毛玻璃统一令牌（§5.2） */
    --bvt-glass-bg: color-mix(in srgb, var(--bvt-surface) 78%, transparent);
    --bvt-glass-blur: 10px;
    --bvt-glass-sat: 135%;
    --bvt-glass-edge: color-mix(in srgb, var(--bvt-text) 10%, transparent);

    /* paletteToVars 未注入前的占位（首帧防闪白，对齐默认主题 sumo） */
    --bvt-bg: #F7F7F5;
    --bvt-surface: #FFFFFF;
    --bvt-surface2: #EFEFEA;
    --bvt-text: #16181A;
    --bvt-text2: #4F555C;
    --bvt-text3: #7C838B;
    --bvt-border: #DCDFD9;
    --bvt-border2: #EAECE8;
    --bvt-hover: #EDEFEA;
    --bvt-input-bg: #FFFFFF;
    --bvt-accent: #2A5F7A;
    --bvt-shadow-1: 0 1px 2px rgba(22, 24, 26, 0.06);
    --bvt-shadow-2: 0 12px 32px rgba(22, 24, 26, 0.12);
  }

  * { margin: 0; padding: 0; box-sizing: border-box; }
  html, body, #root { height: 100%; }

  body {
    font-family: ${FONTS.sans};
    font-size: var(--bvt-fz-md);
    line-height: 1.65;
    background: var(--bvt-bg);
    color: var(--bvt-text);
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
    user-select: none;
    overflow: hidden;
  }

  button, input, textarea, select { font-family: inherit; }

  /* 纸纹：极淡的横向帘纹，只垫在最底层 */
  body::before {
    content: '';
    position: fixed;
    inset: 0;
    z-index: -1;
    pointer-events: none;
    background-image: repeating-linear-gradient(
      0deg,
      transparent 0 3px,
      color-mix(in srgb, var(--bvt-text) 2%, transparent) 3px 4px
    );
  }
  html[data-platform='mac'] body::before { content: none; }

  ::selection {
    background: var(--bvt-sel-bg);
    color: var(--bvt-sel-text);
  }

  ::-webkit-scrollbar { width: 8px; height: 8px; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-thumb {
    background: color-mix(in srgb, var(--bvt-text3) 35%, transparent);
    border-radius: 999px;
  }
  ::-webkit-scrollbar-thumb:hover { background: color-mix(in srgb, var(--bvt-text3) 70%, transparent); }

  :focus-visible {
    outline: 2px solid var(--bvt-accent);
    outline-offset: 2px;
    border-radius: var(--bvt-radius-sm);
  }

  @keyframes bvtFadeIn {
    from { opacity: 0; }
    to { opacity: 1; }
  }

  /* 减弱动画契约（§6.2 / §11 #7）：
     位移/缩放/模糊/布局类动效归零（0.01ms），opacity 保留固定 80ms linear 交叉淡入；
     --bvt-anim 必须为 1（不可设 80，否则 80ms 会被再次除小成瞬时切换）。 */
  @media (prefers-reduced-motion: reduce) {
    :root {
      --bvt-anim: 1 !important;
      --bvt-fade-dur: 80ms;
    }
    *, *::before, *::after {
      animation-duration: 0.01ms !important;
      animation-iteration-count: 1 !important;
      scroll-behavior: auto !important;
      transition:
        transform 0.01ms linear,
        filter 0.01ms linear,
        backdrop-filter 0.01ms linear,
        opacity var(--bvt-fade-dur) linear !important;
    }
    .bvt-fade {
      animation-name: bvtFadeIn !important;
      animation-duration: var(--bvt-fade-dur) !important;
      animation-timing-function: linear !important;
    }
  }

  /* ── 毛玻璃面（§5.2）──────────────────────────────────────── */
  .bvt-glass {
    background: var(--bvt-glass-bg);
    backdrop-filter: blur(var(--bvt-glass-blur)) saturate(var(--bvt-glass-sat));
    -webkit-backdrop-filter: blur(var(--bvt-glass-blur)) saturate(var(--bvt-glass-sat));
    border: 1px solid var(--bvt-glass-edge);
  }

  /* ── 平台适配 ───────────────────────────────────────────────
     mac：窗体背后是原生材质，网页只负责染色，显式禁止自绘 blur（blur(0) 也会
     建 WebKit backdrop 根，导致图层错位；绝不依赖 @supports）。win/linux：自绘毛玻璃。 */
  html[data-platform='mac'] {
    --bvt-shell-bg: color-mix(in srgb, var(--bvt-surface) 82%, transparent);
    --bvt-rail-bg: color-mix(in srgb, var(--bvt-surface2) 62%, transparent);
  }
  html[data-platform='mac'],
  html[data-platform='mac'] body,
  html[data-platform='mac'] #root {
    background: transparent;
  }
  html[data-platform='mac'] .bvt-glass {
    background: var(--bvt-glass-bg);
    backdrop-filter: none !important;
    -webkit-backdrop-filter: none !important;
    border: 1px solid var(--bvt-glass-edge);
  }

  @supports not (backdrop-filter: blur(1px)) {
    .bvt-glass {
      background: color-mix(in srgb, var(--bvt-surface) 96%, transparent);
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
      border: 1px solid var(--bvt-border);
    }
  }

  @media (prefers-reduced-transparency: reduce), (prefers-contrast: more) {
    .bvt-glass,
    html[data-platform='mac'] .bvt-glass {
      background: color-mix(in srgb, var(--bvt-surface) 96%, transparent);
      backdrop-filter: none !important;
      -webkit-backdrop-filter: none !important;
      border: 1px solid var(--bvt-border);
    }
  }
`;
