// Login safety (src/logins.js, src/passwords.js): idle and one-day limits, waits after wrong
// passwords, devices, one-time passwords that expire, and confirming a coach's email.
const test = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { openDb } = require('../src/db');
const { createApp } = require('../src/app');
const { passwordError } = require('../src/passwords');
const { takeAttempt, forgiveAttempt, readDevice } = require('../src/logins');
const { ensureAdmin, createClub, createClubAdmin, createSubAdmin, createCoachAccount, createOfficialAccount } = require('../src/services');

const PASSWORD = 'test-password-123';
const HOUR = 3600 * 1000;

async function setup({ configured = true } = {}) {
  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', PASSWORD);
  const sent = [];
  const mailer = { configured, send: async (m) => { sent.push(m); return true; } };
  return { db, sent, app: createApp({ db, sessionSecret: 'test-secret', mailer, publicUrl: 'https://gms.test' }) };
}

async function post(agent, path, fields, formPath) {
  const page = await agent.get(formPath);
  const match = page.text.match(/name="_csrf" value="([^"]+)"/);
  assert.ok(match, `no CSRF token on ${formPath}`);
  return agent.post(path).type('form').send({ _csrf: match[1], ...fields });
}

async function login(app, email, password = PASSWORD) {
  const agent = request.agent(app);
  return { agent, res: await post(agent, '/login', { email, password }, '/login') };
}

// Moves every login's clocks back, as if the time had passed.
function age(db, { idle = 0, total = 0 }) {
  db.prepare('SELECT sid, sess FROM sessions').all().forEach((row) => {
    const sess = JSON.parse(row.sess);
    if (!sess.userId) return;
    sess.seenAt -= idle;
    sess.loginAt -= total;
    db.prepare('UPDATE sessions SET sess = ? WHERE sid = ?').run(JSON.stringify(sess), row.sid);
  });
}

test('easy passwords are refused, and a few unrelated words are fine', () => {
  ['password12', 'P@ssw0rd2026', '1234567890', '2026-01-01', 'aaaaaaaaaaaa', 'qwertyuiop', 'Taekwondo2026!', 'iloveyou123', 'gmstkd2026!']
    .forEach((p) => assert.match(passwordError(p) || '', /too easy/, p));
  assert.match(passwordError('marvelous88', ['Marvelous Tan', 'coach@x.test']), /too easy/, 'the name is in it');
  assert.match(passwordError('tigerclub!99', ['', 'tigerclub@x.test']), /too easy/, 'the email is in it');
  ['purple-kettle-harbour', 'test-password-123', 'kJ8#mQ2$vL5x', 'taekwondo-purple-kettle', '我喜欢喝绿茶和看雪山']
    .forEach((p) => assert.equal(passwordError(p, ['Ana Reyes', 'ana@x.test']), null, p));
  assert.match(passwordError('short'), /at least 10/);
});

test('an admin is logged out after an hour idle, a coach after four and a station after twelve', async () => {
  const { db, app } = await setup();
  await createCoachAccount(db, { full_name: 'Cara', phone: '1', email: 'cara@test.test', password: PASSWORD });
  await createOfficialAccount(db, { account_name: 'Mat 1', password: PASSWORD });
  for (const [email, page, hours] of [['admin@test.test', '/admin', 1], ['cara@test.test', '/coach', 4], ['Mat 1', '/official', 12]]) {
    const { agent } = await login(app, email);
    age(db, { idle: hours * HOUR - 60000 });
    // A live update in the background is answered, but doesn't count as use.
    assert.equal((await agent.get(page).set('X-GMS-Background', '1')).status, 200, `${email} is still in`);
    age(db, { idle: 120000 });
    // The open page notices first, then loads itself again.
    if (hours === 1) await agent.get('/session').set('X-GMS-Background', '1');
    const out = await agent.get(page);
    assert.equal(out.headers.location, '/login', `${email} is out`);
    const why = (await agent.get('/login')).text;
    assert.match(why, /used for a while/);
    assert.doesNotMatch(why, /Please log in to continue/);
    const back = await post(agent, '/login', { email, password: PASSWORD }, '/login');
    assert.equal(back.headers.location, page, 'and comes back to the same page');
    db.prepare('DELETE FROM sessions').run();
  }
});

