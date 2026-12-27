import { platform } from './platform';

const COVER_SCHEME = 'booth-vault-toolhub-cover';

// Tauri custom URI scheme origin diverges by platform (WebView2 uses http://<scheme>.localhost).
function coverOrigin(): string {
  return platform() === 'win'
    ? `http://${COVER_SCHEME}.localhost`
    : `${COVER_SCHEME}://localhost`;
}

export function coverUrl(itemId: string, version?: number): string {
  const base = `${coverOrigin()}/${encodeURIComponent(itemId)}`;
  return version && version > 0 ? `${base}?v=${version}` : base;
}

export function previewImageUrl(relKey: string): string {
  const clean = relKey.replace(/^\/+/, '');
  return `${coverOrigin()}/preview/${clean}`;
}
