import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createRequire } from 'node:module';

import { packExtension, validateUserscript } from '../scripts/pack.mjs';

const require = createRequire(import.meta.url);
const core = require('../src/core.js');
const {
  extractLocationHeader,
  parseGmResponseToExchangeResult,
  createGmExchange,
} = require('../src/userscript.js');

const EXTENSION_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SAMPLE_DEEPLINK =
  'https://booth.pm/downloadables/12345678/deeplink?client=booth-library-manager&variation_id=7654321';
const SAMPLE_BLM_LOCATION =
  'booth-library-manager://item-import?dlurl=https%3A%2F%2Fs6.booth.pm%2Fabc%2Ff%2F1%2F1%2Ffile.zip%3FX-Amz-Signature%3DTESTSIG%26X-Amz-Expires%3D180&downloadable_filename=file.zip&item_id=7437723&variation_id=7654321';

test('extractLocationHeader parses case-insensitive headers and rejects missing/empty values', () => {
  assert.equal(
    extractLocationHeader(
      `HTTP/1.1 302 Found\r\ncontent-type: text/html\r\nLoCaTiOn:   ${SAMPLE_BLM_LOCATION}  \r\n`
    ),
    SAMPLE_BLM_LOCATION
  );
  assert.equal(
    extractLocationHeader('location: https://booth.pm/users/sign_in\nset-cookie: a=b'),
    'https://booth.pm/users/sign_in'
  );
  assert.equal(extractLocationHeader('location:   \r\ncontent-length: 0'), null);
  assert.equal(extractLocationHeader('content-type: text/html\r\n'), null);
  assert.equal(extractLocationHeader(''), null);
  assert.equal(extractLocationHeader(null), null);
});

test('parseGmResponseToExchangeResult handles handoff, login redirect, finalUrl fallback, and unsafe targets', () => {
  const handoff = parseGmResponseToExchangeResult(
    { responseHeaders: `Location: ${SAMPLE_BLM_LOCATION}\r\n` },
    core
  );
  assert.equal(handoff.status, 'handoff');
  assert.ok(handoff.handoffUrl.startsWith('booth-vault-toolhub://handoff?'));

  const login = parseGmResponseToExchangeResult(
    { responseHeaders: 'location: https://booth.pm/users/sign_in\r\n' },
    core
  );
  assert.deepEqual(login, { status: 'login_required' });

  const loginFinalUrl = parseGmResponseToExchangeResult(
    { responseHeaders: '', finalUrl: 'https://booth.pm/users/sign_in?next=1' },
    core
  );
  assert.deepEqual(loginFinalUrl, { status: 'login_required' });

  const evilHost = parseGmResponseToExchangeResult(
    {
      responseHeaders:
        'Location: booth-library-manager://item-import?dlurl=https%3A%2F%2Fevil.example%2Fa.zip\r\n',
    },
    core
  );
  assert.deepEqual(evilHost, { status: 'fallback' });

  const otherRedirect = parseGmResponseToExchangeResult(
    { responseHeaders: 'Location: https://example.com/\r\n' },
    core
  );
  assert.deepEqual(otherRedirect, { status: 'fallback' });
});

test('createGmExchange captures Location on readystatechange and aborts request', async () => {
  let aborted = false;
  let capturedOpts = null;
  const exchange = createGmExchange(core, (opts) => {
    capturedOpts = opts;
    queueMicrotask(() => {
      opts.onreadystatechange({
        readyState: 2,
        responseHeaders: `Location: ${SAMPLE_BLM_LOCATION}\r\n`,
      });
    });
    return {
      abort() {
        aborted = true;
      },
    };
  });

  const res = await exchange({ httpsDeeplink: SAMPLE_DEEPLINK });
  assert.equal(res.status, 'handoff');
  assert.ok(res.handoffUrl.startsWith('booth-vault-toolhub://handoff?'));
  assert.equal(aborted, true);
  assert.equal(capturedOpts.method, 'GET');
  assert.equal(capturedOpts.redirect, 'manual');
  assert.equal(capturedOpts.anonymous, false);
});

test('createGmExchange recovers handoff from onerror headers and falls back cleanly otherwise', async () => {
  const fromError = createGmExchange(core, (opts) => {
    queueMicrotask(() => {
      opts.onerror({
        responseHeaders: `Location: ${SAMPLE_BLM_LOCATION}\r\n`,
      });
    });
    return {};
  });
  const okRes = await fromError({ httpsDeeplink: SAMPLE_DEEPLINK });
  assert.equal(okRes.status, 'handoff');

  const noHeader = createGmExchange(core, (opts) => {
    queueMicrotask(() => {
      opts.onerror({ responseHeaders: '' });
    });
    return {};
  });
  assert.deepEqual(await noHeader({ httpsDeeplink: SAMPLE_DEEPLINK }), { status: 'fallback' });

  const timeout = createGmExchange(core, (opts) => {
    queueMicrotask(() => opts.ontimeout());
    return {};
  });
  assert.deepEqual(await timeout({ httpsDeeplink: SAMPLE_DEEPLINK }), { status: 'fallback' });

  const missingGm = createGmExchange(core, null);
  assert.deepEqual(await missingGm({ httpsDeeplink: SAMPLE_DEEPLINK }), { status: 'fallback' });
});

