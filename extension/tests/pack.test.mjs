import assert from 'node:assert/strict';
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
  verifyCrx3Buffer,
} from '../scripts/pack.mjs';

const EXTENSION_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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
    assert.equal(fs.existsSync(path.join(result.chromiumUnpackedDir, 'manifest.json')), true);
    assert.equal(fs.existsSync(path.join(result.firefoxUnpackedDir, 'manifest.json')), true);

    const xpiEntries = parseZipEntries(fs.readFileSync(result.firefoxXpiPath));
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
