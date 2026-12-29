import { invoke } from '@tauri-apps/api/core';
import { openUrl } from '@tauri-apps/plugin-opener';
import { useTranslation } from 'react-i18next';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type WheelEvent,
} from 'react';
import { createPortal } from 'react-dom';
import styled from 'styled-components';
import {
  Archive,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  File as FileIcon,
  FolderOpen,
  Grid2X2,
  Image as ImageIcon,
  ImageOff,
  List,
  LoaderCircle,
  Minus,
  Plus,
  RotateCcw,
  Store,
  Wrench,
  X,
} from 'lucide-react';
import type { EffectiveItem } from '../store/vaultStore';
import { useEscapeLayer } from '../hooks/useEscapeLayer';
import { repairItems } from '../lib/repair';
import { openItemFolder } from '../lib/itemActions';
import { coverUrl, previewImageUrl } from '../lib/coverUrl';
import { boothItemUrl } from '../lib/booth';
import { formatBytes } from '../lib/format';
import i18n from '../i18n';
import { GhostButton } from './ui';

interface ItemFileEntry {
  name: string;
  path: string;
  size: number;
  modifiedAt: number;
  ext: string;
  isArchive: boolean;
  isImage: boolean;
}

interface AssetTreeNode {
  name: string;
  path: string;
  is_dir: boolean;
  size: number;
  guid: string | null;
  has_preview: boolean;
  is_image: boolean;
  preview_key: string | null;
  children: AssetTreeNode[];
}

interface ArchiveTreePreview {
  format: string;
  total_entries: number;
  truncated: boolean;
  tree: AssetTreeNode[];
  cached_previews: Record<string, string>;
}

const EXIT_MS = 140;
const MIN_ZOOM = 0.25;
const MAX_ZOOM = 6;
const FOCUSABLE = 'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]';

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function cacheKey(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const segments = value.replace(/\\/g, '/').split('/').filter(Boolean);
  if (segments.length < 2) return null;
  const valid = (part: string) =>
    part.length > 0 &&
    part.length <= 128 &&
    !part.includes('..') &&
    /^[a-zA-Z0-9_.-]+$/.test(part);
  const fingerprint = segments[segments.length - 2];
  const filename = segments[segments.length - 1];
  return valid(fingerprint) && valid(filename) ? `${fingerprint}/${filename}` : null;
}

function formatDate(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return i18n.t('common:status.unknown');
  return new Date(seconds * 1000).toLocaleString(i18n.language || 'zh-CN', { hour12: false });
}

const Overlay = styled.div<{ $closing: boolean }>`
  position: fixed;
  inset: 0;
  z-index: var(--bvt-z-lightbox);
  display: grid;
  place-items: center;
  padding: var(--bvt-s5);
  background: color-mix(in srgb, var(--bvt-bg) 68%, transparent);
  backdrop-filter: blur(var(--bvt-glass-blur)) saturate(var(--bvt-glass-sat));
  -webkit-backdrop-filter: blur(var(--bvt-glass-blur)) saturate(var(--bvt-glass-sat));
  animation-name: ${({ $closing }) => $closing ? 'bvtQuickLookFadeOut' : 'bvtQuickLookOverlay'};
  animation-duration: ${({ $closing }) => $closing ? 'calc(140ms / var(--bvt-anim))' : 'calc(180ms / var(--bvt-anim))'};
  &[data-closing='true'] { pointer-events: none; }
  &[data-closing='true'] > section {
    animation: bvtQuickLookOut calc(140ms / var(--bvt-anim)) var(--bvt-ease-out) both;
  }
  @keyframes bvtQuickLookOverlay { from { opacity: 0; } to { opacity: 1; } }
  @keyframes bvtQuickLookFadeOut { from { opacity: 1; } to { opacity: 0; } }
  @keyframes bvtQuickLookOut {
    from { opacity: 1; transform: scale(1) translateY(0); }
    to { opacity: 0; transform: scale(0.96) translateY(8px); }
  }
  html[data-platform='mac'] & {
    background: color-mix(in srgb, var(--bvt-bg) 72%, transparent);
    backdrop-filter: none !important;
    -webkit-backdrop-filter: none !important;
  }
  @supports not (backdrop-filter: blur(1px)) {
    background: color-mix(in srgb, var(--bvt-bg) 96%, transparent);
  }
  @media (prefers-reduced-transparency: reduce), (prefers-contrast: more) {
    background: color-mix(in srgb, var(--bvt-bg) 96%, transparent);
    backdrop-filter: none !important;
    -webkit-backdrop-filter: none !important;
  }
  @media (max-width: 1000px) { padding: var(--bvt-s3); }
`;

const Panel = styled.section`
  display: flex;
  flex-direction: column;
  width: min(1220px, 100%);
  height: min(820px, 100%);
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--bvt-surface);
  border: 1px solid var(--bvt-border);
  border-radius: var(--bvt-radius-overlay);
  box-shadow: var(--bvt-shadow-2);
  animation: bvtQuickLookIn calc(220ms / var(--bvt-anim)) var(--bvt-ease-out) both;
  ${Overlay}[data-closing='true'] > & {
    animation: bvtQuickLookOut calc(140ms / var(--bvt-anim)) var(--bvt-ease-out) both;
  }
  @keyframes bvtQuickLookIn {
    from { opacity: 0; transform: scale(0.96) translateY(8px); }
    to { opacity: 1; transform: scale(1) translateY(0); }
  }
`;

const Header = styled.header`
  display: flex;
  flex: none;
  align-items: center;
  gap: var(--bvt-s3);
  min-height: 72px;
  padding: var(--bvt-s3) var(--bvt-s4);
  border-bottom: 1px solid var(--bvt-border);
`;