test('using the site keeps a login going, but only for a day', async () => {
  const { db, app } = await setup();
  const { agent } = await login(app, 'admin@test.test');
  for (let i = 0; i < 3; i += 1) {
    age(db, { idle: HOUR - 60000 });
    assert.equal((await agent.get('/admin')).status, 200);
  }
  age(db, { total: 24 * HOUR });
  assert.equal((await agent.get('/admin')).headers.location, '/login');
  assert.match((await agent.get('/login')).text, /logged in for a day/);
});

test('an ended login leaves public pages working, with forms a visitor can send', async () => {
  const { db, app } = await setup();
  const { agent } = await login(app, 'admin@test.test');
  age(db, { idle: 2 * HOUR });
  const home = await agent.get('/');
  assert.equal(home.status, 200);
  assert.doesNotMatch(home.text, /href="\/admin"/);
  const _csrf = home.text.match(/name="_csrf" value="([^"]+)"/)[1];
  assert.equal((await agent.post('/language').type('form').send({ _csrf, language: 'en', back: '/' })).status, 302);
});

test('the warning asks how long is left without extending it, and Stay logged in extends it', async () => {
  const { db, app } = await setup();
  const { agent } = await login(app, 'admin@test.test');
  age(db, { idle: HOUR - 90000 });
  const ask = () => agent.get('/session').set('X-GMS-Background', '1');
  assert.ok((await ask()).body.left <= 90000);
  assert.ok((await ask()).body.left <= 90000);
  const page = await agent.get('/').set('X-GMS-Background', '1');
  const _csrf = page.text.match(/data-csrf="([^"]+)"/)[1];
  assert.ok((await agent.post('/session').type('form').send({ _csrf })).body.left > HOUR - 5000);
  assert.deepEqual((await request(app).get('/session')).body, { left: 0, fixed: false });
});

test('wrong passwords make an account wait, longer each time, whether or not it exists', async () => {
  const { db } = await setup();
  let now = 1_000_000;
  for (let i = 0; i < 5; i += 1) assert.equal(takeAttempt(db, 'user:1', now), 0);
  assert.equal(takeAttempt(db, 'user:1', now), 60000);
  now += 60000;
  assert.equal(takeAttempt(db, 'user:1', now), 0);
  assert.equal(takeAttempt(db, 'user:1', now), 120000);
  now += 120000;
  // The right password with a code still to come takes back only its own try.
  assert.equal(takeAttempt(db, 'user:1', now), 0);
  forgiveAttempt(db, 'user:1');
  assert.equal(db.prepare("SELECT fails FROM login_attempts WHERE key = 'user:1'").get().fails, 6);

  const { db: db2, app } = await setup();
  const { agent: known } = await login(app, 'admin@test.test');
  await post(known, '/logout', {}, '/account');
  for (const email of ['admin@test.test', 'nobody@test.test']) {
    for (let i = 0; i < 5; i += 1) assert.equal((await login(app, email, 'wrong-guess-here')).res.status, 401);
    const { res } = await login(app, email);
    assert.equal(res.status, 429, email);
    assert.match(res.text, /Wait 1 minute/);
  }
  assert.equal((await post(known, '/login', { email: 'admin@test.test', password: PASSWORD }, '/login')).status, 302, 'their own device still gets in');
  const log = db2.prepare('SELECT action, summary FROM activity_log').all();
  assert.equal(log.filter((l) => l.action === 'login.failed').length, 5, 'only real accounts are logged');
  assert.ok(!JSON.stringify(log).includes('wrong-guess-here') && !JSON.stringify(log).includes('nobody@'));
});

