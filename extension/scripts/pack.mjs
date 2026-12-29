#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import zlib from 'node:zlib';

const CRX3_MAGIC = Buffer.from('Cr24', 'ascii');
const CRX3_VERSION = 3;
// Chromium components/crx_file/crx_creator.cc kSignatureContext ("CRX3 SignedData\0").
const CRX3_SIGNED_DATA_PREFIX = Buffer.from('CRX3 SignedData\x00', 'ascii');

const ZIP_LOCAL_FILE_HEADER_SIG = 0x04034b50;
const ZIP_CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_UTF8_FLAG = 0x0800;
const ZIP_FIXED_DOS_TIME = 0x0000;
const ZIP_FIXED_DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;

const REQUIRED_MATCHES = [
  'https://*.booth.pm/items/*',
  'https://*.booth.pm/*/items/*',
];

const PACKAGED_RELATIVE_FILES = [
  '_locales/en/messages.json',
  '_locales/ja/messages.json',
  '_locales/zh_CN/messages.json',
  'icons/icon-16.png',
  'icons/icon-48.png',
  'icons/icon-128.png',
  'src/core.js',
  'src/content.js',
  'src/bg.js',
  'src/content.css',
];

const LOCALE_SPECS = [
  { file: '_locales/en/messages.json', unofficialRe: /unofficial/i },
  { file: '_locales/ja/messages.json', unofficialRe: /非公式/ },
  { file: '_locales/zh_CN/messages.json', unofficialRe: /非官方/ },
];

