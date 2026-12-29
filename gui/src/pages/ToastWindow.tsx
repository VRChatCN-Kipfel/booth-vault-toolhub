import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import styled, { createGlobalStyle } from 'styled-components';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { openUrl } from '@tauri-apps/plugin-opener';
import { ExternalLink, Link2, Package, Store, X } from 'lucide-react';
import { isAppLocaleSetting, setAppLocale } from '../i18n';
import { useThemeStore, resolveMode } from '../store/themeStore';
import { useSystemTheme } from '../hooks/useSystemTheme';
import { FONTS, THEMES } from '../theme/themes';
import { glassSurface, paletteToVars } from '../theme/global';
import { detectPlatform } from '../lib/platform';

const TOAST_DURATION_MS = 6000;

interface ClipboardToastPayload {
  id: string;
  kind: string;
  rawInput: string;
  itemId?: string | null;
  title: string;
  shopName?: string | null;
  coverUrl?: string | null;
  price?: number | null;
  url: string;
  hasCookie: boolean;
  isFree?: boolean | null;
  detectedAt: number;
}

const ToastGlobalStyle = createGlobalStyle`
  :root {
    --bvt-s1: 4px;
    --bvt-s2: 8px;
    --bvt-s3: 12px;
    --bvt-fz-xs: 11px;
    --bvt-fz-sm: 12px;
    --bvt-fz-md: 13px;
    --bvt-radius: 6px;
    --bvt-radius-sm: 4px;
    --bvt-radius-overlay: 10px;
    --bvt-anim: 1;
    --bvt-fade-dur: 80ms;
    --bvt-ease-in-out: cubic-bezier(0.32, 0.72, 0, 1);
    --bvt-ease: var(--bvt-ease-in-out);
    --bvt-glass-bg: color-mix(in srgb, var(--bvt-surface) 88%, transparent);
    --bvt-glass-blur: 12px;
    --bvt-glass-sat: 140%;
    --bvt-glass-edge: color-mix(in srgb, var(--bvt-text) 12%, transparent);
    --bvt-bg: #F7F7F5;
    --bvt-surface: #FFFFFF;
    --bvt-surface2: #EFEFEA;
    --bvt-text: #16181A;
    --bvt-text2: #4F555C;
    --bvt-text3: #7C838B;
    --bvt-border: #DCDFD9;
    --bvt-border2: #EAECE8;
    --bvt-hover: #EDEFEA;
    --bvt-accent: #2A5F7A;
    --bvt-btn-fill: #2A5F7A;
    --bvt-btn-fill-hover: #235168;
    --bvt-btn-fill-press: #1C4256;
    --bvt-on-btn: #FFFFFF;
    --bvt-shadow-2: 0 8px 24px rgba(22, 24, 26, 0.16);
  }

  html[data-platform='mac'] {
    --bvt-glass-bg: color-mix(in srgb, var(--bvt-surface) 96%, transparent);
  }

  * {
    margin: 0;
    padding: 0;
    box-sizing: border-box;
  }

  html, body, #root {
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: transparent !important;
  }

  body {
    font-family: ${FONTS.sans};
    font-size: var(--bvt-fz-md);
    line-height: 1.4;
    color: var(--bvt-text);
    -webkit-font-smoothing: antialiased;
    user-select: none;
  }

  body::before {
    content: none;
  }

  button {
    font-family: inherit;
  }

  :focus-visible {
    outline: 2px solid var(--bvt-accent);
    outline-offset: 2px;
    border-radius: var(--bvt-radius-sm);
  }

  @keyframes bvtFadeIn {
    from { opacity: 0; }
    to { opacity: 1; }
  }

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
`;

const Frame = styled.div`
  width: 100%;
  height: 100%;
  padding: 4px;
  display: flex;
  overflow: hidden;
  background: transparent;
`;

