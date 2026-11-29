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

// Labels the services build in English ("Day 2 · Mon 28 Dec", "Court 3", "Winner of
// Bout 5"), in the page's language. A whole phrase with a translation wins; otherwise
// each known piece is translated and dates are rewritten for the locale.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function labelTranslator(t, locale) {
  const dayFormat = new Intl.DateTimeFormat(locale, { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
  // "Mon 28 Dec" has no year: the nearest year where that date falls on that weekday.
  const date = (weekday, day, month) => {
    const thisYear = new Date().getUTCFullYear();
    for (const year of [thisYear, thisYear + 1, thisYear - 1, thisYear + 2, thisYear - 2, thisYear + 3]) {
      const d = new Date(Date.UTC(year, MONTHS.indexOf(month), Number(day)));
      if (d.getUTCDay() === WEEKDAYS.indexOf(weekday)) return d;
    }
    return null;
  };
  const part = (s) => {
    const whole = t(s);
    if (whole !== s) return whole;
    return s
      .replace(/\bWinner of Bout (\d+)/g, (all, n) => t('Winner of Bout {n}', { n }))
      .replace(/\b(Court|Bout|Day) (\d+)\b/g, (all, word, n) => t(`${word} {n}`, { n }))
      .replace(/\b(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (\d{1,2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b/g, (all, weekday, day, month) => {
        if (locale === 'en-GB') return all;
        const found = date(weekday, day, month);
        return found ? dayFormat.format(found) : all;
      });
  };
  return (text) => {
    const s = String(text ?? '');
    const whole = t(s);
    return whole !== s ? whole : s.split(' · ').map(part).join(' · ');
  };
}

// One cookie's value from the request's Cookie header.
function readCookie(header, name) {
  const part = String(header || '').split(';').map((p) => p.trim()).find((p) => p.startsWith(`${name}=`));
  return part ? decodeURIComponent(part.slice(name.length + 1)) : null;
}

module.exports = { LANGUAGES, LANGUAGE_COOKIE, isLanguage, localeOf, translator, labelTranslator, pickLanguage, readCookie, dictionary };
