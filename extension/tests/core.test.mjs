import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
  ACTION_BAR_ATTR,
  COPY_ERROR_FEEDBACK_MS,
  DOWNLOADABLE_ID_ATTR,
  LAUNCH_DEBOUNCE_MS,
  HANDOFF_PREFIX,
  MAX_HANDOFF_URL_LENGTH,
  MAX_PING_URL_LENGTH,
  MAX_SCHEME_URL_LENGTH,
  MESSAGES,
  PING_BANNER_ATTR,
  PING_PARAM,
  PING_PREFIX,
  REQUIRED_CLIENT,
  SCHEME,
  SCHEME_PREFIX,
  SPLIT_PILL_ATTR,
  appendClientIdentityToHandoff,
  buildPingUrl,
  buildSchemeUrl,
  buildToolHandoffFromLocation,
  createActionBar,
  decodeHtmlEntities,
  detectBrowserHandler,
  execCommandCopy,
  extractPingNonce,
  extractValidDeeplinks,
  formatClientIdentity,
  getMessages,
  handlePingPage,
  injectForContainer,
  normalizeClientIdentity,
  normalizeLocale,
  parseDropdownItems,
  parseSchemeUrl,
  redactDeeplinkForLog,
  resolveLocale,
  scanAndInject,
  validateBoothDeeplinkUrl,
} from '../src/core.mjs';

class StubClassList {
  constructor(el) {
    this.el = el;
    this.set = new Set();
  }
  add(...names) {
    for (const n of names) this.set.add(n);
    this.el._className = [...this.set].join(' ');
  }
  remove(...names) {
    for (const n of names) this.set.delete(n);
    this.el._className = [...this.set].join(' ');
  }
  contains(name) {
    return this.set.has(name);
  }
}

class StubElement {
  constructor(tagName) {
    this.tagName = tagName.toUpperCase();
    this.nodeType = 1;
    this.attributes = new Map();
    this.children = [];
    this.parentNode = null;
    this.textContent = '';
    this.value = '';
    this.style = {};
    this.listeners = new Map();
    this.classList = new StubClassList(this);
    this._className = '';
  }

  get className() {
    return this._className;
  }

  set className(val) {
    this._className = val;
    this.classList.set = new Set(String(val).split(/\s+/).filter(Boolean));
  }

  get nextSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.children.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentNode.children.length
      ? this.parentNode.children[idx + 1]
      : null;
  }

  get nextElementSibling() {
    return this.nextSibling;
  }

  get previousSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.children.indexOf(this);
    return idx > 0 ? this.parentNode.children[idx - 1] : null;
  }

  get previousElementSibling() {
    return this.previousSibling;
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  appendChild(child) {
    if (child.parentNode && child.parentNode !== this) {
      child.parentNode.removeChild(child);
    } else if (child.parentNode === this) {
      const existing = this.children.indexOf(child);
      if (existing !== -1) this.children.splice(existing, 1);
    }
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  insertBefore(newNode, refNode) {
    if (newNode.parentNode) {
      newNode.parentNode.removeChild(newNode);
    }
    newNode.parentNode = this;
    if (!refNode) {
      this.children.push(newNode);
      return newNode;
    }
    const idx = this.children.indexOf(refNode);
    if (idx === -1) {
      this.children.push(newNode);
    } else {
      this.children.splice(idx, 0, newNode);
    }
    return newNode;
  }

  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx !== -1) {
      this.children.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  remove() {
    if (this.parentNode) {
      this.parentNode.removeChild(this);
    }
  }

  focus() {}

  select() {}

  setSelectionRange() {}

  querySelector(selector) {
    if (selector === 'a.bvt-launch-btn') {
      return this.findAll((el) => el.tagName === 'A' && el.classList.contains('bvt-launch-btn'))[0] || null;
    }
    if (selector === 'a.bvt-split-launch-btn') {
      return this.findAll((el) => el.tagName === 'A' && el.classList.contains('bvt-split-launch-btn'))[0] || null;
    }
    return null;
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) {
      this.listeners.set(type, []);
    }
    this.listeners.get(type).push(fn);
  }

  dispatchClick() {
    let defaultPrevented = false;
    const event = {
      preventDefault() {
        defaultPrevented = true;
      },
    };
    for (const fn of this.listeners.get('click') || []) {
      fn(event);
    }
    return { defaultPrevented };
  }

  findAll(predicate) {
    const out = [];
    const walk = (node) => {
      if (predicate(node)) out.push(node);
      for (const child of node.children) walk(child);
    };
    walk(this);
    return out;
  }
}

function createStubDocument() {
  const root = new StubElement('body');
  return {
    body: root,
    createElement(tag) {
      return new StubElement(tag);
    },
    querySelectorAll(selector) {
      if (selector === '[data-dropdown-items]') {
        return root.findAll((el) => el.getAttribute('data-dropdown-items') !== null);
      }
      return [];
    },
  };
}

test('constants match ADR-0001 v1.1 protocol contract', () => {
  assert.equal(SCHEME, 'booth-vault-toolhub');
  assert.equal(SCHEME_PREFIX, 'booth-vault-toolhub://deeplink?url=');
  assert.equal(MAX_SCHEME_URL_LENGTH, 2048);
  assert.equal(REQUIRED_CLIENT, 'booth-library-manager');
});

test('parseDropdownItems parses #118 E4-2 sanitized 2-entry array and filters strictly by client=booth-library-manager', () => {
  const rawJson = JSON.stringify([
    {
      text: 'BOOTH Library ManagerでDL',
      deeplinkDownloadableUrl:
        'https://booth.pm/downloadables/1000001/deeplink?client=booth-library-manager&variation_id=2000001',
      fallbackUrl: 'https://booth.pm/announcements/893',
      fallbackMessage: 'BOOTH Library Manager が起動しませんでした。',
    },
    {
      text: 'VRoid Hubで開く',
      deeplinkDownloadableUrl:
        'https://booth.pm/downloadables/1000001/deeplink?client=vroid&type=zip&variation_id=2000001',
      fallbackUrl: 'https://hub.vroid.com/',
      fallbackMessage: 'VRoid 連携',
    },
  ]);

  const parsed = parseDropdownItems(rawJson);
  assert.equal(parsed.length, 2);

  const valid = extractValidDeeplinks(rawJson);
  assert.equal(valid.length, 1);
  assert.equal(valid[0].downloadableId, '1000001');
  assert.equal(valid[0].variationId, '2000001');
  assert.equal(
    valid[0].httpsDeeplink,
    'https://booth.pm/downloadables/1000001/deeplink?client=booth-library-manager&variation_id=2000001'
  );
  assert.equal(
    valid[0].schemeUrl,
    'booth-vault-toolhub://deeplink?url=' + encodeURIComponent(valid[0].httpsDeeplink)
  );
});

