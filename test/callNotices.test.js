const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const request = require('supertest');
const { openDb } = require('../src/db');
const { createApp } = require('../src/app');
const { ensureAdmin, createCompetition, createClub, enterFighter, loadDivisionSetup, generateBoutList, createCoachAccount } = require('../src/services');
const { divisionOptions, findWeightClass } = require('../src/divisions');
const { saveSettings } = require('../src/settings');

const PASSWORD = 'test-password-123';
const YEAR = new Date().getFullYear() + 1;

async function login(app, email) {
  const agent = request.agent(app);
  const csrf = (await agent.get('/login')).text.match(/name="_csrf" value="([^"]+)"/)[1];
  await agent.post('/login').type('form').send({ _csrf: csrf, email, password: PASSWORD });
  return agent;
}

test('calling a bout tells the athletes\' coaches, in the site and on their phones', async () => {
  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', PASSWORD);
  saveSettings(db, { require_document: '0' });
  const tigers = createClub(db, { name: 'Tigers' });
  const lions = createClub(db, { name: 'Lions' });
  const id = createCompetition(db, { name: 'Call Cup', event_date: `${YEAR}-12-01`, registration_deadline: `${YEAR}-11-01`, venue: 'Hall', status: 'open', events: 'kyorugi' });
  const competition = db.prepare('SELECT * FROM competitions WHERE id = ?').get(id);
  const add = (clubId, first) => db.prepare('SELECT * FROM fighters WHERE id = ?').get(
    db.prepare("INSERT INTO fighters (club_id, first_name, last_name, gender, date_of_birth, belt_rank) VALUES (?, ?, 'Lee', 'F', ?, 3)").run(clubId, first, `${YEAR - 16}-03-01`).lastInsertRowid
  );
  const ana = add(tigers, 'Ana');
  const bea = add(lions, 'Bea');
  const weight = findWeightClass(divisionOptions({ fighter: ana, competition, ...loadDivisionSetup(db, id) }).classes, 48).id;
  [ana, bea].forEach((f) => assert.ok(enterFighter(db, competition, f, weight).ok));
  db.prepare("UPDATE registrations SET status = 'approved'").run();
  db.prepare("UPDATE competitions SET status = 'closed' WHERE id = ?").run(id);
  generateBoutList(db, id);

  await createCoachAccount(db, { full_name: 'Tiger Coach', phone: '', email: 'coach@test.test', password: PASSWORD });
  db.prepare("UPDATE users SET club_id = ? WHERE email = 'coach@test.test'").run(tigers);
  const coachId = db.prepare("SELECT id FROM users WHERE email = 'coach@test.test'").get().id;

  const pushed = [];
  const push = { configured: true, publicKey: 'BPublicKeyForTests', send: async (subscription, message) => { pushed.push({ subscription, message }); return { ok: true }; } };
  const app = createApp({ db, sessionSecret: 'test-secret', mailer: { configured: true, send: async () => {} }, push });

  // The coach turns notifications on for their phone; a made-up push address is refused.
  const coach = await login(app, 'coach@test.test');
  const notices = await coach.get('/notifications');
  assert.match(notices.text, /data-push-toggle data-key="BPublicKeyForTests"/);
  const csrf = notices.text.match(/data-csrf="([^"]+)"/)[1];
  const keys = { p256dh: Buffer.concat([Buffer.from([4]), crypto.randomBytes(64)]).toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') };
  assert.equal((await coach.post('/notifications/push').type('form').send({ _csrf: csrf, endpoint: 'https://example.com/steal', ...keys })).status, 400);
  assert.equal((await coach.post('/notifications/push').type('form').send({ _csrf: csrf, endpoint: 'https://fcm.googleapis.com/fcm/send/phone', ...keys })).status, 200);
  assert.equal(db.prepare('SELECT user_id FROM push_subscriptions').get().user_id, coachId);

  const admin = await login(app, 'admin@test.test');
  const callsPage = (await admin.get(`/admin/competitions/${id}/calls?day=1`)).text;
  const adminCsrf = callsPage.match(/name="_csrf" value="([^"]+)"/)[1];
  const call = () => admin.post(`/admin/competitions/${id}/calls`).type('form').send({ _csrf: adminCsrf, day: '1', court: '0', from: '1', to: '1' });
  const coachNotices = () => db.prepare('SELECT text, link FROM notifications WHERE user_id = ?').all(coachId);

  // Not published yet: coaches can't see the draw, so nobody is told.
  await call();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(coachNotices(), []);
  assert.equal(pushed.length, 0);

  // Published: the call names Ana (surname first, as on the bout list), and the Tigers' coach hears it in the site and on the phone.
  db.prepare("UPDATE competitions SET bouts_published_at = datetime('now') WHERE id = ?").run(id);
  await call();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const [notice] = coachNotices();
  assert.match(notice.text, /^Called to the warm-up area: Lee Ana, bout 1, court 1$/);
  assert.equal(notice.link, `/competitions/${id}/bouts?club=mine`);
  assert.equal(pushed.length, 1);
  assert.deepEqual(pushed[0].message, { title: 'Called to the warm-up area', body: 'Lee Ana, bout 1, court 1', url: `/competitions/${id}/bouts?club=mine` });
  assert.equal(pushed[0].subscription.endpoint, 'https://fcm.googleapis.com/fcm/send/phone');

  // Turned off: the device is forgotten.
  await coach.post('/notifications/push/off').type('form').send({ _csrf: csrf, endpoint: 'https://fcm.googleapis.com/fcm/send/phone' });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions').get().n, 0);

  // The uptime monitor's address answers without a login.
  const health = await request(app).get('/healthz');
  assert.equal(health.status, 200);
  assert.equal(health.text, 'ok');
});