export function validateLocales(extensionDir) {
  const errors = [];
  for (const spec of LOCALE_SPECS) {
    const fullPath = path.join(extensionDir, spec.file);
    if (!fs.existsSync(fullPath)) {
      errors.push(`missing locale file: ${spec.file}`);
      continue;
    }
    let data;
    try {
      data = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
    } catch (err) {
      errors.push(`invalid JSON in ${spec.file}: ${err.message}`);
      continue;
    }
    for (const key of ['extName', 'extShortName', 'extDescription']) {
      const msg = data?.[key]?.message;
      if (typeof msg !== 'string' || msg.trim().length === 0) {
        errors.push(`${spec.file} missing non-empty ${key}.message`);
      }
    }
    const extName = data?.extName?.message || '';
    const extDesc = data?.extDescription?.message || '';
    if (!spec.unofficialRe.test(extName)) {
      errors.push(`${spec.file} extName.message must mark unofficial status`);
    }
    if (!spec.unofficialRe.test(extDesc)) {
      errors.push(`${spec.file} extDescription.message must mark unofficial status`);
    }
  }
  return errors;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function createZipBuffer(entries) {
  const normalized = entries
    .map((entry) => ({
      name: entry.name.replace(/\\/g, '/').replace(/^\/+/, ''),
      data: Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data),
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of normalized) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const uncompressedSize = entry.data.length;
    const checksum = crc32(entry.data);

    const deflated = zlib.deflateRawSync(entry.data, { level: 9 });
    const useDeflate = deflated.length < uncompressedSize;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : entry.data;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(ZIP_LOCAL_FILE_HEADER_SIG, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(ZIP_UTF8_FLAG, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(ZIP_FIXED_DOS_TIME, 10);
    localHeader.writeUInt16LE(ZIP_FIXED_DOS_DATE, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(uncompressedSize, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(ZIP_CENTRAL_DIR_HEADER_SIG, 0);
    centralHeader.writeUInt16LE(0x0314, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(ZIP_UTF8_FLAG, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(ZIP_FIXED_DOS_TIME, 12);
    centralHeader.writeUInt16LE(ZIP_FIXED_DOS_DATE, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(uncompressedSize, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(ZIP_EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(normalized.length, 8);
  eocd.writeUInt16LE(normalized.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

export function parseZipEntries(zipBuf) {
  if (!Buffer.isBuffer(zipBuf) || zipBuf.length < 22) {
    throw new Error('ZIP buffer too small');
  }

  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuf.length - 22 - 0xffff);
  for (let i = zipBuf.length - 22; i >= minOffset; i -= 1) {
    if (zipBuf.readUInt32LE(i) === ZIP_EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('ZIP End of Central Directory (EOCD) signature not found');
  }

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const centralDirSize = zipBuf.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  if (centralDirOffset + centralDirSize > eocdOffset) {
    throw new Error('ZIP Central Directory exceeds buffer bounds');
  }

  const entries = new Map();
  let cursor = centralDirOffset;

  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (zipBuf.readUInt32LE(cursor) !== ZIP_CENTRAL_DIR_HEADER_SIG) {
      throw new Error(`Invalid Central Directory signature at entry ${idx}`);
    }
    const method = zipBuf.readUInt16LE(cursor + 10);
    const expectedCrc = zipBuf.readUInt32LE(cursor + 16);
    const compressedSize = zipBuf.readUInt32LE(cursor + 20);
    const uncompressedSize = zipBuf.readUInt32LE(cursor + 24);
    const nameLen = zipBuf.readUInt16LE(cursor + 28);
    const extraLen = zipBuf.readUInt16LE(cursor + 30);
    const commentLen = zipBuf.readUInt16LE(cursor + 32);
    const localOffset = zipBuf.readUInt32LE(cursor + 42);
    const name = zipBuf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    if (zipBuf.readUInt32LE(localOffset) !== ZIP_LOCAL_FILE_HEADER_SIG) {
      throw new Error(`Invalid Local File Header signature for ${name}`);
    }
    const localNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const localExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const rawPayload = zipBuf.subarray(dataStart, dataStart + compressedSize);

    let data;
    if (method === 0) {
      data = Buffer.from(rawPayload);
    } else if (method === 8) {
      data = zlib.inflateRawSync(rawPayload);
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${name}`);
    }

    if (data.length !== uncompressedSize) {
      throw new Error(`ZIP size mismatch for ${name}`);
    }
    if (crc32(data) !== expectedCrc) {
      throw new Error(`ZIP CRC-32 mismatch for ${name}`);
    }

    entries.set(name, data);
  }

  return entries;
}

export function encodeVarint(value) {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`Varint must be a non-negative integer, got ${value}`);
  }
  const bytes = [];
  let remaining = value;
  while (remaining >= 0x80) {
    bytes.push((remaining & 0x7f) | 0x80);
    remaining = Math.floor(remaining / 128);
  }
  bytes.push(remaining);
  return Buffer.from(bytes);
}

export function encodeLengthDelimitedField(fieldNumber, payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const tag = encodeVarint(fieldNumber * 8 + 2);
  const len = encodeVarint(buf.length);
  return Buffer.concat([tag, len, buf]);
}

export function decodeProtobufFields(buf) {
  const fields = [];
  let pos = 0;

  function readVarint() {
    let result = 0;
    let multiplier = 1;
    while (pos < buf.length) {
      const byte = buf[pos];
      pos += 1;
      result += (byte & 0x7f) * multiplier;
      if ((byte & 0x80) === 0) {
        return result;
      }
      multiplier *= 128;
      if (multiplier > Number.MAX_SAFE_INTEGER) {
        throw new Error('Protobuf varint overflow');
      }
    }
    throw new Error('Truncated protobuf varint');
  }

  while (pos < buf.length) {
    const tag = readVarint();
    const fieldNumber = Math.floor(tag / 8);
    const wireType = tag & 0x07;
    if (wireType === 0) {
      const val = readVarint();
      fields.push({ fieldNumber, wireType, value: val });
    } else if (wireType === 2) {
      const len = readVarint();
      if (pos + len > buf.length) {
        throw new Error(`Truncated protobuf field ${fieldNumber}`);
      }
      const value = buf.subarray(pos, pos + len);
      pos += len;
      fields.push({ fieldNumber, wireType, value });
    } else {
      throw new Error(`Unsupported protobuf wire type ${wireType} on field ${fieldNumber}`);
    }
  }

  return fields;
}

export function deriveExtensionId(publicKeySpkiDer) {
  const digest = crypto.createHash('sha256').update(publicKeySpkiDer).digest();
  const crxIdBytes = digest.subarray(0, 16);
  let id = '';
  for (let i = 0; i < crxIdBytes.length; i += 1) {
    const byte = crxIdBytes[i];
    id += String.fromCharCode(97 + ((byte >> 4) & 0x0f));
    id += String.fromCharCode(97 + (byte & 0x0f));
  }
  return id;
}

export function buildCrx3Buffer(zipBuffer, privateKeyPem) {
  let privateKey;
  let publicKey;
  let ephemeral = false;

  if (privateKeyPem) {
    privateKey = crypto.createPrivateKey(privateKeyPem);
    if (privateKey.asymmetricKeyType !== 'rsa') {
      throw new Error(`CRX3 signing requires an RSA private key, got ${privateKey.asymmetricKeyType}`);
    }
    const modulusLength = privateKey.asymmetricKeyDetails?.modulusLength ?? 0;
    if (modulusLength < 2048) {
      throw new Error(`CRX3 RSA key must be at least 2048 bits, got ${modulusLength}`);
    }
    publicKey = crypto.createPublicKey(privateKey);
  } else {
    const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    privateKey = pair.privateKey;
    publicKey = pair.publicKey;
    ephemeral = true;
  }

  const publicKeyDer = publicKey.export({ type: 'spki', format: 'der' });
  const crxIdBytes = crypto.createHash('sha256').update(publicKeyDer).digest().subarray(0, 16);
  const extensionId = deriveExtensionId(publicKeyDer);

  const signedHeaderData = encodeLengthDelimitedField(1, crxIdBytes);
  const signedHeaderSizeLE = Buffer.alloc(4);
  signedHeaderSizeLE.writeUInt32LE(signedHeaderData.length, 0);

  const signer = crypto.createSign('RSA-SHA256');
  signer.update(CRX3_SIGNED_DATA_PREFIX);
  signer.update(signedHeaderSizeLE);
  signer.update(signedHeaderData);
  signer.update(zipBuffer);
  const signature = signer.sign(privateKey);

  const keyProof = Buffer.concat([
    encodeLengthDelimitedField(1, publicKeyDer),
    encodeLengthDelimitedField(2, signature),
  ]);

  const crxFileHeader = Buffer.concat([
    encodeLengthDelimitedField(2, keyProof),
    encodeLengthDelimitedField(10000, signedHeaderData),
  ]);

  const versionBuf = Buffer.alloc(4);
  versionBuf.writeUInt32LE(CRX3_VERSION, 0);
  const headerLenBuf = Buffer.alloc(4);
  headerLenBuf.writeUInt32LE(crxFileHeader.length, 0);

  const crxBuffer = Buffer.concat([
    CRX3_MAGIC,
    versionBuf,
    headerLenBuf,
    crxFileHeader,
    zipBuffer,
  ]);

  return {
    crxBuffer,
    extensionId,
    crxIdHex: crxIdBytes.toString('hex'),
    publicKeyDer,
    ephemeral,
  };
}

export function verifyCrx3Buffer(crxBuffer) {
  if (!Buffer.isBuffer(crxBuffer) || crxBuffer.length < 12) {
    throw new Error('CRX3 buffer too short');
  }
  if (!crxBuffer.subarray(0, 4).equals(CRX3_MAGIC)) {
    throw new Error('CRX3 magic mismatch (expected Cr24)');
  }
  const version = crxBuffer.readUInt32LE(4);
  if (version !== CRX3_VERSION) {
    throw new Error(`Unsupported CRX version ${version} (expected 3)`);
  }
  const headerLength = crxBuffer.readUInt32LE(8);
  const headerEnd = 12 + headerLength;
  if (headerLength === 0 || headerEnd >= crxBuffer.length) {
    throw new Error('Invalid CRX3 header length');
  }

  const headerBuf = crxBuffer.subarray(12, headerEnd);
  const zipPayload = crxBuffer.subarray(headerEnd);

  const headerFields = decodeProtobufFields(headerBuf);
  const rsaProofFields = headerFields.filter((f) => f.fieldNumber === 2 && f.wireType === 2);
  const signedDataField = headerFields.find((f) => f.fieldNumber === 10000 && f.wireType === 2);
  if (rsaProofFields.length === 0) {
    throw new Error('CRX3 header missing sha256_with_rsa proof (field 2)');
  }
  if (!signedDataField) {
    throw new Error('CRX3 header missing signed_header_data (field 10000)');
  }

  const signedHeaderData = signedDataField.value;
  const signedDataInner = decodeProtobufFields(signedHeaderData);
  const crxIdField = signedDataInner.find((f) => f.fieldNumber === 1 && f.wireType === 2);
  if (!crxIdField || crxIdField.value.length !== 16) {
    throw new Error('CRX3 signed_header_data missing 16-byte crx_id');
  }

  const proofInner = decodeProtobufFields(rsaProofFields[0].value);
  const publicKeyField = proofInner.find((f) => f.fieldNumber === 1 && f.wireType === 2);
  const signatureField = proofInner.find((f) => f.fieldNumber === 2 && f.wireType === 2);
  if (!publicKeyField || !signatureField) {
    throw new Error('CRX3 AsymmetricKeyProof missing public_key or signature');
  }

  const expectedCrxId = crypto
    .createHash('sha256')
    .update(publicKeyField.value)
    .digest()
    .subarray(0, 16);
  if (!crxIdField.value.equals(expectedCrxId)) {
    throw new Error('CRX3 crx_id does not match SHA-256(public_key)[0..16]');
  }

  const signedHeaderSizeLE = Buffer.alloc(4);
  signedHeaderSizeLE.writeUInt32LE(signedHeaderData.length, 0);

  const publicKeyObj = crypto.createPublicKey({
    key: publicKeyField.value,
    format: 'der',
    type: 'spki',
  });

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(CRX3_SIGNED_DATA_PREFIX);
  verifier.update(signedHeaderSizeLE);
  verifier.update(signedHeaderData);
  verifier.update(zipPayload);
  const signatureValid = verifier.verify(publicKeyObj, signatureField.value);
  if (!signatureValid) {
    throw new Error('CRX3 RSA-SHA256 signature verification failed');
  }

  const zipEntries = parseZipEntries(zipPayload);
  const manifestRaw = zipEntries.get('manifest.json');
  if (!manifestRaw) {
    throw new Error('CRX3 ZIP payload missing manifest.json');
  }
  const manifest = JSON.parse(manifestRaw.toString('utf8'));

  return {
    valid: true,
    version,
    headerLength,
    extensionId: deriveExtensionId(publicKeyField.value),
    zipEntriesCount: zipEntries.size,
    manifest,
  };
}

export function validateManifestSecurity(manifest, target) {
  const errors = [];

  if (!manifest || typeof manifest !== 'object') {
    return ['manifest must be an object'];
  }
  if (manifest.manifest_version !== 3) {
    errors.push('manifest_version must be 3');
  }
  if (JSON.stringify(manifest.permissions) !== JSON.stringify(['webRequest'])) {
    errors.push('permissions must be strictly ["webRequest"] (ADR-0001 v1.3 SI-14)');
  }
  if (JSON.stringify(manifest.host_permissions) !== JSON.stringify(['https://booth.pm/*'])) {
    errors.push('host_permissions must be strictly ["https://booth.pm/*"] (ADR-0001 v1.3 SI-14)');
  }
  if (target === 'firefox') {
    if (JSON.stringify(manifest.background) !== JSON.stringify({ scripts: ['src/bg.js'] })) {
      errors.push('firefox background must be strictly {"scripts":["src/bg.js"]}');
    }
  } else if (
    JSON.stringify(manifest.background) !== JSON.stringify({ service_worker: 'src/bg.js' })
  ) {
    errors.push('chromium background must be strictly {"service_worker":"src/bg.js"}');
  }

  const forbiddenKeys = [
    'optional_permissions',
    'optional_host_permissions',
    'web_accessible_resources',
    'externally_connectable',
  ];
  for (const key of forbiddenKeys) {
    if (key in manifest) {
      errors.push(`forbidden manifest field present: ${key}`);
    }
  }

  if (!Array.isArray(manifest.content_scripts) || manifest.content_scripts.length !== 1) {
    errors.push('content_scripts must contain exactly 1 entry');
  } else {
    const cs = manifest.content_scripts[0];
    if (JSON.stringify(cs.matches) !== JSON.stringify(REQUIRED_MATCHES)) {
      errors.push(`content_scripts[0].matches must be ${JSON.stringify(REQUIRED_MATCHES)}`);
    }
    if (cs.run_at !== 'document_idle') {
      errors.push('content_scripts[0].run_at must be "document_idle"');
    }
    if (cs.world === 'MAIN') {
      errors.push('content_scripts[0].world must not be "MAIN"');
    }
    if (cs.all_frames === true) {
      errors.push('content_scripts[0].all_frames must not be true');
    }
  }

  const hasDefaultLocale =
    typeof manifest.default_locale === 'string' && manifest.default_locale.trim().length > 0;
  const nameOk =
    typeof manifest.name === 'string' &&
    (/unofficial/i.test(manifest.name) || (hasDefaultLocale && manifest.name === '__MSG_extName__'));
  if (!nameOk) {
    errors.push('name must clearly state Unofficial (or __MSG_extName__ with default_locale)');
  }
  const descOk =
    typeof manifest.description === 'string' &&
    (/unofficial/i.test(manifest.description) ||
      (hasDefaultLocale && manifest.description === '__MSG_extDescription__'));
  if (!descOk) {
    errors.push(
      'description must clearly state unofficial status (or __MSG_extDescription__ with default_locale)'
    );
  }

  if (target === 'firefox') {
    const gecko = manifest.browser_specific_settings?.gecko;
    if (!gecko || typeof gecko !== 'object') {
      errors.push('firefox manifest must define browser_specific_settings.gecko');
    } else {
      if (typeof gecko.id !== 'string' || gecko.id.trim().length === 0) {
        errors.push('firefox gecko.id must be a non-empty string');
      }
      if (gecko.strict_min_version !== '140.0') {
        errors.push('firefox gecko.strict_min_version must be "140.0"');
      }
      const requiredCollection = gecko.data_collection_permissions?.required;
      if (JSON.stringify(requiredCollection) !== JSON.stringify(['none'])) {
        errors.push('firefox gecko.data_collection_permissions.required must be ["none"]');
      }
    }
  }

  return errors;
}

function normalizePathForCompare(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function assertSafeOutDir(outDir, extensionDir) {
  const resolvedOut = path.resolve(outDir);
  const resolvedExt = path.resolve(extensionDir);
  const rootDir = path.parse(resolvedOut).root;

  if (normalizePathForCompare(resolvedOut) === normalizePathForCompare(rootDir)) {
    throw new Error(`Refusing unsafe output directory (filesystem root): ${resolvedOut}`);
  }

  const relFromOutToExt = path.relative(
    normalizePathForCompare(resolvedOut),
    normalizePathForCompare(resolvedExt)
  );
  if (
    relFromOutToExt === '' ||
    (!relFromOutToExt.startsWith('..') && !path.isAbsolute(relFromOutToExt))
  ) {
    throw new Error(
      `Refusing unsafe output directory (extension source directory or ancestor): ${resolvedOut}`
    );
  }

  return resolvedOut;
}

function writeUnpackedDir(targetDir, manifestText, assetEntries) {
  if (fs.existsSync(targetDir)) {
    const stat = fs.lstatSync(targetDir);
    if (!stat.isDirectory()) {
      throw new Error(`Refusing to overwrite non-directory target: ${targetDir}`);
    }
    const existing = fs.readdirSync(targetDir);
    if (existing.length > 0 && !fs.existsSync(path.join(targetDir, 'manifest.json'))) {
      throw new Error(
        `Refusing to recursively delete non-empty directory without manifest.json: ${targetDir}`
      );
    }
    fs.rmSync(targetDir, { recursive: true, force: true });
  }
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(path.join(targetDir, 'manifest.json'), manifestText, 'utf8');
  for (const asset of assetEntries) {
    const dest = path.join(targetDir, asset.name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, asset.data);
  }
}

const VERSION_RE = /^\d+(\.\d+){0,3}$/;

export function validateExtensionVersion(version) {
  if (typeof version !== 'string' || !VERSION_RE.test(version)) {
    throw new Error(
      `Invalid extension version "${version}": must match ^\\d+(\\.\\d+){0,3}$ (pure numeric segments)`
    );
  }
  for (const segment of version.split('.')) {
    const value = Number(segment);
    if (!Number.isInteger(value) || value < 0 || value > 65535) {
      throw new Error(
        `Invalid extension version "${version}": segment "${segment}" must be in range 0..65535`
      );
    }
  }
  return version;
}

const USERSCRIPT_FILENAME = 'booth-vault-toolhub-helper.user.js';

export function buildUserscriptBundle({ version, cssText, coreJsText, userscriptJsText }) {
  const safeVersion = validateExtensionVersion(version);
  const header = [
    '// ==UserScript==',
    '// @name         BOOTH Vault Toolhub Helper (Unofficial)',
    '// @name:zh-CN   BOOTH Vault Toolhub 助手（非官方）',
    '// @name:ja      BOOTH Vault Toolhub ヘルパー（非公式）',
    '// @namespace    https://github.com/VRChatCN-Kipfel/booth-vault-toolhub',
    `// @version      ${safeVersion}`,
    '// @description  Unofficial helper adding a single-file local download button for BOOTH Vault Toolhub alongside official controls.',
    '// @description:zh-CN  非官方辅助脚本：在 BOOTH 商品页官方按钮旁提供 BOOTH Vault Toolhub 单文件本地下载入口。',
    '// @description:ja  非公式ヘルパー：BOOTH 商品ページの公式ボタン横に BOOTH Vault Toolhub 単一ファイルDL入口を追加します。',
    '// @author       VRChatCN-Kipfel',
    '// @license      Apache-2.0',
    '// @homepageURL  https://github.com/VRChatCN-Kipfel/booth-vault-toolhub',
    `// @match        ${REQUIRED_MATCHES[0]}`,
    `// @match        ${REQUIRED_MATCHES[1]}`,
    '// @connect      booth.pm',
    '// @grant        GM_xmlhttpRequest',
    '// @run-at       document-idle',
    '// @noframes',
    '// ==/UserScript==',
  ].join('\n');

  const body = [
    '(function () {',
    "  'use strict';",
    `  const __bvtRoot = { __BVT_CSS__: ${JSON.stringify(cssText)}, __BVT_CLIENT__: { kind: 'userscript', version: ${JSON.stringify(safeVersion)} } };`,
    '  const globalThis = __bvtRoot;',
    '  const module = undefined;',
    '  // --- core.js ---',
    coreJsText.trimEnd(),
    '  // --- userscript.js ---',
    userscriptJsText.trimEnd(),
    '})();',
  ].join('\n');

  return `${header}\n\n${body}\n`;
}

export function validateUserscript(content, expectedVersion) {
  const errors = [];
  if (typeof content !== 'string' || content.length === 0) {
    return ['userscript content must be a non-empty string'];
  }
  const blockMatch = /^\/\/ ==UserScript==\r?\n([\s\S]*?)\r?\n\/\/ ==\/UserScript==/.exec(content);
  if (!blockMatch) {
    errors.push('missing ==UserScript== metadata block');
    return errors;
  }
  const metaLines = blockMatch[1].split(/\r?\n/);
  const getValues = (directive) => {
    const re = new RegExp(`^//\\s*@${directive}(?:\\s+(.*))?$`);
    const out = [];
    for (const line of metaLines) {
      const m = re.exec(line);
      if (m) {
        out.push((m[1] ?? '').trim());
      }
    }
    return out;
  };

  const versions = getValues('version');
  if (versions.length !== 1 || versions[0] !== expectedVersion) {
    errors.push(`@version must be "${expectedVersion}", got ${JSON.stringify(versions)}`);
  }
  const matches = getValues('match');
  if (JSON.stringify(matches) !== JSON.stringify(REQUIRED_MATCHES)) {
    errors.push(`@match must be strictly ${JSON.stringify(REQUIRED_MATCHES)}`);
  }
  if (JSON.stringify(getValues('connect')) !== JSON.stringify(['booth.pm'])) {
    errors.push('@connect must be strictly ["booth.pm"]');
  }
  if (JSON.stringify(getValues('grant')) !== JSON.stringify(['GM_xmlhttpRequest'])) {
    errors.push('@grant must be strictly ["GM_xmlhttpRequest"]');
  }
  if (getValues('noframes').length !== 1) {
    errors.push('missing @noframes directive');
  }
  if (!/unofficial/i.test(getValues('name')[0] || '')) {
    errors.push('@name must mark Unofficial status');
  }
  if (!/非官方/.test(getValues('name:zh-CN')[0] || '')) {
    errors.push('@name:zh-CN must mark 非官方 status');
  }
  if (!/非公式/.test(getValues('name:ja')[0] || '')) {
    errors.push('@name:ja must mark 非公式 status');
  }
  if (!/unofficial/i.test(getValues('description')[0] || '')) {
    errors.push('@description must mark Unofficial status');
  }
  if (!/非官方/.test(getValues('description:zh-CN')[0] || '')) {
    errors.push('@description:zh-CN must mark 非官方 status');
  }
  if (!/非公式/.test(getValues('description:ja')[0] || '')) {
    errors.push('@description:ja must mark 非公式 status');
  }

  try {
    new vm.Script(content, { filename: USERSCRIPT_FILENAME });
  } catch (err) {
    errors.push(`userscript syntax error: ${err.message}`);
  }

  return errors;
}

export function packExtension(options = {}) {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const extensionDir = path.resolve(options.extensionDir || path.resolve(scriptDir, '..'));
  const outDir = assertSafeOutDir(options.outDir || path.join(extensionDir, 'dist'), extensionDir);
  const keyPath = options.keyPath || process.env.EXTENSION_CRX_KEY_PATH || null;
  const requireKey = Boolean(options.requireKey);
  const skipCrx = Boolean(options.skipCrx);

  if (requireKey && skipCrx) {
    throw new Error('Cannot combine --require-key and --skip-crx');
  }

  const overrideVersion =
    options.version !== undefined && options.version !== null
      ? validateExtensionVersion(options.version)
      : null;

  let privateKeyPem = options.privateKeyPem || null;
  if (!skipCrx && !privateKeyPem && keyPath) {
    privateKeyPem = fs.readFileSync(keyPath, 'utf8');
  }
  if (requireKey && !privateKeyPem) {
    throw new Error('Missing required CRX signing key (--key or EXTENSION_CRX_KEY_PATH)');
  }

  const chromiumManifestPath = path.join(extensionDir, 'manifest.chromium.json');
  const firefoxManifestPath = path.join(extensionDir, 'manifest.firefox.json');

  const chromiumManifestText = fs.readFileSync(chromiumManifestPath, 'utf8');
  const firefoxManifestText = fs.readFileSync(firefoxManifestPath, 'utf8');
  const chromiumManifest = JSON.parse(chromiumManifestText);
  const firefoxManifest = JSON.parse(firefoxManifestText);

  const chromiumErrors = validateManifestSecurity(chromiumManifest, 'chromium');
  if (chromiumErrors.length > 0) {
    throw new Error(`Chromium manifest security check failed: ${chromiumErrors.join('; ')}`);
  }
  const firefoxErrors = validateManifestSecurity(firefoxManifest, 'firefox');
  if (firefoxErrors.length > 0) {
    throw new Error(`Firefox manifest security check failed: ${firefoxErrors.join('; ')}`);
  }
  const localeErrors = validateLocales(extensionDir);
  if (localeErrors.length > 0) {
    throw new Error(`Locale validation failed: ${localeErrors.join('; ')}`);
  }

  const outputChromiumManifest = overrideVersion
    ? { ...chromiumManifest, version: overrideVersion }
    : chromiumManifest;
  const outputFirefoxManifest = overrideVersion
    ? { ...firefoxManifest, version: overrideVersion }
    : firefoxManifest;
  const outputChromiumManifestText = overrideVersion
    ? `${JSON.stringify(outputChromiumManifest, null, 2)}\n`
    : chromiumManifestText;
  const outputFirefoxManifestText = overrideVersion
    ? `${JSON.stringify(outputFirefoxManifest, null, 2)}\n`
    : firefoxManifestText;

  const assets = PACKAGED_RELATIVE_FILES.map((relPath) => {
    const fullPath = path.join(extensionDir, relPath);
    if (!fs.existsSync(fullPath)) {
      throw new Error(`Missing required extension asset: ${relPath}`);
    }
    return { name: relPath, data: fs.readFileSync(fullPath) };
  });

  fs.mkdirSync(outDir, { recursive: true });

  const chromiumUnpackedDir = path.join(outDir, 'chromium-unpacked');
  const firefoxUnpackedDir = path.join(outDir, 'firefox-unpacked');
  writeUnpackedDir(chromiumUnpackedDir, outputChromiumManifestText, assets);
  writeUnpackedDir(firefoxUnpackedDir, outputFirefoxManifestText, assets);

  const chromiumZipBuf = createZipBuffer([
    { name: 'manifest.json', data: Buffer.from(outputChromiumManifestText, 'utf8') },
    ...assets,
  ]);
  const firefoxXpiBuf = createZipBuffer([
    { name: 'manifest.json', data: Buffer.from(outputFirefoxManifestText, 'utf8') },
    ...assets,
  ]);

  parseZipEntries(chromiumZipBuf);
  const xpiEntries = parseZipEntries(firefoxXpiBuf);

  const chromiumZipPath = path.join(outDir, 'booth-vault-toolhub-extension-chromium-unpacked.zip');
  const firefoxXpiPath = path.join(outDir, 'booth-vault-toolhub-extension-firefox.xpi');
  const userscriptPath = path.join(outDir, USERSCRIPT_FILENAME);

  const coreJsText = fs.readFileSync(path.join(extensionDir, 'src/core.js'), 'utf8');
  const cssText = fs.readFileSync(path.join(extensionDir, 'src/content.css'), 'utf8');
  const userscriptJsText = fs.readFileSync(path.join(extensionDir, 'src/userscript.js'), 'utf8');
  const userscriptContent = buildUserscriptBundle({
    version: outputChromiumManifest.version,
    cssText,
    coreJsText,
    userscriptJsText,
  });
  const userscriptErrors = validateUserscript(userscriptContent, outputChromiumManifest.version);
  if (userscriptErrors.length > 0) {
    throw new Error(`Userscript validation failed: ${userscriptErrors.join('; ')}`);
  }
  const userscriptBuf = Buffer.from(userscriptContent, 'utf8');

  fs.writeFileSync(chromiumZipPath, chromiumZipBuf);
  fs.writeFileSync(firefoxXpiPath, firefoxXpiBuf);
  fs.writeFileSync(userscriptPath, userscriptBuf);

  let chromiumCrxPath = null;
  let extensionId = null;
  let ephemeralKey = false;
  let crxVerification = null;

  if (!skipCrx) {
    const crxResult = buildCrx3Buffer(chromiumZipBuf, privateKeyPem);
    crxVerification = verifyCrx3Buffer(crxResult.crxBuffer);
    chromiumCrxPath = path.join(outDir, 'booth-vault-toolhub-extension-chromium.crx');
    fs.writeFileSync(chromiumCrxPath, crxResult.crxBuffer);
    extensionId = crxResult.extensionId;
    ephemeralKey = crxResult.ephemeral;
  }

  return {
    version: outputChromiumManifest.version,
    outDir,
    chromiumUnpackedDir,
    firefoxUnpackedDir,
    chromiumZipPath,
    chromiumCrxPath,
    firefoxXpiPath,
    userscriptPath,
    userscriptBytes: userscriptBuf.length,
    extensionId,
    ephemeralKey,
    crxVerification,
    xpiEntriesCount: xpiEntries.size,
  };
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--key') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --key');
      }
      opts.keyPath = argv[i + 1];
      i += 1;
    } else if (arg === '--out') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --out');
      }
      opts.outDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg === '--version') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --version');
      }
      opts.version = argv[i + 1];
      i += 1;
    } else if (arg === '--require-key') {
      opts.requireKey = true;
    } else if (arg === '--skip-crx') {
      opts.skipCrx = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return opts;
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      'Usage: node extension/scripts/pack.mjs [--key <rsa-2048-private.pem>] [--out <dir>] [--version <x.y.z>] [--require-key | --skip-crx] [--json]\n' +
        'Env:   EXTENSION_CRX_KEY_PATH=<path-to-pem>'
    );
    process.exit(0);
  }

  const result = packExtension(args);
  if (args.json) {
    console.log(
      JSON.stringify(
        {
          version: result.version,
          extensionId: result.extensionId,
          ephemeralKey: result.ephemeralKey,
          outDir: result.outDir,
          chromiumUnpackedDir: result.chromiumUnpackedDir,
          firefoxUnpackedDir: result.firefoxUnpackedDir,
          chromiumZipPath: result.chromiumZipPath,
          chromiumCrxPath: result.chromiumCrxPath,
          firefoxXpiPath: result.firefoxXpiPath,
          userscriptPath: result.userscriptPath,
          userscriptBytes: result.userscriptBytes,
          crxVerification: result.crxVerification,
          xpiEntriesCount: result.xpiEntriesCount,
        },
        null,
        2
      )
    );
  } else {
    console.log('Packed BOOTH Vault Toolhub Helper (Unofficial):');
    console.log(`  Version:           ${result.version}`);
    console.log(`  Chromium unpacked: ${result.chromiumUnpackedDir}`);
    console.log(`  Chromium ZIP:      ${result.chromiumZipPath}`);
    if (result.chromiumCrxPath) {
      console.log(`  Chromium CRX3:     ${result.chromiumCrxPath}`);
      console.log(`  Chromium Ext ID:   ${result.extensionId}`);
      console.log(
        `  CRX3 self-check:   OK (v${result.crxVerification.version}, ${result.crxVerification.zipEntriesCount} ZIP entries, RSA-SHA256 verified)`
      );
    } else {
      console.log('  Chromium CRX3:     (skipped via --skip-crx)');
    }
    console.log(`  Firefox unpacked:  ${result.firefoxUnpackedDir}`);
    console.log(`  Firefox XPI:       ${result.firefoxXpiPath}`);
    console.log(`  XPI self-check:    OK (${result.xpiEntriesCount} ZIP entries)`);
    console.log(`  Userscript:        ${result.userscriptPath}`);
    console.log(`  Userscript check:  OK (${result.userscriptBytes} bytes)`);
    if (result.ephemeralKey) {
      console.warn(
        'WARNING: 未提供固定私钥（--key 或 EXTENSION_CRX_KEY_PATH），本次使用临时内存密钥签名——仅用于本地测试，勿用于正式发布！'
      );
    }
  }
}
