import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import styled, { ThemeProvider } from 'styled-components';
import { useThemeStore, resolveMode } from './store/themeStore';
import { useAppConfigStore } from './store/appConfigStore';
import { useUpdateStore } from './store/updateStore';
import { useUiStore } from './store/uiStore';
import { useVaultStore } from './store/vaultStore';
import { useSystemTheme } from './hooks/useSystemTheme';
import {
  Link2,
  Download,
  MousePointerSquareDashed,
  Search,
  ClipboardCheck,
  Settings2,
} from 'lucide-react';
import { applyAppIcon } from './theme/appIcon';
import { THEMES } from './theme/themes';
import { GlobalStyle, paletteToVars } from './theme/global';
import { detectPlatform } from './lib/platform';
import { Sidebar, type NavItemDef } from './components/Sidebar';
import { Titlebar } from './components/Titlebar';
import { StatusBar } from './components/StatusBar';
import { confirmation, DialogHost, isDialogOpen } from './components/Dialog';
import { DeeplinkDialog } from './components/DeeplinkDialog';
import { isDownloadKind, useTaskStore } from './store/taskStore';
import { cancelTask } from './lib/task';
import { VaultGalleryPage } from './pages/VaultGalleryPage';
import { LinksPage } from './pages/LinksPage';
import { DownloadsPage } from './pages/DownloadsPage';
import { DragDropPage } from './pages/DragDropPage';
import { SearchPage } from './pages/SearchPage';
import { AuditPage } from './pages/AuditPage';
import { SettingsPage } from './pages/SettingsPage';

const TOOL_NAV_ITEMS: NavItemDef[] = [
  { key: 'links', label: '批量链接', icon: Link2 },
  { key: 'drag', label: '拖拽分类', icon: MousePointerSquareDashed },
  { key: 'search', label: '实验检索', icon: Search },
  { key: 'downloads', label: '下载管理', icon: Download },
  { key: 'audit', label: '目录巡检', icon: ClipboardCheck },
  { key: 'settings', label: '设置', icon: Settings2 },
];

const SHORTCUT_PAGES = ['gallery', ...TOOL_NAV_ITEMS.map((it) => it.key)];

const ROOT_STYLE: CSSProperties = {
  display: 'flex',
  height: '100vh',
  flexDirection: 'column',
};

const BODY_STYLE: CSSProperties = {
  display: 'flex',
  flex: 1,
  minHeight: 0,
};

const ContentWrap = styled.div`
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  position: relative;
  overflow: hidden;
`;

const Content = styled.main`
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--bvt-shell-bg);
`;

const PageWrap = styled.div`
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  animation: bvtPageIn calc(0.24s / var(--bvt-anim)) var(--bvt-ease) both;
  @keyframes bvtPageIn {
    from { opacity: 0; transform: translateY(4px); }
    to { opacity: 1; transform: translateY(0); }
  }
`;

