const test = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { openDb } = require('../src/db');
const { createApp } = require('../src/app');
const {
  ensureAdmin, createCompetition, createClub, enterFighter, enterPoomsae, loadDivisionSetup, createCoachAccount, saveFighterDocument, generateBoutList, reopenCardRejections,
} = require('../src/services');
const { divisionOptions, findWeightClass } = require('../src/divisions');
const { saveSettings } = require('../src/settings');

const PASSWORD = 'test-password-123';
const YEAR = new Date().getFullYear() + 1;
// A card picture big enough to read (card pictures under 600 px are refused).
const CARD_PNG = require('../src/demo').png(600, () => [200, 200, 200, 255]);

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
  return agent.post(path).field('_csrf', _csrf).attach('document', CARD_PNG, 'card.png');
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
      db.prepare("INSERT INTO fighters (club_id, first_name, last_name, gender, date_of_birth, belt_rank) VALUES (?, ?, 'Lee', 'F', ?, 7)").run(clubId, first, `${YEAR - 16}-01-01`).lastInsertRowid
    );
    saveFighterDocument(db, fighter, { data: CARD_PNG, contentType: 'image/png' });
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
  assert.match(page, /Lee, Ana[\s\S]*Year of birth[\s\S]*Black Belt[\s\S]*Kyorugi[\s\S]*Poomsae|Lee, Ana[\s\S]*Year of birth[\s\S]*Kyorugi/);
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
  saveFighterDocument(db, bea, { data: CARD_PNG, contentType: 'image/png' });
  db.prepare("UPDATE fighter_documents SET checked_at = datetime('now') WHERE fighter_id = ?").run(bea.id);
  saveFighterDocument(db, bea, { data: CARD_PNG, contentType: 'image/png' });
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

test('a new card leaves a refused poomsae entry as it is once its division has a list', async () => {
  const { db, competition, clubId, add } = await setup();
  const ana = add('Ana');
  const bea = add('Bea');
  [ana, bea].forEach((f) => assert.ok(enterPoomsae(db, competition, clubId, 'individual', [f]).ok));
  const entryOf = (f) => db.prepare('SELECT e.* FROM poomsae_entries e JOIN poomsae_members m ON m.entry_id = e.id WHERE m.fighter_id = ?').get(f.id);
  db.prepare("UPDATE poomsae_entries SET status = 'rejected', card_problem = 1 WHERE id = ?").run(entryOf(ana).id);
  db.prepare("UPDATE poomsae_entries SET status = 'approved', perform_order = 1 WHERE id = ?").run(entryOf(bea).id);
  const { reopened, locked } = reopenCardRejections(db, ana.id);
  assert.deepEqual([reopened, locked], [[], ['Card Cup']]);
  assert.equal(entryOf(ana).status, 'rejected');
  // Without the list it goes back for review.
  db.prepare('UPDATE poomsae_entries SET perform_order = NULL').run();
  assert.equal(reopenCardRejections(db, ana.id).reopened.length, 1);
  assert.equal(entryOf(ana).status, 'pending');
});

test('changing an athlete\'s name, birth date or belt clears their checked card', async () => {
  const { db, app, add } = await setup();
  const ana = add('Ana');
  const checked = () => db.prepare('SELECT checked_at FROM fighter_documents WHERE fighter_id = ?').get(ana.id).checked_at;
  db.prepare("UPDATE fighter_documents SET checked_at = datetime('now') WHERE fighter_id = ?").run(ana.id);
  const coach = await login(app, 'coach@test.test');
  const form = `/club/fighters/${ana.id}/edit`;
  const fields = { first_name: 'Ana', last_name: 'Lee', gender: 'F', date_of_birth: ana.date_of_birth, belt_rank: '7' };
  await post(coach, form, `/club/fighters/${ana.id}`, fields);
  assert.ok(checked(), 'nothing the card shows changed');
  await post(coach, form, `/club/fighters/${ana.id}`, { ...fields, last_name: 'Tan' });
  assert.equal(checked(), null);
});

