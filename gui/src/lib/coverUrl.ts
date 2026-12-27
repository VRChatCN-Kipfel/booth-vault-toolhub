import { platform } from './platform';

const COVER_SCHEME = 'booth-vault-toolhub-cover';

// Tauri custom URI scheme origin diverges by platform (WebView2 uses http://<scheme>.localhost).
function coverOrigin(): string {
  return platform() === 'win'
    ? `http://${COVER_SCHEME}.localhost`
    : `${COVER_SCHEME}://localhost`;
}

export function coverUrl(itemId: string): string {
  return `${coverOrigin()}/${encodeURIComponent(itemId)}`;
}

export function previewImageUrl(relKey: string): string {
  const clean = relKey.replace(/^\/+/, '');
  return `${coverOrigin()}/preview/${clean}`;
}