test('packed userscript passes metadata validation and parses in isolated VM sandbox', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bvt-us-test-'));
  try {
    const result = packExtension({
      extensionDir: EXTENSION_DIR,
      outDir: tmpDir,
      skipCrx: true,
      version: '1.5.0',
    });
    assert.equal(fs.existsSync(result.userscriptPath), true);
    const content = fs.readFileSync(result.userscriptPath, 'utf8');
    assert.deepEqual(validateUserscript(content, '1.5.0'), []);

    const appendedStyles = [];
    const doc = {
      readyState: 'complete',
      documentElement: { lang: 'zh-CN', appendChild: (el) => appendedStyles.push(el) },
      head: { appendChild: (el) => appendedStyles.push(el) },
      body: { appendChild: () => {} },
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => ({
        attrs: {},
        textContent: '',
        setAttribute(k, v) {
          this.attrs[k] = v;
        },
      }),
      addEventListener: () => {},
      location: { pathname: '/ja/items/1234567' },
    };

    const sandbox = {
      document: doc,
      window: { location: { hostname: 'booth.pm', pathname: '/ja/items/1234567', assign: () => {} } },
      navigator: { language: 'zh-CN' },
      URL,
      URLSearchParams,
      Date,
      setTimeout,
      clearTimeout,
      GM_xmlhttpRequest: () => ({ abort: () => {} }),
    };
    vm.runInNewContext(content, sandbox, { filename: 'booth-vault-toolhub-helper.user.js' });

    assert.equal(appendedStyles.length, 1);
    assert.equal(appendedStyles[0].attrs['data-bvt-style'], '1');
    assert.ok(appendedStyles[0].textContent.includes('.bvt-split-pill'));
    assert.equal(sandbox.__BVT_CORE__, undefined);
    assert.equal(sandbox.__BVT_CSS__, undefined);
    assert.equal(sandbox.__BVT_CLIENT__, undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('packed userscript cleans up __BVT_CLIENT__ and triggers ping with GM_info handler', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bvt-us-ping-'));
  try {
    const result = packExtension({
      extensionDir: EXTENSION_DIR,
      outDir: tmpDir,
      skipCrx: true,
      version: '1.5.0',
    });
    const content = fs.readFileSync(result.userscriptPath, 'utf8');
    const nonce = '0123456789abcdef0123456789abcdef';
    const navigated = [];

    function makeEl(tag) {
      return {
        tagName: tag.toUpperCase(),
        attrs: {},
        children: [],
        textContent: '',
        className: '',
        setAttribute(k, v) {
          this.attrs[k] = String(v);
        },
        getAttribute(k) {
          return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
        },
        appendChild(child) {
          this.children.push(child);
          return child;
        },
        addEventListener() {},
      };
    }

    const body = makeEl('body');
    const doc = {
      readyState: 'complete',
      documentElement: makeEl('html'),
      head: makeEl('head'),
      body,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: makeEl,
      addEventListener: () => {},
      location: { pathname: '/ja/items/1234567', hash: `#bvt_ping=${nonce}`, search: '' },
    };
    doc.documentElement.lang = 'zh-CN';

    const sandbox = {
      document: doc,
      window: {
        location: {
          hostname: 'booth.pm',
          pathname: '/ja/items/1234567',
          hash: `#bvt_ping=${nonce}`,
          search: '',
          assign: (url) => navigated.push(url),
        },
        history: { replaceState: () => {} },
      },
      navigator: { language: 'zh-CN' },
      URL,
      URLSearchParams,
      Date,
      setTimeout: () => 1,
      clearTimeout: () => {},
      GM_info: { scriptHandler: 'Tampermonkey', version: '5.3.3', script: { version: '9.9.9' } },
      GM_xmlhttpRequest: () => ({ abort: () => {} }),
    };

    vm.runInNewContext(content, sandbox, { filename: 'booth-vault-toolhub-helper.user.js' });

    assert.equal(sandbox.__BVT_CORE__, undefined);
    assert.equal(sandbox.__BVT_CSS__, undefined);
    assert.equal(sandbox.__BVT_CLIENT__, undefined);
    assert.deepEqual(navigated, [
      `booth-vault-toolhub://ping?nonce=${nonce}&client=userscript&ext_ver=1.5.0&handler=Tampermonkey+5.3.3`,
    ]);
    assert.equal(body.children.length, 1);
    assert.equal(body.children[0].attrs['data-bvt-ping-banner'], '1');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
