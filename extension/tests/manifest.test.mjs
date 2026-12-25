import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { validateLocales, validateManifestSecurity } from '../scripts/pack.mjs';

const EXTENSION_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadJson(relPath) {
  return JSON.parse(fs.readFileSync(path.join(EXTENSION_DIR, relPath), 'utf8'));
}

test('manifest.chromium.json satisfies MV3 SI-14 minimal-permission and unofficial-branding invariants', () => {
  const manifest = loadJson('manifest.chromium.json');
  assert.deepEqual(validateManifestSecurity(manifest, 'chromium'), []);
  assert.deepEqual(validateLocales(EXTENSION_DIR), []);
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.default_locale, 'en');
  assert.equal(manifest.name, '__MSG_extName__');
  assert.equal(manifest.description, '__MSG_extDescription__');
  assert.deepEqual(manifest.permissions, ['webRequest']);
  assert.deepEqual(manifest.host_permissions, ['https://booth.pm/*']);
  assert.deepEqual(manifest.background, { service_worker: 'src/bg.js' });
  assert.equal('browser_specific_settings' in manifest, false);
  assert.deepEqual(manifest.content_scripts[0].matches, [
    'https://*.booth.pm/items/*',
    'https://*.booth.pm/*/items/*',
  ]);
  assert.equal(manifest.content_scripts[0].run_at, 'document_idle');

  for (const iconPath of Object.values(manifest.icons)) {
    const full = path.join(EXTENSION_DIR, iconPath);
    assert.equal(fs.existsSync(full), true, `Missing icon referenced in chromium manifest: ${iconPath}`);
  }
});

test('manifest.firefox.json satisfies Mozilla 2025-11 requirements and MV3 SI-14 minimal-permission invariants', () => {
  const manifest = loadJson('manifest.firefox.json');
  assert.deepEqual(validateManifestSecurity(manifest, 'firefox'), []);
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.default_locale, 'en');
  assert.equal(manifest.name, '__MSG_extName__');
  assert.equal(manifest.description, '__MSG_extDescription__');
  assert.deepEqual(manifest.permissions, ['webRequest']);
  assert.deepEqual(manifest.host_permissions, ['https://booth.pm/*']);
  assert.deepEqual(manifest.background, { scripts: ['src/bg.js'] });

  const gecko = manifest.browser_specific_settings.gecko;
  assert.equal(typeof gecko.id, 'string');
  assert.ok(gecko.id.length > 0);
  assert.equal(gecko.strict_min_version, '140.0');
  assert.deepEqual(gecko.data_collection_permissions, { required: ['none'] });

  for (const iconPath of Object.values(manifest.icons)) {
    const full = path.join(EXTENSION_DIR, iconPath);
    assert.equal(fs.existsSync(full), true, `Missing icon referenced in firefox manifest: ${iconPath}`);
  }
});

test('validateManifestSecurity rejects privilege escalation and missing Firefox 2025-11 fields', () => {
  const base = loadJson('manifest.chromium.json');

  const withCookies = { ...base, permissions: ['webRequest', 'cookies'] };
  assert.ok(validateManifestSecurity(withCookies, 'chromium').length > 0);

  const withWrongBg = { ...base, background: { service_worker: 'evil.js' } };
  assert.ok(validateManifestSecurity(withWrongBg, 'chromium').length > 0);

  const withBroadHost = { ...base, host_permissions: ['<all_urls>'] };
  assert.ok(validateManifestSecurity(withBroadHost, 'chromium').length > 0);

  const withAllUrls = {
    ...base,
    content_scripts: [{ ...base.content_scripts[0], matches: ['<all_urls>'] }],
  };
  assert.ok(validateManifestSecurity(withAllUrls, 'chromium').length > 0);

  const badFirefox = loadJson('manifest.firefox.json');
  delete badFirefox.browser_specific_settings.gecko.data_collection_permissions;
  assert.ok(validateManifestSecurity(badFirefox, 'firefox').length > 0);
});