test('parseDropdownItems handles HTML entity encoded attributes and unicode escapes', () => {
  const htmlEscaped =
    '[&quot;ignored&quot;,{&quot;text&quot;:&quot;Other Label&quot;,&quot;deeplinkDownloadableUrl&quot;:&quot;https://booth.pm/downloadables/7777777/deeplink?client=booth-library-manager\\u0026variation_id=8888888&quot;}]';

  assert.equal(decodeHtmlEntities('&quot;a&amp;b&#39;&#x22;'), '"a&b\'"');

  const valid = extractValidDeeplinks(htmlEscaped);
  assert.equal(valid.length, 1);
  assert.equal(valid[0].downloadableId, '7777777');
  assert.equal(valid[0].variationId, '8888888');
  assert.ok(valid[0].httpsDeeplink.includes('client=booth-library-manager&variation_id=8888888'));
});

test('parseDropdownItems gracefully degrades on malformed JSON, non-arrays, and empty values', () => {
  assert.deepEqual(parseDropdownItems(null), []);
  assert.deepEqual(parseDropdownItems(undefined), []);
  assert.deepEqual(parseDropdownItems(''), []);
  assert.deepEqual(parseDropdownItems('   '), []);
  assert.deepEqual(parseDropdownItems('{not valid json'), []);
  assert.deepEqual(parseDropdownItems('{"deeplinkDownloadableUrl":"https://booth.pm/downloadables/1/deeplink?client=booth-library-manager"}'), []);
  assert.deepEqual(extractValidDeeplinks('[{}, {"deeplinkDownloadableUrl": ""}, {"deeplinkDownloadableUrl": null}]'), []);
});

test('validateBoothDeeplinkUrl enforces strict https, booth.pm host, numeric downloadable ID, client param, and rejects control chars', () => {
  const ok = validateBoothDeeplinkUrl(
    'https://booth.pm/downloadables/1234567/deeplink?client=booth-library-manager&variation_id=7654321'
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.downloadableId, '1234567');
  assert.equal(ok.variationId, '7654321');
  assert.equal(
    ok.url,
    'https://booth.pm/downloadables/1234567/deeplink?client=booth-library-manager&variation_id=7654321'
  );

  const rejectedCases = [
    ['http protocol', 'http://booth.pm/downloadables/1234567/deeplink?client=booth-library-manager'],
    ['javascript protocol', 'javascript:alert(1)'],
    ['handoff protocol', 'booth-library-manager://item-import?dlurl=https://s6.booth.pm/x'],
    ['subdomain host', 'https://shop.booth.pm/downloadables/1234567/deeplink?client=booth-library-manager'],
    ['lookalike host', 'https://booth.pm.evil.example/downloadables/1234567/deeplink?client=booth-library-manager'],
    ['credentials in URL', 'https://user:pass@booth.pm/downloadables/1234567/deeplink?client=booth-library-manager'],
    ['explicit port', 'https://booth.pm:8443/downloadables/1234567/deeplink?client=booth-library-manager'],
    ['non-numeric id', 'https://booth.pm/downloadables/abc123/deeplink?client=booth-library-manager'],
    ['path traversal', 'https://booth.pm/downloadables/1234567/../deeplink?client=booth-library-manager'],
    ['extra path segment', 'https://booth.pm/downloadables/1234567/deeplink/extra?client=booth-library-manager'],
    ['missing client', 'https://booth.pm/downloadables/1234567/deeplink?variation_id=1'],
    ['wrong client', 'https://booth.pm/downloadables/1234567/deeplink?client=vroid'],
    ['duplicate client', 'https://booth.pm/downloadables/1234567/deeplink?client=booth-library-manager&client=other'],
    ['fragment present', 'https://booth.pm/downloadables/1234567/deeplink?client=booth-library-manager#frag'],
    ['newline injection', 'https://booth.pm/downloadables/1234567/deeplink?client=booth-library-manager\n'],
    ['carriage return', 'https://booth.pm/downloadables/1234567/deeplink?client=booth-library-manager\r&x=1'],
    ['tab character', 'https://booth.pm/downloadables/1234567/deeplink?client=booth-library-manager\t'],
    ['null byte', 'https://booth.pm/downloadables/1234567/deeplink?client=booth-library-manager\u0000'],
    ['leading space', ' https://booth.pm/downloadables/1234567/deeplink?client=booth-library-manager'],
  ];

  for (const [label, url] of rejectedCases) {
    const res = validateBoothDeeplinkUrl(url);
    assert.equal(res.ok, false, `Expected rejection for ${label}`);
  }
});

test('buildSchemeUrl and parseSchemeUrl preserve lossless round-trip and enforce 2048-char ceiling', () => {
  const source =
    'https://booth.pm/downloadables/3000123/deeplink?client=booth-library-manager&variation_id=9000456';
  const built = buildSchemeUrl(source);
  assert.equal(built.ok, true);
  assert.ok(built.schemeUrl.startsWith(SCHEME_PREFIX));
  assert.ok(built.schemeUrl.length <= MAX_SCHEME_URL_LENGTH);

  const parsed = parseSchemeUrl(built.schemeUrl);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.httpsDeeplink, source);
  assert.equal(parsed.downloadableId, '3000123');
  assert.equal(parsed.variationId, '9000456');

  const baseOversized =
    'https://booth.pm/downloadables/3000123/deeplink?client=booth-library-manager&pad=';
  const baseEncodedLen = SCHEME_PREFIX.length + encodeURIComponent(baseOversized).length;
  const exactLimitUrl = baseOversized + 'a'.repeat(MAX_SCHEME_URL_LENGTH - baseEncodedLen);
  const atLimit = buildSchemeUrl(exactLimitUrl);
  assert.equal(atLimit.ok, true);
  assert.equal(atLimit.schemeUrl.length, MAX_SCHEME_URL_LENGTH);
  assert.equal(parseSchemeUrl(atLimit.schemeUrl).ok, true);

  const overLimitUrl = exactLimitUrl + 'a';
  const tooLong = buildSchemeUrl(overLimitUrl);
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.reason, 'exceeds_max_length');

  assert.equal(parseSchemeUrl(built.schemeUrl + '&extra=1').ok, false);
  assert.equal(parseSchemeUrl(built.schemeUrl + '#hash').ok, false);
  assert.equal(parseSchemeUrl('boothvault://deeplink?url=' + encodeURIComponent(source)).ok, false);
});

test('redactDeeplinkForLog never leaks sensitive IDs or unknown tokens', () => {
  const valid =
    'https://booth.pm/downloadables/9998887/deeplink?client=booth-library-manager&variation_id=1122334&token=secret';
  const redacted = redactDeeplinkForLog(valid);
  assert.equal(redacted, 'https://booth.pm/downloadables/<id>/deeplink?client=booth-library-manager');
  assert.ok(!redacted.includes('9998887'));
  assert.ok(!redacted.includes('secret'));
  assert.equal(redactDeeplinkForLog('https://s6.booth.pm/file.zip?X-Amz-Signature=deadbeef'), '<redacted>');
});