test('a card picture\'s size is read from its header, and small pictures are refused at upload', async () => {
  const { imageSize, cardPictureProblem } = require('../src/documents');
  const { png } = require('../src/demo');
  assert.deepEqual(imageSize(png(30, () => [0, 0, 0, 255])), { width: 30, height: 30 });
  // A JPEG's size sits in its frame header, after any other markers.
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x4a, 0x46, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x03, 0x20, 0x04, 0xb0, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01]);
  assert.deepEqual(imageSize(jpeg), { width: 1200, height: 800 });
  // An extended WebP keeps width-1 and height-1 in three bytes each.
  const webp = Buffer.alloc(30);
  webp.write('RIFF', 0, 'latin1'); webp.write('WEBP', 8, 'latin1'); webp.write('VP8X', 12, 'latin1');
  webp.writeUIntLE(999, 24, 3); webp.writeUIntLE(499, 27, 3);
  assert.deepEqual(imageSize(webp), { width: 1000, height: 500 });
  assert.match(cardPictureProblem(webp), /too small to read \(1000×500\)/);
  assert.equal(cardPictureProblem(jpeg), null);
  assert.equal(cardPictureProblem(Buffer.from('%PDF-1.4 small')), null, 'PDFs aren\'t checked');

  const { db, app, add } = await setup();
  const ana = add('Ana');
  const coach = await login(app, 'coach@test.test');
  const small = png(100, () => [10, 10, 10, 255]);
  const path = `/club/fighters/${ana.id}/document`;
  const pageToken = await csrfOf(coach, path);
  const page = await coach.post(path).field('_csrf', pageToken).attach('document', small, 'thumb.png');
  assert.equal(page.status, 400);
  assert.match(page.text, /too small to read \(100×100\)/);
  const upload = '/club/fighters/upload';
  const batchToken = await csrfOf(coach, upload);
  const batch = await coach.post(upload).field('_csrf', batchToken).attach(`document_${ana.id}`, small, 'thumb.png');
  assert.match((await coach.get(batch.headers.location)).text, /Ana Lee: This picture is too small to read/);
  assert.equal(db.prepare('SELECT sha256 FROM fighter_documents WHERE fighter_id = ?').get(ana.id).sha256.length, 64, 'the earlier card stays, with its fingerprint');
});

test('the same card file on two athletes is flagged, not refused', async () => {
  const { db, id, competition, add, weightFor, admin } = await setup();
  const ana = add('Ana');
  const bea = add('Bea');
  [ana, bea].forEach((f) => assert.ok(enterFighter(db, competition, f, weightFor(f)).ok));
  // setup() gives everyone the same picture.
  assert.match((await admin.get(`/admin/competitions/${id}/cards`)).text, /Same file as Bea Lee&#39;s card \(Tigers\)/);
  assert.match((await admin.get(`/admin/competitions/${id}/registrations`)).text, /Same file as Ana Lee \(Tigers\)/);
  saveFighterDocument(db, bea, { data: require('../src/demo').png(600, () => [9, 9, 9, 255]), contentType: 'image/png' });
  assert.doesNotMatch((await admin.get(`/admin/competitions/${id}/cards`)).text, /Same file as/);
});

test('an athlete whose card is checked is approved on entry, while the Settings switch is on', async () => {
  const { db, app, id, clubId, add, weightFor } = await setup();
  const ana = add('Ana');
  const bea = add('Bea');
  const cat = add('Cat');
  db.prepare('UPDATE fighter_documents SET checked_at = datetime(\'now\') WHERE fighter_id IN (?, ?)').run(ana.id, bea.id);
  const coach = await login(app, 'coach@test.test');
  const enterPage = `/club/competitions/${id}`;
  const status = (f) => db.prepare('SELECT status FROM registrations WHERE fighter_id = ?').get(f.id).status;
  const enter = (f) => post(coach, enterPage, `${enterPage}/enter`, { fighter_ids: String(f.id), [`weight_class_${f.id}`]: String(weightFor(f)) });

  const res = await enter(ana);
  assert.equal(status(ana), 'approved', 'checked card');
  assert.match((await coach.get(res.headers.location)).text, /1 athlete approved straight away: card already checked/);
  await enter(cat);
  assert.equal(status(cat), 'pending', 'card not checked');

  // A pair waits unless both cards are checked.
  const poomsae = `${enterPage}/poomsae`;
  const pair = (a, b) => post(coach, poomsae, `${poomsae}/enter`, { event: 'pair', member: [String(a.id), String(b.id)] });
  await pair(bea, cat);
  assert.equal(db.prepare('SELECT status FROM poomsae_entries').get().status, 'pending');
  db.prepare('DELETE FROM poomsae_members').run();
  db.prepare('DELETE FROM poomsae_entries').run();
  db.prepare('UPDATE fighter_documents SET checked_at = datetime(\'now\') WHERE fighter_id = ?').run(cat.id);
  await pair(bea, cat);
  assert.equal(db.prepare('SELECT status FROM poomsae_entries').get().status, 'approved');

  // Switched off, entries wait for review as before.
  saveSettings(db, { auto_approve_checked: '0' });
  await enter(bea);
  assert.equal(status(bea), 'pending');
  assert.ok(clubId);
});