test('logins are recorded, and an admin hears about one from a new device', async () => {
  const { db, sent, app } = await setup();
  const { agent } = await login(app, 'admin@test.test');
  assert.equal(sent.length, 0, 'the first device has nothing to compare with');
  await post(agent, '/logout', {}, '/account');
  await post(agent, '/login', { email: 'admin@test.test', password: PASSWORD }, '/login');
  assert.equal(sent.length, 0, 'the same browser again');
  const other = await login(app, 'admin@test.test');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].subject, 'New login to your admin account');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM activity_log WHERE action = 'login.ok'").get().n, 3);
  assert.ok(db.prepare('SELECT last_login_at FROM users').get().last_login_at);
  assert.match((await other.agent.get('/admin/accounts')).text, /Last login/);
  assert.doesNotMatch((await other.agent.get('/admin')).text, /Logged in \(/, 'the dashboard leaves logins out');
  assert.match((await other.agent.get('/admin/activity?category=login')).text, /Logged in \(/);
  assert.deepEqual(readDevice('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36 Edg/140.0'), { browser: 'Edge', system: 'Windows' });
  assert.deepEqual(readDevice('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Mobile Safari/604.1'), { browser: 'Safari', system: 'iPhone' });
});

test('My account lists where you are logged in, and logs out one device or all the others', async () => {
  const { db, app } = await setup();
  const { agent: a } = await login(app, 'admin@test.test');
  const { agent: b } = await login(app, 'admin@test.test');
  const { agent: c } = await login(app, 'admin@test.test');
  const page = (await a.get('/account')).text;
  assert.match(page, /This device/);
  const keys = [...page.matchAll(/name="key" value="([a-f0-9]{64})"/g)].map((m) => m[1]);
  assert.equal(keys.length, 2);
  db.prepare('SELECT sid FROM sessions').all().forEach(({ sid }) => assert.ok(!page.includes(sid), 'session ids stay on the server'));
  await post(a, '/account/devices/logout', { key: keys[0] }, '/account');
  assert.equal([await b.get('/admin'), await c.get('/admin')].filter((r) => r.status === 200).length, 1);
  await post(a, '/account/devices/logout', {}, '/account');
  assert.equal((await b.get('/admin')).status, 302);
  assert.equal((await c.get('/admin')).status, 302);
  assert.equal((await a.get('/admin')).status, 200);
});

test('a one-time password stops working after a week, until they choose their own by email', async () => {
  const { db, app } = await setup();
  const sub = await createSubAdmin(db, { full_name: 'Sam Sub', email: 'sam@test.test' });
  const club = await createClubAdmin(db, createClub(db, { name: 'Lions', affiliate_email: 'lions@test.test' }));
  assert.equal((await login(app, 'sam@test.test', sub.password)).res.status, 302);
  db.prepare('UPDATE users SET temp_password_expires_at = temp_password_expires_at - ?').run(8 * 24 * HOUR);
  for (const [email, password] of [['sam@test.test', sub.password], ['lions@test.test', club.password]]) {
    const { res } = await login(app, email, password);
    assert.equal(res.status, 403);
    assert.match(res.text, /one-time password has expired/);
  }
  assert.equal((await login(app, 'sam@test.test', 'wrong-guess-here')).res.status, 401, 'said only to someone who has it');
});

test('two-step login needs the password to set up, and only the main admin turns off an admin’s', async () => {
  const { db, app } = await setup();
  const { agent: owner } = await login(app, 'admin@test.test');
  assert.equal((await post(owner, '/account/two-step/start', { current_password: 'wrong-guess-here' }, '/account')).status, 401);
  assert.doesNotMatch((await owner.get('/account')).text, /setup-key/);
  assert.equal((await post(owner, '/account/two-step/start', { current_password: PASSWORD }, '/account')).status, 302);
  assert.match((await owner.get('/account')).text, /setup-key/);

  await ensureAdmin(db, 'x@test.test', PASSWORD);
  const copy = db.prepare("INSERT INTO users (email, password_hash, role, totp_secret) SELECT ?, password_hash, ?, ? FROM users WHERE owner = 1");
  copy.run('sub@test.test', 'admin', null);
  const two = copy.run('two@test.test', 'admin', 'ABCDEFGH').lastInsertRowid;
  const coach = copy.run('coach@test.test', 'coach', 'ABCDEFGH').lastInsertRowid;
  const has = (id) => Boolean(db.prepare('SELECT totp_secret FROM users WHERE id = ?').get(id).totp_secret);
  const { agent: sub } = await login(app, 'sub@test.test');
  assert.equal((await post(sub, `/admin/accounts/${two}/two-step/off`, {}, '/admin/accounts')).status, 403);
  assert.ok(has(two));
  assert.doesNotMatch((await sub.get('/admin/accounts')).text, new RegExp(`accounts/${two}/two-step`));
  await post(sub, `/admin/accounts/${coach}/two-step/off`, {}, '/admin/accounts');
  assert.ok(!has(coach), 'any admin can help a coach');
  await post(owner, `/admin/accounts/${two}/two-step/off`, {}, '/admin/accounts');
  assert.ok(!has(two));
});

