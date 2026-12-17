// Fixes from the December 2026 security audit, one test each.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ejs = require('ejs');
const request = require('supertest');
const { openDb } = require('../src/db');
const { createApp } = require('../src/app');
const { sharedCopies } = require('../src/live');
const { newSecret, currentCode } = require('../src/totp');
const { POOMSAE_PENALTIES } = require('../src/poomsae');
const S = require('../src/services');

const PASSWORD = 'test-password-123';

async function setup(options = {}) {
  const db = openDb(':memory:');
  await S.ensureAdmin(db, 'admin@test.test', PASSWORD);
  const sent = [];
  const mailer = { configured: true, send: async (m) => { sent.push(m); return true; } };
  return { db, sent, app: createApp({ db, sessionSecret: 'test-secret', mailer, publicUrl: 'https://gms.test', ...options }) };
}

async function token(agent, formPath) {
  const page = await agent.get(formPath);
  const match = page.text.match(/name="_csrf" value="([^"]+)"/);
  assert.ok(match, `no CSRF token on ${formPath}`);
  return match[1];
}

async function post(agent, url, fields, formPath) {
  const _csrf = await token(agent, formPath);
  return agent.post(url).type('form').send({ _csrf, ...fields });
}

async function loggedIn(app, email) {
  const agent = request.agent(app);
  const res = await post(agent, '/login', { email, password: PASSWORD }, '/login');
  assert.equal(res.status, 302, `log in as ${email}`);
  return agent;
}

test('an upload is read only for someone who may send it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gms-uploads-'));
  const { db, app } = await setup({ backups: { dir, keep: 3 } });
  await S.createCoachAccount(db, { full_name: 'Cara', phone: '1', email: 'cara@test.test', password: PASSWORD });
  const coach = await loggedIn(app, 'cara@test.test');
  const csrf = await token(coach, '/account');
  const big = Buffer.alloc(200 * 1024, 1);
  const backup = await coach.post('/admin/backups/upload').field('_csrf', csrf).attach('backup', big, 'gms.sqlite');
  assert.equal(backup.status, 403, 'refused before reading');
  assert.deepEqual(fs.readdirSync(dir), [], 'nothing written to the backup folder');
  const competition = await coach.post('/admin/competitions').field('_csrf', csrf).attach('files', big, 'rules.pdf');
  assert.equal(competition.status, 403);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a query string cannot choose an official\'s permission', async () => {
  const { db, app } = await setup();
  const id = S.createCompetition(db, { name: 'Open', event_date: '2027-03-01', registration_deadline: '2027-02-01', venue: 'Hall', status: 'closed', events: 'both' });
  await S.createOfficialAccount(db, { account_name: 'Judge 1', password: PASSWORD, permissions: ['poomsae_judge'], competitions: [id] });
  const judge = await loggedIn(app, 'Judge 1');
  assert.equal((await judge.get(`/admin/competitions/${id}/poomsae/mat/1/1`)).status, 403);
  assert.equal((await judge.get(`/admin/competitions/${id}/poomsae/mat/1/1?x=/poomsae/judge/`)).status, 403);
});

test('shared copies keep at most 100 pages per competition', () => {
  const app = { locals: { live: { subscribe() {} } } };
  const copies = sharedCopies(app, 7, 60000);
  for (let i = 0; i < 150; i += 1) copies.get(`screen|en|/screens/7/court/${'0'.repeat(i)}1/1`, (keep) => keep('page'));
  assert.equal(app.locals.sharedCopies.get(7).items.size, 100);
});

test('the poomsae mat escapes an athlete name in its warning question', async () => {
  const state = { disqualified: false, forms: [[null]], penalties: [], result: null, sent: 0, sheet: { forms: 1, first: { label: 'A' }, second: { label: 'B' } }, warnings: 1 };
  const html = await ejs.renderFile(path.join(__dirname, '../views/partials/poomsae_performance.ejs'), {
    p: { entryId: 1, boutId: 0, side: null, name: '"><button formaction="/x">Hi</button>', state },
    competition: { id: 1, poomsae_judges: 1 },
    back: '',
    POOMSAE_PENALTIES,
    WARNINGS_TO_DISQUALIFY: 2,
    t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (m, k) => values[k]),
    tLabel: String,
  });
  assert.match(html, /data-confirm="A 2nd warning disqualifies &#34;&gt;&lt;button/);
  assert.ok(!html.includes('<button formaction'));
});

