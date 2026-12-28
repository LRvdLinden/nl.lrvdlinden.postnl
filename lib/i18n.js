'use strict';

// The 13 languages Homey supports. Anything else falls back to English.
const SUPPORTED = ['en', 'nl', 'de', 'fr', 'it', 'sv', 'no', 'es', 'da', 'ru', 'pl', 'ko', 'ar'];
const INTL_LOCALES = {
  en: 'en-GB', nl: 'nl-NL', de: 'de-DE', fr: 'fr-FR', it: 'it-IT', sv: 'sv-SE', no: 'nb-NO',
  es: 'es-ES', da: 'da-DK', ru: 'ru-RU', pl: 'pl-PL', ko: 'ko-KR', ar: 'ar',
};

function language(homey) {
  const code = String(homey?.i18n?.getLanguage?.() || 'en').toLowerCase().split('-')[0];
  return SUPPORTED.includes(code) ? code : 'en';
}

function intlLocale(homey) {
  return INTL_LOCALES[language(homey)] || 'en-GB';
}

module.exports = { SUPPORTED, INTL_LOCALES, language, intlLocale };
