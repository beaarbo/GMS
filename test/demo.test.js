const test = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const { openDb } = require('../src/db');
const { createApp } = require('../src/app');
const { ensureAdmin, createClub, createCompetition } = require('../src/services');
const { createDemoCompetition } = require('../src/demo');

const PASSWORD = 'test-password-123';

async function login(app, email, password = PASSWORD) {
  const agent = request.agent(app);
  const csrf = (await agent.get('/login')).text.match(/name="_csrf" value="([^"]+)"/)[1];
  await agent.post('/login').type('form').send({ _csrf: csrf, email, password });
  return agent;
}
const csrfOf = async (agent, path) => (await agent.get(path)).text.match(/name="_csrf" value="([^"]+)"/)[1];
// The token comes first: awaiting it inside .send() breaks supertest.
async function post(agent, path) {
  const _csrf = await csrfOf(agent, '/admin/competitions');
  return agent.post(path).type('form').send({ _csrf });
}

test('the main admin creates a published demo competition in one click, and removes all of it', async () => {
  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', PASSWORD);
  const app = createApp({ db, sessionSecret: 'test-secret', mailer: { configured: true, send: async () => {} } });
  const admin = await login(app, 'admin@test.test');

  const list = (await admin.get('/admin/competitions')).text;
  assert.match(list, />Create demo competition</);
  const created = await post(admin, '/admin/demo');
  assert.equal(created.headers.location, '/admin/competitions');
  const page = (await admin.get('/admin/competitions')).text;
  const password = page.match(/and the password ([A-Za-z0-9_-]+)\./)[1];
  assert.match(page, />Remove demo data</);

  // Published for everyone: the bout list with both events.
  const competition = db.prepare('SELECT * FROM competitions').get();
  assert.equal(competition.status, 'closed');
  assert.ok(competition.bouts_published_at && competition.poomsae_published_at && competition.poomsae_brackets_published_at);
  const bouts = (await request(app).get(`/competitions/${competition.id}/bouts`)).text;
  assert.match(bouts, /Kyorugi/);
  assert.match(bouts, /Poomsae/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bouts WHERE competition_id = ? AND winner_registration_id IS NOT NULL').get(competition.id).n, 0, 'no results yet');
  // Each athlete has their own readable sample card, checked, as their entries are approved.
  const cards = db.prepare("SELECT COUNT(*) AS n, COUNT(DISTINCT sha256) AS files, SUM(content_type = 'application/pdf') AS pdfs, SUM(checked_at IS NOT NULL) AS checked FROM fighter_documents").get();
  assert.equal(cards.n, 300);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM clubs').get().n, 20);
  assert.deepEqual([cards.files, cards.pdfs, cards.checked], [cards.n, cards.n, cards.n]);
  // No password in the activity log.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM activity_log WHERE summary LIKE ?').get(`%${password}%`).n, 0);

  // A demo coach logs in with the password shown once and sees their club.
  const coach = await login(app, 'lioncity.coach@demo.invalid', password);
  assert.match((await coach.get('/club')).text, /Lion City Taekwondo/);

  // Only one demo at a time.
  await post(admin, '/admin/demo');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM competitions').get().n, 1);

  // A sub-admin can't make or remove it.
  db.prepare("INSERT INTO users (email, password_hash, role, full_name, owner) VALUES ('sub@test.test', ?, 'admin', 'Sub', 0)").run(await bcrypt.hash(PASSWORD, 4));
  const sub = await login(app, 'sub@test.test');
  assert.doesNotMatch((await sub.get('/admin/competitions')).text, /Remove demo data/);
  await post(sub, '/admin/demo/remove');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM competitions').get().n, 1, 'still there');

  // Removing it deletes the competition, clubs, athletes and coaches, and nothing else.
  await post(admin, '/admin/demo/remove');
  const count = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  assert.deepEqual([count('competitions'), count('clubs'), count('fighters'), db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'coach'").get().n], [0, 0, 0, 0]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get().n, 2, 'admins stay');
  assert.match((await admin.get('/admin/competitions')).text, />Create demo competition</);
});

test('deleting the demo competition itself removes its clubs too, but not one entered elsewhere', async () => {
  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', PASSWORD);
  const app = createApp({ db, sessionSecret: 'test-secret', mailer: { configured: true, send: async () => {} } });
  const admin = await login(app, 'admin@test.test');
  const { competitionId } = await createDemoCompetition(db);
  const realClub = createClub(db, { name: 'Real Club' });
  const count = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

  // One demo athlete is also entered in a real competition.
  const real = createCompetition(db, { name: 'Real Open', venue: 'Hall', event_date: '2030-01-05', registration_deadline: '2029-12-01' });
  const entry = db.prepare('SELECT * FROM registrations WHERE competition_id = ?').get(competitionId);
  const own = (table) => db.prepare(`SELECT MIN(id) AS id FROM ${table} WHERE competition_id = ?`).get(real).id;
  const ageGroup = own('age_groups');
  const copy = { ...entry, competition_id: real, age_group_id: ageGroup, belt_group_id: own('belt_groups'), weight_class_id: db.prepare('SELECT MIN(id) AS id FROM weight_classes WHERE age_group_id = ?').get(ageGroup).id, entered_weight_class_id: null };
  delete copy.id;
  const columns = Object.keys(copy);
  db.prepare(`INSERT INTO registrations (${columns.join(',')}) VALUES (${columns.map((c) => `@${c}`).join(',')})`).run(copy);

  const page = (await admin.get(`/admin/competitions/${competitionId}/delete`)).text;
  assert.match(page, /its demo clubs, their coaches and athletes are deleted too/);
  const _csrf = page.match(/name="_csrf" value="([^"]+)"/)[1];
  const remove = (confirm_name) => admin.post(`/admin/competitions/${competitionId}/delete`).type('form').send({ _csrf, confirm_name });
  assert.equal((await remove('wrong')).status, 400);
  assert.equal(count('clubs'), 21, 'a wrong name deletes nothing');

  await remove(db.prepare('SELECT name FROM competitions WHERE id = ?').get(competitionId).name);
  assert.deepEqual(db.prepare('SELECT id FROM clubs ORDER BY id').all().map((c) => c.id), [entry.club_id, realClub].sort((a, b) => a - b));
  assert.deepEqual(db.prepare('SELECT competition_id FROM registrations').all(), [{ competition_id: real }], 'the real entry stays');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'coach'").get().n, 0);
  const after = (await admin.get('/admin/competitions')).text;
  assert.match(after, /Demo clubs entered in another competition were kept: 1\./);
  assert.match(after, />Create demo competition</, 'a new demo can be made');
});
