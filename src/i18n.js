// Page languages. English text is the key: locales/<code>.json maps each English
// phrase to its translation, and a phrase missing there stays in English. Phrases
// take values as {name}. Every page is translated; PDFs, downloads and admin emails stay English.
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

// English built with values in code ("3 bouts are still to fight.") matches its phrase
// with placeholders ("{count} bouts are still to fight."). Phrases are indexed by the text
// before their first placeholder, so a miss costs a few string checks. Only phrases with a
// real word outside their placeholders take part, so "{name} ({count})" never matches.
const templateIndexes = {};
function templatesOf(code, words) {
  if (!templateIndexes[code]) {
    const index = new Map();
    Object.keys(words).filter((k) => k.includes('{') && /[A-Za-z]{3}/.test(k.replace(/\{\w+\}/g, ''))).forEach((key) => {
      const parts = key.split(/\{(\w+)\}/);
      const literals = parts.filter((p, i) => i % 2 === 0);
      const names = parts.filter((p, i) => i % 2 === 1);
      if (new Set(names).size !== names.length) return;
      const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const pattern = new RegExp(`^${literals.map(escape).join('([^]+?)')}$`);
      const prefix = literals[0];
      if (!index.has(prefix)) index.set(prefix, []);
      index.get(prefix).push({ key, names, pattern, suffix: literals[literals.length - 1] });
    });
    // Longest prefix first, so "Court {n} mat" is tried before "{label}".
    // Within a prefix, the longer phrase first ("Court {court} mat" before "Court {n}").
    index.forEach((entries) => entries.sort((a, b) => b.key.length - a.key.length));
    templateIndexes[code] = [...index.entries()].sort((a, b) => b[0].length - a[0].length);
  }
  return templateIndexes[code];
}

// t('Saved {count} photos.', { count: 3 }) in the given language.
function translator(code) {
  const lang = isLanguage(code) ? code : 'en';
  const words = dictionary(lang);
  const exact = (text) => (Object.prototype.hasOwnProperty.call(words, text) && words[text] ? words[text] : null);
  const fill = (phrase, values) => phrase.replace(/\{(\w+)\}/g, (all, key) => (key in values ? String(values[key]) : all));
  const matchTemplate = (text) => {
    if (lang === 'en' || typeof text !== 'string' || text.length > 400) return null;
    for (const [prefix, entries] of templatesOf(lang, words)) {
      if (!text.startsWith(prefix)) continue;
      for (const entry of entries) {
        if (!text.endsWith(entry.suffix)) continue;
        const m = text.match(entry.pattern);
        if (!m) continue;
        // The phrase's own words must be at least half the text, so "{document} for {name}" can't swallow a news title.
        const letters = (x) => (x.match(/[A-Za-z]/g) || []).length;
        if (letters(entry.key.replace(/\{\w+\}/g, '')) < letters(m.slice(1).join(''))) continue;
        const values = {};
        entry.names.forEach((name, i) => { values[name] = exact(m[i + 1]) || m[i + 1]; });
        return fill(words[entry.key], values);
      }
    }
    return null;
  };
  const t = (text, values) => {
    if (values) {
      if (lang === 'en') return fill(text, values);
      // A value that is itself English from code ("Review 3 entries") is translated too.
      const shown = {};
      Object.entries(values).forEach(([k, v]) => { shown[k] = typeof v === 'string' && /[A-Za-z]{2}/.test(v) ? exact(v) || matchTemplate(v) || v : v; });
      return fill(exact(text) || text, shown);
    }
    return exact(text) || matchTemplate(text) || text;
  };
  t.exact = exact;
  return t;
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
  const dates = (s) => s.replace(/\b(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (\d{1,2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b/g, (all, weekday, day, month) => {
    if (locale === 'en-GB') return all;
    const found = date(weekday, day, month);
    return found ? dayFormat.format(found) : all;
  });
  const part = (s) => {
    const whole = t(s);
    if (whole !== s) return dates(whole);
    return dates(s
      .replace(/\bWinner of Bout (\d+)/g, (all, n) => t('Winner of Bout {n}', { n }))
      .replace(/\b(Court|Bout|Day) (\d+)\b/g, (all, word, n) => t(`${word} {n}`, { n })));
  };
  return (text) => {
    const s = String(text ?? '');
    // A "·"-joined label goes part by part unless the whole is a phrase, so a loose template can't swallow its date.
    const whole = s.includes(' · ') && t.exact ? t.exact(s) || s : t(s);
    return whole !== s ? dates(whole) : s.split(' · ').map(part).join(' · ');
  };
}

// One cookie's value from the request's Cookie header.
function readCookie(header, name) {
  const part = String(header || '').split(';').map((p) => p.trim()).find((p) => p.startsWith(`${name}=`));
  return part ? decodeURIComponent(part.slice(name.length + 1)) : null;
}

module.exports = { LANGUAGES, LANGUAGE_COOKIE, isLanguage, localeOf, translator, labelTranslator, pickLanguage, readCookie, dictionary };