test('multi-variation injection binds each container independently, preserves official controls, and is idempotent', () => {
  const doc = createStubDocument();

  const variation1 = doc.createElement('div');
  variation1.className = 'variation-item';
  const officialBtn1 = doc.createElement('a');
  officialBtn1.textContent = '無料ダウンロード';
  const dropdown1 = doc.createElement('div');
  dropdown1.className = 'js-download-free-button';
  dropdown1.setAttribute('data-test', 'other-downloads-button');
  dropdown1.setAttribute(
    'data-dropdown-items',
    JSON.stringify([
      {
        text: 'BOOTH Library ManagerでDL',
        deeplinkDownloadableUrl:
          'https://booth.pm/downloadables/1111111/deeplink?client=booth-library-manager&variation_id=501',
      },
      {
        text: 'VRoid',
        deeplinkDownloadableUrl:
          'https://booth.pm/downloadables/1111111/deeplink?client=vroid&variation_id=501',
      },
    ])
  );
  variation1.appendChild(officialBtn1);
  variation1.appendChild(dropdown1);

  const variation2 = doc.createElement('div');
  variation2.className = 'variation-item';
  const dropdown2 = doc.createElement('div');
  dropdown2.className = 'js-download-free-button';
  dropdown2.setAttribute(
    'data-dropdown-items',
    JSON.stringify([
      {
        text: 'BOOTH Library ManagerでDL',
        deeplinkDownloadableUrl:
          'https://booth.pm/downloadables/2222222/deeplink?client=booth-library-manager&variation_id=502',
      },
    ])
  );
  variation2.appendChild(dropdown2);

  const variation3Invalid = doc.createElement('div');
  const dropdown3 = doc.createElement('div');
  dropdown3.setAttribute('data-dropdown-items', '[{"text":"VRoid only","deeplinkDownloadableUrl":"https://booth.pm/downloadables/3333333/deeplink?client=vroid"}]');
  variation3Invalid.appendChild(dropdown3);

  doc.body.appendChild(variation1);
  doc.body.appendChild(variation2);
  doc.body.appendChild(variation3Invalid);

  const firstRun = scanAndInject(doc);
  assert.equal(firstRun.containersScanned, 3);
  assert.equal(firstRun.buttonsInjected, 2);

  // Coexistence: official button and dropdown untouched in variation1, zero custom attributes on official container.
  assert.equal(variation1.children.length, 3);
  assert.equal(variation1.children[0], officialBtn1);
  assert.equal(variation1.children[1], dropdown1);
  assert.equal(variation1.children[2].getAttribute(ACTION_BAR_ATTR), '1');
  assert.equal(variation1.children[2].getAttribute(DOWNLOADABLE_ID_ATTR), '1111111');
  assert.deepEqual([...dropdown1.attributes.keys()].sort(), ['data-dropdown-items', 'data-test']);

  assert.equal(variation2.children.length, 2);
  assert.equal(variation2.children[0], dropdown2);
  assert.equal(variation2.children[1].getAttribute(DOWNLOADABLE_ID_ATTR), '2222222');
  assert.deepEqual([...dropdown2.attributes.keys()], ['data-dropdown-items']);

  // Invalid / non-BLM container must not receive any injected node or attribute.
  assert.equal(variation3Invalid.children.length, 1);
  assert.deepEqual([...dropdown3.attributes.keys()], ['data-dropdown-items']);

  // Verify href binding does not cross variations.
  const link1 = variation1.children[2].children[0];
  const link2 = variation2.children[1].children[0];
  assert.equal(link1.tagName, 'A');
  assert.equal(link1.getAttribute('rel'), 'noopener noreferrer');
  assert.equal(parseSchemeUrl(link1.getAttribute('href')).downloadableId, '1111111');
  assert.equal(parseSchemeUrl(link2.getAttribute('href')).downloadableId, '2222222');

  // Idempotency: re-running scanAndInject must inject 0 duplicate buttons.
  const secondRun = scanAndInject(doc);
  assert.equal(secondRun.buttonsInjected, 0);
  assert.equal(variation1.children.length, 3);
  assert.equal(variation2.children.length, 2);

  // Single-container re-check with unchanged payload skips without mutating.
  const thirdRun = injectForContainer(doc, dropdown1);
  assert.equal(thirdRun.skipped, true);
  assert.equal(thirdRun.injected, 0);
  assert.equal(thirdRun.removed, 0);

  // In-place update of data-dropdown-items on reused container must rebuild stale bar.
  dropdown1.setAttribute(
    'data-dropdown-items',
    JSON.stringify([
      {
        text: 'BOOTH Library ManagerでDL',
        deeplinkDownloadableUrl:
          'https://booth.pm/downloadables/9999999/deeplink?client=booth-library-manager&variation_id=509',
      },
    ])
  );
  const rebuildRun = injectForContainer(doc, dropdown1);
  assert.equal(rebuildRun.skipped, false);
  assert.equal(rebuildRun.removed, 1);
  assert.equal(rebuildRun.injected, 1);
  assert.equal(variation1.children.length, 3);
  assert.equal(variation1.children[2].getAttribute(DOWNLOADABLE_ID_ATTR), '9999999');
  assert.equal(
    parseSchemeUrl(variation1.children[2].children[0].getAttribute('href')).downloadableId,
    '9999999'
  );
  assert.deepEqual([...dropdown1.attributes.keys()].sort(), ['data-dropdown-items', 'data-test']);

  // Updating container to invalid / non-BLM payload must remove stale action bar.
  dropdown1.setAttribute(
    'data-dropdown-items',
    JSON.stringify([
      {
        text: 'VRoid only',
        deeplinkDownloadableUrl:
          'https://booth.pm/downloadables/9999999/deeplink?client=vroid&variation_id=509',
      },
    ])
  );
  const clearRun = injectForContainer(doc, dropdown1);
  assert.equal(clearRun.skipped, false);
  assert.equal(clearRun.removed, 1);
  assert.equal(clearRun.injected, 0);
  assert.equal(variation1.children.length, 2);
});

