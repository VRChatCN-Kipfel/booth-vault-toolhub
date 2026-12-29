import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import styled from 'styled-components';
import { FileArchive, FolderInput, LoaderCircle } from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import i18n from '../i18n';
import { useAppConfigStore } from '../store/appConfigStore';
import { useDeeplinkStore, type DeeplinkNotice } from '../store/deeplinkStore';
import { useUiStore, type IntakeScanRow } from '../store/uiStore';

interface PasteInspection {
  recognized: boolean;
  itemText?: string;
  item_text?: string;
  shop?: string | null;
  deeplinkNotices?: DeeplinkNotice[];
  deeplink_notices?: DeeplinkNotice[];
  errors?: string[];
}

interface DropPreview {
  signature: string;
  paths: string[];
  rows: IntakeScanRow[];
  scanning: boolean;
  error: string;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable ||
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.tagName === 'SELECT'
  );
}

function hasBlockingLayer(): boolean {
  return Boolean(
    useDeeplinkStore.getState().queue.length > 0 ||
      document.querySelector(
        '[role="dialog"], [data-bvt-lightbox], [data-bvt-onboarding], .driver-layer, .driver-popover',
      ),
  );
}

function pathSignature(paths: string[]): string {
  return JSON.stringify(paths);
}

const Overlay = styled.div<{ $visible: boolean }>`
  position: fixed;
  inset: 0;
  z-index: var(--bvt-z-dropzone, 90);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--bvt-s5);
  pointer-events: none;
  opacity: ${({ $visible }) => ($visible ? 1 : 0)};
  border: 0;
  transition: opacity calc(100ms / var(--bvt-anim)) var(--bvt-ease-out);
  animation: bvtGlobalDropOverlayIn calc(140ms / var(--bvt-anim)) var(--bvt-ease-out) both;
  @keyframes bvtGlobalDropOverlayIn {
    from { opacity: 0; }
    to { opacity: 1; }
  }
`;

const DropFrame = styled.div`
  width: min(720px, 100%);
  min-height: min(440px, 70vh);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--bvt-s4);
  padding: var(--bvt-s6);
  border: 2px dashed color-mix(in srgb, var(--bvt-accent) 68%, transparent);
  border-radius: var(--bvt-radius-overlay);
  background: color-mix(in srgb, var(--bvt-surface) 46%, transparent);
  color: var(--bvt-text);
  text-align: center;
  animation: bvtGlobalDropFrameIn calc(140ms / var(--bvt-anim)) var(--bvt-ease-out) both;
  @keyframes bvtGlobalDropFrameIn {
    from { transform: scale(1.015); }
    to { transform: scale(1); }
  }
  .glyph {
    width: 40px;
    height: 40px;
    color: var(--bvt-accent);
  }
  .spin { animation: bvtIntakeSpin 1.2s linear infinite; }
  @keyframes bvtIntakeSpin { to { transform: rotate(360deg); } }
`;

const DropTitle = styled.div`
  max-width: 52ch;
  font-size: var(--bvt-fz-title);
  font-family: var(--bvt-serif);
  font-weight: 600;
  line-height: 1.5;
`;

const DropHint = styled.div`
  max-width: 58ch;
  color: var(--bvt-text2);
  font-size: var(--bvt-fz-sm);
  line-height: 1.75;
`;

