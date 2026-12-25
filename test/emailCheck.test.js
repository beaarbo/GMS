const test = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { openDb } = require('../src/db');
const { createApp } = require('../src/app');
const { ensureAdmin, createClub } = require('../src/services');
const { meantEmail, domainTakesMail } = require('../src/emailCheck');

const PASSWORD = 'test-password-123';
const fail = (code) => async () => { throw Object.assign(new Error(code), { code }); };

test('a misspelt provider is recognised, and real lookalikes are left alone', () => {
  assert.equal(meantEmail('ana@gmial.com'), 'ana@gmail.com');
  assert.equal(meantEmail('ana@gmail.con'), 'ana@gmail.com');
  assert.equal(meantEmail('ana@lioncity.con'), 'ana@lioncity.com');
  ['gmail.com', 'ymail.com', 'mail.com', 'email.com', 'yahoo.com.sg', 'hotmail.sg', 'school.edu.sg', 'club.co'].forEach((domain) => {
    assert.equal(meantEmail(`ana@${domain}`), null, domain);
  });
});

test('a domain is refused only when it certainly takes no email', async () => {
  const none = { resolve4: fail('ENODATA'), resolve6: fail('ENODATA') };
  const takes = (dns, domain = 'club.example') => domainTakesMail(domain, { ...none, ...dns });
  assert.equal(await takes({ resolveMx: async () => [{ exchange: 'mx.club.example', priority: 1 }] }), true);
  assert.equal(await takes({ resolveMx: async () => [{ exchange: '', priority: 0 }] }), false, 'says it takes no mail');
  assert.equal(await takes({ resolveMx: fail('ENOTFOUND') }), false, 'no such domain');
  assert.equal(await takes({ resolveMx: fail('ENODATA') }), false, 'no mail server or address');
  assert.equal(await takes({ resolveMx: fail('ENODATA'), resolve4: async () => ['192.0.2.1'] }), true, 'mail falls back to its address');
  for (const code of ['ETIMEOUT', 'ESERVFAIL', 'ECONNREFUSED']) {
    assert.equal(await takes({ resolveMx: fail(code) }), true, `${code}: a failed look-up never blocks anyone`);
    assert.equal(await takes({ resolveMx: fail('ENODATA'), resolve4: fail(code) }), true, code);
  }
  assert.equal(await takes({ resolveMx: fail('ENOTFOUND') }, 'gmail.com'), true, 'big providers need no look-up');
});

test('every form that gives an account an email checks it, and a failed invite is reported', async () => {
  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', PASSWORD);
  const looked = [];
  let sends = true;
  const app = createApp({
    db, sessionSecret: 'test-secret', publicUrl: 'https://gms.test',
    mailer: { configured: true, send: async () => sends },
    domainTakesMail: async (domain) => { looked.push(domain); return domain !== 'nowhere.test'; },
  });
  const admin = request.agent(app);
  const token = async () => (await admin.get('/account')).text.match(/name="_csrf" value="([^"]+)"/)[1];
  const login = (await admin.get('/login')).text.match(/name="_csrf" value="([^"]+)"/)[1];
  await admin.post('/login').type('form').send({ _csrf: login, email: 'admin@test.test', password: PASSWORD });
  const club = createClub(db, { name: 'Tigers', affiliate_email: 'tigers@test.test', whatsapp: '+6591234567' });
  const post = async (path, body) => {
    const res = await admin.post(path).type('form').send({ _csrf: await token(), ...body });
    return res.status === 302 ? (await admin.get(res.headers.location)).text : res.text;
  };
  const users = () => db.prepare('SELECT COUNT(*) AS n FROM users').get().n;

  const coach = { full_name: 'Coach', phone: '91234567', password: 'river-lantern-92' };
  const forms = {
    '/admin/accounts/admins': (email) => ({ full_name: 'Sub Admin', email }),
    '/admin/accounts/coaches': (email) => ({ ...coach, email }),
    '/admin/clubs': (email) => ({ name: 'Dragons', affiliate_email: email, whatsapp: '+6591234567' }),
    [`/admin/clubs/${club}`]: (email) => ({ name: 'Tigers', affiliate_email: email, whatsapp: '+6591234567' }),
    [`/admin/clubs/${club}/accounts`]: (email) => ({ email }),
    '/account/email': (email) => ({ email, current_password: PASSWORD }),
  };
  for (const [path, body] of Object.entries(forms)) {
    const before = users();
    assert.match(await post(path, body('x@nowhere.test')), /nowhere\.test can(&#39;|')t receive email/, path);
    assert.match(await post(path, body('x@gmial.com')), /Did you mean x@gmail\.com\?/, path);
    assert.equal(users(), before, `${path}: nothing made`);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM clubs').get().n, 1);
  assert.equal(db.prepare('SELECT affiliate_email FROM clubs').get().affiliate_email, 'tigers@test.test');

  // Saving a club without touching its email looks nothing up, so an old address never blocks an edit.
  looked.length = 0;
  assert.match(await post(`/admin/clubs/${club}`, { name: 'Tigers TKD', affiliate_email: 'tigers@test.test', whatsapp: '+6591234567' }), /Club updated/);
  assert.deepEqual(looked, []);

  // Coach sign-up says the same.
  const visitor = request.agent(app);
  const csrf = (await visitor.get('/register')).text.match(/name="_csrf" value="([^"]+)"/)[1];
  const signup = await visitor.post('/register').type('form').send({ _csrf: csrf, ...coach, email: 'c@nowhere.test' });
  assert.equal(signup.status, 400);
  assert.match(signup.text, /nowhere\.test can(&#39;|')t receive email/);

  // The import marks the row instead of failing later.
  const sheet = 'Club name,Country,Affiliate email,WhatsApp,School levels\nLions,SGP,lions@nowhere.test,+6591234567,\nBears,SGP,bears@test.test,+6591234568,\n';
  const preview = await admin.post('/admin/clubs/import').field('_csrf', await token()).attach('sheet', Buffer.from(sheet), 'clubs.csv');
  assert.match(preview.text, /nowhere\.test can(&#39;|')t receive email/);
  assert.doesNotMatch(preview.text.match(/name="rows" value="([^"]*)"/)[1], /Lions/);
  assert.match(preview.text.match(/name="rows" value="([^"]*)"/)[1], /Bears/);
  const both = [{ name: 'Lions', country: 'SGP', affiliate_email: 'lions@nowhere.test', whatsapp: '+6591234567' }, { name: 'Bears', country: 'SGP', affiliate_email: 'bears@test.test', whatsapp: '+6591234568' }];
  await post('/admin/clubs/import/confirm', { rows: JSON.stringify(both) });
  assert.deepEqual(db.prepare("SELECT name FROM clubs WHERE name IN ('Lions', 'Bears')").all().map((c) => c.name), ['Bears']);

  // An invite that couldn't be sent says so, instead of claiming it was emailed.
  sends = false;
  const page = await post('/admin/accounts/admins', { full_name: 'Sub Admin', email: 'sub@test.test' });
  assert.match(page, /email to sub@test\.test didn(&#39;|')t send/);
  assert.doesNotMatch(page, /was emailed to/);
  assert.match(await post(`/admin/clubs/${club}/accounts`, { email: 'second@test.test' }), /login email didn(&#39;|')t send for: Tigers TKD/);
  assert.match(await post('/admin/clubs/send-logins', {}), /didn(&#39;|')t send for: Bears/);
  assert.match((await admin.get('/admin/accounts?type=coach')).text, /Hasn(&#39;|')t logged in yet/, 'club accounts show it too');
});
