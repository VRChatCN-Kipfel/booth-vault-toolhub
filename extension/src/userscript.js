(function (root) {
  'use strict';

  const DEFAULT_TIMEOUT_MS = 10000;
  const OBSERVER_COALESCE_MS = 60;
  const STYLE_ATTR = 'data-bvt-style';

  function extractLocationHeader(rawHeaders) {
    if (typeof rawHeaders !== 'string' || rawHeaders.length === 0) {
      return null;
    }
    const lines = rawHeaders.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const match = /^location\s*:\s*(.+)$/i.exec(lines[i]);
      if (match) {
        const value = match[1].trim();
        return value.length > 0 ? value : null;
      }
    }
    return null;
  }

  function parseGmResponseToExchangeResult(resp, core) {
    if (!resp || !core || typeof core.buildToolHandoffFromLocation !== 'function') {
      return { status: 'fallback' };
    }

    const location = extractLocationHeader(resp.responseHeaders);
    if (location) {
      const fromHeader = core.buildToolHandoffFromLocation(location);
      if (fromHeader && (fromHeader.status === 'handoff' || fromHeader.status === 'login_required')) {
        return fromHeader;
      }
    }

    if (typeof resp.finalUrl === 'string' && resp.finalUrl.length > 0) {
      const fromFinalUrl = core.buildToolHandoffFromLocation(resp.finalUrl);
      if (
        fromFinalUrl &&
        (fromFinalUrl.status === 'handoff' || fromFinalUrl.status === 'login_required')
      ) {
        return fromFinalUrl;
      }
    }

    return { status: 'fallback' };
  }

  function createGmExchange(core, gmRequestFn, timeoutMs) {
    const effectiveTimeout = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;

    return function exchangeAndLaunch(entry) {
      const url = entry && entry.httpsDeeplink;
      if (!url || typeof gmRequestFn !== 'function') {
        return Promise.resolve({ status: 'fallback' });
      }

      return new Promise(function (resolve) {
        let settled = false;
        let reqHandle = null;

        function finish(result) {
          if (settled) {
            return;
          }
          settled = true;
          resolve(result || { status: 'fallback' });
        }

        function safeAbort() {
          if (reqHandle && typeof reqHandle.abort === 'function') {
            try {
              reqHandle.abort();
            } catch (_) {
              // Best-effort abort once 302 Location is already captured.
            }
          }
        }

        function tryCapture(resp, allowAbort) {
          if (settled) {
            return true;
          }
          const result = parseGmResponseToExchangeResult(resp, core);
          if (result.status === 'handoff' || result.status === 'login_required') {
            finish(result);
            if (allowAbort) {
              safeAbort();
            }
            return true;
          }
          return false;
        }

        try {
          reqHandle = gmRequestFn({
            method: 'GET',
            url: url,
            redirect: 'manual',
            anonymous: false,
            timeout: effectiveTimeout,
            onreadystatechange: function (resp) {
              if (resp && resp.readyState >= 2) {
                tryCapture(resp, true);
              }
            },
            onload: function (resp) {
              if (!tryCapture(resp, false)) {
                finish({ status: 'fallback' });
              }
            },
            onerror: function (resp) {
              if (!tryCapture(resp, false)) {
                finish({ status: 'fallback' });
              }
            },
            ontimeout: function () {
              finish({ status: 'fallback' });
            },
            onabort: function () {
              finish({ status: 'fallback' });
            },
          });
        } catch (_) {
          finish({ status: 'fallback' });
        }
      });
    };
  }

  const exported = {
    extractLocationHeader: extractLocationHeader,
    parseGmResponseToExchangeResult: parseGmResponseToExchangeResult,
    createGmExchange: createGmExchange,
  };

  if (typeof module === 'object' && module && module.exports) {
    module.exports = exported;
    return;
  }

  const core = root && root.__BVT_CORE__;
  const cssText = root && typeof root.__BVT_CSS__ === 'string' ? root.__BVT_CSS__ : '';
  const injectedClient = root && root.__BVT_CLIENT__ ? root.__BVT_CLIENT__ : null;
  if (!core || typeof document === 'undefined') {
    return;
  }

  try {
    delete root.__BVT_CORE__;
    delete root.__BVT_CSS__;
    delete root.__BVT_CLIENT__;
  } catch (_) {
    // Cleanup is best-effort.
  }

  function injectStyle(css) {
    if (!css || typeof document.createElement !== 'function') {
      return;
    }
    const existing =
      typeof document.querySelector === 'function'
        ? document.querySelector('style[' + STYLE_ATTR + '="1"]')
        : null;
    if (existing) {
      return;
    }
    const mount = document.head || document.documentElement;
    if (!mount || typeof mount.appendChild !== 'function') {
      return;
    }
    const style = document.createElement('style');
    style.setAttribute(STYLE_ATTR, '1');
    style.textContent = css;
    mount.appendChild(style);
  }

  function resolveGmRequest() {
    if (typeof GM_xmlhttpRequest === 'function') {
      return GM_xmlhttpRequest;
    }
    if (typeof GM !== 'undefined' && GM && typeof GM.xmlHttpRequest === 'function') {
      return function (details) {
        return GM.xmlHttpRequest(details);
      };
    }
    return null;
  }

  function resolveUserscriptClientInfo() {
    let handlerName = null;
    let managerVersion = null;
    let gmVersion = null;
    try {
      if (typeof GM_info !== 'undefined' && GM_info) {
        if (typeof GM_info.scriptHandler === 'string') {
          handlerName = GM_info.scriptHandler;
        }
        if (typeof GM_info.version === 'string') {
          managerVersion = GM_info.version;
        }
        if (GM_info.script && typeof GM_info.script.version === 'string') {
          gmVersion = GM_info.script.version;
        }
      }
    } catch (_) {
      // Defensive read: no extra @grant needed.
    }
    if (!handlerName || !managerVersion || !gmVersion) {
      try {
        if (typeof GM !== 'undefined' && GM && GM.info) {
          if (!handlerName && typeof GM.info.scriptHandler === 'string') {
            handlerName = GM.info.scriptHandler;
          }
          if (!managerVersion && typeof GM.info.version === 'string') {
            managerVersion = GM.info.version;
          }
          if (!gmVersion && GM.info.script && typeof GM.info.script.version === 'string') {
            gmVersion = GM.info.script.version;
          }
        }
      } catch (_) {
        // Defensive read: no extra @grant needed.
      }
    }
    let handler = handlerName ? handlerName.trim() : null;
    if (handler && managerVersion) {
      const cleanMgrVer = /^\d+(?:\.\d+){0,3}/.exec(managerVersion.trim());
      if (cleanMgrVer) {
        const combined = handler + ' ' + cleanMgrVer[0];
        if (combined.length <= 32) {
          handler = combined;
        }
      }
    }
    return {
      kind: 'userscript',
      version: (injectedClient && injectedClient.version) || gmVersion || null,
      handler: handler,
    };
  }

  const clientInfo = resolveUserscriptClientInfo();

  const INJECT_OPTIONS = {
    exchangeAndLaunch: createGmExchange(core, resolveGmRequest()),
    clientInfo: clientInfo,
  };

  let scheduledTimer = null;
  let pingHandled = false;

  function isOwnNode(node) {
    return Boolean(
      node &&
        node.nodeType === 1 &&
        typeof node.getAttribute === 'function' &&
        (node.getAttribute(core.ACTION_BAR_ATTR) === '1' ||
          node.getAttribute(core.SPLIT_PILL_ATTR) === '1' ||
          node.getAttribute(core.PING_BANNER_ATTR) === '1' ||
          node.getAttribute(STYLE_ATTR) === '1')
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
    injectStyle(cssText);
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
