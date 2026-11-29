const test = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { phrases } = require('../scripts/i18n-keys');
const { LANGUAGES, dictionary, translator, pickLanguage } = require('../src/i18n');
const { formatEventDates } = require('../src/divisions');
const { openDb } = require('../src/db');
const { createApp } = require('../src/app');
const { ensureAdmin } = require('../src/services');

const valuesOf = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

test('every phrase on the translated pages has a translation in every language, with the same values', () => {
  const wanted = phrases();
  assert.ok(wanted.length > 400, 'the phrase list was found');
  LANGUAGES.filter((l) => l.code !== 'en').forEach(({ code }) => {
    const words = dictionary(code);
    const missing = wanted.filter((p) => !words[p]);
    assert.deepEqual(missing, [], `${code} is missing phrases`);
    Object.entries(words).forEach(([english, translated]) => {
      assert.deepEqual(valuesOf(translated), valuesOf(english), `${code}: "${english}" keeps its values`);
    });
  });
});

test('the language comes from the choice, then the account, then the browser, else English', () => {
  assert.equal(pickLanguage({ cookie: 'ja', account: 'ko', acceptLanguage: 'zh-CN' }), 'ja');
  assert.equal(pickLanguage({ cookie: 'xx', account: 'ko', acceptLanguage: 'zh-CN' }), 'ko');
  assert.equal(pickLanguage({ acceptLanguage: 'fr-FR, ms;q=0.8, en;q=0.5' }), 'ms');
  assert.equal(pickLanguage({ acceptLanguage: 'fr' }), 'en');
  assert.equal(translator('zh')('Court {n}', { n: 2 }), '第 2 场地');
  assert.equal(translator('ja')('A phrase nobody translated'), 'A phrase nobody translated');
  assert.equal(formatEventDates(['2026-03-14', '2026-03-15'], 'ko-KR'), '2026년 3월 14일~15일');
});

test('the footer switch changes the language, remembers it on the account, and only returns to this site', async () => {
  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', 'test-password-123');
  const app = createApp({ db, sessionSecret: 'test-secret', mailer: { configured: true, send: async () => {} } });
  const agent = request.agent(app);
  assert.match((await agent.get('/').set('Accept-Language', 'zh-CN')).text, /<h1>跆拳道赛事<\/h1>/);
  const csrf = (await agent.get('/login')).text.match(/name="_csrf" value="([^"]+)"/)[1];
  await agent.post('/login').type('form').send({ _csrf: csrf, email: 'admin@test.test', password: 'test-password-123' });
  const token = (await agent.get('/news')).text.match(/name="_csrf" value="([^"]+)"/)[1];
  const switched = await agent.post('/language').type('form').send({ _csrf: token, language: 'ko', back: '/news?x=1' });
  assert.equal(switched.headers.location, '/news?x=1');
  assert.match((await agent.get('/news')).text, /<html lang="ko"/);
  assert.equal(db.prepare("SELECT language FROM users WHERE email = 'admin@test.test'").get().language, 'ko');
  assert.equal((await agent.post('/language').type('form').send({ _csrf: token, language: 'ja', back: '//evil.test/' })).headers.location, '/');
  assert.equal((await agent.post('/language').type('form').send({ _csrf: token, language: 'ja', back: '/\\evil.test' })).headers.location, '/');
});

test('labels built in English (days, courts, bouts, placeholders) come out in the page language', () => {
  const { labelTranslator } = require('../src/i18n');
  const ja = labelTranslator(translator('ja'), 'ja-JP');
  const en = labelTranslator(translator('en'), 'en-GB');
  const year = new Date().getUTCFullYear();
  // A real date this year, as the services write it ("Mon 28 Dec").
  const d = new Date(Date.UTC(year, 11, 28));
  const english = `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getUTCDay()]} 28 Dec`;
  assert.equal(en(`Day 1 · ${english}`), `Day 1 · ${english}`);
  assert.match(ja(`Day 1 · ${english}`), /^大会日 1 · 12月28日\(.\)$/);
  assert.equal(ja('Winner of Bout 5'), '第5試合の勝者');
  assert.equal(ja('Court 3 · Poomsae'), '第3コート · Poomsae');
  assert.equal(ja('Bracket Cup'), 'Bracket Cup', 'names stay as they are');
});
