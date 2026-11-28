const test = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { openDb } = require('../src/db');
const { createApp } = require('../src/app');
const {
  ensureAdmin, createCompetition, createClub, enterFighter, enterPoomsae, loadDivisionSetup, createCoachAccount, saveFighterDocument, generateBoutList,
} = require('../src/services');
const { divisionOptions, findWeightClass } = require('../src/divisions');
const { saveSettings } = require('../src/settings');

const PASSWORD = 'test-password-123';
const YEAR = new Date().getFullYear() + 1;
const TINY_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

async function login(app, email) {
  const agent = request.agent(app);
  const csrf = (await agent.get('/login')).text.match(/name="_csrf" value="([^"]+)"/)[1];
  await agent.post('/login').type('form').send({ _csrf: csrf, email, password: PASSWORD });
  return agent;
}
const csrfOf = async (agent, path) => (await agent.get(path)).text.match(/name="_csrf" value="([^"]+)"/)[1];
const post = async (agent, page, action, fields) => {
  const _csrf = await csrfOf(agent, page);
  return agent.post(action).type('form').send({ _csrf, ...fields });
};
const upload = async (agent, path) => {
  const _csrf = await csrfOf(agent, path);
  return agent.post(path).field('_csrf', _csrf).attach('document', TINY_PNG, 'card.png');
};

// One open competition (both events) with a club whose athletes all have a card uploaded.
async function setup() {
  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', PASSWORD);
  const clubId = createClub(db, { name: 'Tigers' });
  const id = createCompetition(db, { name: 'Card Cup', event_date: `${YEAR}-12-01`, registration_deadline: `${YEAR}-11-01`, venue: 'Hall', status: 'open', events: 'both', poomsae_format: 'score' });
  const competition = db.prepare('SELECT * FROM competitions WHERE id = ?').get(id);
  const add = (first) => {
    const fighter = db.prepare('SELECT * FROM fighters WHERE id = ?').get(
      db.prepare("INSERT INTO fighters (club_id, first_name, last_name, gender, date_of_birth, belt_rank) VALUES (?, ?, 'Lee', 'F', ?, 3)").run(clubId, first, `${YEAR - 16}-03-01`).lastInsertRowid
    );
    saveFighterDocument(db, fighter, { data: TINY_PNG, contentType: 'image/png' });
    return fighter;
  };
  await createCoachAccount(db, { full_name: 'Coach', phone: '', email: 'coach@test.test', password: PASSWORD });
  db.prepare("UPDATE users SET club_id = ? WHERE email = 'coach@test.test'").run(clubId);
  const app = createApp({ db, sessionSecret: 'test-secret', mailer: { configured: true, send: async () => {} } });
  const weightFor = (fighter) => findWeightClass(divisionOptions({ fighter, competition, ...loadDivisionSetup(db, id) }).classes, 48).id;
  return { db, app, id, competition, clubId, add, weightFor, admin: await login(app, 'admin@test.test') };
}

