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

  function isOwnNode(node) {
    return Boolean(
      node &&
        node.nodeType === 1 &&
        typeof node.getAttribute === 'function' &&
        (node.getAttribute(core.ACTION_BAR_ATTR) === '1' ||
          node.getAttribute(core.SPLIT_PILL_ATTR) === '1')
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
      core.scanAndInject(document);
    }, OBSERVER_COALESCE_MS);
  }

  function init() {
    core.scanAndInject(document);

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