test('a coach who signs up confirms their email by its link, and sign-up never says who has an account', async () => {
  const { db, sent, app } = await setup();
  const clubId = createClub(db, { name: 'Tigers' });
  const coach = request.agent(app);
  const details = { full_name: 'Cara', phone: '1', email: 'cara@test.test', password: PASSWORD };
  const signedUp = await post(coach, '/register', details, '/register');
  assert.equal(signedUp.status, 200);
  assert.match(signedUp.text, /We sent an email to cara@test\.test/);
  const linkIn = (m) => m.text.match(/\/confirm-email\/[0-9a-f]{64}/)[0];
  assert.equal(sent[0].to, 'cara@test.test');
  const first = linkIn(sent[0]);
  assert.equal((await coach.get('/coach')).status, 302, 'not logged in before confirming');

  // The same address again gets the same answer; its owner is told, once an hour.
  const again = await post(request.agent(app), '/register', { ...details, full_name: 'Someone' }, '/register');
  assert.equal(again.status, 200);
  assert.match(again.text, /We sent an email to cara@test\.test/);
  await post(request.agent(app), '/register', { ...details, full_name: 'Someone' }, '/register');
  assert.equal(sent.filter((m) => m.subject === 'You already have an account' && m.to === 'cara@test.test').length, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users WHERE email = 'cara@test.test'").get().n, 1);

  // Opening the link alone (a mail scanner) confirms nothing; its button logs the new coach in.
  assert.match((await request(app).get(first)).text, /cara@test\.test/);
  assert.equal(db.prepare("SELECT email_unconfirmed FROM users WHERE email = 'cara@test.test'").get().email_unconfirmed, 1);
  assert.equal((await post(coach, first, {}, first)).headers.location, '/coach');
  const applied = () => db.prepare('SELECT COUNT(*) AS n FROM club_applications').get().n;

  // A new address needs confirming before applying, and gets its own link.
  await post(coach, '/account/email', { email: 'cara2@test.test', current_password: PASSWORD }, '/account');
  assert.match((await coach.get('/coach')).text, /Confirm your email before you apply/);
  await post(coach, '/coach/apply', { club_id: clubId }, '/coach');
  await post(coach, '/account/club', { club_id: clubId }, '/account');
  assert.equal(applied(), 0);
  const second = linkIn(sent.find((m) => m.to === 'cara2@test.test' && /confirm-email/.test(m.text)));
  const before = sent.length;
  await post(coach, '/account/confirm-email', {}, '/coach');
  assert.equal(sent.length, before, 'not twice within a minute');
  assert.equal((await request(app).get(first)).status, 400);
  // Someone who has logged in before isn't logged in by a link.
  const visitor = request.agent(app);
  assert.equal((await post(visitor, second, {}, second)).headers.location, '/login');
  await post(coach, '/coach/apply', { club_id: clubId }, '/coach');
  assert.equal(applied(), 1);
});

test('without email set up, nobody is asked to confirm one', async () => {
  const { db, app } = await setup({ configured: false });
  const coach = request.agent(app);
  await post(coach, '/register', { full_name: 'Cara', phone: '1', email: 'cara@test.test', password: PASSWORD }, '/register');
  assert.equal(db.prepare("SELECT email_unconfirmed FROM users WHERE role = 'coach'").get().email_unconfirmed, 0);
});

test('several accounts stay logged in in one browser, each with its own limits', async () => {
  const { db, app } = await setup();
  await createCoachAccount(db, { full_name: 'Cara', phone: '1', email: 'cara@test.test', password: PASSWORD });
  await createOfficialAccount(db, { account_name: 'Mat 1', password: PASSWORD });
  const id = (email) => db.prepare('SELECT id FROM users WHERE email = ? OR account_name = ?').get(email, email).id;
  const count = () => db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE json_extract(sess, '$.userId') IS NOT NULL").get().n;
  const add = (agent, email, password = PASSWORD) => post(agent, '/login', { email, password, add: '1' }, '/login?add=1');
  const change = (agent, email) => post(agent, '/login/switch', { account: id(email) }, '/account');

  const { agent } = await login(app, 'admin@test.test');
  assert.equal((await add(agent, 'cara@test.test', 'wrong-password-1')).status, 401);
  assert.equal((await agent.get('/admin')).status, 200, 'a wrong password leaves the first account in use');
  assert.equal((await add(agent, 'cara@test.test')).headers.location, '/coach');
  assert.equal((await agent.get('/admin')).status, 403, 'now the coach, with only a coach’s access');
  await add(agent, 'Mat 1');
  assert.equal(count(), 3);
  assert.equal((await change(agent, 'admin@test.test')).headers.location, '/admin');
  const page = (await agent.get('/admin')).text;
  assert.match(page, /Switch account/);
  assert.match(page, /Cara/);
  assert.match(page, /Mat 1/);
  // A form opened as one account can't be sent as another.
  const stale = page.match(/name="_csrf" value="([^"]+)"/)[1];
  await change(agent, 'cara@test.test');
  assert.equal((await agent.post('/admin/backups').type('form').send({ _csrf: stale })).status, 403);

  // Nobody else's login can be picked, and adding one again doesn't pile up.
  const stranger = (await login(app, 'cara@test.test')).agent;
  assert.equal((await change(stranger, 'admin@test.test')).headers.location, '/login?add=1');
  assert.equal((await stranger.get('/admin')).status, 403);
  await post(stranger, '/logout', {}, '/account');
  await add(agent, 'cara@test.test');
  assert.equal(count(), 3);

  // After 2 hours the admin's login has ended; the coach's (4 h) goes on, and can't switch back.
  age(db, { idle: 2 * HOUR });
  assert.equal((await agent.get('/coach')).status, 200);
  assert.equal((await change(agent, 'admin@test.test')).headers.location, '/login?add=1');
  assert.equal((await agent.get('/admin')).status, 403);

  await post(agent, '/logout', {}, '/account');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE json_extract(sess, '$.userId') IN (?, ?)").get(id('cara@test.test'), id('Mat 1')).n, 0, 'logging out ends them all');
});

test('adding an account with two-step login still needs its code', async () => {
  const { db, app } = await setup();
  const { newSecret, currentCode } = require('../src/totp');
  await createCoachAccount(db, { full_name: 'Cara', phone: '1', email: 'cara@test.test', password: PASSWORD });
  const secret = newSecret();
  db.prepare("UPDATE users SET totp_secret = ? WHERE email = 'admin@test.test'").run(secret);
  const { agent } = await login(app, 'cara@test.test');
  assert.equal((await post(agent, '/login', { email: 'admin@test.test', password: PASSWORD, add: '1' }, '/login?add=1')).headers.location, '/login/code');
  assert.equal((await agent.get('/admin')).headers.location, '/login');
  // Giving up goes back to the first account.
  assert.match((await agent.get('/login')).text, /Already logged in here/);
  assert.equal((await post(agent, '/login/code', { code: currentCode(secret) }, '/login/code')).headers.location, '/admin');
  assert.match((await agent.get('/admin')).text, /Switch account[\s\S]*Cara/);
});
