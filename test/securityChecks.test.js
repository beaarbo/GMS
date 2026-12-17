// The security and speed checklist (see docs/security-report.md), one check per item.
const test = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { openDb } = require('../src/db');
const { createApp } = require('../src/app');
const { ensureAdmin, createClub, createCoachAccount, applyToClub, approveApplication } = require('../src/services');

const PASSWORD = 'test-password-123';
const SECRET = 'session-secret-that-must-stay-on-the-server';

async function login(app, email, password = PASSWORD) {
  const agent = request.agent(app);
  const csrf = (await agent.get('/login')).text.match(/name="_csrf" value="([^"]+)"/)[1];
  await agent.post('/login').type('form').send({ _csrf: csrf, email, password });
  return agent;
}
const csrfOf = async (agent, path) => (await agent.get(path)).text.match(/name="_csrf" value="([^"]+)"/)[1];

async function twoClubs() {
  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', PASSWORD);
  const app = createApp({ db, sessionSecret: SECRET });
  const clubs = {};
  for (const name of ['Tigers', 'Dragons']) {
    const clubId = createClub(db, { name });
    const userId = await createCoachAccount(db, { full_name: `${name} Coach`, phone: '', email: `${name.toLowerCase()}@test.test`, password: PASSWORD });
    applyToClub(db, userId, clubId);
    approveApplication(db, db.prepare("SELECT id FROM club_applications WHERE user_id = ? AND status = 'pending'").get(userId).id);
    const fighterId = Number(db.prepare("INSERT INTO fighters (club_id, first_name, last_name, gender, date_of_birth, belt_rank) VALUES (?, 'Ana', ?, 'F', '2012-01-01', 4)").run(clubId, name).lastInsertRowid);
    clubs[name] = { clubId, userId, fighterId };
  }
  return { db, app, clubs };
}

test('1, 4, 13: secrets and server files never reach the browser, and folders are not listed', async () => {
  const { app } = await twoClubs();
  const page = await request(app).get('/login');
  assert.doesNotMatch(page.text, new RegExp(SECRET));
  for (const path of ['/.env', '/.git/config', '/server.js', '/package.json', '/src/app.js', '/data/gms.sqlite', '/backups/', '/android/twa-manifest.json', '/icons/', '/vendor/']) {
    assert.equal((await request(app).get(path)).status, 404, path);
  }
});

test('2: a coach sees and changes only their own club\'s athletes', async () => {
  const { db, app, clubs } = await twoClubs();
  const tigers = await login(app, 'tigers@test.test');
  const theirs = clubs.Dragons.fighterId;
  for (const path of [`/club/fighters/${theirs}/edit`, `/club/fighters/${theirs}/document`, `/club/fighters/${theirs}/photo/file`]) {
    assert.equal((await tigers.get(path)).status, 404, path);
  }
  assert.doesNotMatch((await tigers.get('/club')).text, /Dragons/);
  const csrf = await csrfOf(tigers, '/club/fighters/new');
  await tigers.post(`/club/fighters/${theirs}`).type('form').send({ _csrf: csrf, first_name: 'Hacked', last_name: 'X', gender: 'F', birth_year: '2012', belt_rank: '4' });
  await tigers.post(`/club/fighters/${theirs}/delete`).type('form').send({ _csrf: csrf });
  assert.equal(db.prepare('SELECT first_name FROM fighters WHERE id = ?').get(theirs).first_name, 'Ana');
  // Coaches can't open admin pages.
  assert.notEqual((await tigers.get('/admin')).status, 200);
});

test('3: forms are checked on the server, whatever the browser sends', async () => {
  const { db, app } = await twoClubs();
  const tigers = await login(app, 'tigers@test.test');
  const before = db.prepare('SELECT COUNT(*) AS n FROM fighters').get().n;
  const res = await tigers.post('/club/fighters').type('form').send({ _csrf: await csrfOf(tigers, '/club/fighters/new'), first_name: '', last_name: 'X', gender: 'Q', birth_year: 'abc', belt_rank: '99', consent: '1' });
  assert.equal(res.status, 400);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM fighters').get().n, before);
  // A form without its token is refused.
  assert.equal((await tigers.post('/club/fighters').type('form').send({ first_name: 'No', last_name: 'Token' })).status, 403);
});

test('5, 8: passwords are only stored as hashes, and never logged with tokens', async () => {
  const { db, app } = await twoClubs();
  const { password_hash: hash } = db.prepare("SELECT password_hash FROM users WHERE email = 'tigers@test.test'").get();
  assert.match(hash, /^\$2[aby]\$/);
  assert.ok(!hash.includes(PASSWORD));
  await login(app, 'tigers@test.test', 'wrong-password-999');
  await login(app, 'tigers@test.test');
  const forgot = request.agent(app);
  await forgot.post('/forgot-password').type('form').send({ _csrf: await csrfOf(forgot, '/forgot-password'), email: 'tigers@test.test' });
  const logged = db.prepare('SELECT summary FROM activity_log').all().map((r) => r.summary).join('\n');
  assert.doesNotMatch(logged, /test-password-123|wrong-password-999/);
  assert.doesNotMatch(logged, /[0-9a-f]{32}/, 'no tokens');
});

test('6: in production http goes to https, and browsers are told to stay on https', async () => {
  const db = openDb(':memory:');
  const app = createApp({ db, sessionSecret: SECRET, production: true, publicUrl: 'https://gms.test' });
  const plain = await request(app).get('/competitions?x=1').set('X-Forwarded-Proto', 'http');
  assert.equal(plain.status, 308);
  assert.equal(plain.headers.location, 'https://gms.test/competitions?x=1');
  const secure = await request(app).get('/healthz').set('X-Forwarded-Proto', 'https');
  assert.equal(secure.status, 200);
  assert.match(secure.headers['strict-transport-security'], /max-age=\d+/);
  // The update script's own check on the server itself has no proxy header.
  assert.equal((await request(app).get('/healthz')).status, 200);
});

test('7: password reset is rate limited per connection', async () => {
  const { app } = await twoClubs();
  const agent = request.agent(app);
  const csrf = await csrfOf(agent, '/forgot-password');
  const statuses = [];
  for (let i = 0; i < 11; i += 1) statuses.push((await agent.post('/forgot-password').type('form').send({ _csrf: csrf, email: 'nobody@test.test' })).status);
  assert.equal(statuses.at(-1), 429);
});

test('11: pictures in lists load lazily', async () => {
  const { app, clubs, db } = await twoClubs();
  db.prepare("INSERT INTO fighter_photos (fighter_id, content_type, data) VALUES (?, 'image/png', x'89504e47')").run(clubs.Tigers.fighterId);
  const page = await (await login(app, 'tigers@test.test')).get('/club');
  assert.match(page.text, /<img class="athlete-photo[^"]*" loading="lazy"/);
});

test('12: error pages never show a stack trace', async () => {
  const db = openDb(':memory:');
  const app = createApp({ db, sessionSecret: SECRET, production: true, publicUrl: 'https://gms.test' });
  const res = await request(app).get('/competitions/%E0%A4%A').set('X-Forwarded-Proto', 'https');
  assert.ok(res.status >= 400);
  assert.doesNotMatch(res.text, /at \S+ \(|node_modules|\.js:\d+/);
});