test('an entry is approved only once its card is checked, on Check cards, which remembers the card', async () => {
  const { db, app, id, competition, add, weightFor, admin } = await setup();
  const ana = add('Ana');
  const bea = add('Bea');
  [ana, bea].forEach((f) => assert.ok(enterFighter(db, competition, f, weightFor(f)).ok));
  const list = `/admin/competitions/${id}/registrations`;
  const cards = `/admin/competitions/${id}/cards`;
  const regOf = (f) => db.prepare('SELECT * FROM registrations WHERE fighter_id = ?').get(f.id);

  // The list's Approve is refused while the card isn't checked.
  await post(admin, list, `${list}/review`, { single: `approved:${regOf(ana).id}` });
  assert.equal(regOf(ana).status, 'pending');
  assert.match((await admin.get(list)).text, /card hasn&#39;t been checked yet/);
  assert.match((await admin.get(list)).text, /Check cards \(2\)/);

  // Check cards shows the card beside what it must match, first athlete first.
  const page = (await admin.get(cards)).text;
  assert.match(page, new RegExp(`<img class="card-check-image" src="/admin/fighters/${ana.id}/document"`));
  assert.match(page, /Lee, Ana[\s\S]*Date of birth[\s\S]*Black Belt[\s\S]*Kyorugi[\s\S]*Poomsae|Lee, Ana[\s\S]*Date of birth[\s\S]*Kyorugi/);
  assert.match(page, /1 of 2/);
  const card = await admin.get(`/admin/fighters/${ana.id}/document`);
  assert.match(card.headers['content-security-policy'], /frame-ancestors 'self'/, 'the card can be shown in the page');

  // Approve: checked by this admin, entry approved, on to the next athlete.
  const done = await post(admin, cards, `${cards}/${ana.id}`, { action: 'approve' });
  assert.equal(done.headers.location, `${cards}?after=${ana.id}`);
  assert.equal(regOf(ana).status, 'approved');
  const doc = db.prepare('SELECT checked_at, checked_by FROM fighter_documents WHERE fighter_id = ?').get(ana.id);
  assert.ok(doc.checked_at);
  assert.equal(doc.checked_by, db.prepare("SELECT id FROM users WHERE email = 'admin@test.test'").get().id);
  assert.match((await admin.get(`${cards}?after=${ana.id}`)).text, /Lee, Bea/);
  assert.ok(db.prepare("SELECT 1 FROM activity_log WHERE action = 'card.checked'").get());

  // The checked card is remembered: back to pending, the list approves it straight away.
  await post(admin, list, `${list}/review`, { single: `pending:${regOf(ana).id}` });
  assert.match((await admin.get(list)).text, /Card checked/);
  await post(admin, list, `${list}/review`, { bulk: 'approved-checked' });
  assert.equal(regOf(ana).status, 'approved');
  assert.equal(regOf(bea).status, 'pending', 'Bea\'s card still waits');

  // A new card, or a change to what the card shows, needs checking again.
  saveFighterDocument(db, bea, { data: TINY_PNG, contentType: 'image/png' });
  db.prepare("UPDATE fighter_documents SET checked_at = datetime('now') WHERE fighter_id = ?").run(bea.id);
  saveFighterDocument(db, bea, { data: TINY_PNG, contentType: 'image/png' });
  assert.equal(db.prepare('SELECT checked_at FROM fighter_documents WHERE fighter_id = ?').get(bea.id).checked_at, null);

  // With cards not required, the list approves as before.
  saveSettings(db, { require_document: '0' });
  await post(admin, list, `${list}/review`, { single: `approved:${regOf(bea).id}` });
  assert.equal(regOf(bea).status, 'approved');
});

test('a refused card rejects the entries with the reason, and a new upload puts them back for review', async () => {
  const { db, app, id, competition, clubId, add, weightFor, admin } = await setup();
  const ana = add('Ana');
  assert.ok(enterFighter(db, competition, ana, weightFor(ana)).ok);
  assert.ok(enterPoomsae(db, competition, clubId, 'individual', [ana]).ok);
  const cards = `/admin/competitions/${id}/cards`;
  const reg = () => db.prepare('SELECT * FROM registrations WHERE fighter_id = ?').get(ana.id);
  const entry = () => db.prepare('SELECT * FROM poomsae_entries').get();

  // A reason is needed.
  await post(admin, cards, `${cards}/${ana.id}`, { action: 'reject' });
  assert.equal(reg().status, 'pending');
  await post(admin, cards, `${cards}/${ana.id}`, { action: 'reject', reason: 'birth', note: 'Card says 2009' });
  assert.deepEqual([reg().status, reg().card_problem, entry().status, entry().card_problem], ['rejected', 1, 'rejected', 1]);
  assert.equal(reg().review_note, 'The date of birth doesn\'t match the card: Card says 2009');

  // The coach sees why, and uploading a new card sends both entries back for review.
  const coach = await login(app, 'coach@test.test');
  assert.match((await coach.get('/club')).text, /Refused[\s\S]*The date of birth doesn&#39;t match the card: Card says 2009 Upload a new one\./);
  const path = `/club/fighters/${ana.id}/document`;
  await upload(coach, path);
  assert.deepEqual([reg().status, reg().card_problem, entry().status], ['pending', 0, 'pending']);
  assert.match((await coach.get('/club')).text, /Not checked yet/);
  assert.ok(db.prepare("SELECT 1 FROM notifications WHERE text LIKE '%has a new card for Card Cup%'").get(), 'admins hear about it');

  // A rejection that wasn't about the card stays rejected after a new upload.
  const list = `/admin/competitions/${id}/registrations`;
  await post(admin, list, `${list}/review`, { single: `rejected:${reg().id}`, [`note_${reg().id}`]: 'Wrong weight class' });
  await upload(coach, path);
  assert.equal(reg().status, 'rejected');
});

test('a poomsae pair is approved once both athletes\' cards are checked', async () => {
  const { db, id, competition, clubId, add, admin } = await setup();
  const ana = add('Ana');
  const bea = add('Bea');
  assert.ok(enterPoomsae(db, competition, clubId, 'pair', [ana, bea]).ok || enterPoomsae(db, competition, clubId, 'team', [ana, bea]).ok);
  const cards = `/admin/competitions/${id}/cards`;
  const status = () => db.prepare('SELECT status FROM poomsae_entries').get().status;

  // The poomsae list's Approve waits for the cards too.
  const list = `/admin/competitions/${id}/registrations`;
  await post(admin, list, `/admin/competitions/${id}/poomsae/review`, { bulk: 'approve-pending', back: 'registrations' });
  assert.equal(status(), 'pending');
  assert.match((await admin.get(list)).text, /Card not checked: Ana, Bea/);

  await post(admin, cards, `${cards}/${ana.id}`, { action: 'approve' });
  assert.equal(status(), 'pending', 'Bea\'s card isn\'t checked yet');
  await post(admin, cards, `${cards}/${bea.id}`, { action: 'approve' });
  assert.equal(status(), 'approved');
});

test('after the draw, a new card leaves a refused kyorugi entry as it is and says so', async () => {
  const { db, app, id, competition, add, weightFor } = await setup();
  const ana = add('Ana');
  const bea = add('Bea');
  [ana, bea].forEach((f) => assert.ok(enterFighter(db, competition, f, weightFor(f)).ok));
  db.prepare("UPDATE registrations SET status = 'approved' WHERE fighter_id = ?").run(bea.id);
  db.prepare("UPDATE registrations SET status = 'rejected', card_problem = 1, review_note = 'The card can''t be read.' WHERE fighter_id = ?").run(ana.id);
  db.prepare("UPDATE competitions SET status = 'closed' WHERE id = ?").run(id);
  generateBoutList(db, id);
  const coach = await login(app, 'coach@test.test');
  const path = `/club/fighters/${ana.id}/document`;
  const res = await upload(coach, path);
  assert.equal(db.prepare('SELECT status FROM registrations WHERE fighter_id = ?').get(ana.id).status, 'rejected');
  assert.match((await coach.get(res.headers.location)).text, /already drawn, so Ana Lee&#39;s refused entry stays refused/);
});

test('changing an athlete\'s name, birth date or belt clears their checked card', async () => {
  const { db, app, add } = await setup();
  const ana = add('Ana');
  const checked = () => db.prepare('SELECT checked_at FROM fighter_documents WHERE fighter_id = ?').get(ana.id).checked_at;
  db.prepare("UPDATE fighter_documents SET checked_at = datetime('now') WHERE fighter_id = ?").run(ana.id);
  const coach = await login(app, 'coach@test.test');
  const form = `/club/fighters/${ana.id}/edit`;
  const fields = { first_name: 'Ana', last_name: 'Lee', gender: 'F', date_of_birth: ana.date_of_birth, belt_rank: '3' };
  await post(coach, form, `/club/fighters/${ana.id}`, fields);
  assert.ok(checked(), 'nothing the card shows changed');
  await post(coach, form, `/club/fighters/${ana.id}`, { ...fields, last_name: 'Tan' });
  assert.equal(checked(), null);
});
