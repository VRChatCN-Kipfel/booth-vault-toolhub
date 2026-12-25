import core from './core.js';

export const {
  SCHEME,
  SCHEME_PREFIX,
  MAX_SCHEME_URL_LENGTH,
  REQUIRED_CLIENT,
  DROPDOWN_SELECTOR,
  INJECTED_ATTR,
  ACTION_BAR_ATTR,
  DOWNLOADABLE_ID_ATTR,
  LAUNCH_DEBOUNCE_MS,
  COPY_FEEDBACK_MS,
  decodeHtmlEntities,
  parseDropdownItems,
  validateBoothDeeplinkUrl,
  buildSchemeUrl,
  parseSchemeUrl,
  extractValidDeeplinks,
  redactDeeplinkForLog,
  createActionBar,
  injectForContainer,
  scanAndInject,
} = core;

export default core;