test('launch button uses neutral ADR SI-10 wording, preserves synchronous first click gesture, debounces rapid double-clicks, and copy button falls back to execCommandCopy', async () => {
  const doc = createStubDocument();
  let fakeNow = 10000;
  const timers = [];
  const copied = [];

  const entry = buildSchemeUrl(
    'https://booth.pm/downloadables/4444444/deeplink?client=booth-library-manager&variation_id=601'
  );
  const bar = createActionBar(doc, entry, {
    locale: 'zh',
    now: () => fakeNow,
    setTimeout: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    copyText: (text) => {
      copied.push(text);
      return Promise.resolve();
    },
  });

  const [launchLink, copyBtn] = bar.children;
  const launchLabel = launchLink.children[1];
  assert.equal(copied.length, 0, 'Must never auto-copy to clipboard');

  // First click: MUST NOT call preventDefault so browser processes native <a href> gesture.
  const click1 = launchLink.dispatchClick();
  assert.equal(click1.defaultPrevented, false);
  assert.equal(launchLink.classList.contains('bvt-launch-btn--launched'), true);
  assert.equal(launchLabel.textContent, '已发送唤起请求…');
  assert.equal(copied.length, 0, 'Clicking main launch button must not touch clipboard');

  // Rapid second click within 1.5s debounce window: MUST be prevented.
  fakeNow += 500;
  const click2 = launchLink.dispatchClick();
  assert.equal(click2.defaultPrevented, true);

  // After debounce expires: reset timer and allow next click.
  fakeNow += LAUNCH_DEBOUNCE_MS;
  timers[0].fn();
  assert.equal(launchLink.classList.contains('bvt-launch-btn--launched'), false);
  assert.equal(launchLabel.textContent, 'BOOTH Vault Toolhub 下载');
  const click3 = launchLink.dispatchClick();
  assert.equal(click3.defaultPrevented, false);

  // Explicit click on copy button copies the validated https deeplink.
  const copyClick = copyBtn.dispatchClick();
  assert.equal(copyClick.defaultPrevented, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(copied, [entry.httpsDeeplink]);
  assert.equal(copyBtn.textContent, '已复制');

  // Fallback path: when clipboard API rejects, execCommandCopy copies text and removes temporary textarea.
  const fallbackDoc = createStubDocument();
  const execCopied = [];
  fallbackDoc.execCommand = (cmd) => {
    assert.equal(cmd, 'copy');
    const ta = fallbackDoc.body.findAll((el) => el.tagName === 'TEXTAREA')[0];
    assert.ok(ta, 'Temporary textarea must be mounted during execCommand');
    assert.equal(ta.getAttribute('readonly'), '');
    execCopied.push(ta.value);
    return true;
  };
  const fallbackTimers = [];
  const fallbackBar = createActionBar(fallbackDoc, entry, {
    locale: 'zh',
    setTimeout: (fn, ms) => {
      fallbackTimers.push({ fn, ms });
      return fallbackTimers.length;
    },
    copyText: () => Promise.reject(new Error('clipboard_denied')),
  });
  fallbackBar.children[1].dispatchClick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(execCopied, [entry.httpsDeeplink]);
  assert.equal(fallbackBar.children[1].textContent, '已复制');
  assert.equal(
    fallbackDoc.body.findAll((el) => el.tagName === 'TEXTAREA').length,
    0,
    'Temporary textarea must be removed immediately in finally'
  );

  // Double-failure path: both clipboard and execCommand fail -> actionable error for 2.5s.
  const failDoc = createStubDocument();
  failDoc.execCommand = () => false;
  const failTimers = [];
  const failBar = createActionBar(failDoc, entry, {
    locale: 'zh',
    setTimeout: (fn, ms) => {
      failTimers.push({ fn, ms });
      return failTimers.length;
    },
    copyText: () => Promise.reject(new Error('clipboard_denied')),
  });
  failBar.children[1].dispatchClick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(failBar.children[1].textContent, '复制失败，请检查剪贴板权限');
  assert.equal(failBar.children[1].classList.contains('bvt-copy-btn--error'), true);
  assert.equal(failTimers[0].ms, COPY_ERROR_FEEDBACK_MS);
  assert.equal(failDoc.body.findAll((el) => el.tagName === 'TEXTAREA').length, 0);
  failTimers[0].fn();
  assert.equal(failBar.children[1].textContent, '复制链接');

  // Direct execCommandCopy guard when execCommand unavailable.
  assert.equal(execCommandCopy(createStubDocument(), entry.httpsDeeplink), false);
});

test('static security audit: source scripts contain zero forbidden APIs (document.cookie, XHR, eval, innerHTML)', () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const srcFiles = ['core.js', 'core.mjs', 'content.js', 'bg.js'];
  const forbiddenPatterns = [
    /\bdocument\.cookie\b/,
    /\bXMLHttpRequest\b/,
    /\beval\s*\(/,
    /\bnew\s+Function\b/,
    /\.innerHTML\b/,
    /\.outerHTML\b/,
    /\binsertAdjacentHTML\b/,
  ];

  for (const name of srcFiles) {
    const code = fs.readFileSync(path.join(testDir, '..', 'src', name), 'utf8');
    for (const pattern of forbiddenPatterns) {
      assert.equal(
        pattern.test(code),
        false,
        `Forbidden pattern ${pattern} matched in extension/src/${name}`
      );
    }
    if (name === 'core.js' || name === 'core.mjs') {
      assert.equal(/\bfetch\s*\(/.test(code), false, `fetch() must stay out of extension/src/${name}`);
    }
  }
});

test('browser classic-script execution: core.js + content.js run in isolated world without module, clean up global, and observe dynamic DOM', () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const coreCode = fs.readFileSync(path.join(testDir, '..', 'src', 'core.js'), 'utf8');
  const contentCode = fs.readFileSync(path.join(testDir, '..', 'src', 'content.js'), 'utf8');

  const doc = createStubDocument();
  doc.readyState = 'complete';
  const variation1 = doc.createElement('div');
  const dropdown1 = doc.createElement('div');
  dropdown1.setAttribute(
    'data-dropdown-items',
    JSON.stringify([
      {
        deeplinkDownloadableUrl:
          'https://booth.pm/downloadables/5555555/deeplink?client=booth-library-manager&variation_id=701',
      },
    ])
  );
  variation1.appendChild(dropdown1);
  doc.body.appendChild(variation1);

  let observerCallback = null;
  let observedOptions = null;
  let scheduledFn = null;
  class StubMutationObserver {
    constructor(cb) {
      observerCallback = cb;
    }
    observe(_target, opts) {
      observedOptions = opts;
    }
  }

  const sandbox = {
    document: doc,
    URL,
    MutationObserver: StubMutationObserver,
    setTimeout(fn) {
      scheduledFn = fn;
      return 1;
    },
    Date,
    Promise,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(coreCode, sandbox);
  vm.runInContext(contentCode, sandbox);

  assert.equal('__BVT_CORE__' in sandbox, false, 'content.js should remove isolated-world global reference');
  assert.equal(observedOptions.attributes, true);
  assert.deepEqual(Array.from(observedOptions.attributeFilter), ['data-dropdown-items']);
  assert.equal(variation1.children.length, 2);
  assert.equal(variation1.children[1].getAttribute(DOWNLOADABLE_ID_ATTR), '5555555');

  // Mutation containing only our own injected bar must NOT schedule a rescan.
  observerCallback([{ type: 'childList', addedNodes: [variation1.children[1]] }]);
  assert.equal(scheduledFn, null);

  // Dynamic variation addition MUST trigger coalesced rescan and inject once.
  const variation2 = doc.createElement('div');
  const dropdown2 = doc.createElement('div');
  dropdown2.setAttribute(
    'data-dropdown-items',
    JSON.stringify([
      {
        deeplinkDownloadableUrl:
          'https://booth.pm/downloadables/6666666/deeplink?client=booth-library-manager&variation_id=702',
      },
    ])
  );
  variation2.appendChild(dropdown2);
  doc.body.appendChild(variation2);

  observerCallback([{ type: 'childList', addedNodes: [variation2] }]);
  assert.equal(typeof scheduledFn, 'function');
  scheduledFn();
  scheduledFn = null;
  assert.equal(variation2.children.length, 2);
  assert.equal(variation2.children[1].getAttribute(DOWNLOADABLE_ID_ATTR), '6666666');

  // Attribute mutation on data-dropdown-items MUST trigger rescan and replace stale bar.
  dropdown2.setAttribute(
    'data-dropdown-items',
    JSON.stringify([
      {
        deeplinkDownloadableUrl:
          'https://booth.pm/downloadables/7777777/deeplink?client=booth-library-manager&variation_id=703',
      },
    ])
  );
  observerCallback([{ type: 'attributes', attributeName: 'data-dropdown-items', addedNodes: [] }]);
  assert.equal(typeof scheduledFn, 'function');
  scheduledFn();
  assert.equal(variation2.children.length, 2);
  assert.equal(variation2.children[1].getAttribute(DOWNLOADABLE_ID_ATTR), '7777777');
});

test('split-pill layout wraps BOOTH official download button without mutating its attributes, stays idempotent, rebuilds on update, and unwraps cleanly on invalidation', () => {
  const doc = createStubDocument();
  let fakeNow = 20000;
  const timers = [];
  const opts = {
    locale: 'zh',
    now: () => fakeNow,
    setTimeout: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
  };

  const cartWrap = doc.createElement('div');
  cartWrap.className = 'cart-button-wrap';

  const officialBtn = doc.createElement('a');
  officialBtn.className = 'btn rounded-oval add-cart full-length';
  officialBtn.setAttribute('href', 'https://booth.pm/downloadables/7626680');

  const mtWrap = doc.createElement('div');
  mtWrap.className = 'mt-[10px]';

  const fileLabel = doc.createElement('div');
  fileLabel.textContent = 'Sample.zip';

  const dropdown = doc.createElement('div');
  dropdown.className = 'js-download-free-button w-full';
  dropdown.setAttribute('data-test', 'other-downloads-button');
  dropdown.setAttribute(
    'data-dropdown-items',
    JSON.stringify([
      {
        text: 'BOOTH Library ManagerでDL',
        deeplinkDownloadableUrl:
          'https://booth.pm/downloadables/7626680/deeplink?client=booth-library-manager&variation_id=12451400',
      },
    ])
  );

  mtWrap.appendChild(fileLabel);
  mtWrap.appendChild(dropdown);
  cartWrap.appendChild(officialBtn);
  cartWrap.appendChild(mtWrap);
  doc.body.appendChild(cartWrap);

  const firstRun = scanAndInject(doc, opts);
  assert.equal(firstRun.containersScanned, 1);
  assert.equal(firstRun.buttonsInjected, 1);

  assert.equal(cartWrap.children.length, 2);
  const pill = cartWrap.children[0];
  assert.equal(cartWrap.children[1], mtWrap);
  assert.equal(pill.getAttribute(SPLIT_PILL_ATTR), '1');
  assert.equal(pill.getAttribute(DOWNLOADABLE_ID_ATTR), '7626680');
  assert.equal(pill.children.length, 2);
  assert.equal(pill.children[0], officialBtn);
  assert.deepEqual([...officialBtn.attributes.keys()], ['href']);
  assert.equal(officialBtn.className, 'btn rounded-oval add-cart full-length');
  assert.deepEqual([...dropdown.attributes.keys()].sort(), ['data-dropdown-items', 'data-test']);

  const splitLaunch = pill.children[1];
  assert.equal(splitLaunch.tagName, 'A');
  assert.equal(splitLaunch.className, 'bvt-split-launch-btn');
  assert.equal(splitLaunch.getAttribute('rel'), 'noopener noreferrer');
  assert.equal(parseSchemeUrl(splitLaunch.getAttribute('href')).downloadableId, '7626680');
  assert.equal(splitLaunch.children[0].textContent, 'BOOTH Vault Toolhub');
  assert.equal(splitLaunch.children[1].children[0].textContent, 'BVT');
  assert.equal(splitLaunch.children[1].children[1].textContent, '本地下载');
  assert.equal(splitLaunch.children[1].children[2].textContent, '非官方');

  // Copy-only bar sits immediately after dropdown inside mtWrap.
  assert.equal(mtWrap.children.length, 3);
  const copyOnlyBar = mtWrap.children[2];
  assert.equal(copyOnlyBar.getAttribute(ACTION_BAR_ATTR), '1');
  assert.equal(copyOnlyBar.classList.contains('bvt-action-bar--copy-only'), true);
  assert.equal(copyOnlyBar.getAttribute(DOWNLOADABLE_ID_ATTR), '7626680');
  assert.equal(copyOnlyBar.children[0].textContent, '复制 Toolhub 链接');

  // Verify neutral SI-10 click & 1.5s debounce on split launch button.
  const c1 = splitLaunch.dispatchClick();
  assert.equal(c1.defaultPrevented, false);
  assert.equal(splitLaunch.classList.contains('bvt-launch-btn--launched'), true);
  assert.equal(splitLaunch.children[0].textContent, '已发送唤起请求…');
  fakeNow += 400;
  const c2 = splitLaunch.dispatchClick();
  assert.equal(c2.defaultPrevented, true);
  fakeNow += LAUNCH_DEBOUNCE_MS;
  timers[0].fn();
  assert.equal(splitLaunch.classList.contains('bvt-launch-btn--launched'), false);
  assert.equal(splitLaunch.children[0].textContent, 'BOOTH Vault Toolhub');
  assert.equal(splitLaunch.children[1].children[0].textContent, 'BVT');
  assert.equal(splitLaunch.children[1].children[1].textContent, '本地下载');
  assert.equal(splitLaunch.children[1].children[2].textContent, '非官方');

  // Re-scan must be strictly idempotent.
  const secondRun = injectForContainer(doc, dropdown, opts);
  assert.equal(secondRun.skipped, true);
  assert.equal(secondRun.injected, 0);
  assert.equal(secondRun.removed, 0);

  // In-place update must rebuild split pill href & copy-only bar cleanly.
  dropdown.setAttribute(
    'data-dropdown-items',
    JSON.stringify([
      {
        text: 'BOOTH Library ManagerでDL',
        deeplinkDownloadableUrl:
          'https://booth.pm/downloadables/8888888/deeplink?client=booth-library-manager&variation_id=12451499',
      },
    ])
  );
  const updateRun = injectForContainer(doc, dropdown, opts);
  assert.equal(updateRun.skipped, false);
  assert.equal(updateRun.removed, 2);
  assert.equal(updateRun.injected, 1);
  assert.equal(cartWrap.children[0].getAttribute(DOWNLOADABLE_ID_ATTR), '8888888');
  assert.equal(
    parseSchemeUrl(cartWrap.children[0].children[1].getAttribute('href')).downloadableId,
    '8888888'
  );
  assert.equal(mtWrap.children[2].getAttribute(DOWNLOADABLE_ID_ATTR), '8888888');

  // Invalidating payload must cleanly unwrap officialBtn back to original position and drop own nodes.
  dropdown.setAttribute(
    'data-dropdown-items',
    JSON.stringify([
      {
        text: 'VRoid only',
        deeplinkDownloadableUrl:
          'https://booth.pm/downloadables/8888888/deeplink?client=vroid&variation_id=12451499',
      },
    ])
  );
  const clearRun = injectForContainer(doc, dropdown, opts);
  assert.equal(clearRun.skipped, false);
  assert.equal(clearRun.removed, 2);
  assert.equal(clearRun.injected, 0);
  assert.equal(cartWrap.children.length, 2);
  assert.equal(cartWrap.children[0], officialBtn);
  assert.equal(cartWrap.children[1], mtWrap);
  assert.equal(mtWrap.children.length, 2);
  assert.equal(mtWrap.children[1], dropdown);
});

test('i18n resolves zh/ja/en deterministically and localizes split-pill, copy-only, and standalone UI', () => {
  assert.equal(normalizeLocale('zh-CN'), 'zh');
  assert.equal(normalizeLocale('zh_TW'), 'zh');
  assert.equal(normalizeLocale('ja-JP'), 'ja');
  assert.equal(normalizeLocale('en-US'), 'en');
  assert.equal(normalizeLocale('ko-KR'), null);

  const jaPageDoc = createStubDocument();
  jaPageDoc.documentElement = jaPageDoc.createElement('html');
  jaPageDoc.documentElement.lang = 'ja';
  jaPageDoc.location = { pathname: '/ja/items/7437723' };

  // Browser UI language takes priority over BOOTH page /ja/ URL & <html lang="ja">.
  assert.equal(resolveLocale(jaPageDoc, { uiLanguage: 'zh-CN' }), 'zh');
  assert.equal(resolveLocale(jaPageDoc, { uiLanguage: 'ja' }), 'ja');
  assert.equal(resolveLocale(jaPageDoc, { uiLanguage: 'en-GB' }), 'en');

  // Unsupported browser UI language falls back to <html lang>, then URL path, then 'en'.
  assert.equal(resolveLocale(jaPageDoc, { uiLanguage: 'fr-FR' }), 'ja');

  const pathOnlyDoc = createStubDocument();
  pathOnlyDoc.location = { pathname: '/zh-cn/items/7437723' };
  assert.equal(resolveLocale(pathOnlyDoc, { uiLanguage: 'fr-FR' }), 'zh');

  const fallbackDoc = createStubDocument();
  fallbackDoc.location = { pathname: '/items/7437723' };
  assert.equal(resolveLocale(fallbackDoc, { uiLanguage: 'de-DE' }), 'en');

  const expectedLocales = [
    ['zh', 'BOOTH Vault Toolhub', '本地下载', '非官方', '复制 Toolhub 链接', 'BOOTH Vault Toolhub 下载', '已发送唤起请求…'],
    ['ja', 'BOOTH Vault Toolhub', 'ローカルDL', '非公式', 'Toolhub リンクをコピー', 'BOOTH Vault Toolhub でDL', '起動リクエスト送信中…'],
    ['en', 'BOOTH Vault Toolhub', 'Local DL', 'Unofficial', 'Copy Toolhub link', 'Download in Toolhub', 'Launch requested…'],
  ];

  for (const [locale, splitMain, splitAction, unofficial, copyOnlyLabel, standaloneLabel, launching] of expectedLocales) {
    assert.ok(MESSAGES[locale]);
    assert.equal(getMessages(fallbackDoc, { locale }).splitMain, splitMain);

    const doc = createStubDocument();
    const cartWrap = doc.createElement('div');
    const officialBtn = doc.createElement('a');
    officialBtn.className = 'btn rounded-oval add-cart full-length';
    const mtWrap = doc.createElement('div');
    const dropdown = doc.createElement('div');
    dropdown.setAttribute(
      'data-dropdown-items',
      JSON.stringify([
        {
          deeplinkDownloadableUrl:
            'https://booth.pm/downloadables/7626680/deeplink?client=booth-library-manager&variation_id=12451400',
        },
      ])
    );
    mtWrap.appendChild(dropdown);
    cartWrap.appendChild(officialBtn);
    cartWrap.appendChild(mtWrap);
    doc.body.appendChild(cartWrap);

    let fakeNow = 1000;
    const timers = [];
    scanAndInject(doc, {
      locale,
      now: () => fakeNow,
      setTimeout: (fn, ms) => {
        timers.push({ fn, ms });
        return timers.length;
      },
    });

    const splitLaunch = cartWrap.children[0].children[1];
    assert.equal(splitLaunch.children[0].textContent, splitMain);
    assert.equal(splitLaunch.children[1].children[0].textContent, 'BVT');
    assert.equal(splitLaunch.children[1].children[1].textContent, splitAction);
    assert.equal(splitLaunch.children[1].children[2].textContent, unofficial);
    assert.equal(mtWrap.children[1].children[0].textContent, copyOnlyLabel);

    splitLaunch.dispatchClick();
    assert.equal(splitLaunch.children[0].textContent, launching);
    timers[0].fn();
    assert.equal(splitLaunch.children[0].textContent, splitMain);

    const entry = buildSchemeUrl(
      'https://booth.pm/downloadables/7626680/deeplink?client=booth-library-manager&variation_id=12451400'
    );
    const bar = createActionBar(doc, entry, { locale });
    assert.equal(bar.children[0].children[1].textContent, standaloneLabel);
    assert.equal(bar.children[0].children[2].textContent, unofficial);
  }
});

test('buildToolHandoffFromLocation validates CDN dlurl, whitelists params, detects login redirect, and rejects unsafe targets', () => {
  const dlurl =
    'https://s6.booth.pm/00000000-0000-0000-0000-000000000000/f/12345678/12345678/sample.zip?X-Amz-Date=20261225T120000Z&X-Amz-Expires=180&X-Amz-Signature=REDACTED';
  const loc =
    `booth-library-manager://item-import?dlurl=${encodeURIComponent(dlurl)}` +
    '&downloadable_filename=sample.zip&item_id=7437723&variation_id=9988&order_id=&extra=dropme';
  const built = buildToolHandoffFromLocation(loc);
  assert.equal(built.status, 'handoff');
  assert.ok(built.handoffUrl.startsWith(HANDOFF_PREFIX));
  assert.ok(built.handoffUrl.length <= MAX_HANDOFF_URL_LENGTH);
  const parsed = new URL(built.handoffUrl);
  assert.equal(parsed.searchParams.get('dlurl'), dlurl);
  assert.equal(parsed.searchParams.get('item_id'), '7437723');
  assert.equal(parsed.searchParams.get('variation_id'), '9988');
  assert.equal(parsed.searchParams.get('downloadable_filename'), 'sample.zip');
  assert.equal(parsed.searchParams.has('extra'), false);

  assert.deepEqual(buildToolHandoffFromLocation('https://booth.pm/users/sign_in'), {
    status: 'login_required',
  });
  assert.deepEqual(buildToolHandoffFromLocation('/users/sign_in'), {
    status: 'login_required',
  });

  // Non-*.booth.pm CDN host, bare booth.pm, http, or malformed -> fallback safely.
  assert.equal(
    buildToolHandoffFromLocation(
      'booth-library-manager://item-import?dlurl=https%3A%2F%2Fevil.example%2Fa.zip'
    ).status,
    'fallback'
  );
  assert.equal(
    buildToolHandoffFromLocation(
      'booth-library-manager://item-import?dlurl=https%3A%2F%2Fbooth.pm%2Fa.zip'
    ).status,
    'fallback'
  );
  assert.equal(
    buildToolHandoffFromLocation(
      'booth-library-manager://item-import?dlurl=http%3A%2F%2Fs6.booth.pm%2Fa.zip'
    ).status,
    'fallback'
  );
  assert.equal(buildToolHandoffFromLocation('https://evil.example/other').status, 'fallback');
});

test('exchangeAndLaunch flow handles handoff, login_required, and fallback cleanly without touching clipboard', async () => {
  const doc = createStubDocument();
  const entry = buildSchemeUrl(
    'https://booth.pm/downloadables/7626680/deeplink?client=booth-library-manager&variation_id=12451400'
  );
  const handoffUrl =
    'booth-vault-toolhub://handoff?dlurl=https%3A%2F%2Fs6.booth.pm%2Ff%2F1%2F1%2Fa.zip&item_id=7437723';

  // 1) Handoff succeeds -> navigates to booth-vault-toolhub://handoff?...
  const nav1 = [];
  const timers1 = [];
  const bar1 = createActionBar(doc, entry, {
    locale: 'zh',
    setTimeout: (fn, ms) => {
      timers1.push({ fn, ms });
      return timers1.length;
    },
    navigate: (url) => nav1.push(url),
    exchangeAndLaunch: () => Promise.resolve({ status: 'handoff', handoffUrl }),
  });
  const ev1 = bar1.children[0].dispatchClick();
  assert.equal(ev1.defaultPrevented, true);
  assert.equal(bar1.children[0].children[1].textContent, '正在获取直链…');
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(nav1, [handoffUrl]);
  assert.equal(bar1.children[0].children[1].textContent, '已发送唤起请求…');
  timers1[0].fn();
  assert.equal(bar1.children[0].children[1].textContent, 'BOOTH Vault Toolhub 下载');

  // 2) Login required -> shows prompt, does NOT navigate.
  const nav2 = [];
  const bar2 = createActionBar(doc, entry, {
    locale: 'zh',
    setTimeout: () => 1,
    navigate: (url) => nav2.push(url),
    exchangeAndLaunch: () => Promise.resolve({ status: 'login_required' }),
  });
  bar2.children[0].dispatchClick();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(nav2, []);
  assert.equal(bar2.children[0].children[1].textContent, '请先登录 BOOTH');

  // 3) Exchange fallback / error -> falls back to Model-B booth-vault-toolhub://deeplink?url=...
  const nav3 = [];
  const bar3 = createActionBar(doc, entry, {
    locale: 'zh',
    setTimeout: () => 1,
    navigate: (url) => nav3.push(url),
    exchangeAndLaunch: () => Promise.reject(new Error('runtime_down')),
  });
  bar3.children[0].dispatchClick();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(nav3, [entry.schemeUrl]);
});

test('bg.js captures 302 onHeadersReceived Location and rewrites to booth-vault-toolhub://handoff', async () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const bgCode = fs.readFileSync(path.join(testDir, '..', 'src', 'bg.js'), 'utf8');
  let headerListener = null;
  let messageListener = null;
  let capturedFilter = null;
  const deeplinkUrl =
    'https://booth.pm/downloadables/12345678/deeplink?client=booth-library-manager&variation_id=9988';
  const dlurl =
    'https://s6.booth.pm/00000000-0000-0000-0000-000000000000/f/12345678/12345678/sample.zip?X-Amz-Signature=SIG';
  const locationHeader =
    `booth-library-manager://item-import?dlurl=${encodeURIComponent(dlurl)}&item_id=7437723&variation_id=9988&downloadable_filename=sample.zip&order_id=`;

  const sandbox = {
    URL,
    URLSearchParams,
    Map,
    Promise,
    setTimeout,
    clearTimeout,
    __BVT_BG_TEST__: {},
    fetch: () => {
      headerListener({
        url: deeplinkUrl,
        responseHeaders: [{ name: 'Location', value: locationHeader }],
      });
      return Promise.reject(new TypeError('ERR_UNSAFE_REDIRECT'));
    },
    chrome: {
      webRequest: {
        onHeadersReceived: {
          addListener(fn, filter) {
            headerListener = fn;
            capturedFilter = filter;
          },
        },
      },
      runtime: {
        onMessage: {
          addListener(fn) {
            messageListener = fn;
          },
        },
      },
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(bgCode, sandbox);

  assert.deepEqual(Array.from(capturedFilter.urls), ['https://booth.pm/downloadables/*/deeplink*']);
  assert.equal(typeof sandbox.__BVT_BG_TEST__.buildToolHandoffFromLocation, 'function');

  // Test arm + onHeadersReceived + collect flow
  await new Promise((resolve) => {
    messageListener({ type: 'bvt_arm_exchange', url: deeplinkUrl }, {}, (r) => {
      assert.equal(r.ok, true);
      resolve();
    });
  });
  headerListener({
    url: deeplinkUrl,
    responseHeaders: [{ name: 'location', value: locationHeader }],
  });
  const collected = await new Promise((resolve) => {
    messageListener({ type: 'bvt_collect_exchange', url: deeplinkUrl }, {}, resolve);
  });
  assert.equal(collected.ok, true);
  assert.equal(collected.result.status, 'handoff');
  assert.ok(collected.result.handoffUrl.startsWith(HANDOFF_PREFIX));

  // Test service worker exchange fallback flow
  const swResp = await new Promise((resolve) => {
    messageListener({ type: 'bvt_sw_exchange', url: deeplinkUrl }, {}, resolve);
  });
  assert.equal(swResp.ok, true);
  assert.equal(swResp.result.status, 'handoff');
  assert.ok(swResp.result.handoffUrl.startsWith(HANDOFF_PREFIX));
});

test('detectBrowserHandler detects Edge via userAgentData.brands and UA strings before Chrome', () => {
  const chromeUa =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  assert.equal(
    detectBrowserHandler(chromeUa, {
      brands: [
        { brand: 'Chromium', version: '131' },
        { brand: 'Microsoft Edge', version: '160' },
      ],
    }),
    'Edge 160'
  );
  assert.equal(
    detectBrowserHandler(chromeUa, {
      brands: [{ brand: 'Microsoft Edge', version: '' }],
    }),
    'Edge'
  );
  assert.equal(detectBrowserHandler(chromeUa + ' Edg/131.0.0.0'), 'Edge 131');
  assert.equal(detectBrowserHandler(chromeUa + ' EdgA/131.0.0.0'), 'Edge 131');
  assert.equal(detectBrowserHandler('Mozilla/5.0 (iPhone) Mobile/15E148 EdgiOS/131.0.0.0'), 'Edge 131');
  assert.equal(detectBrowserHandler(chromeUa + ' OPR/114.0.0.0'), 'Opera 114');
  assert.equal(detectBrowserHandler(chromeUa + ' Vivaldi/7.0'), 'Vivaldi 7');
  assert.equal(detectBrowserHandler('Mozilla/5.0 Firefox/140.0'), 'Firefox 140');
  assert.equal(detectBrowserHandler(chromeUa), 'Chrome 131');
  assert.equal(detectBrowserHandler(''), null);
  assert.equal(detectBrowserHandler('CustomAgent/1.0'), null);
});

test('ping helpers normalize identity, extract nonce, build ping URL, and append identity to handoff', () => {
  assert.equal(PING_PREFIX, 'booth-vault-toolhub://ping?');
  assert.equal(PING_PARAM, 'bvt_ping');
  assert.equal(MAX_PING_URL_LENGTH, 512);

  assert.deepEqual(
    normalizeClientIdentity({ kind: 'CHROMIUM', version: '0.1.0', handler: 'Edge' }),
    { kind: 'chromium', version: '0.1.0', handler: 'Edge' }
  );
  assert.deepEqual(
    normalizeClientIdentity({ kind: 'userscript', version: '1.0.0-beta', handler: 'Bad<tag>' }),
    { kind: 'userscript', version: null, handler: null }
  );
  assert.deepEqual(
    normalizeClientIdentity({ kind: 'firefox', version: '1.70000.0', handler: 'a'.repeat(33) }),
    { kind: 'firefox', version: null, handler: null }
  );
  assert.equal(normalizeClientIdentity({ kind: 'safari', version: '1.0.0' }), null);
  assert.equal(normalizeClientIdentity(null), null);

  const nonce = '0123456789abcdef0123456789abcdef';
  assert.equal(extractPingNonce({ hash: `#bvt_ping=${nonce}`, search: '?bvt_ping=abcdef0123456789' }), nonce);
  assert.equal(extractPingNonce({ hash: '', search: `?bvt_ping=${nonce}` }), nonce);
  assert.equal(extractPingNonce({ hash: '#bvt_ping=SHORT', search: '' }), null);
  assert.equal(extractPingNonce({ hash: '#bvt_ping=0123456789ABCDEF', search: '' }), null);
  assert.equal(extractPingNonce({ hash: '', search: '' }), null);

  const built = buildPingUrl(nonce, { kind: 'chromium', version: '0.1.0', handler: 'Edge' });
  assert.equal(built.ok, true);
  assert.equal(
    built.pingUrl,
    `booth-vault-toolhub://ping?nonce=${nonce}&client=chromium&ext_ver=0.1.0&handler=Edge`
  );
  assert.equal(buildPingUrl('bad', { kind: 'chromium' }).ok, false);
  assert.equal(buildPingUrl(nonce, { kind: 'unknown' }).ok, false);

  assert.equal(
    formatClientIdentity({ kind: 'chromium', version: '0.1.0', handler: 'Edge 160' }, MESSAGES.zh),
    'Edge 160 · 助手 v0.1.0'
  );

  const baseHandoff =
    'booth-vault-toolhub://handoff?dlurl=https%3A%2F%2Fs6.booth.pm%2Ff%2F1%2F1%2Fa.zip&item_id=7437723';
  const withIdentity = appendClientIdentityToHandoff(baseHandoff, {
    kind: 'userscript',
    version: '1.5.0',
    handler: 'Tampermonkey',
  });
  const parsed = new URL(withIdentity);
  assert.equal(parsed.searchParams.get('bvt_client'), 'userscript');
  assert.equal(parsed.searchParams.get('bvt_ver'), '1.5.0');
  assert.equal(parsed.searchParams.get('bvt_handler'), 'Tampermonkey');

  assert.equal(appendClientIdentityToHandoff(baseHandoff, null), baseHandoff);
  assert.equal(
    appendClientIdentityToHandoff('booth-vault-toolhub://deeplink?url=x', { kind: 'chromium' }),
    'booth-vault-toolhub://deeplink?url=x'
  );
  const nearLimit = baseHandoff + '&pad=' + 'a'.repeat(MAX_HANDOFF_URL_LENGTH - baseHandoff.length - 10);
  assert.equal(
    appendClientIdentityToHandoff(nearLimit, { kind: 'chromium', version: '0.1.0', handler: 'Edge' }),
    nearLimit
  );
});

test('handlePingPage auto-launches, renders native link, stacks dual clients, and cleans URL after delay', () => {
  const nonce = 'fedcba9876543210fedcba9876543210';
  const doc = createStubDocument();
  doc.querySelector = (selector) => {
    if (selector === `[${PING_BANNER_ATTR}="1"]`) {
      return doc.body.findAll((el) => el.getAttribute(PING_BANNER_ATTR) === '1')[0] || null;
    }
    return null;
  };

  assert.deepEqual(
    handlePingPage(doc, {
      location: { pathname: '/ja/items/123', hash: '', search: '' },
      clientInfo: { kind: 'chromium', version: '0.1.0', handler: 'Edge' },
    }),
    { triggered: false }
  );

  const navigated = [];
  const replaced = [];
  const timers = [];
  const loc = { pathname: '/ja/items/123', hash: `#bvt_ping=${nonce}`, search: '' };
  const history = {
    replaceState(_state, _title, url) {
      replaced.push(url);
    },
  };

  const res1 = handlePingPage(doc, {
    locale: 'zh',
    location: loc,
    history,
    clientInfo: { kind: 'chromium', version: '0.1.0', handler: 'Edge' },
    navigate: (url) => navigated.push(url),
    setTimeout: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
  });
  assert.equal(res1.triggered, true);
  assert.equal(navigated.length, 1);
  assert.equal(
    navigated[0],
    `booth-vault-toolhub://ping?nonce=${nonce}&client=chromium&ext_ver=0.1.0&handler=Edge`
  );

  const banners = doc.body.findAll((el) => el.getAttribute(PING_BANNER_ATTR) === '1');
  assert.equal(banners.length, 1);
  const links1 = banners[0].findAll((el) => el.tagName === 'A' && el.classList.contains('bvt-ping-btn'));
  assert.equal(links1.length, 1);
  assert.equal(links1[0].getAttribute('href'), navigated[0]);

  const res2 = handlePingPage(doc, {
    locale: 'zh',
    location: loc,
    history,
    clientInfo: { kind: 'userscript', version: '1.5.0', handler: 'Tampermonkey' },
    navigate: (url) => navigated.push(url),
    setTimeout: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
  });
  assert.equal(res2.triggered, true);
  assert.equal(navigated.length, 2);
  assert.equal(doc.body.findAll((el) => el.getAttribute(PING_BANNER_ATTR) === '1').length, 1);
  const rows = banners[0].findAll((el) => el.classList.contains('bvt-ping-row'));
  assert.equal(rows.length, 2);

  assert.equal(replaced.length, 0);
  timers[0].fn();
  assert.deepEqual(replaced, ['/ja/items/123']);

  const closeBtn = banners[0].findAll((el) => el.classList.contains('bvt-ping-close'))[0];
  closeBtn.dispatchClick();
  assert.equal(doc.body.findAll((el) => el.getAttribute(PING_BANNER_ATTR) === '1').length, 0);
});

test('exchangeAndLaunch appends clientInfo identity to handoff URL when provided', async () => {
  const doc = createStubDocument();
  const entry = buildSchemeUrl(
    'https://booth.pm/downloadables/7626680/deeplink?client=booth-library-manager&variation_id=12451400'
  );
  const handoffUrl =
    'booth-vault-toolhub://handoff?dlurl=https%3A%2F%2Fs6.booth.pm%2Ff%2F1%2F1%2Fa.zip&item_id=7437723';
  const nav = [];
  const bar = createActionBar(doc, entry, {
    locale: 'zh',
    clientInfo: { kind: 'chromium', version: '0.2.0', handler: 'Edge' },
    setTimeout: () => 1,
    navigate: (url) => nav.push(url),
    exchangeAndLaunch: () => Promise.resolve({ status: 'handoff', handoffUrl }),
  });
  bar.children[0].dispatchClick();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(nav.length, 1);
  const parsed = new URL(nav[0]);
  assert.equal(parsed.searchParams.get('bvt_client'), 'chromium');
  assert.equal(parsed.searchParams.get('bvt_ver'), '0.2.0');
  assert.equal(parsed.searchParams.get('bvt_handler'), 'Edge');
});

