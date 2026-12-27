export type Platform = 'mac' | 'win' | 'linux';

let cachedPlatform: Platform | null = null;

/** 三端平台单一事实源；配合 App 写入的 html[data-platform] 分流。 */
export function detectPlatform(): Platform {
  if (cachedPlatform !== null) return cachedPlatform;
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  if (/Mac|Macintosh/i.test(ua)) {
    cachedPlatform = 'mac';
  } else if (/Windows/i.test(ua)) {
    cachedPlatform = 'win';
  } else {
    cachedPlatform = 'linux';
  }
  return cachedPlatform;
}

export function platform(): Platform {
  return detectPlatform();
}

export function isLinux(): boolean {
  return platform() === 'linux';
}
