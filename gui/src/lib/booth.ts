import i18n from '../i18n';

export function extractBoothId(raw: string): string | null {
  const trimmed = raw.trim();
  if (/^\d{5,}$/.test(trimmed)) return trimmed;
  const m = trimmed.match(/(?<!\d)(\d{7,})(?!\d)/);
  return m ? m[1] : null;
}

export function hasFileProductId(path: string): boolean {
  return /(?<!\d)\d{7,}(?!\d)/.test(path);
}

export function boothItemUrl(id: string): string {
  return `https://booth.pm/ja/items/${id}`;
}

export function formatPrice(price: number): string {
  return price === 0 ? i18n.t('tasks:task.priceFree') : `¥${price}`;
}

export function badgeKind(status: string): 'ok' | 'run' | 'wait' | 'warn' | 'err' {
  if (status === 'err' || status === 'error') return 'err';
  if (status === 'run') return 'run';
  if (
    status === 'warn' ||
    status === 'exists' ||
    status === 'mismatch' ||
    status === 'ambiguous'
  ) {
    return 'warn';
  }
  if (status === 'ok') return 'ok';
  return 'wait';
}

export function badgeLabel(status: string): string {
  switch (status) {
    case 'exists':
      return i18n.t('tasks:task.badge.exists');
    case 'mismatch':
      return i18n.t('tasks:task.badge.mismatch');
    case 'ambiguous':
      return i18n.t('tasks:task.badge.ambiguous');
    case 'err':
    case 'error':
      return i18n.t('tasks:task.badge.err');
    case 'ok':
      return i18n.t('tasks:task.badge.ok');
    case 'run':
      return i18n.t('tasks:task.badge.run');
    case 'warn':
      return i18n.t('tasks:task.badge.warn');
    default:
      return status;
  }
}
