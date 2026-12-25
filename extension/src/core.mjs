import core from './core.js';

export const {
  SCHEME,
  SCHEME_PREFIX,
  MAX_SCHEME_URL_LENGTH,
  REQUIRED_CLIENT,
  DROPDOWN_SELECTOR,
  ACTION_BAR_ATTR,
  SPLIT_PILL_ATTR,
  DOWNLOADABLE_ID_ATTR,
  LAUNCH_DEBOUNCE_MS,
  COPY_FEEDBACK_MS,
  COPY_ERROR_FEEDBACK_MS,
  MESSAGES,
  normalizeLocale,
  resolveLocale,
  getMessages,
  decodeHtmlEntities,
  parseDropdownItems,
  validateBoothDeeplinkUrl,
  buildSchemeUrl,
  parseSchemeUrl,
  extractValidDeeplinks,
  redactDeeplinkForLog,
  execCommandCopy,
  createActionBar,
  injectForContainer,
  scanAndInject,
} = core;

export default core;
