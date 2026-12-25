import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  assertSafeOutDir,
  buildCrx3Buffer,
  createZipBuffer,
  decodeProtobufFields,
  deriveExtensionId,
  packExtension,
  parseZipEntries,
  validateExtensionVersion,
  verifyCrx3Buffer,
} from '../scripts/pack.mjs';

const EXTENSION_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACK_SCRIPT = path.join(EXTENSION_DIR, 'scripts', 'pack.mjs');

test('ZIP writer and parser round-trip with valid EOCD and CRC-32 checks', () => {
  const sampleText = Buffer.from('booth-vault-toolhub-extension '.repeat(40), 'utf8');
  const smallBytes = Buffer.from([1, 2, 3, 4, 5]);
  const zip = createZipBuffer([
    { name: 'b/small.bin', data: smallBytes },
    { name: 'a/repeat.txt', data: sampleText },
  ]);

  // Verify EOCD signature at trailing 22 bytes (comment length 0).
  assert.equal(zip.readUInt32LE(zip.length - 22), 0x06054b50);

  const parsed = parseZipEntries(zip);
  assert.equal(parsed.size, 2);
  assert.deepEqual(parsed.get('a/repeat.txt'), sampleText);
  assert.deepEqual(parsed.get('b/small.bin'), smallBytes);

  // Tampering a byte in payload must fail CRC-32 or inflate check.
  const corrupted = Buffer.from(zip);
  corrupted[45] ^= 0xff;
  assert.throws(() => parseZipEntries(corrupted));
});

test('CRX3 builder produces valid Cr24 v3 protobuf container, deterministic Extension ID, and verifiable RSA-2048 SHA-256 signature', () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const publicKeyDer = publicKey.export({ type: 'spki', format: 'der' });

  const expectedExtId = deriveExtensionId(publicKeyDer);
  assert.match(expectedExtId, /^[a-p]{32}$/);

  const zipBuf = createZipBuffer([
    {
      name: 'manifest.json',
      data: Buffer.from(JSON.stringify({ manifest_version: 3, name: 'Test' }), 'utf8'),
    },
  ]);

  const built = buildCrx3Buffer(zipBuf, privateKeyPem);
  assert.equal(built.ephemeral, false);
  assert.equal(built.extensionId, expectedExtId);

  // Inspect raw CRX3 binary header.
  assert.equal(built.crxBuffer.subarray(0, 4).toString('ascii'), 'Cr24');
  assert.equal(built.crxBuffer.readUInt32LE(4), 3);
  const headerLen = built.crxBuffer.readUInt32LE(8);
  const headerFields = decodeProtobufFields(built.crxBuffer.subarray(12, 12 + headerLen));
  assert.ok(headerFields.some((f) => f.fieldNumber === 2 && f.wireType === 2));
  assert.ok(headerFields.some((f) => f.fieldNumber === 10000 && f.wireType === 2));

  // Verify signature and embedded ZIP EOCD.
  const verified = verifyCrx3Buffer(built.crxBuffer);
  assert.equal(verified.valid, true);
  assert.equal(verified.version, 3);
  assert.equal(verified.extensionId, expectedExtId);
  assert.equal(verified.zipEntriesCount, 1);

  // Tampering the ZIP payload must fail RSA signature verification.
  const tampered = Buffer.from(built.crxBuffer);
  tampered[tampered.length - 1] ^= 0x01;
  assert.throws(() => verifyCrx3Buffer(tampered), /signature verification failed/i);
});