const Card = styled.div`
  ${glassSurface}
  position: relative;
  width: 100%;
  height: 100%;
  padding: 12px;
  border-radius: var(--bvt-radius-overlay);
  box-shadow: var(--bvt-shadow-2);
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 8px;
  overflow: hidden;
`;

const Header = styled.div`
  display: flex;
  align-items: flex-start;
  gap: 12px;
  min-width: 0;
  flex: 1;
`;

const Thumb = styled.div`
  width: 52px;
  height: 52px;
  flex: none;
  border-radius: var(--bvt-radius);
  border: 1px solid var(--bvt-border2);
  background: var(--bvt-surface2);
  color: var(--bvt-text3);
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;

  img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
`;

const Info = styled.div`
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-top: 2px;
`;

const Title = styled.div`
  font-size: var(--bvt-fz-md);
  font-weight: 600;
  color: var(--bvt-text);
  line-height: 1.35;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`;

const Meta = styled.div`
  font-size: var(--bvt-fz-xs);
  color: var(--bvt-text2);
  line-height: 1.35;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-variant-numeric: tabular-nums;
`;

const CloseButton = styled.button`
  flex: none;
  width: 22px;
  height: 22px;
  margin-top: -2px;
  margin-right: -2px;
  border: none;
  border-radius: var(--bvt-radius-sm);
  background: transparent;
  color: var(--bvt-text3);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: background-color 0.14s var(--bvt-ease), color 0.14s var(--bvt-ease);

  &:hover {
    background: var(--bvt-hover);
    color: var(--bvt-text);
  }
`;

const Actions = styled.div`
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
`;

const ActionBtn = styled.button<{ $primary?: boolean }>`
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  height: 28px;
  padding: 0 12px;
  border-radius: var(--bvt-radius);
  font-size: var(--bvt-fz-xs);
  font-weight: ${({ $primary }) => ($primary ? 600 : 500)};
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  white-space: nowrap;
  cursor: pointer;
  border: 1px solid ${({ $primary }) => ($primary ? 'transparent' : 'var(--bvt-border)')};
  background: ${({ $primary }) => ($primary ? 'var(--bvt-btn-fill)' : 'transparent')};
  color: ${({ $primary }) => ($primary ? 'var(--bvt-on-btn)' : 'var(--bvt-text)')};
  transition: background-color 0.14s var(--bvt-ease), border-color 0.14s var(--bvt-ease);

  &:hover {
    background: ${({ $primary }) => ($primary ? 'var(--bvt-btn-fill-hover)' : 'var(--bvt-hover)')};
  }

  &:active {
    background: ${({ $primary }) => ($primary ? 'var(--bvt-btn-fill-press)' : 'var(--bvt-surface2)')};
  }

  svg {
    width: 12px;
    height: 12px;
    flex: none;
  }

  .btn-label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
`;

const CountdownTrack = styled.div`
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 2px;
  background: var(--bvt-border2);
  overflow: hidden;
`;

const CountdownFill = styled.div`
  width: 100%;
  height: 100%;
  background: var(--bvt-accent);
  transform-origin: left center;
  will-change: transform;
`;

function formatMeta(
  payload: ClipboardToastPayload,
  t: ReturnType<typeof useTranslation<'tasks'>>['t'],
): string {
  const parts: string[] = [];
  if (payload.kind === 'shop') {
    parts.push(t('toast.kindShop'));
  } else if (payload.kind === 'deeplink') {
    parts.push(t('toast.kindDeeplink'));
  } else {
    parts.push(t('toast.kindItem'));
  }
  if (payload.itemId) {
    parts.push(`#${payload.itemId}`);
  }
  if (payload.shopName) {
    parts.push(payload.shopName);
  }
  if (payload.isFree === true) {
    parts.push(t('toast.hasFree'));
  } else if (typeof payload.price === 'number' && payload.price >= 0) {
    parts.push(payload.price === 0 ? t('toast.free') : `¥${payload.price.toLocaleString()}`);
  }
  return parts.join(' · ');
}

