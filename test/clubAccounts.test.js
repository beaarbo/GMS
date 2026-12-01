const test = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { openDb } = require('../src/db');
const { createApp } = require('../src/app');
const { ensureAdmin, createClub, createCoachAccount } = require('../src/services');
const { png } = require('../src/demo');

const PASSWORD = 'test-password-123';
const LOGO = png(64, () => [200, 40, 40, 255]);

async function login(app, email, password = PASSWORD) {
  const agent = request.agent(app);
  const csrf = (await agent.get('/login')).text.match(/name="_csrf" value="([^"]+)"/)[1];
  const res = await agent.post('/login').type('form').send({ _csrf: csrf, email, password });
  return { agent, res };
}
const csrfOf = async (agent, path) => (await agent.get(path)).text.match(/name="_csrf" value="([^"]+)"/)[1];
const flashes = async (agent, path) => (await agent.get(path)).text;

test('a new club gets its own account, which logs in, sets its password and approves its coaches', async () => {
  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', PASSWORD);
  const sent = [];
  const app = createApp({ db, sessionSecret: 'test-secret', mailer: { configured: true, send: async (m) => { sent.push(m); } }, publicUrl: 'https://gms.test' });
  const { agent: admin } = await login(app, 'admin@test.test');
  const create = async (fields) => {
    const req = admin.post('/admin/clubs').field('_csrf', await csrfOf(admin, '/admin/clubs'));
    Object.entries(fields).forEach(([k, v]) => { if (k !== 'logo') req.field(k, v); });
    if (fields.logo) req.attach('logo', fields.logo, 'acme.png');
    return req;
  };

  // The email and WhatsApp number are needed; nothing is made without them.
  await create({ name: 'Acme', affiliate_email: '', whatsapp: '' });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM clubs').get().n, 0);
  assert.match(await flashes(admin, '/admin/clubs'), /Enter the club&#39;s affiliate email/);
  await create({ name: 'Acme', affiliate_email: 'acme@club.test', whatsapp: '12' });
  assert.match(await flashes(admin, '/admin/clubs'), /WhatsApp number with its country code/);
  // An email that already logs in can't be a club account's.
  await create({ name: 'Acme', affiliate_email: 'ADMIN@test.test', whatsapp: '+65 9123 4567' });
  assert.match(await flashes(admin, '/admin/clubs'), /already has an account/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM clubs').get().n, 0);

  // Made: the club with its logo and tidy number, and "Acme Admin 1", emailed a one-time password.
  await create({ name: 'Acme', affiliate_email: 'Acme@Club.test', whatsapp: '+65 9123-4567', country: 'SGP', logo: LOGO });
  const club = db.prepare('SELECT * FROM clubs WHERE name = ?').get('Acme');
  assert.deepEqual([club.affiliate_email, club.whatsapp, club.country], ['acme@club.test', '+6591234567', 'SGP']);
  assert.ok(db.prepare('SELECT 1 FROM club_icons WHERE club_id = ?').get(club.id), 'logo saved');
  const account = db.prepare('SELECT * FROM users WHERE club_admin = 1').get();
  assert.deepEqual([account.full_name, account.email, account.role, account.club_id, account.must_change_password], ['Acme Admin 1', 'acme@club.test', 'coach', club.id, 1]);
  const invite = sent.find((m) => m.to === 'acme@club.test');
  const password = invite.text.match(/One-time password: (\S+)/)[1];
  assert.match(invite.subject, /Your club account for Acme/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM activity_log WHERE summary LIKE ?').get(`%${password}%`).n, 0, 'no password in the log');
  const page = (await admin.get('/admin/clubs')).text;
  assert.match(page, /href="https:\/\/wa.me\/6591234567"/);
  assert.match(page, /Acme Admin 1<\/strong> <span class="badge open">Club account/);

  // It logs in with the email and must choose its own password before anything else.
  const { agent: acme } = await login(app, 'acme@club.test', password);
  assert.equal((await acme.get('/club/coaches')).headers.location, '/account#password');
  await acme.post('/account/password').type('form').send({ _csrf: await csrfOf(acme, '/account'), current_password: password, new_password: 'acme-own-password-1', confirm_password: 'acme-own-password-1' });
  assert.equal(db.prepare('SELECT must_change_password FROM users WHERE id = ?').get(account.id).must_change_password, 0);
  assert.equal((await acme.get('/club/coaches')).status, 200);
  assert.match((await acme.get('/home')).text, /href="\/club\/coaches"/);

  // A coach applies to Acme: the club account is told, not the admins.
  const otherClub = createClub(db, { name: 'Bravo' });
  await createCoachAccount(db, { full_name: 'Cara Coach', phone: '', email: 'cara@test.test', password: PASSWORD });
  await createCoachAccount(db, { full_name: 'Dan Coach', phone: '', email: 'dan@test.test', password: PASSWORD });
  const { agent: cara } = await login(app, 'cara@test.test');
  sent.length = 0;
  await cara.post('/coach/apply').type('form').send({ _csrf: await csrfOf(cara, '/coach'), club_id: club.id });
  assert.deepEqual(sent.map((m) => m.to), ['acme@club.test']);
  assert.match(sent[0].text, /Cara Coach \(cara@test.test\) has applied to join Acme\.[\s\S]*\/club\/coaches/);
  const { agent: dan } = await login(app, 'dan@test.test');
  await dan.post('/coach/apply').type('form').send({ _csrf: await csrfOf(dan, '/coach'), club_id: otherClub });
  const caraApplication = db.prepare("SELECT a.id FROM club_applications a JOIN users u ON u.id = a.user_id WHERE u.email = 'cara@test.test'").get().id;
  const danApplication = db.prepare("SELECT a.id FROM club_applications a JOIN users u ON u.id = a.user_id WHERE u.email = 'dan@test.test'").get().id;

  // Acme sees and approves only its own applications.
  const coachesPage = (await acme.get('/club/coaches')).text;
  assert.match(coachesPage, /Cara Coach/);
  assert.doesNotMatch(coachesPage, /Dan Coach/);
  const token = await csrfOf(acme, '/club/coaches');
  await acme.post(`/club/coaches/applications/${danApplication}/approve`).type('form').send({ _csrf: token });
  assert.equal(db.prepare("SELECT club_id FROM users WHERE email = 'dan@test.test'").get().club_id, null, "another club's coach isn't approved");
  await acme.post(`/club/coaches/applications/${caraApplication}/approve`).type('form').send({ _csrf: token });
  const caraId = db.prepare("SELECT id, club_id FROM users WHERE email = 'cara@test.test'").get();
  assert.equal(caraId.club_id, club.id);
  assert.ok(db.prepare("SELECT 1 FROM activity_log WHERE action = 'coach.approved' AND user_id = ?").get(account.id));

  // Cara, an ordinary coach, can't manage coaches; the club account can't be removed or leave.
  assert.equal((await cara.get('/club/coaches')).status, 404);
  assert.equal((await acme.post(`/club/coaches/${account.id}/remove`).type('form').send({ _csrf: token })).status, 404);
  await admin.post(`/admin/clubs/coaches/${account.id}/remove`).type('form').send({ _csrf: await csrfOf(admin, '/admin/clubs') });
  await acme.post('/account/club/leave').type('form').send({ _csrf: await csrfOf(acme, '/account') });
  assert.equal(db.prepare('SELECT club_id FROM users WHERE id = ?').get(account.id).club_id, club.id, 'stays with its club');
  // Acme removes Cara; her athletes would stay with the club.
  await acme.post(`/club/coaches/${caraId.id}/remove`).type('form').send({ _csrf: token });
  assert.equal(db.prepare('SELECT club_id FROM users WHERE id = ?').get(caraId.id).club_id, null);

  // A new one-time password from the admin: the old one stops working and it must change it again.
  sent.length = 0;
  await admin.post(`/admin/clubs/${club.id}/accounts/${account.id}/password`).type('form').send({ _csrf: await csrfOf(admin, '/admin/clubs') });
  const fresh = sent[0].text.match(/One-time password: (\S+)/)[1];
  assert.equal((await login(app, 'acme@club.test', 'acme-own-password-1')).res.headers.location, undefined, 'old password refused');
  assert.equal(db.prepare('SELECT must_change_password FROM users WHERE id = ?').get(account.id).must_change_password, 1);
  assert.ok((await login(app, 'acme@club.test', fresh)).res.headers.location);
});

test('an older club gets its account once an admin adds its affiliate email, and without email the password is shown once', async () => {
  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', PASSWORD);
  const app = createApp({ db, sessionSecret: 'test-secret', mailer: { configured: false, send: async () => {} } });
  const { agent: admin } = await login(app, 'admin@test.test');
  const id = createClub(db, { name: 'Old Club' });
  // Saving it without contact details is still fine; it just has no account.
  await admin.post(`/admin/clubs/${id}`).type('form').send({ _csrf: await csrfOf(admin, '/admin/clubs'), name: 'Old Club', affiliate_email: '', whatsapp: '' });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users WHERE club_admin = 1').get().n, 0);
  assert.match((await admin.get('/admin/clubs')).text, /No affiliate email yet/);
  await admin.post(`/admin/clubs/${id}`).type('form').send({ _csrf: await csrfOf(admin, '/admin/clubs'), name: 'Old Club', affiliate_email: 'old@club.test', whatsapp: '6581234567' });
  const account = db.prepare('SELECT * FROM users WHERE club_admin = 1').get();
  assert.deepEqual([account.full_name, account.email, account.club_id], ['Old Club Admin 1', 'old@club.test', id]);
  const page = (await admin.get('/admin/clubs')).text;
  const password = page.match(/one-time password (\S+)\. Email isn/)[1];
  assert.ok((await login(app, 'old@club.test', password)).res.headers.location, 'the shown password works');
  // Once it has contact details they stay, and a new email moves the account's login with it.
  await admin.post(`/admin/clubs/${id}`).type('form').send({ _csrf: await csrfOf(admin, '/admin/clubs'), name: 'Old Club', affiliate_email: '', whatsapp: '' });
  assert.equal(db.prepare('SELECT affiliate_email FROM clubs WHERE id = ?').get(id).affiliate_email, 'old@club.test');
  await admin.post(`/admin/clubs/${id}`).type('form').send({ _csrf: await csrfOf(admin, '/admin/clubs'), name: 'Old Club', affiliate_email: 'new@club.test', whatsapp: '+6581234567' });
  assert.equal(db.prepare('SELECT email FROM users WHERE id = ?').get(account.id).email, 'new@club.test');
});