const HeaderCover = styled.div`
  flex: none;
  width: 48px;
  height: 48px;
  overflow: hidden;
  border: 1px solid var(--bvt-border);
  border-radius: var(--bvt-radius);
  background: var(--bvt-surface2);
  img { width: 100%; height: 100%; object-fit: cover; }
  > div { min-height: 100%; padding: 0; }
`;

const Heading = styled.div`
  min-width: 160px;
  flex: 1;
  h1 {
    overflow: hidden;
    color: var(--bvt-text);
    font-size: var(--bvt-fz-lg);
    font-weight: 600;
    line-height: 1.45;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  div {
    display: flex;
    align-items: center;
    gap: var(--bvt-s1);
    color: var(--bvt-text3);
    font-size: var(--bvt-fz-sm);
  }
`;

const Actions = styled.div`
  display: flex;
  gap: var(--bvt-s1);
  button { padding: 0 var(--bvt-s2); }
  @media (max-width: 1060px) { .action-label { display: none; } }
`;

const Body = styled.div`
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  flex: 1;
  min-height: 0;
  @media (max-width: 900px) { grid-template-columns: minmax(230px, 0.8fr) minmax(0, 1.2fr); }
`;

const Pane = styled.div`
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  &:first-child { border-right: 1px solid var(--bvt-border); }
`;

const PaneHeader = styled.div`
  display: flex;
  flex: none;
  align-items: center;
  gap: var(--bvt-s2);
  min-height: 44px;
  padding: var(--bvt-s2) var(--bvt-s3);
  color: var(--bvt-text2);
  border-bottom: 1px solid var(--bvt-border2);
  h2 { flex: 1; font-size: var(--bvt-fz-sm); font-weight: 600; }
  span { color: var(--bvt-text3); font-size: var(--bvt-fz-xs); }
`;

const IconButton = styled.button<{ $active?: boolean }>`
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  flex: none;
  padding: 0;
  color: ${({ $active }) => ($active ? 'var(--bvt-accent)' : 'var(--bvt-text2)')};
  background: ${({ $active }) => ($active ? 'var(--bvt-hover)' : 'transparent')};
  border: 1px solid ${({ $active }) => ($active ? 'var(--bvt-border)' : 'transparent')};
  border-radius: var(--bvt-radius);
  cursor: pointer;
  &:hover:not(:disabled) { background: var(--bvt-hover); color: var(--bvt-text); }
  &:disabled { opacity: 0.45; cursor: wait; }
  svg { width: 15px; height: 15px; }
`;

const Scroll = styled.div`
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: var(--bvt-s2);
`;

const FileGrid = styled.div`
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(112px, 1fr));
  gap: var(--bvt-s2);
`;

const FileGridButton = styled.button<{ $active: boolean }>`
  display: flex;
  flex-direction: column;
  min-width: 0;
  overflow: hidden;
  padding: 0;
  text-align: left;
  color: var(--bvt-text);
  background: var(--bvt-surface);
  border: 1px solid ${({ $active }) => ($active ? 'var(--bvt-accent)' : 'var(--bvt-border)')};
  border-radius: var(--bvt-radius-card);
  cursor: pointer;
  &:hover { border-color: var(--bvt-accent); }
  .file-icon {
    display: grid;
    place-items: center;
    aspect-ratio: 1.35;
    overflow: hidden;
    color: var(--bvt-text3);
    background: var(--bvt-surface2);
    svg { width: 28px; height: 28px; }
    img { width: 100%; height: 100%; object-fit: cover; display: block; }
  }
  .file-name {
    overflow: hidden;
    margin: var(--bvt-s2) var(--bvt-s2) 0;
    font-size: var(--bvt-fz-sm);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .file-meta { margin: 0 var(--bvt-s2) var(--bvt-s2); color: var(--bvt-text3); font-size: var(--bvt-fz-xs); }
`;

const FileRows = styled.div`
  display: flex;
  flex-direction: column;
  gap: var(--bvt-s1);
`;

const FileRow = styled.button<{ $active: boolean }>`
  display: grid;
  grid-template-columns: 20px minmax(90px, 1fr) 72px 138px;
  align-items: center;
  gap: var(--bvt-s2);
  width: 100%;
  min-height: 38px;
  padding: var(--bvt-s1) var(--bvt-s2);
  text-align: left;
  color: var(--bvt-text2);
  background: ${({ $active }) => ($active ? 'var(--bvt-sel-bg)' : 'transparent')};
  border: 1px solid ${({ $active }) => ($active ? 'var(--bvt-accent)' : 'transparent')};
  border-radius: var(--bvt-radius);
  cursor: pointer;
  &:hover { background: var(--bvt-hover); }
  svg { width: 16px; height: 16px; color: var(--bvt-text3); }
  .file-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .size, .date { color: var(--bvt-text3); font-size: var(--bvt-fz-xs); white-space: nowrap; }
  @media (max-width: 1100px) {
    grid-template-columns: 20px minmax(80px, 1fr) 64px;
    .date { display: none; }
  }
`;

const Tree = styled.div`
  position: relative;
  min-width: max-content;
  color: var(--bvt-text2);
  font-size: var(--bvt-fz-sm);
`;

const TreeRow = styled.div<{ $depth: number; $selected: boolean }>`
  display: flex;
  align-items: center;
  gap: var(--bvt-s1);
  min-height: 32px;
  padding-left: calc(var(--bvt-s2) + ${({ $depth }) => $depth * 16}px);
  padding-right: var(--bvt-s2);
  border-radius: var(--bvt-radius-sm);
  background: ${({ $selected }) => ($selected ? 'var(--bvt-sel-bg)' : 'transparent')};
  .node-name { overflow: hidden; max-width: 250px; text-overflow: ellipsis; white-space: nowrap; }
  .node-size { margin-left: auto; color: var(--bvt-text3); font-size: var(--bvt-fz-xs); white-space: nowrap; }
  .spacer { width: 22px; flex: none; }
  &:hover { background: var(--bvt-hover); }
`;

