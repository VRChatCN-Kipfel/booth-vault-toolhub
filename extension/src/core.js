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
  const HANDOFF_PREFIX = 'booth-vault-toolhub://handoff?';
  const PING_PREFIX = 'booth-vault-toolhub://ping?';
  const PING_PARAM = 'bvt_ping';
  const PING_BANNER_ATTR = 'data-bvt-ping-banner';
  const MAX_SCHEME_URL_LENGTH = 2048;
  const MAX_HANDOFF_URL_LENGTH = 4096;
  const MAX_PING_URL_LENGTH = 512;
  const REQUIRED_CLIENT = 'booth-library-manager';
  const DROPDOWN_SELECTOR = '[data-dropdown-items]';
  const ACTION_BAR_ATTR = 'data-bvt-action-bar';
  const SPLIT_PILL_ATTR = 'data-bvt-split-pill';
  const DOWNLOADABLE_ID_ATTR = 'data-bvt-downloadable-id';
  const LAUNCH_DEBOUNCE_MS = 1500;
  const COPY_FEEDBACK_MS = 1800;
  const COPY_ERROR_FEEDBACK_MS = 2500;
  const PING_CLEAN_URL_DELAY_MS = 1500;
  const CLIENT_VERSION_RE = /^\d+(\.\d+){0,3}$/;
  const CLIENT_HANDLER_RE = /^[A-Za-z0-9 ._-]{1,32}$/;
  const PING_NONCE_RE = /^[0-9a-f]{16,64}$/;
  const VALID_CLIENT_KINDS = ['chromium', 'firefox', 'userscript'];

  const MESSAGES = {
    zh: {
      splitMain: 'BOOTH Vault Toolhub',
      splitAction: '本地下载',
      standaloneLabel: 'BOOTH Vault Toolhub 下载',
      unofficial: '非官方',
      exchanging: '正在获取直链…',
      loginRequired: '请先登录 BOOTH',
      launching: '已发送唤起请求…',
      launchTitle: '使用 BOOTH Vault Toolhub（非官方工具）打开此单文件下载链接',
      copyLabel: '复制链接',
      copyOnlyLabel: '复制 Toolhub 链接',
      copyTitle: '复制此文件的 BOOTH deeplink 链接（未注册协议时可手动粘贴到 CLI / GUI）',
      copyAriaLabel: '复制 deeplink 链接',
      copied: '已复制',
      copyError: '复制失败，请检查剪贴板权限',
      pingTitle: 'BOOTH Vault Toolhub 连通测试',
      pingTriggerBtn: '重新唤起桌面端',
      pingNote: '已向桌面端发送连通测试；若浏览器未自动弹窗，请点击上方按钮。确认后可关闭此页。',
      pingCloseAria: '关闭连通测试提示',
      clientChromium: 'Chromium 扩展',
      clientFirefox: 'Firefox 扩展',
      clientUserscript: '油猴脚本',
    },
    ja: {
      splitMain: 'BOOTH Vault Toolhub',
      splitAction: 'ローカルDL',
      standaloneLabel: 'BOOTH Vault Toolhub でDL',
      unofficial: '非公式',
      exchanging: '直リンク取得中…',
      loginRequired: 'BOOTH にログインしてください',
      launching: '起動リクエスト送信中…',
      launchTitle: 'BOOTH Vault Toolhub（非公式ツール）でこの単一ファイルのダウンロードリンクを開きます',
      copyLabel: 'リンクをコピー',
      copyOnlyLabel: 'Toolhub リンクをコピー',
      copyTitle: 'このファイルの BOOTH deeplink をコピー（プロトコル未登録時は CLI / GUI に手動貼り付け可）',
      copyAriaLabel: 'deeplink リンクをコピー',
      copied: 'コピー済み',
      copyError: 'コピー失敗：クリップボード権限を確認してください',
      pingTitle: 'BOOTH Vault Toolhub 接続テスト',
      pingTriggerBtn: 'デスクトップを再起動',
      pingNote: 'デスクトップアプリへ接続テストを送信しました。自動で確認ダイアログが出ない場合は上のボタンを押してください。確認後はこのタブを閉じて構いません。',
      pingCloseAria: '接続テスト通知を閉じる',
      clientChromium: 'Chromium 拡張機能',
      clientFirefox: 'Firefox 拡張機能',
      clientUserscript: 'ユーザースクリプト',
    },
    en: {
      splitMain: 'BOOTH Vault Toolhub',
      splitAction: 'Local DL',
      standaloneLabel: 'Download in Toolhub',
      unofficial: 'Unofficial',
      exchanging: 'Fetching link…',
      loginRequired: 'Sign in to BOOTH first',
      launching: 'Launch requested…',
      launchTitle: 'Open this single-file download link in BOOTH Vault Toolhub (unofficial tool)',
      copyLabel: 'Copy link',
      copyOnlyLabel: 'Copy Toolhub link',
      copyTitle: 'Copy this BOOTH deeplink URL (paste manually into CLI / GUI if protocol is not registered)',
      copyAriaLabel: 'Copy deeplink URL',
      copied: 'Copied',
      copyError: 'Copy failed — check clipboard permission',
      pingTitle: 'BOOTH Vault Toolhub Connectivity Test',
      pingTriggerBtn: 'Launch Desktop App',
      pingNote: 'Connectivity test sent to the desktop app. If your browser did not prompt automatically, click the button above. You may close this tab once confirmed.',
      pingCloseAria: 'Dismiss connectivity test banner',
      clientChromium: 'Chromium Extension',
      clientFirefox: 'Firefox Extension',
      clientUserscript: 'Userscript',
    },
  };

  function normalizeLocale(tag) {
    if (typeof tag !== 'string') {
      return null;
    }
    const lower = tag.trim().toLowerCase().replace(/_/g, '-');
    if (!lower) {
      return null;
    }
    if (lower === 'zh' || lower.startsWith('zh-')) {
      return 'zh';
    }
    if (lower === 'ja' || lower.startsWith('ja-')) {
      return 'ja';
    }
    if (lower === 'en' || lower.startsWith('en-')) {
      return 'en';
    }
    return null;
  }

  function getExtensionUiLanguage() {
    try {
      if (typeof chrome !== 'undefined' && chrome && chrome.i18n && typeof chrome.i18n.getUILanguage === 'function') {
        const lang = chrome.i18n.getUILanguage();
        if (lang) {
          return lang;
        }
      }
    } catch (_) {
      // Ignore unavailable extension i18n API in isolated tests.
    }
    try {
      if (typeof browser !== 'undefined' && browser && browser.i18n && typeof browser.i18n.getUILanguage === 'function') {
        const lang = browser.i18n.getUILanguage();
        if (lang) {
          return lang;
        }
      }
    } catch (_) {
      // Ignore unavailable browser i18n API in isolated tests.
    }
    return null;
  }

  function resolveLocale(doc, options) {
    const opts = options || {};
    const explicit = normalizeLocale(opts.locale);
    if (explicit) {
      return explicit;
    }

    if (opts.uiLanguage !== undefined) {
      const injectedUi = normalizeLocale(opts.uiLanguage);
      if (injectedUi) {
        return injectedUi;
      }
    } else {
      const extUiLang = normalizeLocale(getExtensionUiLanguage());
      if (extUiLang) {
        return extUiLang;
      }
      if (typeof navigator !== 'undefined' && navigator && typeof navigator.language === 'string') {
        const navLang = normalizeLocale(navigator.language);
        if (navLang) {
          return navLang;
        }
      }
    }

    if (doc && doc.documentElement) {
      const rawHtmlLang =
        (typeof doc.documentElement.lang === 'string' && doc.documentElement.lang) ||
        (typeof doc.documentElement.getAttribute === 'function'
          ? doc.documentElement.getAttribute('lang')
          : '');
      const htmlLang = normalizeLocale(rawHtmlLang);
      if (htmlLang) {
        return htmlLang;
      }
    }

    const pathname =
      typeof opts.pathname === 'string'
        ? opts.pathname
        : doc && doc.location && typeof doc.location.pathname === 'string'
        ? doc.location.pathname
        : '';
    const pathMatch = /^\/(zh-cn|zh-tw|ja|en)(?:\/|$)/i.exec(pathname);
    if (pathMatch) {
      const fromPath = normalizeLocale(pathMatch[1]);
      if (fromPath) {
        return fromPath;
      }
    }

    return 'en';
  }

  function getMessages(doc, options) {
    return MESSAGES[resolveLocale(doc, options)];
  }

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

  function isValidDownloadCdnHost(host) {
    if (typeof host !== 'string') {
      return false;
    }
    const lower = host.replace(/\.$/, '').toLowerCase();
    if (!lower.endsWith('.booth.pm') || lower.length <= '.booth.pm'.length) {
      return false;
    }
    const labels = lower.split('.');
    for (let i = 0; i < labels.length; i += 1) {
      const label = labels[i];
      if (!label || label.startsWith('-') || label.endsWith('-') || !/^[a-z0-9-]+$/.test(label)) {
        return false;
      }
    }
    return true;
  }

  function buildToolHandoffFromLocation(rawLocation) {
    if (typeof rawLocation !== 'string' || !rawLocation.trim()) {
      return { status: 'fallback' };
    }
    const trimmed = rawLocation.trim();
    if (trimmed === '/users/sign_in' || trimmed.startsWith('/users/sign_in?')) {
      return { status: 'login_required' };
    }
    if (CONTROL_OR_WHITESPACE_RE.test(trimmed)) {
      return { status: 'fallback' };
    }

    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch (_) {
      return { status: 'fallback' };
    }

    if (
      parsed.protocol === 'https:' &&
      parsed.hostname === 'booth.pm' &&
      (parsed.pathname === '/users/sign_in' || parsed.pathname.startsWith('/users/sign_in/'))
    ) {
      return { status: 'login_required' };
    }

    if (parsed.protocol !== 'booth-library-manager:') {
      return { status: 'fallback' };
    }
    if (parsed.username !== '' || parsed.password !== '' || parsed.port !== '') {
      return { status: 'fallback' };
    }
    if (parsed.hostname.toLowerCase() !== 'item-import') {
      return { status: 'fallback' };
    }
    if (parsed.pathname !== '' && parsed.pathname !== '/') {
      return { status: 'fallback' };
    }

    const dlurl = parsed.searchParams.get('dlurl');
    if (!dlurl || CONTROL_OR_WHITESPACE_RE.test(dlurl)) {
      return { status: 'fallback' };
    }
    let dlParsed;
    try {
      dlParsed = new URL(dlurl);
    } catch (_) {
      return { status: 'fallback' };
    }
    if (
      dlParsed.protocol !== 'https:' ||
      dlParsed.username !== '' ||
      dlParsed.password !== '' ||
      dlParsed.port !== '' ||
      !isValidDownloadCdnHost(dlParsed.hostname)
    ) {
      return { status: 'fallback' };
    }

    const whitelist = ['dlurl', 'downloadable_filename', 'item_id', 'variation_id', 'order_id'];
    const outParams = new URLSearchParams();
    for (let i = 0; i < whitelist.length; i += 1) {
      const key = whitelist[i];
      const val = parsed.searchParams.get(key);
      if (val !== null && val !== '') {
        outParams.set(key, val);
      }
    }

    const handoffUrl = HANDOFF_PREFIX + outParams.toString();
    if (handoffUrl.length > MAX_HANDOFF_URL_LENGTH || CONTROL_OR_WHITESPACE_RE.test(handoffUrl)) {
      return { status: 'fallback' };
    }

    return { status: 'handoff', handoffUrl: handoffUrl };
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

  function sanitizeClientVersion(raw) {
    if (typeof raw !== 'string') {
      return null;
    }
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 32 || !CLIENT_VERSION_RE.test(trimmed)) {
      return null;
    }
    const parts = trimmed.split('.');
    for (let i = 0; i < parts.length; i += 1) {
      const value = Number(parts[i]);
      if (!Number.isInteger(value) || value < 0 || value > 65535) {
        return null;
      }
    }
    return trimmed;
  }

  function sanitizeClientHandler(raw) {
    if (typeof raw !== 'string') {
      return null;
    }
    const trimmed = raw.trim();
    if (!trimmed || !CLIENT_HANDLER_RE.test(trimmed)) {
      return null;
    }
    return trimmed;
  }

  function normalizeClientIdentity(info) {
    if (!info || typeof info !== 'object') {
      return null;
    }
    const rawKind = typeof info.kind === 'string' ? info.kind.trim().toLowerCase() : '';
    if (VALID_CLIENT_KINDS.indexOf(rawKind) === -1) {
      return null;
    }
    return {
      kind: rawKind,
      version: sanitizeClientVersion(info.version),
      handler: sanitizeClientHandler(info.handler),
    };
  }

  function detectBrowserHandler(userAgent, userAgentData) {
    if (userAgentData && Array.isArray(userAgentData.brands)) {
      var brandRules = [
        { re: /microsoft\s+edge/i, name: 'Edge' },
        { re: /^opera$/i, name: 'Opera' },
        { re: /^vivaldi$/i, name: 'Vivaldi' },
        { re: /google\s+chrome/i, name: 'Chrome' },
      ];
      for (let r = 0; r < brandRules.length; r += 1) {
        for (let i = 0; i < userAgentData.brands.length; i += 1) {
          const entry = userAgentData.brands[i];
          const brand = entry && typeof entry.brand === 'string' ? entry.brand : '';
          if (brandRules[r].re.test(brand)) {
            const rawVer = entry && typeof entry.version === 'string' ? entry.version.trim() : '';
            const major = /^\d+/.exec(rawVer);
            return major ? brandRules[r].name + ' ' + major[0] : brandRules[r].name;
          }
        }
      }
    }
    if (typeof userAgent !== 'string' || !userAgent) {
      return null;
    }
    var uaRules = [
      { re: /\bEdg(?:A|iOS)?\/(\d+)/, name: 'Edge' },
      { re: /\bOPR\/(\d+)/, name: 'Opera' },
      { re: /\bVivaldi\/(\d+)/, name: 'Vivaldi' },
      { re: /\bFirefox\/(\d+)/, name: 'Firefox' },
      { re: /\bChrome\/(\d+)/, name: 'Chrome' },
    ];
    for (let i = 0; i < uaRules.length; i += 1) {
      const m = uaRules[i].re.exec(userAgent);
      if (m) {
        return uaRules[i].name + ' ' + m[1];
      }
    }
    return null;
  }

  function formatClientIdentity(clientInfo, messages) {
    const normalized = normalizeClientIdentity(clientInfo);
    if (!normalized) {
      return '';
    }
    const msg = messages || MESSAGES.zh;
    const kindLabel =
      normalized.kind === 'firefox'
        ? msg.clientFirefox
        : normalized.kind === 'userscript'
        ? msg.clientUserscript
        : msg.clientChromium;
    const primary = normalized.handler || kindLabel;
    return normalized.version ? primary + ' · 助手 v' + normalized.version : primary;
  }

  function extractPingNonce(locationLike) {
    if (!locationLike || typeof locationLike !== 'object') {
      return null;
    }
    const hash = typeof locationLike.hash === 'string' ? locationLike.hash : '';
    if (hash) {
      const rawHash = hash.charAt(0) === '#' ? hash.slice(1) : hash;
      try {
        const hashParams = new URLSearchParams(rawHash);
        const hashNonce = hashParams.get(PING_PARAM);
        if (typeof hashNonce === 'string' && PING_NONCE_RE.test(hashNonce)) {
          return hashNonce;
        }
      } catch (_) {
        // Ignore malformed hash fragments.
      }
    }
    const search = typeof locationLike.search === 'string' ? locationLike.search : '';
    if (search) {
      try {
        const searchParams = new URLSearchParams(search);
        const searchNonce = searchParams.get(PING_PARAM);
        if (typeof searchNonce === 'string' && PING_NONCE_RE.test(searchNonce)) {
          return searchNonce;
        }
      } catch (_) {
        // Ignore malformed query strings.
      }
    }
    return null;
  }

  function buildPingUrl(nonce, clientInfo) {
    if (typeof nonce !== 'string' || !PING_NONCE_RE.test(nonce)) {
      return { ok: false, reason: 'invalid_nonce' };
    }
    const client = normalizeClientIdentity(clientInfo);
    if (!client) {
      return { ok: false, reason: 'invalid_client' };
    }
    const params = new URLSearchParams();
    params.set('nonce', nonce);
    params.set('client', client.kind);
    if (client.version) {
      params.set('ext_ver', client.version);
    }
    if (client.handler) {
      params.set('handler', client.handler);
    }
    const pingUrl = PING_PREFIX + params.toString();
    if (pingUrl.length > MAX_PING_URL_LENGTH || CONTROL_OR_WHITESPACE_RE.test(pingUrl)) {
      return { ok: false, reason: 'exceeds_max_length' };
    }
    return {
      ok: true,
      pingUrl: pingUrl,
      nonce: nonce,
      client: client,
    };
  }

  function appendClientIdentityToHandoff(handoffUrl, clientInfo) {
    if (typeof handoffUrl !== 'string' || !handoffUrl.startsWith(HANDOFF_PREFIX)) {
      return handoffUrl;
    }
    const client = normalizeClientIdentity(clientInfo);
    if (!client) {
      return handoffUrl;
    }
    const query = handoffUrl.slice(HANDOFF_PREFIX.length);
    const params = new URLSearchParams(query);
    params.set('bvt_client', client.kind);
    if (client.version) {
      params.set('bvt_ver', client.version);
    } else {
      params.delete('bvt_ver');
    }
    if (client.handler) {
      params.set('bvt_handler', client.handler);
    } else {
      params.delete('bvt_handler');
    }
    const nextUrl = HANDOFF_PREFIX + params.toString();
    if (nextUrl.length > MAX_HANDOFF_URL_LENGTH || CONTROL_OR_WHITESPACE_RE.test(nextUrl)) {
      return handoffUrl;
    }
    return nextUrl;
  }

  function findPingBanner(doc) {
    if (doc && typeof doc.querySelector === 'function') {
      const found = doc.querySelector('[' + PING_BANNER_ATTR + '="1"]');
      if (found) {
        return found;
      }
    }
    const mount = (doc && (doc.body || doc.documentElement)) || null;
    const children = (mount && mount.children) || [];
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i];
      if (
        child &&
        typeof child.getAttribute === 'function' &&
        child.getAttribute(PING_BANNER_ATTR) === '1'
      ) {
        return child;
      }
    }
    return null;
  }

  function stripPingFromHistory(historyObj, locationObj) {
    if (!historyObj || typeof historyObj.replaceState !== 'function' || !locationObj) {
      return;
    }
    const pathname = typeof locationObj.pathname === 'string' ? locationObj.pathname : '/';
    let nextSearch = typeof locationObj.search === 'string' ? locationObj.search : '';
    let nextHash = typeof locationObj.hash === 'string' ? locationObj.hash : '';
    let changed = false;

    if (nextHash) {
      const rawHash = nextHash.charAt(0) === '#' ? nextHash.slice(1) : nextHash;
      try {
        const hashParams = new URLSearchParams(rawHash);
        if (hashParams.has(PING_PARAM)) {
          hashParams.delete(PING_PARAM);
          const rest = hashParams.toString();
          nextHash = rest ? '#' + rest : '';
          changed = true;
        }
      } catch (_) {
        // Leave malformed hash untouched.
      }
    }

    if (nextSearch) {
      try {
        const searchParams = new URLSearchParams(nextSearch);
        if (searchParams.has(PING_PARAM)) {
          searchParams.delete(PING_PARAM);
          const rest = searchParams.toString();
          nextSearch = rest ? '?' + rest : '';
          changed = true;
        }
      } catch (_) {
        // Leave malformed search untouched.
      }
    }

    if (!changed) {
      return;
    }
    try {
      historyObj.replaceState(null, '', pathname + nextSearch + nextHash);
    } catch (_) {
      // Best-effort URL cleanup.
    }
  }

  function handlePingPage(doc, options) {
    const opts = options || {};
    const loc =
      opts.location ||
      (doc && doc.location) ||
      (typeof window !== 'undefined' && window.location ? window.location : null);
    const nonce = extractPingNonce(loc);
    if (!nonce) {
      return { triggered: false };
    }
    const built = buildPingUrl(nonce, opts.clientInfo);
    if (!built.ok) {
      return { triggered: false };
    }

    const messages = getMessages(doc, opts);
    const clientKey =
      built.client.kind +
      ':' +
      (built.client.handler || '') +
      ':' +
      (built.client.version || '');
    const clientText = formatClientIdentity(built.client, messages);
    const mount = (doc && (doc.body || doc.documentElement)) || null;

    if (mount && typeof doc.createElement === 'function' && typeof mount.appendChild === 'function') {
      let banner = findPingBanner(doc);
      if (!banner) {
        banner = doc.createElement('div');
        banner.className = 'bvt-ping-banner';
        banner.setAttribute(PING_BANNER_ATTR, '1');
        banner.setAttribute('role', 'status');
        banner.setAttribute('aria-live', 'polite');

        const header = doc.createElement('div');
        header.className = 'bvt-ping-header';

        const titleWrap = doc.createElement('div');
        titleWrap.className = 'bvt-ping-title-wrap';

        const badge = doc.createElement('span');
        badge.className = 'bvt-badge';
        badge.setAttribute('aria-hidden', 'true');
        badge.textContent = 'BVT';

        const title = doc.createElement('span');
        title.className = 'bvt-ping-title';
        title.textContent = messages.pingTitle;

        titleWrap.appendChild(badge);
        titleWrap.appendChild(title);

        const closeBtn = doc.createElement('button');
        closeBtn.className = 'bvt-ping-close';
        closeBtn.setAttribute('type', 'button');
        closeBtn.setAttribute('aria-label', messages.pingCloseAria);
        closeBtn.textContent = '×';
        closeBtn.addEventListener('click', function () {
          removeNode(banner);
        });

        header.appendChild(titleWrap);
        header.appendChild(closeBtn);
        banner.appendChild(header);

        const rows = doc.createElement('div');
        rows.className = 'bvt-ping-rows';
        banner.appendChild(rows);

        const note = doc.createElement('div');
        note.className = 'bvt-ping-note';
        note.textContent = messages.pingNote;
        banner.appendChild(note);

        mount.appendChild(banner);
      }

      const rowsContainer =
        (typeof banner.querySelector === 'function' && banner.querySelector('.bvt-ping-rows')) ||
        findChildByPredicate(banner, function (child) {
          return hasClass(child, 'bvt-ping-rows');
        }) ||
        banner;

      const existingRow = findChildByPredicate(rowsContainer, function (child) {
        return (
          child &&
          typeof child.getAttribute === 'function' &&
          child.getAttribute('data-bvt-client-key') === clientKey
        );
      });

      if (!existingRow) {
        const row = doc.createElement('div');
        row.className = 'bvt-ping-row';
        row.setAttribute('data-bvt-client-key', clientKey);

        const identity = doc.createElement('span');
        identity.className = 'bvt-ping-identity';
        identity.textContent = clientText;

        const btn = doc.createElement('a');
        btn.className = 'bvt-ping-btn';
        btn.setAttribute('href', built.pingUrl);
        btn.setAttribute('rel', 'noopener noreferrer');
        btn.textContent = messages.pingTriggerBtn;

        row.appendChild(identity);
        row.appendChild(btn);
        rowsContainer.appendChild(row);
      }
    }

    const navigateFn =
      typeof opts.navigate === 'function'
        ? opts.navigate
        : function (url) {
            if (
              typeof window !== 'undefined' &&
              window.location &&
              typeof window.location.assign === 'function'
            ) {
              window.location.assign(url);
            }
          };
    try {
      navigateFn(built.pingUrl);
    } catch (_) {
      // Best-effort auto launch; native <a> button stays clickable.
    }

    const setTimeoutFn = typeof opts.setTimeout === 'function' ? opts.setTimeout : setTimeout;
    const delayMs =
      typeof opts.cleanUrlDelayMs === 'number' ? opts.cleanUrlDelayMs : PING_CLEAN_URL_DELAY_MS;
    const historyObj =
      opts.history !== undefined
        ? opts.history
        : typeof window !== 'undefined'
        ? window.history
        : null;
    if (historyObj && typeof setTimeoutFn === 'function') {
      setTimeoutFn(function () {
        stripPingFromHistory(historyObj, loc);
      }, delayMs);
    }

    return {
      triggered: true,
      pingUrl: built.pingUrl,
      nonce: built.nonce,
      client: built.client,
    };
  }

  function redactDeeplinkForLog(rawUrl) {
    const validated = validateBoothDeeplinkUrl(rawUrl);
    if (!validated.ok) {
      return '<redacted>';
    }
    return 'https://booth.pm/downloadables/<id>/deeplink?client=' + REQUIRED_CLIENT;
  }

  function execCommandCopy(doc, text) {
    if (!doc || typeof doc.createElement !== 'function' || typeof doc.execCommand !== 'function') {
      return false;
    }
    const mount = doc.body || doc.documentElement;
    if (!mount || typeof mount.appendChild !== 'function') {
      return false;
    }

    const textarea = doc.createElement('textarea');
    textarea.setAttribute('readonly', '');
    textarea.setAttribute('aria-hidden', 'true');
    textarea.value = text;
    if (textarea.style) {
      textarea.style.position = 'fixed';
      textarea.style.top = '-9999px';
      textarea.style.left = '-9999px';
      textarea.style.opacity = '0';
    }

    mount.appendChild(textarea);
    try {
      if (typeof textarea.focus === 'function') {
        textarea.focus();
      }
      if (typeof textarea.select === 'function') {
        textarea.select();
      }
      if (typeof textarea.setSelectionRange === 'function') {
        textarea.setSelectionRange(0, text.length);
      }
      return Boolean(doc.execCommand('copy'));
    } catch (_) {
      return false;
    } finally {
      if (typeof textarea.remove === 'function') {
        textarea.remove();
      } else if (textarea.parentNode && typeof textarea.parentNode.removeChild === 'function') {
        textarea.parentNode.removeChild(textarea);
      }
    }
  }

  function attachLaunchClickHandler(launchLink, labelEl, defaultLabel, messages, options, entry) {
    const opts = options || {};
    const nowFn = typeof opts.now === 'function' ? opts.now : Date.now;
    const setTimeoutFn = typeof opts.setTimeout === 'function' ? opts.setTimeout : setTimeout;
    const debounceMs = typeof opts.debounceMs === 'number' ? opts.debounceMs : LAUNCH_DEBOUNCE_MS;
    const errorMs =
      typeof opts.copyErrorFeedbackMs === 'number'
        ? opts.copyErrorFeedbackMs
        : COPY_ERROR_FEEDBACK_MS;
    const exchangeFn = typeof opts.exchangeAndLaunch === 'function' ? opts.exchangeAndLaunch : null;
    const navigateFn =
      typeof opts.navigate === 'function'
        ? opts.navigate
        : function (url) {
            if (typeof window !== 'undefined' && window.location && typeof window.location.assign === 'function') {
              window.location.assign(url);
            }
          };

    let lastLaunchAt = -Infinity;
    const scheduleReset = function (delayMs) {
      setTimeoutFn(function () {
        if (launchLink.classList && typeof launchLink.classList.remove === 'function') {
          launchLink.classList.remove('bvt-launch-btn--launched');
        }
        launchLink.setAttribute('aria-busy', 'false');
        labelEl.textContent = defaultLabel;
      }, delayMs);
    };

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

      if (!exchangeFn || !entry) {
        // ADR SI-10: content script cannot observe OS protocol launch outcome; keep wording neutral.
        labelEl.textContent = messages.launching;
        scheduleReset(debounceMs);
        return;
      }

      if (event && typeof event.preventDefault === 'function') {
        event.preventDefault();
      }
      labelEl.textContent = messages.exchanging;
      Promise.resolve()
        .then(function () {
          return exchangeFn(entry);
        })
        .then(
          function (res) {
            if (res && res.status === 'login_required') {
              labelEl.textContent = messages.loginRequired;
              scheduleReset(errorMs);
              return;
            }
            labelEl.textContent = messages.launching;
            if (res && res.status === 'handoff' && typeof res.handoffUrl === 'string') {
              navigateFn(appendClientIdentityToHandoff(res.handoffUrl, opts.clientInfo));
            } else {
              navigateFn(entry.schemeUrl);
            }
            scheduleReset(debounceMs);
          },
          function () {
            labelEl.textContent = messages.launching;
            navigateFn(entry.schemeUrl);
            scheduleReset(debounceMs);
          }
        );
    });
  }

  function createCopyButton(doc, entry, options, buttonLabel, messages) {
    const opts = options || {};
    const msg = messages || getMessages(doc, opts);
    const setTimeoutFn = typeof opts.setTimeout === 'function' ? opts.setTimeout : setTimeout;
    const copyTextFn = typeof opts.copyText === 'function' ? opts.copyText : null;
    const copyFeedbackMs = typeof opts.copyFeedbackMs === 'number' ? opts.copyFeedbackMs : COPY_FEEDBACK_MS;
    const copyErrorFeedbackMs =
      typeof opts.copyErrorFeedbackMs === 'number'
        ? opts.copyErrorFeedbackMs
        : COPY_ERROR_FEEDBACK_MS;
    const defaultText = buttonLabel || msg.copyLabel;

    const copyBtn = doc.createElement('button');
    copyBtn.className = 'bvt-copy-btn';
    copyBtn.setAttribute('type', 'button');
    copyBtn.setAttribute('title', msg.copyTitle);
    copyBtn.setAttribute('aria-label', msg.copyAriaLabel);
    copyBtn.textContent = defaultText;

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
        copyBtn.textContent = ok ? msg.copied : msg.copyError;
        if (copyBtn.classList && typeof copyBtn.classList.add === 'function') {
          copyBtn.classList.add(ok ? 'bvt-copy-btn--copied' : 'bvt-copy-btn--error');
        }
        setTimeoutFn(
          function () {
            copyBtn.textContent = defaultText;
            if (copyBtn.classList && typeof copyBtn.classList.remove === 'function') {
              copyBtn.classList.remove('bvt-copy-btn--copied');
              copyBtn.classList.remove('bvt-copy-btn--error');
            }
            copyBusy = false;
          },
          ok ? copyFeedbackMs : copyErrorFeedbackMs
        );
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
          setCopyResult(execCommandCopy(doc, entry.httpsDeeplink));
        }
      );
    });

    return copyBtn;
  }

  function createActionBar(doc, entry, options) {
    const messages = getMessages(doc, options);
    const bar = doc.createElement('div');
    bar.className = 'bvt-action-bar';
    bar.setAttribute(ACTION_BAR_ATTR, '1');
    bar.setAttribute(DOWNLOADABLE_ID_ATTR, entry.downloadableId);

    // Native <a href> preserves the synchronous user gesture required by custom protocol handlers.
    const launchLink = doc.createElement('a');
    launchLink.className = 'bvt-launch-btn';
    launchLink.setAttribute('href', entry.schemeUrl);
    launchLink.setAttribute('rel', 'noopener noreferrer');
    launchLink.setAttribute('title', messages.launchTitle);

    const badge = doc.createElement('span');
    badge.className = 'bvt-badge';
    badge.setAttribute('aria-hidden', 'true');
    badge.textContent = 'BVT';

    const label = doc.createElement('span');
    label.className = 'bvt-label';
    label.textContent = messages.standaloneLabel;

    const unofficialTag = doc.createElement('span');
    unofficialTag.className = 'bvt-unofficial';
    unofficialTag.textContent = messages.unofficial;

    launchLink.appendChild(badge);
    launchLink.appendChild(label);
    launchLink.appendChild(unofficialTag);

    attachLaunchClickHandler(launchLink, label, messages.standaloneLabel, messages, options, entry);

    const copyBtn = createCopyButton(doc, entry, options, messages.copyLabel, messages);

    bar.appendChild(launchLink);
    bar.appendChild(copyBtn);
    return bar;
  }

  function createCopyOnlyBar(doc, entry, options) {
    const messages = getMessages(doc, options);
    const bar = doc.createElement('div');
    bar.className = 'bvt-action-bar bvt-action-bar--copy-only';
    bar.setAttribute(ACTION_BAR_ATTR, '1');
    bar.setAttribute(DOWNLOADABLE_ID_ATTR, entry.downloadableId);
    bar.appendChild(createCopyButton(doc, entry, options, messages.copyOnlyLabel, messages));
    return bar;
  }

  function createSplitLaunchButton(doc, entry, options) {
    const messages = getMessages(doc, options);
    // Native <a href> preserves the synchronous user gesture required by custom protocol handlers.
    const launchLink = doc.createElement('a');
    launchLink.className = 'bvt-split-launch-btn';
    launchLink.setAttribute('href', entry.schemeUrl);
    launchLink.setAttribute('rel', 'noopener noreferrer');
    launchLink.setAttribute('title', messages.launchTitle);

    const mainLabel = doc.createElement('span');
    mainLabel.className = 'bvt-split-main';
    mainLabel.textContent = messages.splitMain;

    const sub = doc.createElement('span');
    sub.className = 'bvt-split-sub';

    const badge = doc.createElement('span');
    badge.className = 'bvt-badge';
    badge.setAttribute('aria-hidden', 'true');
    badge.textContent = 'BVT';

    const actionCaption = doc.createElement('span');
    actionCaption.className = 'bvt-split-action';
    actionCaption.textContent = messages.splitAction;

    const unofficialTag = doc.createElement('span');
    unofficialTag.className = 'bvt-unofficial';
    unofficialTag.textContent = messages.unofficial;

    sub.appendChild(badge);
    sub.appendChild(actionCaption);
    sub.appendChild(unofficialTag);
    launchLink.appendChild(mainLabel);
    launchLink.appendChild(sub);

    attachLaunchClickHandler(launchLink, mainLabel, messages.splitMain, messages, options, entry);
    return launchLink;
  }

  function getNextSiblingElement(node) {
    if (!node) {
      return null;
    }
    return node.nextElementSibling !== undefined ? node.nextElementSibling : node.nextSibling;
  }

  function getPrevSiblingElement(node) {
    if (!node) {
      return null;
    }
    return node.previousElementSibling !== undefined
      ? node.previousElementSibling
      : node.previousSibling;
  }

  function hasClass(node, cls) {
    if (!node) {
      return false;
    }
    if (node.classList && typeof node.classList.contains === 'function') {
      if (node.classList.contains(cls)) {
        return true;
      }
    }
    if (typeof node.className === 'string') {
      const classes = node.className.split(/\s+/);
      for (let i = 0; i < classes.length; i += 1) {
        if (classes[i] === cls) {
          return true;
        }
      }
    }
    return false;
  }

  function isOfficialDownloadButton(node) {
    return Boolean(
      node &&
        node.tagName &&
        node.tagName.toUpperCase() === 'A' &&
        hasClass(node, 'btn') &&
        hasClass(node, 'add-cart')
    );
  }

  function findChildByPredicate(parent, predicate) {
    const children = (parent && parent.children) || [];
    for (let i = 0; i < children.length; i += 1) {
      if (predicate(children[i])) {
        return children[i];
      }
    }
    return null;
  }

  function findSplitSlot(container) {
    const mtWrap = container && container.parentNode;
    if (!mtWrap || !mtWrap.parentNode) {
      return null;
    }
    const prev = getPrevSiblingElement(mtWrap);
    if (!prev) {
      return null;
    }
    if (typeof prev.getAttribute === 'function' && prev.getAttribute(SPLIT_PILL_ATTR) === '1') {
      const wrappedOfficial = findChildByPredicate(prev, isOfficialDownloadButton);
      return wrappedOfficial ? { existingPill: prev, officialBtn: wrappedOfficial } : null;
    }
    if (isOfficialDownloadButton(prev)) {
      return { existingPill: null, officialBtn: prev };
    }
    return null;
  }

  function unwrapSplitPill(pill) {
    if (!pill || !pill.parentNode) {
      return null;
    }
    const officialBtn = findChildByPredicate(pill, isOfficialDownloadButton);
    if (officialBtn) {
      pill.parentNode.insertBefore(officialBtn, pill);
    }
    removeNode(pill);
    return officialBtn;
  }

  function getAdjacentActionBars(container) {
    const bars = [];
    let cursor = getNextSiblingElement(container);
    while (
      cursor &&
      typeof cursor.getAttribute === 'function' &&
      cursor.getAttribute(ACTION_BAR_ATTR) === '1'
    ) {
      bars.push(cursor);
      cursor = getNextSiblingElement(cursor);
    }
    return bars;
  }

  function getBarLaunchHref(bar) {
    if (!bar) {
      return null;
    }
    if (typeof bar.querySelector === 'function') {
      const link = bar.querySelector('a.bvt-launch-btn');
      return link && typeof link.getAttribute === 'function' ? link.getAttribute('href') : null;
    }
    const children = bar.children || [];
    for (let i = 0; i < children.length; i += 1) {
      if (
        children[i] &&
        children[i].tagName === 'A' &&
        typeof children[i].getAttribute === 'function'
      ) {
        return children[i].getAttribute('href');
      }
    }
    return null;
  }

  function getPillLaunchHref(pill) {
    if (!pill) {
      return null;
    }
    if (typeof pill.querySelector === 'function') {
      const link = pill.querySelector('a.bvt-split-launch-btn');
      if (link && typeof link.getAttribute === 'function') {
        return link.getAttribute('href');
      }
    }
    const fallback = findChildByPredicate(pill, function (child) {
      return child && child.tagName === 'A' && hasClass(child, 'bvt-split-launch-btn');
    });
    return fallback && typeof fallback.getAttribute === 'function'
      ? fallback.getAttribute('href')
      : null;
  }

  function removeNode(node) {
    if (!node) {
      return;
    }
    if (typeof node.remove === 'function') {
      node.remove();
    } else if (node.parentNode && typeof node.parentNode.removeChild === 'function') {
      node.parentNode.removeChild(node);
    }
  }

  function barsMatchEntries(bars, entries) {
    if (bars.length !== entries.length) {
      return false;
    }
    for (let i = 0; i < bars.length; i += 1) {
      if (getBarLaunchHref(bars[i]) !== entries[i].schemeUrl) {
        return false;
      }
    }
    return true;
  }

  function injectForContainer(doc, container, options) {
    if (!container || !container.parentNode || typeof container.getAttribute !== 'function') {
      return { injected: 0, removed: 0, skipped: true };
    }

    const slot = findSplitSlot(container);
    const existingBars = getAdjacentActionBars(container);
    const raw = container.getAttribute('data-dropdown-items');
    const entries = extractValidDeeplinks(raw);

    if (entries.length === 1 && slot && slot.officialBtn) {
      const entry = entries[0];
      if (
        slot.existingPill &&
        getPillLaunchHref(slot.existingPill) === entry.schemeUrl &&
        existingBars.length === 1 &&
        existingBars[0].getAttribute(DOWNLOADABLE_ID_ATTR) === entry.downloadableId &&
        hasClass(existingBars[0], 'bvt-action-bar--copy-only')
      ) {
        return { injected: 0, removed: 0, skipped: true };
      }

      let removed = 0;
      if (slot.existingPill) {
        unwrapSplitPill(slot.existingPill);
        removed += 1;
      }
      for (let i = 0; i < existingBars.length; i += 1) {
        removeNode(existingBars[i]);
      }
      removed += existingBars.length;

      const pill = doc.createElement('div');
      pill.className = 'bvt-split-pill';
      pill.setAttribute(SPLIT_PILL_ATTR, '1');
      pill.setAttribute(DOWNLOADABLE_ID_ATTR, entry.downloadableId);

      // Move official button into split pill without modifying any attribute on officialBtn.
      slot.officialBtn.parentNode.insertBefore(pill, slot.officialBtn);
      pill.appendChild(slot.officialBtn);
      pill.appendChild(createSplitLaunchButton(doc, entry, options));

      const copyOnlyBar = createCopyOnlyBar(doc, entry, options);
      container.parentNode.insertBefore(copyOnlyBar, container.nextSibling);

      return { injected: 1, removed: removed, skipped: false };
    }

    let unwrappedCount = 0;
    if (slot && slot.existingPill) {
      unwrapSplitPill(slot.existingPill);
      unwrappedCount = 1;
    }

    // Payload-aware idempotency without writing any attributes onto official DOM nodes.
    if (unwrappedCount === 0 && barsMatchEntries(existingBars, entries)) {
      return { injected: 0, removed: 0, skipped: true };
    }

    for (let i = 0; i < existingBars.length; i += 1) {
      removeNode(existingBars[i]);
    }
    const totalRemoved = existingBars.length + unwrappedCount;

    if (entries.length === 0) {
      return { injected: 0, removed: totalRemoved, skipped: totalRemoved === 0 };
    }

    // Insert as siblings immediately after the container without wrapping or mutating official controls.
    let anchor = container;
    for (let i = 0; i < entries.length; i += 1) {
      const bar = createActionBar(doc, entries[i], options);
      container.parentNode.insertBefore(bar, anchor.nextSibling);
      anchor = bar;
    }

    return { injected: entries.length, removed: totalRemoved, skipped: false };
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
    HANDOFF_PREFIX: HANDOFF_PREFIX,
    PING_PREFIX: PING_PREFIX,
    PING_PARAM: PING_PARAM,
    PING_BANNER_ATTR: PING_BANNER_ATTR,
    MAX_SCHEME_URL_LENGTH: MAX_SCHEME_URL_LENGTH,
    MAX_HANDOFF_URL_LENGTH: MAX_HANDOFF_URL_LENGTH,
    MAX_PING_URL_LENGTH: MAX_PING_URL_LENGTH,
    REQUIRED_CLIENT: REQUIRED_CLIENT,
    DROPDOWN_SELECTOR: DROPDOWN_SELECTOR,
    ACTION_BAR_ATTR: ACTION_BAR_ATTR,
    SPLIT_PILL_ATTR: SPLIT_PILL_ATTR,
    DOWNLOADABLE_ID_ATTR: DOWNLOADABLE_ID_ATTR,
    LAUNCH_DEBOUNCE_MS: LAUNCH_DEBOUNCE_MS,
    COPY_FEEDBACK_MS: COPY_FEEDBACK_MS,
    COPY_ERROR_FEEDBACK_MS: COPY_ERROR_FEEDBACK_MS,
    MESSAGES: MESSAGES,
    normalizeLocale: normalizeLocale,
    resolveLocale: resolveLocale,
    getMessages: getMessages,
    decodeHtmlEntities: decodeHtmlEntities,
    parseDropdownItems: parseDropdownItems,
    validateBoothDeeplinkUrl: validateBoothDeeplinkUrl,
    buildSchemeUrl: buildSchemeUrl,
    buildToolHandoffFromLocation: buildToolHandoffFromLocation,
    normalizeClientIdentity: normalizeClientIdentity,
    detectBrowserHandler: detectBrowserHandler,
    formatClientIdentity: formatClientIdentity,
    extractPingNonce: extractPingNonce,
    buildPingUrl: buildPingUrl,
    appendClientIdentityToHandoff: appendClientIdentityToHandoff,
    handlePingPage: handlePingPage,
    parseSchemeUrl: parseSchemeUrl,
    extractValidDeeplinks: extractValidDeeplinks,
    redactDeeplinkForLog: redactDeeplinkForLog,
    execCommandCopy: execCommandCopy,
    createActionBar: createActionBar,
    injectForContainer: injectForContainer,
    scanAndInject: scanAndInject,
  };
});