function renderFallbackIcon(kind: string) {
  if (kind === 'shop') return <Store size={20} aria-hidden />;
  if (kind === 'deeplink') return <Link2 size={20} aria-hidden />;
  return <Package size={20} aria-hidden />;
}

async function hydrateToastLocale(): Promise<void> {
  try {
    const { load } = await import('@tauri-apps/plugin-store');
    const store = await load('preferences.json', { autoSave: false });
    const raw = await store.get<unknown>('locale');
    const setting = isAppLocaleSetting(raw) ? raw : 'system';
    await setAppLocale(setting, { syncRust: false });
  } catch {
    await setAppLocale('system', { syncRust: false });
  }
}

export function ToastWindow() {
  const { t } = useTranslation('tasks');
  const { theme, mode, systemTheme, setSystemTheme, hydrate: hydrateTheme } = useThemeStore();
  const sysTheme = useSystemTheme();
  const [payload, setPayload] = useState<ClipboardToastPayload | null>(null);
  const [coverFailed, setCoverFailed] = useState(false);

  const barRef = useRef<HTMLDivElement>(null);
  const pausedRef = useRef(false);
  const remainingRef = useRef(TOAST_DURATION_MS);
  const lastFrameRef = useRef<number | null>(null);
  const dismissedIdRef = useRef<string | null>(null);
  const eventReceivedRef = useRef(false);
  const activePayloadIdRef = useRef<string | null>(null);

  useEffect(() => {
    void hydrateTheme();
    void hydrateToastLocale();
  }, [hydrateTheme]);

  useEffect(() => {
    setSystemTheme(sysTheme);
  }, [sysTheme, setSystemTheme]);

  const resolved = resolveMode(mode, systemTheme);

  useEffect(() => {
    const root = document.documentElement;
    const vars = paletteToVars(THEMES[theme][resolved], resolved);
    for (const [k, v] of Object.entries(vars)) {
      root.style.setProperty(k, v);
    }
    root.dataset.theme = theme;
    root.dataset.mode = resolved;
    root.dataset.platform = detectPlatform();
  }, [theme, resolved]);

  const dismiss = useCallback((toastId?: string) => {
    const id = toastId ?? activePayloadIdRef.current;
    if (id && dismissedIdRef.current === id) return;
    if (id) dismissedIdRef.current = id;
    setPayload(null);
    activePayloadIdRef.current = null;
    void invoke('dismiss_clipboard_toast').catch(() => undefined);
  }, []);

  const applyPayload = useCallback((next: ClipboardToastPayload | null) => {
    if (!next) {
      activePayloadIdRef.current = null;
      setPayload(null);
      return;
    }
    dismissedIdRef.current = null;
    activePayloadIdRef.current = next.id;
    remainingRef.current = TOAST_DURATION_MS;
    lastFrameRef.current = null;
    if (barRef.current) {
      barRef.current.style.transform = 'scaleX(1)';
    }
    setCoverFailed(false);
    setPayload(next);
  }, []);

  useEffect(() => {
    let active = true;
    void invoke<ClipboardToastPayload | null>('get_clipboard_toast')
      .then((initial) => {
        if (!active || eventReceivedRef.current) return;
        applyPayload(initial ?? null);
      })
      .catch(() => undefined);

    let unlisten: (() => void) | undefined;
    void listen<ClipboardToastPayload>('clipboard-toast://show', (event) => {
      if (!active) return;
      eventReceivedRef.current = true;
      void hydrateTheme();
      void hydrateToastLocale();
      applyPayload(event.payload);
    })
      .then((fn) => {
        if (active) {
          unlisten = fn;
        } else {
          fn();
        }
      })
      .catch(() => undefined);

    let unlistenLocale: (() => void) | undefined;
    void listen<unknown>('locale://changed', (evt) => {
      if (!active || !isAppLocaleSetting(evt.payload)) return;
      void setAppLocale(evt.payload, { syncRust: false });
    })
      .then((fn) => {
        if (active) {
          unlistenLocale = fn;
        } else {
          fn();
        }
      })
      .catch(() => undefined);

    return () => {
      active = false;
      unlisten?.();
      unlistenLocale?.();
    };
  }, [applyPayload, hydrateTheme]);

  useEffect(() => {
    if (!payload) return;
    let rafId = 0;
    const targetId = payload.id;

    const tick = (now: number) => {
      if (lastFrameRef.current === null) {
        lastFrameRef.current = now;
      }
      const delta = now - lastFrameRef.current;
      lastFrameRef.current = now;

      if (!pausedRef.current) {
        remainingRef.current = Math.max(0, remainingRef.current - delta);
      }

      const ratio = remainingRef.current / TOAST_DURATION_MS;
      if (barRef.current) {
        barRef.current.style.transform = `scaleX(${ratio})`;
      }

      if (remainingRef.current <= 0) {
        dismiss(targetId);
        return;
      }
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [payload, dismiss]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        dismiss();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [dismiss]);

  const handleOpenInApp = () => {
    if (!payload) return;
    const { id, itemId, url } = payload;
    dismissedIdRef.current = id;
    activePayloadIdRef.current = null;
    setPayload(null);
    void invoke('toast_open_in_app', {
      itemId: itemId ?? '',
      url,
    }).catch(() => undefined);
  };

  const handleStartDownload = () => {
    if (!payload) return;
    const { id, rawInput } = payload;
    dismissedIdRef.current = id;
    activePayloadIdRef.current = null;
    setPayload(null);
    void invoke('toast_start_download', { rawInput }).catch(() => undefined);
  };

  const handleOpenBrowser = () => {
    if (!payload) return;
    const { id, url } = payload;
    void openUrl(url)
      .catch(() => undefined)
      .finally(() => {
        dismiss(id);
      });
  };

  return (
    <>
      <ToastGlobalStyle />
      {payload && (
        <Frame>
          <Card
            role="status"
            aria-live="polite"
            onMouseEnter={() => {
              pausedRef.current = true;
            }}
            onMouseLeave={() => {
              pausedRef.current = false;
              lastFrameRef.current = null;
            }}
          >
            <Header>
              <Thumb>
                {payload.coverUrl && !coverFailed ? (
                  <img
                    src={payload.coverUrl}
                    alt=""
                    onError={() => setCoverFailed(true)}
                  />
                ) : (
                  renderFallbackIcon(payload.kind)
                )}
              </Thumb>
              <Info>
                <Title title={payload.title}>{payload.title}</Title>
                <Meta>{formatMeta(payload, t)}</Meta>
              </Info>
              <CloseButton
                type="button"
                aria-label={t('toast.closeLabel')}
                onClick={() => dismiss(payload.id)}
              >
                <X size={14} aria-hidden />
              </CloseButton>
            </Header>
            <Actions>
              <ActionBtn type="button" $primary onClick={handleOpenInApp}>
                <span className="btn-label">{t('toast.openInApp')}</span>
              </ActionBtn>
              <ActionBtn type="button" onClick={handleStartDownload}>
                <span className="btn-label">{t('toast.startDownload')}</span>
              </ActionBtn>
              {!payload.hasCookie && payload.kind === 'item' && (
                <ActionBtn type="button" onClick={handleOpenBrowser}>
                  <ExternalLink aria-hidden />
                  <span className="btn-label">{t('toast.openInBrowser')}</span>
                </ActionBtn>
              )}
            </Actions>
            <CountdownTrack aria-hidden>
              <CountdownFill ref={barRef} style={{ transform: 'scaleX(1)' }} />
            </CountdownTrack>
          </Card>
        </Frame>
      )}
    </>
  );
}