const TreeButton = styled.button`
  display: flex;
  align-items: center;
  gap: var(--bvt-s1);
  min-width: 0;
  padding: var(--bvt-s1);
  color: inherit;
  background: none;
  border: 0;
  cursor: pointer;
  svg { width: 14px; height: 14px; flex: none; }
`;

const ExpandButton = styled(IconButton)<{ $open: boolean }>`
  width: 22px;
  height: 22px;
  svg { width: 12px; height: 12px; transition: transform calc(150ms / var(--bvt-anim)) var(--bvt-ease-out); }
  ${({ $open }) => $open && 'svg { transform: rotate(90deg); }'}
`;

const Thumb = styled.div`
  position: relative;
  width: 32px;
  height: 32px;
  flex: none;
  overflow: hidden;
  background: var(--bvt-surface2);
  border: 1px solid var(--bvt-border2);
  border-radius: var(--bvt-radius-sm);
  img { width: 100%; height: 100%; object-fit: cover; }
  svg { position: absolute; inset: 6px; width: 18px; height: 18px; color: var(--bvt-text3); }
`;

const State = styled.div`
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--bvt-s2);
  min-height: 100px;
  padding: var(--bvt-s5);
  color: var(--bvt-text3);
  text-align: center;
  font-size: var(--bvt-fz-sm);
  line-height: 1.7;
  svg { width: 24px; height: 24px; }
  .spin { animation: bvtQuickLookSpin 1s linear infinite; }
  @keyframes bvtQuickLookSpin { to { transform: rotate(360deg); } }
`;

const Notice = styled.div`
  margin: var(--bvt-s2) var(--bvt-s2) 0;
  padding: var(--bvt-s2);
  color: var(--bvt-text2);
  background: var(--bvt-warn-l);
  border: 1px solid var(--bvt-border);
  border-radius: var(--bvt-radius);
  font-size: var(--bvt-fz-xs);
`;

const InlineError = styled.div`
  display: flex;
  align-items: center;
  gap: var(--bvt-s2);
  margin: var(--bvt-s2);
  padding: var(--bvt-s2);
  color: var(--bvt-danger);
  background: var(--bvt-danger-l);
  border: 1px solid var(--bvt-border);
  border-radius: var(--bvt-radius);
  font-size: var(--bvt-fz-xs);
  span { flex: 1; overflow-wrap: anywhere; }
`;

const PreviewArea = styled.div<{ $checker: boolean }>`
  position: relative;
  display: grid;
  place-items: center;
  flex: 1;
  min-height: 180px;
  overflow: hidden;
  margin: var(--bvt-s2);
  border: 1px solid var(--bvt-border);
  border-radius: var(--bvt-radius-card);
  background-color: ${({ $checker }) => ($checker ? 'var(--bvt-surface)' : 'var(--bvt-surface2)')};
  ${({ $checker }) => $checker && `
    background-image:
      linear-gradient(45deg, var(--bvt-surface2) 25%, transparent 25%),
      linear-gradient(-45deg, var(--bvt-surface2) 25%, transparent 25%),
      linear-gradient(45deg, transparent 75%, var(--bvt-surface2) 75%),
      linear-gradient(-45deg, transparent 75%, var(--bvt-surface2) 75%);
    background-size: 20px 20px;
    background-position: 0 0, 0 10px, 10px -10px, -10px 0;
  `}
  img { display: block; max-width: 92%; max-height: 92%; object-fit: contain; user-select: none; }
`;

const NESTED_ARCHIVE_RE = /\.(unitypackage|zip)$/i;

function isNestedArchiveName(name: string): boolean {
  return NESTED_ARCHIVE_RE.test(name);
}

const NestedBar = styled.div`
  display: flex;
  align-items: center;
  gap: var(--bvt-s2);
  padding: var(--bvt-s1) var(--bvt-s2);
  border-bottom: 1px solid var(--bvt-border2);
  background: var(--bvt-surface2);
  font-size: var(--bvt-fz-xs);
  color: var(--bvt-text2);
  .nested-name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
`;

const NestedHint = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 2px;
  color: var(--bvt-accent);
  font-size: var(--bvt-fz-xs);
  white-space: nowrap;
  svg { width: 12px; height: 12px; }
`;

const TextPreview = styled.pre`
  margin: 0;
  padding: var(--bvt-s3);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: var(--bvt-fz-xs);
  line-height: 1.55;
  color: var(--bvt-text);
  white-space: pre-wrap;
  word-break: break-word;
  overflow-wrap: anywhere;
`;

type ItemFilePreview =
  | { kind: 'image'; mime: string; bytes: number[] }
  | { kind: 'text'; text: string; truncated: boolean }
  | { kind: 'unsupported' };

const TEXT_EXT_RE = /\.(txt|md|json|csv|ya?ml|xml|ini|log|toml|cs|shader|cginc|hlsl)$/i;

type ArchiveTextPreview = {
  text: string;
  truncated: boolean;
};

function isTextFileName(name: string): boolean {
  return TEXT_EXT_RE.test(name);
}

const PreviewTools = styled.div`
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--bvt-s1);
  flex: none;
  padding: 0 var(--bvt-s2) var(--bvt-s2);
  color: var(--bvt-text3);
  font-size: var(--bvt-fz-xs);
  span { min-width: 42px; text-align: center; }