function isEditableTarget(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

function App() {
  const {
    theme, mode, systemTheme, animSpeed, motifOpacity, appIcon, setSystemTheme, hydrate: hydrateTheme,
  } = useThemeStore();
  const { hydrate: hydrateConfig, proxy } = useAppConfigStore();
  const checkUpdate = useUpdateStore((s) => s.check);
  const pendingPage = useUiStore((s) => s.pendingPage);
  const consumePage = useUiStore((s) => s.consumePage);
  const activeDownloadCount = useTaskStore((s) => {
    let n = 0;
    for (const t of Object.values(s.tasks)) {
      if (isDownloadKind(t.kind) && t.status === 'running') n += 1;
    }
    return n;
  });
  const navItems = useMemo(
    () =>
      TOOL_NAV_ITEMS.map((it) =>
        it.key === 'downloads' ? { ...it, badge: activeDownloadCount } : it,
      ),
    [activeDownloadCount],
  );
  const [page, setPage] = useState('gallery');
  const [pendingSearchFocus, setPendingSearchFocus] = useState(false);
  const pageRef = useRef(page);
  pageRef.current = page;
  const sysTheme = useSystemTheme();

  useEffect(() => {
    void hydrateTheme();
    void hydrateConfig();
  }, [hydrateTheme, hydrateConfig]);

  useEffect(() => {
    void checkUpdate(proxy);
  }, [checkUpdate, proxy]);

  useEffect(() => {
    if (!pendingPage) return;
    setPage(pendingPage === 'library' ? 'gallery' : pendingPage);
    consumePage();
  }, [pendingPage, consumePage]);

  useEffect(() => {
    if (!pendingSearchFocus || page !== 'gallery') return;
    setPendingSearchFocus(false);
    const raf = window.requestAnimationFrame(() => {
      const input = document.querySelector<HTMLInputElement>('input[aria-label="搜索藏品"]');
      input?.focus();
      input?.select();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [pendingSearchFocus, page]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.target instanceof Element && e.target.closest('[role=dialog]')) return;

      const isCtrlK = (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k';
      const isSlash =
        e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !isEditableTarget(e.target);
      if ((isCtrlK || isSlash) && pageRef.current !== 'gallery') {
        e.preventDefault();
        setPendingSearchFocus(true);
        setPage('gallery');
        return;
      }

      if (isEditableTarget(e.target)) return;
      if ((e.metaKey || e.ctrlKey) && e.key >= '1' && e.key <= String(SHORTCUT_PAGES.length)) {
        const targetPage = SHORTCUT_PAGES[Number(e.key) - 1];
        if (!targetPage) return;
        e.preventDefault();
        setPage(targetPage);
        return;
      }
      if (e.key !== 'Escape' || isDialogOpen()) return;
      const running = Object.entries(useTaskStore.getState().tasks).filter(([, t]) => t.status === 'running');
      if (running.length === 0) return;
      e.preventDefault();
      const msg = running.length === 1
        ? `取消「${running[0][1].label}」？`
        : `取消全部 ${running.length} 个进行中的任务？`;
      void confirmation('取消任务', msg).then((ok) => {
        if (!ok) return;
        for (const [id] of running) void cancelTask(id);
      });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    setSystemTheme(sysTheme);
  }, [sysTheme, setSystemTheme]);

  const resolved = resolveMode(mode, systemTheme);

  useEffect(() => {
    const root = document.documentElement;
    const next = paletteToVars(THEMES[theme][resolved], resolved);
    for (const [k, v] of Object.entries(next)) {
      root.style.setProperty(k, v);
    }
    root.style.setProperty('--bvt-anim', String(animSpeed));
    root.style.setProperty('--bvt-motif-opacity', String(motifOpacity));
    root.dataset.theme = theme;
    root.dataset.mode = resolved;
    root.dataset.platform = detectPlatform();
  }, [theme, resolved, animSpeed, motifOpacity]);

  useEffect(() => {
    void applyAppIcon(appIcon);
  }, [appIcon]);

  const handleOpenTransfers = useCallback(() => {
    useVaultStore.getState().openInspector('transfers');
    setPage('gallery');
  }, []);

  const handleOpenIntake = useCallback(() => {
    setPage('links');
  }, []);

  const handleOpenSettings = useCallback(() => {
    setPage('settings');
  }, []);

  return (
    <ThemeProvider theme={{ theme, mode: resolved }}>
      <GlobalStyle />
      <div style={ROOT_STYLE}>
        <Titlebar onOpenTransfers={handleOpenTransfers} />
        <div style={BODY_STYLE}>
          <Sidebar items={navItems} active={page} onNavigate={setPage} />
          <ContentWrap>
            <Content>
              <PageWrap key={page}>
                {page === 'gallery' && (
                  <VaultGalleryPage
                    onOpenIntake={handleOpenIntake}
                    onOpenSettings={handleOpenSettings}
                  />
                )}
                {page === 'links' && <LinksPage />}
                {page === 'downloads' && <DownloadsPage />}
                {page === 'drag' && <DragDropPage />}
                {page === 'search' && <SearchPage />}
                {page === 'audit' && <AuditPage />}
                {page === 'settings' && <SettingsPage />}
              </PageWrap>
            </Content>
            <StatusBar />
          </ContentWrap>
        </div>
      </div>
      <DialogHost />
      <DeeplinkDialog />
    </ThemeProvider>
  );
}

export default App;