test('a two-step code works once, and a known device still waits after wrong codes', async () => {
  const { db, app } = await setup();
  const secret = newSecret();
  db.prepare("UPDATE users SET totp_secret = ? WHERE email = 'admin@test.test'").run(secret);
  const code = currentCode(secret);
  const first = request.agent(app);
  await post(first, '/login', { email: 'admin@test.test', password: PASSWORD }, '/login');
  assert.equal((await post(first, '/login/code', { code }, '/login/code')).headers.location, '/admin');

  // The same browser (a known device) tries the used code, then guesses.
  const again = await post(first, '/login?add=1', { email: 'admin@test.test', password: PASSWORD, add: '1' }, '/login?add=1');
  assert.equal(again.headers.location, '/login/code');
  assert.equal((await post(first, '/login/code', { code }, '/login/code')).status, 401, 'used once already');
  let status = 0;
  for (let i = 0; i < 20 && status !== 429; i += 1) status = (await post(first, '/login/code', { code: '000000' }, '/login/code')).status;
  assert.equal(status, 429, 'wrong codes make even a known device wait');
});

test('changing the email ends reset links sent to the old one', async () => {
  const { db, app } = await setup();
  const userId = await S.createCoachAccount(db, { full_name: 'Cara', phone: '1', email: 'cara@test.test', password: PASSWORD });
  const link = S.createPasswordReset(db, userId);
  assert.ok(S.findPasswordReset(db, link));
  const coach = await loggedIn(app, 'cara@test.test');
  await post(coach, '/account/email', { email: 'cara2@test.test', current_password: PASSWORD }, '/account');
  assert.equal(S.findPasswordReset(db, link), null);
});

test('only the main club account moves the affiliate email, and wrong passwords are limited', async () => {
  const { db, app } = await setup();
  const clubId = S.createClub(db, { name: 'Tigers', affiliate_email: 'tigers@club.test', whatsapp: '+6591234567' });
  const main = await S.createClubAdmin(db, clubId);
  const second = await S.createClubAdmin(db, clubId, 'second@club.test');
  db.prepare('UPDATE users SET password_hash = (SELECT password_hash FROM users WHERE email = ?), must_change_password = 0 WHERE id IN (?, ?)')
    .run('admin@test.test', main.id, second.id);
  const back = '/club/coaches';
  const helper = await loggedIn(app, 'second@club.test');
  await post(helper, '/club/details', { affiliate_email: 'mine@evil.test', whatsapp: '+6591234567', current_password: PASSWORD }, back);
  assert.equal(db.prepare('SELECT affiliate_email FROM clubs').get().affiliate_email, 'tigers@club.test');
  assert.ok(db.prepare("SELECT 1 FROM users WHERE email = 'tigers@club.test'").get(), 'the main account keeps its login');

  const owner = await loggedIn(app, 'tigers@club.test');
  let status = 0;
  for (let i = 0; i < 12 && status !== 429; i += 1) {
    status = (await post(owner, '/club/details', { affiliate_email: 'new@club.test', whatsapp: '+6591234567', current_password: 'wrong-password-1' }, back)).status;
  }
  assert.equal(status, 429);
});

test('every CSV cell is guarded against formulas, but a plain weight label is kept', async () => {
  const { db, app } = await setup();
  const year = new Date().getFullYear() + 1;
  const id = S.createCompetition(db, { name: 'Open', event_date: `${year}-12-01`, registration_deadline: `${year}-11-01`, venue: 'Hall', status: 'open' });
  const clubId = S.createClub(db, { name: 'Tigers' });
  const fighterId = db.prepare("INSERT INTO fighters (club_id, first_name, last_name, gender, date_of_birth, belt_rank) VALUES (?, 'Ana', 'Reyes', 'F', ?, 7)")
    .run(clubId, `${year - 16}-01-01`).lastInsertRowid;
  const competition = db.prepare('SELECT * FROM competitions WHERE id = ?').get(id);
  const fighter = db.prepare('SELECT * FROM fighters WHERE id = ?').get(fighterId);
  const weight = db.prepare("SELECT w.* FROM weight_classes w JOIN age_groups a ON a.id = w.age_group_id WHERE a.competition_id = ? AND w.gender = 'F' AND a.min_age <= 16 AND a.max_age >= 16").get(id);
  db.prepare("INSERT OR REPLACE INTO site_settings (key, value) VALUES ('require_document', '0')").run();
  const entered = S.enterFighter(db, competition, fighter, weight.id);
  assert.ok(entered.ok, entered.error);
  db.prepare("UPDATE registrations SET status = 'approved'").run();
  db.prepare('UPDATE age_groups SET name = \'=HYPERLINK("x")\' WHERE id = ?').run(weight.age_group_id);
  const csv = (await (await loggedIn(app, 'admin@test.test')).get(`/admin/competitions/${id}/export.csv`)).text;
  assert.ok(csv.includes(`"'=HYPERLINK(""x"")"`), csv);
  assert.ok(!/"'-\d/.test(csv), 'a weight like -42 kg stays as it is');
});