test('packExtension produces verified chromium unpacked/zip/crx and firefox unpacked/xpi in isolated temp directory', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bvt-ext-pack-'));
  try {
    const result = packExtension({
      extensionDir: EXTENSION_DIR,
      outDir: tmpDir,
    });

    assert.equal(result.ephemeralKey, true);
    assert.match(result.extensionId, /^[a-p]{32}$/);
    assert.equal(result.crxVerification.valid, true);
    assert.equal(result.crxVerification.extensionId, result.extensionId);
    assert.equal(result.crxVerification.manifest.manifest_version, 3);
    assert.deepEqual(result.crxVerification.manifest.permissions, ['webRequest']);
    assert.deepEqual(result.crxVerification.manifest.host_permissions, ['https://booth.pm/*']);

    assert.equal(fs.existsSync(result.chromiumZipPath), true);
    assert.equal(fs.existsSync(result.chromiumCrxPath), true);
    assert.equal(fs.existsSync(result.firefoxXpiPath), true);
    assert.equal(fs.existsSync(result.userscriptPath), true);
    assert.ok(result.userscriptBytes > 0);
    assert.equal(fs.existsSync(path.join(result.chromiumUnpackedDir, 'manifest.json')), true);
    assert.equal(fs.existsSync(path.join(result.firefoxUnpackedDir, 'manifest.json')), true);

    const xpiEntries = parseZipEntries(fs.readFileSync(result.firefoxXpiPath));
    assert.equal(xpiEntries.size, 11);
    assert.equal(xpiEntries.has('src/userscript.js'), false);
    assert.equal(xpiEntries.has('manifest.json'), true);
    assert.equal(xpiEntries.has('_locales/en/messages.json'), true);
    assert.equal(xpiEntries.has('_locales/ja/messages.json'), true);
    assert.equal(xpiEntries.has('_locales/zh_CN/messages.json'), true);
    assert.equal(xpiEntries.has('src/core.js'), true);
    assert.equal(xpiEntries.has('src/content.js'), true);
    assert.equal(xpiEntries.has('src/bg.js'), true);
    assert.equal(xpiEntries.has('src/content.css'), true);
    assert.equal(xpiEntries.has('icons/icon-16.png'), true);
    assert.equal(xpiEntries.has('icons/icon-48.png'), true);
    assert.equal(xpiEntries.has('icons/icon-128.png'), true);

    const ffManifest = JSON.parse(xpiEntries.get('manifest.json').toString('utf8'));
    assert.equal(ffManifest.browser_specific_settings.gecko.strict_min_version, '140.0');
    assert.deepEqual(ffManifest.browser_specific_settings.gecko.data_collection_permissions, {
      required: ['none'],
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('packExtension rejects unsafe --out directories and non-empty unrelated subdirectories without manifest.json', () => {
  const fsRoot = path.parse(EXTENSION_DIR).root;
  const repoRoot = path.dirname(EXTENSION_DIR);

  assert.throws(() => assertSafeOutDir(fsRoot, EXTENSION_DIR), /filesystem root/i);
  assert.throws(() => assertSafeOutDir(EXTENSION_DIR, EXTENSION_DIR), /source directory or ancestor/i);
  assert.throws(() => assertSafeOutDir(repoRoot, EXTENSION_DIR), /source directory or ancestor/i);
  assert.throws(
    () => packExtension({ extensionDir: EXTENSION_DIR, outDir: repoRoot }),
    /source directory or ancestor/i
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bvt-ext-guard-'));
  try {
    const unrelatedDir = path.join(tmpDir, 'chromium-unpacked');
    fs.mkdirSync(unrelatedDir, { recursive: true });
    const sentinelPath = path.join(unrelatedDir, 'keep-me.txt');
    fs.writeFileSync(sentinelPath, 'important-user-file', 'utf8');

    assert.throws(
      () => packExtension({ extensionDir: EXTENSION_DIR, outDir: tmpDir }),
      /without manifest\.json/i
    );
    assert.equal(fs.readFileSync(sentinelPath, 'utf8'), 'important-user-file');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('packExtension overrides version only in outputs and preserves source manifests', () => {
  const chromiumManifestPath = path.join(EXTENSION_DIR, 'manifest.chromium.json');
  const firefoxManifestPath = path.join(EXTENSION_DIR, 'manifest.firefox.json');
  const origChromiumRaw = fs.readFileSync(chromiumManifestPath, 'utf8');
  const origFirefoxRaw = fs.readFileSync(firefoxManifestPath, 'utf8');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bvt-ext-ver-'));
  try {
    const result = packExtension({
      extensionDir: EXTENSION_DIR,
      outDir: tmpDir,
      version: '1.2.3',
    });

    assert.equal(result.version, '1.2.3');

    const crUnpacked = JSON.parse(
      fs.readFileSync(path.join(result.chromiumUnpackedDir, 'manifest.json'), 'utf8')
    );
    const ffUnpacked = JSON.parse(
      fs.readFileSync(path.join(result.firefoxUnpackedDir, 'manifest.json'), 'utf8')
    );
    assert.equal(crUnpacked.version, '1.2.3');
    assert.equal(ffUnpacked.version, '1.2.3');

    const zipEntries = parseZipEntries(fs.readFileSync(result.chromiumZipPath));
    assert.equal(JSON.parse(zipEntries.get('manifest.json').toString('utf8')).version, '1.2.3');

    const xpiEntries = parseZipEntries(fs.readFileSync(result.firefoxXpiPath));
    assert.equal(JSON.parse(xpiEntries.get('manifest.json').toString('utf8')).version, '1.2.3');

    assert.equal(result.crxVerification.manifest.version, '1.2.3');
    const userscriptContent = fs.readFileSync(result.userscriptPath, 'utf8');
    assert.match(userscriptContent, /^\/\/ @version\s+1\.2\.3$/m);

    assert.equal(fs.readFileSync(chromiumManifestPath, 'utf8'), origChromiumRaw);
    assert.equal(fs.readFileSync(firefoxManifestPath, 'utf8'), origFirefoxRaw);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('validateExtensionVersion and packExtension reject invalid versions', () => {
  for (const valid of ['0', '1.2', '1.2.3', '0.0.0.65535']) {
    assert.equal(validateExtensionVersion(valid), valid);
  }

  for (const invalid of ['1.0.0-rc.1', 'v1.0.0', '1.2.3.4.5', '70000', '1.70000.0', '', '1..2', '-1.0.0']) {
    assert.throws(() => validateExtensionVersion(invalid), /Invalid extension version/i);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bvt-ext-badver-'));
    try {
      assert.throws(
        () => packExtension({ extensionDir: EXTENSION_DIR, outDir: tmpDir, version: invalid }),
        /Invalid extension version/i
      );
      assert.deepEqual(fs.readdirSync(tmpDir), []);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test('packExtension enforces requireKey and skipCrx semantics and mutual exclusion', () => {
  const prevEnvKey = process.env.EXTENSION_CRX_KEY_PATH;
  delete process.env.EXTENSION_CRX_KEY_PATH;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bvt-ext-flags-'));

  try {
    assert.throws(
      () => packExtension({ extensionDir: EXTENSION_DIR, outDir: tmpDir, requireKey: true }),
      /Missing required CRX signing key/i
    );
    assert.deepEqual(fs.readdirSync(tmpDir), []);

    assert.throws(
      () =>
        packExtension({
          extensionDir: EXTENSION_DIR,
          outDir: tmpDir,
          requireKey: true,
          skipCrx: true,
        }),
      /Cannot combine --require-key and --skip-crx/i
    );

    const skipped = packExtension({
      extensionDir: EXTENSION_DIR,
      outDir: tmpDir,
      skipCrx: true,
      version: '2.3.4',
    });
    assert.equal(skipped.version, '2.3.4');
    assert.equal(skipped.extensionId, null);
    assert.equal(skipped.ephemeralKey, false);
    assert.equal(skipped.chromiumCrxPath, null);
    assert.equal(skipped.crxVerification, null);
    assert.equal(fs.existsSync(skipped.chromiumZipPath), true);
    assert.equal(fs.existsSync(skipped.firefoxXpiPath), true);
    assert.equal(
      fs.existsSync(path.join(tmpDir, 'booth-vault-toolhub-extension-chromium.crx')),
      false
    );

    const cliOut = execFileSync(
      process.execPath,
      [PACK_SCRIPT, '--out', tmpDir, '--skip-crx', '--version', '3.4.5', '--json'],
      { encoding: 'utf8' }
    );
    const parsed = JSON.parse(cliOut);
    assert.equal(parsed.version, '3.4.5');
    assert.equal(parsed.extensionId, null);
    assert.equal(parsed.ephemeralKey, false);
    assert.equal(parsed.chromiumCrxPath, null);
    assert.equal(parsed.crxVerification, null);
    assert.equal(parsed.chromiumZipPath, path.join(tmpDir, 'booth-vault-toolhub-extension-chromium-unpacked.zip'));
    assert.equal(parsed.firefoxXpiPath, path.join(tmpDir, 'booth-vault-toolhub-extension-firefox.xpi'));
    assert.equal(parsed.userscriptPath, path.join(tmpDir, 'booth-vault-toolhub-helper.user.js'));
    assert.ok(parsed.userscriptBytes > 0);
  } finally {
    if (prevEnvKey !== undefined) {
      process.env.EXTENSION_CRX_KEY_PATH = prevEnvKey;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