export function GlobalIntake() {
  const { t } = useTranslation(['tasks', 'common']);
  const boothRoot = useAppConfigStore((s) => s.boothRoot);
  const stageIntakePaths = useUiStore((s) => s.stageIntakePaths);
  const sendToLinks = useUiStore((s) => s.sendToLinks);
  const enqueueDeeplinks = useDeeplinkStore((s) => s.enqueue);
  const setStatus = useUiStore((s) => s.setStatus);
  const [preview, setPreview] = useState<DropPreview | null>(null);
  const [visible, setVisible] = useState(false);
  const generation = useRef(0);
  const exitTimer = useRef<number | null>(null);
  const activeScan = useRef<{
    signature: string;
    paths: string[];
    promise: Promise<IntakeScanRow[]>;
  } | null>(null);
  const pasteRunning = useRef(false);

  const hidePreview = useCallback(() => {
    setVisible(false);
    if (exitTimer.current !== null) window.clearTimeout(exitTimer.current);
    exitTimer.current = window.setTimeout(() => {
      exitTimer.current = null;
      setPreview(null);
    }, 100);
  }, []);

  const inspectPaths = useCallback(
    (paths: string[], request: number): Promise<IntakeScanRow[]> =>
      invoke<{ items: IntakeScanRow[] }>('intake_scan', {
        dirs: paths,
        out: boothRoot || null,
      }).then((result) => {
        const rows = result.items ?? [];
        if (generation.current === request) {
          setPreview({
            signature: pathSignature(paths),
            paths,
            rows,
            scanning: false,
            error: '',
          });
        }
        return rows;
      }),
    [boothRoot],
  );

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;

    const begin = (paths: string[]) => {
      if (paths.length === 0 || hasBlockingLayer()) return;
      if (exitTimer.current !== null) {
        window.clearTimeout(exitTimer.current);
        exitTimer.current = null;
      }
      const request = ++generation.current;
      const signature = pathSignature(paths);
      setPreview({ signature, paths, rows: [], scanning: true, error: '' });
      setVisible(true);
      const promise = inspectPaths(paths, request).catch((error) => {
        if (generation.current === request) {
          setPreview((current) =>
            current?.signature === signature
              ? { ...current, scanning: false, error: String(error) }
              : current,
          );
        }
        throw error;
      });
      activeScan.current = { signature, paths, promise };
      void promise.catch(() => undefined);
    };

    const finish = async (paths: string[]) => {
      if (paths.length === 0 || hasBlockingLayer()) {
        generation.current += 1;
        activeScan.current = null;
        hidePreview();
        return;
      }
      const signature = pathSignature(paths);
      const pending = activeScan.current;
      const scanningPaths = pending && pending.signature !== signature ? pending.paths : paths;
      const promise = pending && pending.signature === signature
        ? pending.promise
        : inspectPaths(paths, generation.current);
      generation.current += 1;
      activeScan.current = null;
      hidePreview();
      try {
        const rows = await promise;
        if (disposed || hasBlockingLayer()) return;
        const pendingLinks = useUiStore.getState().pendingDownloadInput;
        useUiStore.setState({ pendingIntakePaths: null, pendingSearchPaths: [] });
        stageIntakePaths(scanningPaths, { paths: scanningPaths, rows });
        useUiStore.setState({ pendingDownloadInput: pendingLinks });
      } catch {
        if (disposed || hasBlockingLayer()) return;
        stageIntakePaths(paths);
      }
    };

    void getCurrentWebview()
      .onDragDropEvent((event) => {
        if (event.payload.type === 'enter') begin(event.payload.paths);
        else if (event.payload.type === 'drop') void finish(event.payload.paths);
        else if (event.payload.type === 'leave') {
          generation.current += 1;
          activeScan.current = null;
          hidePreview();
        }
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => undefined);

    return () => {
      disposed = true;
      generation.current += 1;
      activeScan.current = null;
      if (exitTimer.current !== null) window.clearTimeout(exitTimer.current);
      if (unlisten) unlisten();
    };
  }, [hidePreview, inspectPaths, stageIntakePaths]);

  useEffect(() => {
    const onPaste = (event: KeyboardEvent) => {
      if (
        event.isComposing ||
        event.defaultPrevented ||
        event.altKey ||
        !(event.ctrlKey || event.metaKey) ||
        event.key.toLowerCase() !== 'v' ||
        event.repeat ||
        isEditableTarget(event.target) ||
        hasBlockingLayer() ||
        pasteRunning.current
      ) {
        return;
      }
      event.preventDefault();
      pasteRunning.current = true;
      void (async () => {
        try {
          const text = await navigator.clipboard.readText();
          if (!text.trim() || hasBlockingLayer()) return;
          const result = await invoke<PasteInspection>('inspect_intake_paste', { text });
          if (!result.recognized || hasBlockingLayer()) return;
          const notices = result.deeplinkNotices ?? result.deeplink_notices ?? [];
          if (notices.length > 0) enqueueDeeplinks(notices);
          const itemText = result.itemText ?? result.item_text ?? '';
          const shop = result.shop ?? '';
          if (itemText || shop) {
            useUiStore.setState({ pendingIntakePaths: null, pendingSearchPaths: [] });
            sendToLinks({ text: itemText, shop });
          }
          const sep = i18n.resolvedLanguage?.startsWith('en') ? '; ' : '；';
          if (result.errors?.length) setStatus(result.errors.join(sep));
          else if (itemText || shop) setStatus(i18n.t('tasks:globalIntake.pasteRecognized'));
        } catch (error) {
          setStatus(i18n.t('tasks:globalIntake.pasteFailed', { error: String(error) }));
        } finally {
          pasteRunning.current = false;
        }
      })();
    };
    window.addEventListener('keydown', onPaste);
    return () => window.removeEventListener('keydown', onPaste);
  }, [enqueueDeeplinks, sendToLinks, setStatus]);

  if (!preview) return null;
  const withId = preview.rows.filter((row) => row.kind === 'with-id').length;
  const byName = preview.rows.filter((row) => row.kind === 'search-by-name').length;
  const other = preview.rows.length - withId - byName;
  const title = preview.scanning
    ? t('tasks:globalIntake.scanningTitle', { count: preview.paths.length })
    : t('tasks:globalIntake.readyTitle', { total: preview.rows.length, withId, byName });

  return createPortal(
    <Overlay className="bvt-glass" $visible={visible} role="status" aria-live="polite">
      <DropFrame key={preview.signature}>
        {preview.scanning ? (
          <LoaderCircle className="glyph spin" aria-hidden />
        ) : (
          <FolderInput className="glyph" aria-hidden />
        )}
        <DropTitle>{title}</DropTitle>
        <DropHint>
          {preview.error
            ? t('tasks:globalIntake.errorHint', { error: preview.error })
            : other > 0
              ? t('tasks:globalIntake.otherHint', { count: other })
              : t('tasks:globalIntake.defaultHint')}
        </DropHint>
        <FileArchive size={20} color="var(--bvt-text3)" aria-hidden />
      </DropFrame>
    </Overlay>,
    document.body,
  );
}
