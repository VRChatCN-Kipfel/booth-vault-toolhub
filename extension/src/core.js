(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module && module.exports) {
    module.exports = api;
  } else {
    root.__BVT_CORE__ = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const SCHEME = 'booth-vault-toolhub';
  const SCHEME_PREFIX = 'booth-vault-toolhub://deeplink?url=';
  const MAX_SCHEME_URL_LENGTH = 2048;
  const REQUIRED_CLIENT = 'booth-library-manager';
  const DROPDOWN_SELECTOR = '[data-dropdown-items]';
  const INJECTED_ATTR = 'data-bvt-injected';
  const ACTION_BAR_ATTR = 'data-bvt-action-bar';
  const DOWNLOADABLE_ID_ATTR = 'data-bvt-downloadable-id';
  const LAUNCH_DEBOUNCE_MS = 1500;
  const COPY_FEEDBACK_MS = 1800;

  const CONTROL_OR_WHITESPACE_RE = /[\u0000-\u001f\u007f\s]/;
  const DOWNLOADABLE_PATH_RE = /^\/downloadables\/([0-9]+)\/deeplink$/;
  const NAMED_ENTITIES = {
    quot: '"',
    apos: "'",
    amp: '&',
    lt: '<',
    gt: '>',
  };

  function decodeHtmlEntities(input) {
    if (typeof input !== 'string') {
      return '';
    }
    return input.replace(/&(?:#x([0-9a-fA-F]+)|#([0-9]+)|(quot|apos|amp|lt|gt));/g, function (match, hex, dec, named) {
      if (named) {
        return NAMED_ENTITIES[named];
      }
      const code = hex ? parseInt(hex, 16) : parseInt(dec, 10);
      if (Number.isInteger(code) && code >= 0x20 && code <= 0x7e) {
        return String.fromCharCode(code);
      }
      return match;
    });
  }

  function parseDropdownItems(raw) {
    if (typeof raw !== 'string') {
      return [];
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      return [];
    }

    let parsed = null;
    try {
      parsed = JSON.parse(trimmed);
    } catch (_) {
      if (trimmed.includes('&')) {
        try {
          parsed = JSON.parse(decodeHtmlEntities(trimmed));
        } catch (__) {
          return [];
        }
      } else {
        return [];
      }
    }

    if (!Array.isArray(parsed)) {
      return [];
    }

    return parsed.filter(function (entry) {
      return entry !== null && typeof entry === 'object' && !Array.isArray(entry);
    });
  }

  function validateBoothDeeplinkUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
      return { ok: false, reason: 'empty_url' };
    }

    // WHATWG URL parser silently strips \r/\n/\t, so reject control chars and whitespace before parsing.
    if (CONTROL_OR_WHITESPACE_RE.test(rawUrl)) {
      return { ok: false, reason: 'invalid_characters' };
    }

    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch (_) {
      return { ok: false, reason: 'malformed_url' };
    }

    if (parsed.protocol !== 'https:') {
      return { ok: false, reason: 'invalid_protocol' };
    }

    if (parsed.username !== '' || parsed.password !== '' || parsed.port !== '') {
      return { ok: false, reason: 'invalid_authority' };
    }

    if (parsed.hostname !== 'booth.pm') {
      return { ok: false, reason: 'invalid_host' };
    }

    if (parsed.hash !== '') {
      return { ok: false, reason: 'unexpected_fragment' };
    }

    const pathMatch = DOWNLOADABLE_PATH_RE.exec(parsed.pathname);
    if (!pathMatch) {
      return { ok: false, reason: 'invalid_path' };
    }

    // E1-7 contract: BOOTH returns 400 when client is missing; preserve client=booth-library-manager verbatim.
    const clients = parsed.searchParams.getAll('client');
    if (clients.length !== 1 || clients[0] !== REQUIRED_CLIENT) {
      return { ok: false, reason: 'invalid_client' };
    }

    const variationId = parsed.searchParams.get('variation_id');
    return {
      ok: true,
      url: rawUrl,
      downloadableId: pathMatch[1],
      variationId: variationId && /^[0-9]+$/.test(variationId) ? variationId : null,
    };
  }

  function buildSchemeUrl(httpsDeeplink) {
    const validated = validateBoothDeeplinkUrl(httpsDeeplink);
    if (!validated.ok) {
      return { ok: false, reason: validated.reason };
    }

    const schemeUrl = SCHEME_PREFIX + encodeURIComponent(validated.url);
    if (schemeUrl.length > MAX_SCHEME_URL_LENGTH) {
      return { ok: false, reason: 'exceeds_max_length' };
    }

    return {
      ok: true,
      schemeUrl: schemeUrl,
      httpsDeeplink: validated.url,
      downloadableId: validated.downloadableId,
      variationId: validated.variationId,
    };
  }

  function parseSchemeUrl(schemeUrl) {
    if (typeof schemeUrl !== 'string' || schemeUrl.length === 0) {
      return { ok: false, reason: 'empty_scheme_url' };
    }
    if (schemeUrl.length > MAX_SCHEME_URL_LENGTH) {
      return { ok: false, reason: 'exceeds_max_length' };
    }
    if (CONTROL_OR_WHITESPACE_RE.test(schemeUrl)) {
      return { ok: false, reason: 'invalid_characters' };
    }
    if (!schemeUrl.startsWith(SCHEME_PREFIX)) {
      return { ok: false, reason: 'invalid_scheme_prefix' };
    }

    const encodedPart = schemeUrl.slice(SCHEME_PREFIX.length);
    if (!encodedPart || encodedPart.includes('&') || encodedPart.includes('#')) {
      return { ok: false, reason: 'unexpected_query_or_fragment' };
    }

    let decoded;
    try {
      decoded = decodeURIComponent(encodedPart);
    } catch (_) {
      return { ok: false, reason: 'invalid_percent_encoding' };
    }

    const validated = validateBoothDeeplinkUrl(decoded);
    if (!validated.ok) {
      return { ok: false, reason: validated.reason };
    }

    return {
      ok: true,
      httpsDeeplink: validated.url,
      downloadableId: validated.downloadableId,
      variationId: validated.variationId,
    };
  }

  function extractValidDeeplinks(rawAttribute) {
    const items = parseDropdownItems(rawAttribute);
    const seen = new Set();
    const results = [];

    for (let i = 0; i < items.length; i += 1) {
      const candidate = items[i].deeplinkDownloadableUrl;
      const built = buildSchemeUrl(candidate);
      if (!built.ok) {
        continue;
      }
      if (seen.has(built.httpsDeeplink)) {
        continue;
      }
      seen.add(built.httpsDeeplink);
      results.push({
        schemeUrl: built.schemeUrl,
        httpsDeeplink: built.httpsDeeplink,
        downloadableId: built.downloadableId,
        variationId: built.variationId,
      });
    }

    return results;
  }

  function redactDeeplinkForLog(rawUrl) {
    const validated = validateBoothDeeplinkUrl(rawUrl);
    if (!validated.ok) {
      return '<redacted>';
    }
    return 'https://booth.pm/downloadables/<id>/deeplink?client=' + REQUIRED_CLIENT;
  }

  function createActionBar(doc, entry, options) {
    const opts = options || {};
    const nowFn = typeof opts.now === 'function' ? opts.now : Date.now;
    const setTimeoutFn = typeof opts.setTimeout === 'function' ? opts.setTimeout : setTimeout;
    const copyTextFn = typeof opts.copyText === 'function' ? opts.copyText : null;
    const debounceMs = typeof opts.debounceMs === 'number' ? opts.debounceMs : LAUNCH_DEBOUNCE_MS;
    const copyFeedbackMs = typeof opts.copyFeedbackMs === 'number' ? opts.copyFeedbackMs : COPY_FEEDBACK_MS;

    const bar = doc.createElement('div');
    bar.className = 'bvt-action-bar';
    bar.setAttribute(ACTION_BAR_ATTR, '1');
    bar.setAttribute(DOWNLOADABLE_ID_ATTR, entry.downloadableId);

    // Native <a href> preserves the synchronous user gesture required by custom protocol handlers.
    const launchLink = doc.createElement('a');
    launchLink.className = 'bvt-launch-btn';
    launchLink.setAttribute('href', entry.schemeUrl);
    launchLink.setAttribute('rel', 'noopener noreferrer');
    launchLink.setAttribute(
      'title',
      '使用 BOOTH Vault Toolhub（非官方工具）打开此单文件下载链接'
    );

    const badge = doc.createElement('span');
    badge.className = 'bvt-badge';
    badge.setAttribute('aria-hidden', 'true');
    badge.textContent = 'BVT';

    const label = doc.createElement('span');
    label.className = 'bvt-label';
    label.textContent = 'BOOTH Vault Toolhub 下载';

    const unofficialTag = doc.createElement('span');
    unofficialTag.className = 'bvt-unofficial';
    unofficialTag.textContent = '非官方';

    launchLink.appendChild(badge);
    launchLink.appendChild(label);
    launchLink.appendChild(unofficialTag);

    let lastLaunchAt = -Infinity;
    launchLink.addEventListener('click', function (event) {
      const current = nowFn();
      if (current - lastLaunchAt < debounceMs) {
        if (event && typeof event.preventDefault === 'function') {
          event.preventDefault();
        }
        return;
      }
      lastLaunchAt = current;
      if (launchLink.classList && typeof launchLink.classList.add === 'function') {
        launchLink.classList.add('bvt-launch-btn--launched');
      }
      launchLink.setAttribute('aria-busy', 'true');
      label.textContent = '已唤起 Toolhub…';
      setTimeoutFn(function () {
        if (launchLink.classList && typeof launchLink.classList.remove === 'function') {
          launchLink.classList.remove('bvt-launch-btn--launched');
        }
        launchLink.setAttribute('aria-busy', 'false');
        label.textContent = 'BOOTH Vault Toolhub 下载';
      }, debounceMs);
    });

    const copyBtn = doc.createElement('button');
    copyBtn.className = 'bvt-copy-btn';
    copyBtn.setAttribute('type', 'button');
    copyBtn.setAttribute(
      'title',
      '复制此文件的 BOOTH deeplink 链接（未注册协议时可手动粘贴到 CLI / GUI）'
    );
    copyBtn.setAttribute('aria-label', '复制 deeplink 链接');
    copyBtn.textContent = '复制链接';

    let copyBusy = false;
    copyBtn.addEventListener('click', function (event) {
      if (event && typeof event.preventDefault === 'function') {
        event.preventDefault();
      }
      if (copyBusy) {
        return;
      }
      copyBusy = true;

      const setCopyResult = function (ok) {
        copyBtn.textContent = ok ? '已复制' : '复制失败';
        if (copyBtn.classList && typeof copyBtn.classList.add === 'function') {
          copyBtn.classList.add(ok ? 'bvt-copy-btn--copied' : 'bvt-copy-btn--error');
        }
        setTimeoutFn(function () {
          copyBtn.textContent = '复制链接';
          if (copyBtn.classList && typeof copyBtn.classList.remove === 'function') {
            copyBtn.classList.remove('bvt-copy-btn--copied');
            copyBtn.classList.remove('bvt-copy-btn--error');
          }
          copyBusy = false;
        }, copyFeedbackMs);
      };

      const doCopy = copyTextFn
        ? Promise.resolve().then(function () {
            return copyTextFn(entry.httpsDeeplink);
          })
        : typeof navigator !== 'undefined' &&
          navigator.clipboard &&
          typeof navigator.clipboard.writeText === 'function'
        ? navigator.clipboard.writeText(entry.httpsDeeplink)
        : Promise.reject(new Error('clipboard_unavailable'));

      doCopy.then(
        function () {
          setCopyResult(true);
        },
        function () {
          setCopyResult(false);
        }
      );
    });

    bar.appendChild(launchLink);
    bar.appendChild(copyBtn);
    return bar;
  }

  function hasAdjacentActionBar(container) {
    const next =
      container &&
      (container.nextElementSibling !== undefined
        ? container.nextElementSibling
        : container.nextSibling);
    return Boolean(
      next &&
        typeof next.getAttribute === 'function' &&
        next.getAttribute(ACTION_BAR_ATTR) === '1'
    );
  }

  function injectForContainer(doc, container, options) {
    if (!container || !container.parentNode || typeof container.getAttribute !== 'function') {
      return { injected: 0, skipped: true };
    }

    if (container.getAttribute(INJECTED_ATTR) === '1' && hasAdjacentActionBar(container)) {
      return { injected: 0, skipped: true };
    }

    const raw = container.getAttribute('data-dropdown-items');
    const entries = extractValidDeeplinks(raw);
    if (entries.length === 0) {
      return { injected: 0, skipped: false };
    }

    // Insert as a sibling immediately after the container without wrapping or mutating official controls.
    let anchor = container;
    for (let i = 0; i < entries.length; i += 1) {
      const bar = createActionBar(doc, entries[i], options);
      container.parentNode.insertBefore(bar, anchor.nextSibling);
      anchor = bar;
    }

    container.setAttribute(INJECTED_ATTR, '1');
    return { injected: entries.length, skipped: false };
  }

  function scanAndInject(doc, options) {
    if (!doc || typeof doc.querySelectorAll !== 'function') {
      return { containersScanned: 0, buttonsInjected: 0 };
    }

    const containers = doc.querySelectorAll(DROPDOWN_SELECTOR);
    let buttonsInjected = 0;

    for (let i = 0; i < containers.length; i += 1) {
      try {
        const res = injectForContainer(doc, containers[i], options);
        buttonsInjected += res.injected;
      } catch (_) {
        // Fail closed on unexpected DOM mutations without breaking host page.
      }
    }

    return {
      containersScanned: containers.length,
      buttonsInjected: buttonsInjected,
    };
  }

  return {
    SCHEME: SCHEME,
    SCHEME_PREFIX: SCHEME_PREFIX,
    MAX_SCHEME_URL_LENGTH: MAX_SCHEME_URL_LENGTH,
    REQUIRED_CLIENT: REQUIRED_CLIENT,
    DROPDOWN_SELECTOR: DROPDOWN_SELECTOR,
    INJECTED_ATTR: INJECTED_ATTR,
    ACTION_BAR_ATTR: ACTION_BAR_ATTR,
    DOWNLOADABLE_ID_ATTR: DOWNLOADABLE_ID_ATTR,
    LAUNCH_DEBOUNCE_MS: LAUNCH_DEBOUNCE_MS,
    COPY_FEEDBACK_MS: COPY_FEEDBACK_MS,
    decodeHtmlEntities: decodeHtmlEntities,
    parseDropdownItems: parseDropdownItems,
    validateBoothDeeplinkUrl: validateBoothDeeplinkUrl,
    buildSchemeUrl: buildSchemeUrl,
    parseSchemeUrl: parseSchemeUrl,
    extractValidDeeplinks: extractValidDeeplinks,
    redactDeeplinkForLog: redactDeeplinkForLog,
    createActionBar: createActionBar,
    injectForContainer: injectForContainer,
    scanAndInject: scanAndInject,
  };
});
