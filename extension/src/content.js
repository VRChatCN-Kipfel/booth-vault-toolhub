(function (root) {
  'use strict';

  const core = root && root.__BVT_CORE__;
  if (!core || typeof document === 'undefined') {
    return;
  }

  try {
    delete root.__BVT_CORE__;
  } catch (_) {
    // Isolated world global cleanup is best-effort.
  }

  const OBSERVER_COALESCE_MS = 60;
  let scheduledTimer = null;
  let pingHandled = false;

  function resolveClientInfo() {
    const extApi =
      typeof browser !== 'undefined' && browser && browser.runtime
        ? browser
        : typeof chrome !== 'undefined' && chrome && chrome.runtime
        ? chrome
        : null;
    let manifest = null;
    try {
      if (extApi && typeof extApi.runtime.getManifest === 'function') {
        manifest = extApi.runtime.getManifest();
      }
    } catch (_) {
      manifest = null;
    }
    const isFirefox = Boolean(
      (manifest &&
        manifest.browser_specific_settings &&
        manifest.browser_specific_settings.gecko) ||
        (typeof browser !== 'undefined' &&
          browser &&
          browser.runtime &&
          typeof browser.runtime.getBrowserInfo === 'function')
    );
    const kind = isFirefox ? 'firefox' : 'chromium';
    const version = manifest && typeof manifest.version === 'string' ? manifest.version : null;
    const detected =
      typeof core.detectBrowserHandler === 'function'
        ? core.detectBrowserHandler(
            typeof navigator !== 'undefined' ? navigator.userAgent : '',
            typeof navigator !== 'undefined' ? navigator.userAgentData : undefined
          )
        : null;
    const handler = kind === 'firefox' ? detected || 'Firefox' : detected;
    return { kind: kind, version: version, handler: handler };
  }

  const clientInfo = resolveClientInfo();

  function sendRuntimeMessage(payload) {
    const extApi =
      typeof browser !== 'undefined' && browser && browser.runtime && browser.runtime.sendMessage
        ? browser
        : typeof chrome !== 'undefined' && chrome && chrome.runtime && chrome.runtime.sendMessage
        ? chrome
        : null;
    if (!extApi) {
      return Promise.resolve({ ok: false, result: { status: 'fallback' } });
    }
    return new Promise(function (resolve) {
      try {
        const maybePromise = extApi.runtime.sendMessage(payload, function (resp) {
          if (extApi.runtime.lastError) {
            resolve({ ok: false, result: { status: 'fallback' } });
            return;
          }
          resolve(resp || { ok: false, result: { status: 'fallback' } });
        });
        if (maybePromise && typeof maybePromise.then === 'function') {
          maybePromise.then(
            function (resp) {
              resolve(resp || { ok: false, result: { status: 'fallback' } });
            },
            function () {
              resolve({ ok: false, result: { status: 'fallback' } });
            }
          );
        }
      } catch (_) {
        resolve({ ok: false, result: { status: 'fallback' } });
      }
    });
  }

  function exchangeAndLaunch(entry) {
    const url = entry && entry.httpsDeeplink;
    if (!url) {
      return Promise.resolve({ status: 'fallback' });
    }
    const isMainOrigin =
      typeof window !== 'undefined' &&
      window.location &&
      window.location.hostname === 'booth.pm';

    if (!isMainOrigin) {
      return sendRuntimeMessage({ type: 'bvt_sw_exchange', url: url }).then(function (resp) {
        return resp && resp.result ? resp.result : { status: 'fallback' };
      });
    }

    return sendRuntimeMessage({ type: 'bvt_arm_exchange', url: url })
      .then(function () {
        if (typeof fetch !== 'function') {
          return null;
        }
        return fetch(url, { credentials: 'include', redirect: 'manual' }).catch(function () {
          // Expected TypeError on custom-scheme 302 redirect; bg.js webRequest captures Location.
        });
      })
      .then(function () {
        return sendRuntimeMessage({ type: 'bvt_collect_exchange', url: url });
      })
      .then(function (collected) {
        const res = collected && collected.result ? collected.result : { status: 'fallback' };
        if (res.status === 'handoff' || res.status === 'login_required') {
          return res;
        }
        return sendRuntimeMessage({ type: 'bvt_sw_exchange', url: url }).then(function (swResp) {
          return swResp && swResp.result ? swResp.result : { status: 'fallback' };
        });
      })
      .catch(function () {
        return { status: 'fallback' };
      });
  }

  const INJECT_OPTIONS = {
    exchangeAndLaunch: exchangeAndLaunch,
    clientInfo: clientInfo,
  };

  function isOwnNode(node) {
    return Boolean(
      node &&
        node.nodeType === 1 &&
        typeof node.getAttribute === 'function' &&
        (node.getAttribute(core.ACTION_BAR_ATTR) === '1' ||
          node.getAttribute(core.SPLIT_PILL_ATTR) === '1' ||
          node.getAttribute(core.PING_BANNER_ATTR) === '1')
    );
  }

  function hasRelevantMutations(records) {
    for (let i = 0; i < records.length; i += 1) {
      const record = records[i];
      if (record.type === 'attributes' && record.attributeName === 'data-dropdown-items') {
        return true;
      }
      if (isOwnNode(record.target)) {
        continue;
      }
      const added = record.addedNodes;
      if (!added || added.length === 0) {
        continue;
      }
      for (let j = 0; j < added.length; j += 1) {
        if (!isOwnNode(added[j])) {
          return true;
        }
      }
    }
    return false;
  }

  function scheduleScan() {
    if (scheduledTimer !== null) {
      return;
    }
    scheduledTimer = setTimeout(function () {
      scheduledTimer = null;
      core.scanAndInject(document, INJECT_OPTIONS);
    }, OBSERVER_COALESCE_MS);
  }

  function init() {
    if (!pingHandled && typeof core.handlePingPage === 'function') {
      pingHandled = true;
      core.handlePingPage(document, { clientInfo: clientInfo });
    }
    core.scanAndInject(document, INJECT_OPTIONS);

    if (typeof MutationObserver !== 'function') {
      return;
    }

    const observeTarget = document.body || document.documentElement;
    if (!observeTarget) {
      return;
    }

    const observer = new MutationObserver(function (records) {
      if (hasRelevantMutations(records)) {
        scheduleScan();
      }
    });

    observer.observe(observeTarget, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-dropdown-items'],
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
