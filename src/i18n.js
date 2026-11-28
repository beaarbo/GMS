// Page languages. English text is the key: locales/<code>.json maps each English
// phrase to its translation, and a phrase missing there stays in English. Phrases
// take values as {name}. Admin and official pages, PDFs and downloads stay English.
const fs = require('fs');
const path = require('path');

const LANGUAGES = [
  { code: 'en', name: 'English', locale: 'en-GB' },
  { code: 'zh', name: '中文', locale: 'zh-CN' },
  { code: 'ms', name: 'Bahasa Melayu', locale: 'ms-MY' },
  { code: 'ko', name: '한국어', locale: 'ko-KR' },
  { code: 'ja', name: '日本語', locale: 'ja-JP' },
];
const CODES = LANGUAGES.map((l) => l.code);
const LANGUAGE_COOKIE = 'gms.lang';

const dictionaries = {};
function dictionary(code) {
  if (!(code in dictionaries)) {
    const file = path.join(__dirname, '..', 'locales', `${code}.json`);
    dictionaries[code] = code !== 'en' && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  }
  return dictionaries[code];
}

const isLanguage = (code) => CODES.includes(code);
const localeOf = (code) => (LANGUAGES.find((l) => l.code === code) || LANGUAGES[0]).locale;

// t('Saved {count} photos.', { count: 3 }) in the given language.
function translator(code) {
  const words = dictionary(isLanguage(code) ? code : 'en');
  return (text, values) => {
    const phrase = Object.prototype.hasOwnProperty.call(words, text) && words[text] ? words[text] : text;
    return values ? phrase.replace(/\{(\w+)\}/g, (all, key) => (key in values ? String(values[key]) : all)) : phrase;
  };
}

// The visitor's language: their choice (cookie, or their account's), else the
// browser's first language the site has, else English.
function pickLanguage({ cookie, account, acceptLanguage }) {
  if (isLanguage(cookie)) return cookie;
  if (isLanguage(account)) return account;
  const wanted = String(acceptLanguage || '')
    .split(',')
    .map((part) => {
      const [tag, q] = part.trim().split(';q=');
      return { code: tag.toLowerCase().split('-')[0], q: q === undefined ? 1 : Number(q) };
    })
    .filter((w) => w.code && w.q > 0)
    .sort((a, b) => b.q - a.q);
  const found = wanted.find((w) => isLanguage(w.code));
  return found ? found.code : 'en';
}

// One cookie's value from the request's Cookie header.
function readCookie(header, name) {
  const part = String(header || '').split(';').map((p) => p.trim()).find((p) => p.startsWith(`${name}=`));
  return part ? decodeURIComponent(part.slice(name.length + 1)) : null;
}

module.exports = { LANGUAGES, LANGUAGE_COOKIE, isLanguage, localeOf, translator, pickLanguage, readCookie, dictionary };