`;

function AssetImage({
  imageKey,
  cached,
  alt,
  onVisible,
  onActivate,
}: {
  imageKey: string;
  cached: boolean;
  alt: string;
  onVisible: (imageKey: string) => Promise<string>;
  onActivate: () => void;
}) {
  const { t } = useTranslation('gallery');
  const hostRef = useRef<HTMLButtonElement>(null);
  const [visible, setVisible] = useState(cached);
  const [src, setSrc] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (cached || visible) return;
    const host = hostRef.current;
    if (!host || typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: '100px' },
    );
    observer.observe(host);
    return () => observer.disconnect();
  }, [cached, visible]);

  useEffect(() => {
    if (!visible) return;
    let live = true;
    setLoading(true);
    setError('');
    void onVisible(imageKey)
      .then((key) => {
        if (live) setSrc(previewImageUrl(key));
      })
      .catch((err) => {
        if (live) setError(messageOf(err));
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => { live = false; };
  }, [imageKey, onVisible, visible]);

  return (
    <TreeButton
      ref={hostRef}
      type="button"
      title={error ? `${alt}：${error}` : t('quickLook.previewLabel', { name: alt })}
      aria-label={
        loading
          ? t('quickLook.extractingLabel', { name: alt })
          : t('quickLook.previewLabel', { name: alt })
      }
      onClick={onActivate}
    >
      <Thumb>
        {src && !error ? (
          <img
            src={src}
            alt=""
            loading="lazy"
            decoding="async"
            onError={() => setError(t('quickLook.imageDecodeFailed'))}
          />
        ) : loading ? (
          <LoaderCircle className="spin" aria-hidden />
        ) : (
          <ImageIcon aria-hidden />
        )}
      </Thumb>
      {error && <span className="node-size">{t('quickLook.unavailable')}</span>}
    </TreeButton>
  );
}

function TreeNode({
  node,
  depth,
  expanded,
  onToggle,
  selectedPath,
  onSelect,
  cachedPreviews,
  onVisible,
  onPreview,
  allowNestedDrill,
  onDrillNested,
}: {
  node: AssetTreeNode;
  depth: number;
  expanded: Set<string>;
  onToggle: (path: string) => void;
  selectedPath: string | null;
  onSelect: (node: AssetTreeNode) => void;
  cachedPreviews: Record<string, string>;
  onVisible: (imageKey: string) => Promise<string>;
  onPreview: (node: AssetTreeNode) => void;
  allowNestedDrill: boolean;
  onDrillNested: (node: AssetTreeNode) => void;
}) {
  const { t } = useTranslation('gallery');
  const open = expanded.has(node.path);
  const imageKey = node.preview_key;
  const isNestedArchive = allowNestedDrill && !node.is_dir && isNestedArchiveName(node.name);
  return (
    <>
      <TreeRow $depth={depth} $selected={selectedPath === node.path}>
        {node.is_dir ? (
          <ExpandButton
            type="button"
            $open={open}
            aria-label={
              open
                ? t('quickLook.collapseNode', { name: node.name })
                : t('quickLook.expandNode', { name: node.name })
            }
            aria-expanded={open}
            onClick={() => onToggle(node.path)}
          >
            <ChevronRight aria-hidden />
          </ExpandButton>
        ) : <span className="spacer" />}
        <TreeButton
          type="button"
          onClick={() => {
            if (node.is_dir) onToggle(node.path);
            else if (isNestedArchive) onDrillNested(node);
            else onSelect(node);
          }}
          title={isNestedArchive ? `${node.path} · ${t('quickLook.openNestedArchive')}` : node.path}
        >
          {node.is_dir ? (
            <FolderOpen aria-hidden />
          ) : isNestedArchive ? (
            <Archive aria-hidden />
          ) : imageKey ? (
            <ImageIcon aria-hidden />
          ) : (
            <FileIcon aria-hidden />
          )}
          <span className="node-name">{node.name}</span>
          {isNestedArchive && (
            <NestedHint>
              <span>{t('quickLook.nestedArchiveHint')}</span>
              <ChevronRight aria-hidden />
            </NestedHint>
          )}
        </TreeButton>
        {!node.is_dir && imageKey && (
          <AssetImage
            imageKey={imageKey}
            cached={Boolean(cacheKey(cachedPreviews[imageKey]))}
            alt={node.name}
            onVisible={onVisible}
            onActivate={() => onPreview(node)}
          />
        )}
        {!node.is_dir && node.size > 0 && <span className="node-size">{formatBytes(node.size)}</span>}
      </TreeRow>
      {node.is_dir && open && node.children.map((child) => (
        <TreeNode key={child.path} node={child} depth={depth + 1} expanded={expanded} onToggle={onToggle} selectedPath={selectedPath} onSelect={onSelect} cachedPreviews={cachedPreviews} onVisible={onVisible} onPreview={onPreview} allowNestedDrill={allowNestedDrill} onDrillNested={onDrillNested} />
      ))}
    </>
  );
}

function LargePreview({ node, url }: { node: AssetTreeNode; url: string }) {
  const { t } = useTranslation('gallery');
  const [zoom, setZoom] = useState(1);
  const [checker, setChecker] = useState(true);
  const [failed, setFailed] = useState(false);
  const clampZoom = (value: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value));
  const onWheel = (event: WheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    setZoom((value) => clampZoom(value * (event.deltaY < 0 ? 1.15 : 1 / 1.15)));
  };

  return (
    <>
      <PreviewArea
        $checker={checker}
        onWheel={onWheel}
        aria-label={t('quickLook.largePreviewAria', { name: node.name })}
      >
        {failed ? (
          <State><ImageOff aria-hidden /><span>{t('quickLook.previewFailed')}</span></State>
        ) : (
          <img
            src={url}
            alt={node.name}
            draggable={false}
            style={{ transform: `scale(${zoom})` }}
            onError={() => setFailed(true)}
          />
        )}
      </PreviewArea>
      <PreviewTools>
        <IconButton type="button" aria-label={t('quickLook.zoomOut')} disabled={zoom <= MIN_ZOOM} onClick={() => setZoom((v) => clampZoom(v / 1.25))}><Minus /></IconButton>
        <span>{Math.round(zoom * 100)}%</span>
        <IconButton type="button" aria-label={t('quickLook.zoomIn')} disabled={zoom >= MAX_ZOOM} onClick={() => setZoom((v) => clampZoom(v * 1.25))}><Plus /></IconButton>
        <IconButton type="button" aria-label={t('quickLook.zoomReset')} onClick={() => setZoom(1)}><RotateCcw /></IconButton>
        <GhostButton type="button" aria-pressed={checker} onClick={() => setChecker((v) => !v)}>
          {checker ? t('quickLook.checkerHide') : t('quickLook.checkerShow')}
        </GhostButton>
      </PreviewTools>
    </>
  );
}

export function QuickLook({ item, base, onClose }: { item: EffectiveItem; base: string; onClose: () => void }) {
  const { t } = useTranslation(['gallery', 'common']);
  const rootRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const [closing, setClosing] = useState(false);
  const [files, setFiles] = useState<ItemFileEntry[]>([]);
  const [filesError, setFilesError] = useState('');
  const [loadingFiles, setLoadingFiles] = useState(true);
  const [filesVersion, setFilesVersion] = useState(0);
  const [fileMode, setFileMode] = useState<'grid' | 'list'>('grid');
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [tree, setTree] = useState<ArchiveTreePreview | null>(null);
  const [treeError, setTreeError] = useState('');
  const [loadingTree, setLoadingTree] = useState(false);
  const [treeVersion, setTreeVersion] = useState(0);
  const [nestedEntryPath, setNestedEntryPath] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [previewNode, setPreviewNode] = useState<AssetTreeNode | null>(null);
  const [previewUrl, setPreviewUrl] = useState('');
  const [previewText, setPreviewText] = useState<ArchiveTextPreview | null>(null);
  const [previewError, setPreviewError] = useState('');
  const [loosePreview, setLoosePreview] = useState<{
    kind: 'idle' | 'loading' | 'image' | 'text' | 'unsupported' | 'error';
    url?: string;
    text?: string;
    truncated?: boolean;
    error?: string;
  }>({ kind: 'idle' });
  const [looseVersion, setLooseVersion] = useState(0);
  const [actionError, setActionError] = useState('');
  const [coverFailed, setCoverFailed] = useState(false);
  const loadedPreviews = useRef(new Map<string, string>());
  const previewQueue = useRef(Promise.resolve());
  const onCloseRef = useRef(onClose);
  const closingRef = useRef(false);
  const closeTimerRef = useRef<number | null>(null);
  const previewRequestRef = useRef(0);
  const imageRequestRef = useRef(0);
  const archiveRef = useRef('');
  const nestedRef = useRef<string | null>(null);
  onCloseRef.current = onClose;

  const requestClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    setClosing(true);
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    closeTimerRef.current = window.setTimeout(() => onCloseRef.current(), reduced ? 80 : EXIT_MS);
  }, []);

  useEscapeLayer('lightbox', true, requestClose);

  useEffect(() => () => {
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
  }, []);

  useLayoutEffect(() => {
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeRef.current?.focus();
    return () => {
      const opener = openerRef.current;
      if (opener?.isConnected) opener.focus();
    };
  }, []);

  useEffect(() => {
    if (closing) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (document.querySelector('[data-bvt-modal="true"], .driver-active') || event.defaultPrevented) return;
      if (event.key === ' ') {
        const target = event.target;
        if (target instanceof HTMLElement && target.closest('input, textarea, select, [contenteditable="true"]')) return;
        event.preventDefault();
        requestClose();
        return;
      }
      if (event.key !== 'Tab') return;
      const root = rootRef.current;
      const focusables = Array.from(root?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])
        .filter((element) => element.getClientRects().length > 0 && element.getAttribute('aria-hidden') !== 'true');
      if (focusables.length === 0) {
        event.preventDefault();
        root?.focus();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (!root?.contains(document.activeElement)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [closing, requestClose]);

  const itemPath = `${base.replace(/[\\/]+$/, '')}/${item.meta.dir_rel.split('/').filter(Boolean).join('/')}`;
  const selectedFile = files.find((file) => file.path === selectedPath) ?? null;
  const isLoosePreviewable = Boolean(
    selectedFile && !selectedFile.isArchive && (selectedFile.isImage || isTextFileName(selectedFile.name)),
  );

  useEffect(() => {
    let live = true;
    let objectUrl = '';
    if (!selectedFile || selectedFile.isArchive) {
      setLoosePreview({ kind: 'idle' });
      return () => {};
    }
    if (!isLoosePreviewable) {
      setLoosePreview({ kind: 'unsupported' });
      return () => {};
    }
    setLoosePreview({ kind: 'loading' });
    void invoke<ItemFilePreview>('read_item_file_preview', { filePath: selectedFile.path })
      .then((res) => {
        if (!live) return;
        if (res.kind === 'image') {
          const blob = new Blob([new Uint8Array(res.bytes)], { type: res.mime });
          objectUrl = URL.createObjectURL(blob);
          setLoosePreview({ kind: 'image', url: objectUrl });
        } else if (res.kind === 'text') {
          setLoosePreview({ kind: 'text', text: res.text, truncated: res.truncated });
        } else {
          setLoosePreview({ kind: 'unsupported' });
        }
      })
      .catch((err) => {
        if (live) setLoosePreview({ kind: 'error', error: messageOf(err) });
      });
    return () => {
      live = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [isLoosePreviewable, looseVersion, selectedFile]);

  useEffect(() => {
    let live = true;
    setLoadingFiles(true);
    setFilesError('');
    void invoke<ItemFileEntry[]>('list_item_files', { dirPath: itemPath })
      .then((result) => {
        if (!live) return;
        setFiles(result);
        const archive = result.find((file) => file.isArchive);
        setSelectedPath(archive?.path ?? result[0]?.path ?? null);
      })
      .catch((err) => { if (live) setFilesError(messageOf(err)); })
      .finally(() => { if (live) setLoadingFiles(false); });
    return () => { live = false; };
  }, [filesVersion, itemPath]);

  useEffect(() => {
    setNestedEntryPath(null);
  }, [selectedFile?.path]);

  useEffect(() => {
    imageRequestRef.current += 1;
    previewRequestRef.current += 1;
    archiveRef.current = selectedFile?.isArchive ? selectedFile.path : '';
    nestedRef.current = nestedEntryPath;
    previewQueue.current = Promise.resolve();
    setTree(null);
    setTreeError('');
    setPreviewNode(null);
    setPreviewUrl('');
    setPreviewText(null);
    setPreviewError('');
    loadedPreviews.current.clear();
    if (!selectedFile?.isArchive) return;
    let live = true;
    setLoadingTree(true);
    setExpanded(new Set());
    const request = imageRequestRef.current;
    const req = nestedEntryPath
      ? invoke<ArchiveTreePreview>('preview_nested_archive_tree', {
          archivePath: selectedFile.path,
          entryPath: nestedEntryPath,
        })
      : invoke<ArchiveTreePreview>('preview_archive_tree', { archivePath: selectedFile.path });
    void req
      .then((result) => {
        if (!live || request !== imageRequestRef.current) return;
        setTree(result);
        setExpanded(new Set(result.tree.filter((node) => node.is_dir).map((node) => node.path)));
      })
      .catch((err) => { if (live) setTreeError(messageOf(err)); })
      .finally(() => { if (live && request === imageRequestRef.current) setLoadingTree(false); });
    return () => { live = false; };
  }, [nestedEntryPath, selectedFile?.isArchive, selectedFile?.path, treeVersion]);

  const loadImage = useCallback((imageKey: string, expectedArchive = archiveRef.current, expectedNested = nestedRef.current): Promise<string> => {
    const cached = cacheKey(tree?.cached_previews[imageKey]);
    const known = loadedPreviews.current.get(imageKey) ?? cached;
    if (known) return Promise.resolve(known);
    if (expectedArchive !== archiveRef.current || expectedNested !== nestedRef.current) {
      return Promise.reject(new Error(i18n.t('gallery:quickLook.archiveSwitched')));
    }
    const task = previewQueue.current.then(async () => {
      const existing = loadedPreviews.current.get(imageKey);
      if (existing) return existing;
      if (expectedArchive !== archiveRef.current || expectedNested !== nestedRef.current) {
        throw new Error(i18n.t('gallery:quickLook.archiveSwitched'));
      }
      const relativeKey = expectedNested
        ? await invoke<string>('extract_nested_archive_preview_image', {
            archivePath: expectedArchive,
            entryPath: expectedNested,
            key: imageKey,
          })
        : await invoke<string>('extract_archive_preview_image', {
            archivePath: expectedArchive,
            key: imageKey,
          });
      const safeKey = cacheKey(relativeKey);
      if (!safeKey) throw new Error(i18n.t('gallery:quickLook.badCacheKey'));
      if (expectedArchive === archiveRef.current && expectedNested === nestedRef.current) {
        loadedPreviews.current.set(imageKey, safeKey);
      }
      return safeKey;
    });
    previewQueue.current = task.then(() => undefined, () => undefined);
    return task;
  }, [tree]);

  const showPreview = useCallback(async (node: AssetTreeNode) => {
    if (!node.preview_key) return;
    setPreviewNode(node);
    setPreviewUrl('');
    setPreviewText(null);
    setPreviewError('');
    const request = ++previewRequestRef.current;
    const expectedArchive = archiveRef.current;
    try {
      const key = await loadImage(node.preview_key);
      if (request === previewRequestRef.current && expectedArchive === archiveRef.current) {
        setPreviewUrl(previewImageUrl(key));
      }
    } catch (err) {
      if (request === previewRequestRef.current && expectedArchive === archiveRef.current) {
        setPreviewError(messageOf(err));
      }
    }
  }, [loadImage]);

  const showTextPreview = useCallback(async (node: AssetTreeNode) => {
    if (!archiveRef.current) return;
    setPreviewNode(node);
    setPreviewUrl('');
    setPreviewText(null);
    setPreviewError('');
    const request = ++previewRequestRef.current;
    const expectedArchive = archiveRef.current;
    const expectedNested = nestedRef.current;
    try {
      const res = await invoke<ArchiveTextPreview>('read_archive_text_preview', {
        archivePath: expectedArchive,
        entryPath: expectedNested,
        key: node.guid ? `${node.guid}/asset` : node.path,
      });
      if (
        request === previewRequestRef.current &&
        expectedArchive === archiveRef.current &&
        expectedNested === nestedRef.current
      ) {
        setPreviewText(res);
      }
    } catch (err) {
      if (
        request === previewRequestRef.current &&
        expectedArchive === archiveRef.current &&
        expectedNested === nestedRef.current
      ) {
        setPreviewError(messageOf(err));
      }
    }
  }, []);

  const toggleNode = (path: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const openBooth = () => {
    setActionError('');
    void openUrl(boothItemUrl(item.meta.item_id)).catch((err) =>
      setActionError(t('gallery:quickLook.openBoothFailed', { error: messageOf(err) })),
    );
  };

  const repair = () => {
    setActionError('');
    void repairItems([item]);
  };

  let content: ReactNode;
  if (loadingFiles) {
    content = <State role="status"><LoaderCircle className="spin" /><span>{t('gallery:quickLook.loadingFiles')}</span></State>;
  } else if (filesError) {
    content = (
      <State role="alert">
        <span>{filesError}</span>
        <GhostButton type="button" onClick={() => setFilesVersion((v) => v + 1)}><RotateCcw />{t('common:actions.retry')}</GhostButton>
      </State>
    );
  } else if (files.length === 0) {
    content = <State><FileIcon /><span>{t('gallery:quickLook.emptyFiles')}</span></State>;
  } else if (fileMode === 'grid') {
    content = (
      <FileGrid>
        {files.map((file) => {
          const showCoverThumb =
            file.name.toLowerCase() === 'cover.jpg' && item.meta.has_cover && !coverFailed;
          return (
            <FileGridButton key={file.path} type="button" $active={selectedPath === file.path} onClick={() => setSelectedPath(file.path)} title={file.name}>
              <span className="file-icon">
                {showCoverThumb ? (
                  <img src={coverUrl(item.meta.item_id, item.meta.modified_at)} alt="" />
                ) : file.isArchive ? (
                  <Archive />
                ) : file.isImage ? (
                  <ImageIcon />
                ) : (
                  <FileIcon />
                )}
              </span>
              <span className="file-name">{file.name}</span>
              <span className="file-meta" title={formatDate(file.modifiedAt)}>{formatBytes(file.size)} · {formatDate(file.modifiedAt)}</span>
            </FileGridButton>
          );
        })}
      </FileGrid>
    );
  } else {
    content = (
      <FileRows>
        {files.map((file) => (
          <FileRow key={file.path} type="button" $active={selectedPath === file.path} onClick={() => setSelectedPath(file.path)} title={file.name}>
            {file.isArchive ? <Archive /> : file.isImage ? <ImageIcon /> : <FileIcon />}
            <span className="file-name">{file.name}</span>
            <span className="size">{formatBytes(file.size)}</span>
            <span className="date">{formatDate(file.modifiedAt)}</span>
          </FileRow>
        ))}
      </FileRows>
    );
  }

  return createPortal(
    <Overlay $closing={closing} data-bvt-lightbox="true" data-bvt-quick-look="true" data-closing={closing} onMouseDown={(event) => { if (event.target === event.currentTarget) requestClose(); }}>
      <Panel ref={rootRef} role="dialog" aria-modal="true" aria-labelledby="quick-look-title" tabIndex={-1}>
        <Header>
          <HeaderCover>
            {item.meta.has_cover && !coverFailed ? (
              <img src={coverUrl(item.meta.item_id, item.meta.modified_at)} alt="" onError={() => setCoverFailed(true)} />
            ) : <State><ImageOff aria-label={t('gallery:quickLook.noCover')} /></State>}
          </HeaderCover>
          <Heading>
            <h1 id="quick-look-title" title={item.meta.title || item.meta.item_id}>{item.meta.title || item.meta.item_id}</h1>
            <div><Store size={13} aria-hidden /><span>{item.meta.shop_name || t('common:status.unknownShop')} · #{item.meta.item_id}</span></div>
          </Heading>
          <Actions>
            <GhostButton type="button" onClick={() => void openItemFolder(item)}><FolderOpen /><span className="action-label">{t('gallery:quickLook.openFolder')}</span></GhostButton>
            <GhostButton type="button" onClick={openBooth}><ExternalLink /><span className="action-label">{t('gallery:quickLook.boothPage')}</span></GhostButton>
            <GhostButton type="button" onClick={repair}><Wrench /><span className="action-label">{t('gallery:quickLook.repairIcon')}</span></GhostButton>
            <IconButton ref={closeRef} type="button" aria-label={t('gallery:quickLook.closeAria')} title={t('gallery:quickLook.closeTitle')} onClick={requestClose}><X /></IconButton>
          </Actions>
        </Header>
        {actionError && <InlineError role="alert"><span>{actionError}</span><IconButton type="button" aria-label={t('gallery:quickLook.closeErrorAria')} onClick={() => setActionError('')}><X /></IconButton></InlineError>}
        <Body>
          <Pane>
            <PaneHeader>
              <h2>{t('gallery:quickLook.filesTitle')}</h2><span>{t('gallery:quickLook.filesCount', { count: files.length })}</span>
              <IconButton type="button" $active={fileMode === 'grid'} aria-label={t('gallery:quickLook.gridViewAria')} aria-pressed={fileMode === 'grid'} onClick={() => setFileMode('grid')}><Grid2X2 /></IconButton>
              <IconButton type="button" $active={fileMode === 'list'} aria-label={t('gallery:quickLook.listViewAria')} aria-pressed={fileMode === 'list'} onClick={() => setFileMode('list')}><List /></IconButton>
            </PaneHeader>
            <Scroll>{content}</Scroll>
          </Pane>
          <Pane>
            <PaneHeader>
              <h2>
                {selectedFile && !selectedFile.isArchive
                  ? t('gallery:quickLook.filePreviewTitle')
                  : t('gallery:quickLook.assetsTitle')}
              </h2>
              {selectedFile && !selectedFile.isArchive ? (
                <span title={selectedFile.name}>{selectedFile.name}</span>
              ) : tree ? (
                <span title={tree.truncated ? t('gallery:quickLook.entriesTruncatedTitle') : undefined}>
                  {tree.truncated
                    ? t('gallery:quickLook.entriesCountTruncated', { count: tree.total_entries })
                    : t('gallery:quickLook.entriesCount', { count: tree.total_entries })}
                </span>
              ) : null}
              {selectedFile?.isArchive && <IconButton type="button" aria-label={t('gallery:quickLook.reloadArchive')} title={t('gallery:quickLook.reloadArchive')} disabled={loadingTree} onClick={() => setTreeVersion((v) => v + 1)}><RotateCcw /></IconButton>}
            </PaneHeader>
            {!selectedFile ? (
              <State><Archive /><span>{t('gallery:quickLook.selectArchiveHint')}</span></State>
            ) : !selectedFile.isArchive ? (
              loosePreview.kind === 'loading' ? (
                <State role="status"><LoaderCircle className="spin" /><span>{t('gallery:quickLook.loadingFilePreview')}</span></State>
              ) : loosePreview.kind === 'error' ? (
                <State role="alert">
                  <span>{loosePreview.error}</span>
                  <GhostButton type="button" onClick={() => setLooseVersion((v) => v + 1)}><RotateCcw />{t('common:actions.retry')}</GhostButton>
                </State>
              ) : loosePreview.kind === 'image' && loosePreview.url ? (
                <LargePreview
                  key={selectedFile.path}
                  node={{
                    path: selectedFile.path,
                    name: selectedFile.name,
                    is_dir: false,
                    size: selectedFile.size,
                    guid: null,
                    has_preview: true,
                    is_image: true,
                    preview_key: null,
                    children: [],
                  }}
                  url={loosePreview.url}
                />
              ) : loosePreview.kind === 'text' ? (
                <Scroll>
                  {loosePreview.truncated && <Notice>{t('gallery:quickLook.textTruncatedNotice')}</Notice>}
                  <TextPreview>{loosePreview.text ?? ''}</TextPreview>
                </Scroll>
              ) : (
                <State><FileIcon /><span>{selectedFile.name}<br />{t('gallery:quickLook.unsupportedFile')}</span></State>
              )
            ) : (
              <>
                {nestedEntryPath && (
                  <NestedBar>
                    <GhostButton type="button" onClick={() => setNestedEntryPath(null)}>
                      <ChevronLeft size={14} aria-hidden />
                      {t('gallery:quickLook.backToOuterArchive')}
                    </GhostButton>
                    <span className="nested-name" title={nestedEntryPath}>
                      {nestedEntryPath.split(/[\\/]/).pop() ?? nestedEntryPath}
                    </span>
                  </NestedBar>
                )}
                <Scroll>
                  {loadingTree ? (
                    <State role="status"><LoaderCircle className="spin" /><span style={{ whiteSpace: 'pre-line' }}>{t('gallery:quickLook.loadingTree')}</span></State>
                  ) : treeError ? (
                    <State role="alert"><span>{treeError}</span><GhostButton type="button" onClick={() => setTreeVersion((v) => v + 1)}><RotateCcw />{t('common:actions.retry')}</GhostButton></State>
                  ) : tree && tree.tree.length > 0 ? (
                    <>
                      {tree.truncated && <Notice>{t('gallery:quickLook.truncatedNotice')}</Notice>}
                      <Tree>
                        {tree.tree.map((node) => (
                          <TreeNode
                            key={node.path}
                            node={node}
                            depth={0}
                            expanded={expanded}
                            onToggle={toggleNode}
                            selectedPath={previewNode?.path ?? null}
                            onSelect={(selected) => {
                              if (!selected.is_dir && isTextFileName(selected.name)) {
                                void showTextPreview(selected);
                              } else if (selected.preview_key) {
                                void showPreview(selected);
                              }
                            }}
                            cachedPreviews={tree.cached_previews}
                            onVisible={loadImage}
                            onPreview={(selected) => void showPreview(selected)}
                            allowNestedDrill={Boolean(!nestedEntryPath && selectedFile.name.toLowerCase().endsWith('.zip'))}
                            onDrillNested={(selected) => setNestedEntryPath(selected.path)}
                          />
                        ))}
                      </Tree>
                    </>
                  ) : <State><Archive /><span>{t('gallery:quickLook.emptyTree')}</span></State>}
                </Scroll>
                {previewNode && (
                  <>
                    <PaneHeader>
                      <h2 title={previewNode.path}>{t('gallery:quickLook.previewTitle', { name: previewNode.name })}</h2>
                      <IconButton
                        type="button"
                        aria-label={t('gallery:quickLook.closePreview')}
                        onClick={() => { setPreviewNode(null); setPreviewUrl(''); setPreviewText(null); setPreviewError(''); }}
                      >
                        <X />
                      </IconButton>
                    </PaneHeader>
                    {previewError ? (
                      <State role="alert">
                        <span>{previewError}</span>
                        <GhostButton
                          type="button"
                          onClick={() => {
                            if (isTextFileName(previewNode.name) && !previewNode.preview_key) {
                              void showTextPreview(previewNode);
                            } else {
                              void showPreview(previewNode);
                            }
                          }}
                        >
                          <RotateCcw />{t('common:actions.retry')}
                        </GhostButton>
                      </State>
                    ) : previewText ? (
                      <Scroll>
                        {previewText.truncated && <Notice>{t('gallery:quickLook.textTruncatedNotice')}</Notice>}
                        <TextPreview>{previewText.text}</TextPreview>
                      </Scroll>
                    ) : previewUrl ? (
                      <LargePreview key={`${selectedFile.path}:${nestedEntryPath ?? ''}:${previewNode.path}`} node={previewNode} url={previewUrl} />
                    ) : <State role="status"><LoaderCircle className="spin" /><span>{isTextFileName(previewNode.name) && !previewNode.preview_key ? t('gallery:quickLook.loadingFilePreview') : t('gallery:quickLook.extractingPreview')}</span></State>}
                  </>
                )}
              </>
            )}
          </Pane>
        </Body>
      </Panel>
    </Overlay>,
    document.body,
  );
}
