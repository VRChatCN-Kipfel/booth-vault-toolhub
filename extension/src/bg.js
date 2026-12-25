(function (root) {
  'use strict';

  const extApi =
    typeof browser !== 'undefined' && browser && browser.webRequest && browser.runtime
      ? browser
      : typeof chrome !== 'undefined' && chrome && chrome.webRequest && chrome.runtime
      ? chrome
      : null;

  if (!extApi) {
    return;
  }

  const DEEPLINK_FILTER = { urls: ['https://booth.pm/downloadables/*/deeplink*'] };
  const HANDOFF_PREFIX = 'booth-vault-toolhub://handoff?';
  const MAX_HANDOFF_URL_LENGTH = 4096;
  const REQUIRED_CLIENT = 'booth-library-manager';
  const PENDING_TTL_MS = 5000;
  const COLLECT_WAIT_MS = 150;
  const SW_FETCH_WAIT_MS = 3000;
  const CONTROL_OR_WHITESPACE_RE = /[\u0000-\u001f\u007f\s]/;
  const DOWNLOADABLE_PATH_RE = /^\/downloadables\/([0-9]+)\/deeplink$/;
  const WHITELIST_QUERY_KEYS = [
    'dlurl',
    'downloadable_filename',
    'item_id',
    'variation_id',
    'order_id',
  ];

  const pendingByUrl = new Map();

  function isValidBoothDeeplinkUrl(raw) {
    if (typeof raw !== 'string' || !raw || CONTROL_OR_WHITESPACE_RE.test(raw)) {
      return false;
    }
    try {
      const u = new URL(raw);
      return (
        u.protocol === 'https:' &&
        u.username === '' &&
        u.password === '' &&
        u.port === '' &&
        u.hostname === 'booth.pm' &&
        u.hash === '' &&
        DOWNLOADABLE_PATH_RE.test(u.pathname) &&
        u.searchParams.getAll('client').length === 1 &&
        u.searchParams.get('client') === REQUIRED_CLIENT
      );
    } catch (_) {
      return false;
    }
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
      if (
        !label ||
        label.startsWith('-') ||
        label.endsWith('-') ||
        !/^[a-z0-9-]+$/.test(label)
      ) {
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

    const outParams = new URLSearchParams();
    for (let i = 0; i < WHITELIST_QUERY_KEYS.length; i += 1) {
      const key = WHITELIST_QUERY_KEYS[i];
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

  function clearPending(url) {
    const entry = pendingByUrl.get(url);
    if (!entry) {
      return null;
    }
    if (entry.timer) {
      clearTimeout(entry.timer);
    }
    pendingByUrl.delete(url);
    return entry;
  }

  function armPending(url) {
    clearPending(url);
    const entry = {
      result: null,
      waiters: [],
      timer: setTimeout(function () {
        const expired = clearPending(url);
        if (expired) {
          for (let i = 0; i < expired.waiters.length; i += 1) {
            expired.waiters[i]({ status: 'fallback' });
          }
        }
      }, PENDING_TTL_MS),
    };
    pendingByUrl.set(url, entry);
    return entry;
  }

  function waitForResult(url, timeoutMs) {
    const entry = pendingByUrl.get(url);
    if (!entry) {
      return Promise.resolve({ status: 'fallback' });
    }
    if (entry.result) {
      clearPending(url);
      return Promise.resolve(entry.result);
    }
    return new Promise(function (resolve) {
      let settled = false;
      const timer = setTimeout(function () {
        if (settled) {
          return;
        }
        settled = true;
        const current = clearPending(url);
        resolve(current && current.result ? current.result : { status: 'fallback' });
      }, timeoutMs);

      entry.waiters.push(function (result) {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(result);
      });
    });
  }

  function onHeadersReceived(details) {
    if (!details || !pendingByUrl.has(details.url)) {
      return;
    }
    const headers = details.responseHeaders || [];
    let rawLocation = '';
    for (let i = 0; i < headers.length; i += 1) {
      const h = headers[i];
      if (h && h.name && h.name.toLowerCase() === 'location') {
        rawLocation = h.value || '';
        break;
      }
    }
    const result = buildToolHandoffFromLocation(rawLocation);
    const entry = pendingByUrl.get(details.url);
    if (!entry) {
      return;
    }
    entry.result = result;
    if (entry.waiters.length > 0) {
      const waiters = entry.waiters.slice();
      clearPending(details.url);
      for (let i = 0; i < waiters.length; i += 1) {
        waiters[i](result);
      }
    }
  }

  extApi.webRequest.onHeadersReceived.addListener(
    onHeadersReceived,
    DEEPLINK_FILTER,
    ['responseHeaders']
  );

  extApi.runtime.onMessage.addListener(function (msg, _sender, sendResponse) {
    if (!msg || typeof msg.type !== 'string' || !isValidBoothDeeplinkUrl(msg.url)) {
      sendResponse({ ok: false, result: { status: 'fallback' } });
      return false;
    }

    if (msg.type === 'bvt_arm_exchange') {
      armPending(msg.url);
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === 'bvt_collect_exchange') {
      waitForResult(msg.url, COLLECT_WAIT_MS).then(
        function (result) {
          sendResponse({ ok: true, result: result });
        },
        function () {
          clearPending(msg.url);
          sendResponse({ ok: false, result: { status: 'fallback' } });
        }
      );
      return true;
    }

    if (msg.type === 'bvt_sw_exchange') {
      armPending(msg.url);
      const waitPromise = waitForResult(msg.url, SW_FETCH_WAIT_MS);
      Promise.resolve()
        .then(function () {
          return fetch(msg.url, { credentials: 'include', redirect: 'manual' });
        })
        .catch(function () {
          // Expected TypeError on custom-scheme 302 redirect; webRequest carries Location.
        })
        .then(function () {
          return waitPromise;
        })
        .then(
          function (result) {
            sendResponse({ ok: true, result: result });
          },
          function () {
            clearPending(msg.url);
            sendResponse({ ok: false, result: { status: 'fallback' } });
          }
        );
      return true;
    }

    sendResponse({ ok: false, result: { status: 'fallback' } });
    return false;
  });

  if (root && typeof root.__BVT_BG_TEST__ === 'object') {
    root.__BVT_BG_TEST__.buildToolHandoffFromLocation = buildToolHandoffFromLocation;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
