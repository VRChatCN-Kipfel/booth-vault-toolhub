import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const LOCALES = ['zh-CN', 'ja', 'en'];
const NAMESPACES = ['common', 'nav', 'gallery', 'tasks', 'settings'];
const REFERENCE_LOCALE = 'zh-CN';
const PLACEHOLDER_RE = /\{\{\s*([^},\s]+)(?:\s*,[^}]*)?\s*\}\}/g;

const scriptDir = dirname(fileURLToPath(import.meta.url));
const localesDir = resolve(scriptDir, '..', 'src', 'i18n', 'locales');

const errors = [];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function flattenEntries(obj, prefix, out, label) {
  for (const [key, value] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (isPlainObject(value)) {
      flattenEntries(value, fullKey, out, label);
    } else if (typeof value === 'string') {
      if (value.trim().length === 0) {
        errors.push(`[${label}] empty value at "${fullKey}"`);
      }
      out.set(fullKey, value);
    } else {
      errors.push(`[${label}] non-string leaf value at "${fullKey}" (got ${Array.isArray(value) ? 'array' : typeof value})`);
    }
  }
}

function extractPlaceholders(value) {
  const vars = new Set();
  for (const match of value.matchAll(PLACEHOLDER_RE)) {
    vars.add(match[1]);
  }
  return [...vars].sort();
}

function sameList(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

let fileCount = 0;
let totalKeyCount = 0;

for (const ns of NAMESPACES) {
  const maps = new Map();

  for (const locale of LOCALES) {
    const label = `${locale}/${ns}.json`;
    const filePath = join(localesDir, locale, `${ns}.json`);
    if (!existsSync(filePath)) {
      errors.push(`[${label}] file missing: ${filePath}`);
      continue;
    }

    const raw = readFileSync(filePath);
    if (raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) {
      errors.push(`[${label}] UTF-8 BOM is not allowed`);
    }

    let parsed;
    try {
      parsed = JSON.parse(raw.toString('utf8'));
    } catch (err) {
      errors.push(`[${label}] invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }

    if (!isPlainObject(parsed)) {
      errors.push(`[${label}] root value must be a JSON object`);
      continue;
    }

    const flat = new Map();
    flattenEntries(parsed, '', flat, label);
    maps.set(locale, flat);
    fileCount += 1;
  }

  const refLocale = maps.has(REFERENCE_LOCALE) ? REFERENCE_LOCALE : maps.keys().next().value;
  if (!refLocale) continue;

  const refMap = maps.get(refLocale);
  totalKeyCount += refMap.size;

  for (const locale of LOCALES) {
    if (locale === refLocale) continue;
    const curMap = maps.get(locale);
    if (!curMap) continue;

    for (const key of refMap.keys()) {
      if (!curMap.has(key)) {
        errors.push(`[${locale}/${ns}.json] missing key "${key}" (present in ${refLocale})`);
      }
    }

    for (const key of curMap.keys()) {
      if (!refMap.has(key)) {
        errors.push(`[${locale}/${ns}.json] extra key "${key}" (absent in ${refLocale})`);
      }
    }
  }

  const allKeys = new Set();
  for (const map of maps.values()) {
    for (const key of map.keys()) allKeys.add(key);
  }

  for (const key of [...allKeys].sort()) {
    const present = [];
    for (const locale of LOCALES) {
      const map = maps.get(locale);
      if (map && map.has(key)) {
        present.push([locale, extractPlaceholders(map.get(key))]);
      }
    }
    if (present.length < 2) continue;
    const [, expectedVars] = present[0];
    const mismatched = present.some(([, vars]) => !sameList(vars, expectedVars));
    if (mismatched) {
      const detail = present.map(([locale, vars]) => `${locale}=[${vars.join(', ')}]`).join(' ');
      errors.push(`[${ns}] placeholder mismatch at "${key}": ${detail}`);
    }
  }
}

if (errors.length > 0) {
  console.error(`[check-i18n] FAILED with ${errors.length} issue(s):`);
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(`[check-i18n] OK: ${fileCount} files, ${totalKeyCount} keys verified across ${LOCALES.join('/')}`);
