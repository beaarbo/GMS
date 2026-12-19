const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const Database = require('better-sqlite3');
const { openDb, migrate, initialise } = require('../src/db');
const { createApp } = require('../src/app');
const {
  ensureAdmin,
  createCompetition,
  getEventDates,
  createClub,
  applyToClub,
  approveApplication,
  timeLeft,
  deadlinePassed,
  loadDivisionSetup,
  createPasswordReset,
  saveEventDates,
  saveCompetitionLogo,
  createCoachAccount,
  createOfficialAccount,
  drawPoomsaeBracket,
  loadBoutList,
  enterPoomsae,
  competitionResults,
  competitionProgramme,
  copyCompetitionSetup,
} = require('../src/services');
const { computeMedals } = require('../src/bracket');
const { divisionOptions, findWeightClass } = require('../src/divisions');
const { sendDeadlineReminders } = require('../src/notifications');

// Marks every uploaded card as checked, so approvals go through.
const checkCards = (db) => db.prepare("UPDATE fighter_documents SET checked_at = datetime('now') WHERE checked_at IS NULL").run();
const PASSWORD = 'test-password-123';

// Dates are relative so the suite keeps working as years pass.
const EVENT_YEAR = new Date().getFullYear() + 1;
const JUNIOR_DOB = `${EVENT_YEAR - 16}-03-01`;
const TODDLER_DOB = `${EVENT_YEAR - 2}-03-01`;

function capturingMailer() {
  const sent = [];
  return { sent, configured: true, send: async (message) => { sent.push(message); } };
}

// The form field choosing the class a weight falls into, for the latest competition.
function weightField(db, fighterRef, kg) {
  const fighter = db.prepare('SELECT * FROM fighters WHERE id = ?').get(fighterRef.id);
  const competition = db.prepare('SELECT * FROM competitions ORDER BY id DESC').get();
  const options = divisionOptions({ fighter, competition, ...loadDivisionSetup(db, competition.id) });
  return { [`weight_class_${fighter.id}`]: String(findWeightClass(options.classes, kg).id) };
}

async function setup() {
  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', PASSWORD);
  const mailer = capturingMailer();
  const app = createApp({ db, sessionSecret: 'test-secret', mailer, publicUrl: 'https://gms.test' });
  return { db, app, mailer };
}

async function csrfFrom(agent, path) {
  const page = await agent.get(path).redirects(2);
  const match = page.text.match(/name="_csrf" value="([^"]+)"/);
  assert.ok(match, `no CSRF token on ${path}`);
  return match[1];
}

async function post(agent, path, fields, formPath) {
  const _csrf = await csrfFrom(agent, formPath);
  return agent.post(path).type('form').send({ _csrf, ...fields });
}

async function login(app, email) {
  const agent = request.agent(app);
  const res = await post(agent, '/login', { email, password: PASSWORD }, '/login');
  assert.equal(res.status, 302);
  return agent;
}

async function signUpCoach(app, email) {
  const agent = request.agent(app);
  const res = await post(agent, '/register', { full_name: 'Coach', phone: '555', email, password: PASSWORD }, '/register');
  const { sent } = app.locals.notify.mailer;
  if (!sent) {
    assert.equal(res.headers.location, '/coach');
    return agent;
  }
  // With email set up, the confirmation link finishes signing up and logs in; its message is dropped.
  assert.equal(res.status, 200);
  const at = sent.findIndex((m) => m.subject === 'Confirm your email' && m.to === email);
  const [link] = sent.splice(at, 1)[0].text.match(/\/confirm-email\/[0-9a-f]{64}/);
  assert.equal((await post(agent, link, {}, link)).headers.location, '/coach');
  return agent;
}

// Creates a club plus a coach already approved for it.
async function signUpClub(app, name, email) {
  const { db } = app.locals;
  const clubId = createClub(db, { name, city: 'City' });
  const agent = await signUpCoach(app, email);
  const { id: userId } = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  assert.deepEqual(applyToClub(db, userId, clubId), { ok: true });
  const application = db.prepare("SELECT id FROM club_applications WHERE user_id = ? AND status = 'pending'").get(userId);
  assert.equal(approveApplication(db, application.id), true);
  return agent;
}

// A card picture big enough to read (card pictures under 600 px are refused).
const CARD_PNG = require('../src/demo').png(600, () => [200, 200, 200, 255]);

async function uploadDocument(agent, fighterId, file, name = 'card.png') {
  const path = `/club/fighters/${fighterId}/document`;
  const _csrf = await csrfFrom(agent, path);
  return agent.post(path).field('_csrf', _csrf).attach('document', file, name);
}

// Adds a fighter through the real forms, including their belt document.
async function addFighter(agent, fields, { withDocument = true } = {}) {
  const res = await post(
    agent,
    '/club/fighters',
    { first_name: 'Ana', last_name: 'Reyes', gender: 'F', date_of_birth: '2010-03-01', belt_rank: '7', duplicate_ok: '1', consent: '1', ...fields },
    '/club/fighters/new'
  );
  assert.equal(res.status, 302);
  const fighterId = Math.max(...[...(await agent.get('/club')).text.matchAll(/\/club\/fighters\/(\d+)\//g)].map((m) => Number(m[1])));
  if (withDocument) assert.equal((await uploadDocument(agent, fighterId, CARD_PNG)).status, 302);
  return fighterId;
}

// Competitions need a logo and a description to open, so test ones get both.
function openCompetition(db, overrides = {}) {
  const id = createCompetition(db, {
    name: 'Open',
    event_date: `${EVENT_YEAR}-12-01`,
    registration_deadline: `${EVENT_YEAR}-11-01`,
    venue: 'Hall', description: 'Details.',
    status: 'open',
    ...overrides,
  });
  saveCompetitionLogo(db, id, { data: CARD_PNG, contentType: 'image/png' });
  return id;
}

test('club registers a fighter, who is placed in a division, and admin approves', async () => {
  const { db, app } = await setup();
  const compId = openCompetition(db);
  const club = await signUpClub(app, 'Tigers', 'tigers@test.test');
  await addFighter(club, { date_of_birth: JUNIOR_DOB });
  const fighter = db.prepare('SELECT * FROM fighters').get();

  await post(
    club,
    `/club/competitions/${compId}/enter`,
    { fighter_ids: String(fighter.id), ...weightField(db, fighter, 48.5) },
    `/club/competitions/${compId}`
  );

  const reg = db.prepare('SELECT * FROM registrations').get();
  assert.equal(reg.status, 'pending');
  const page = await club.get(`/club/competitions/${compId}`);
  assert.match(page.text, /Female · Junior · Black Belt · -49 kg/);

  const admin = await login(app, 'admin@test.test');
  checkCards(db); // These approvals aren't about cards; the card checks have their own tests.
  await post(
    admin,
    `/admin/competitions/${compId}/registrations/review`,
    { single: `approved:${reg.id}` },
    `/admin/competitions/${compId}/registrations`
  );
  assert.equal(db.prepare('SELECT status FROM registrations').get().status, 'approved');

  const divisions = await admin.get(`/admin/competitions/${compId}/divisions`);
  assert.match(divisions.text, /Female · Junior · Black Belt · -49 kg/);
  assert.match(divisions.text, /Reyes, Ana/);

  const csv = await admin.get(`/admin/competitions/${compId}/export.csv`);
  assert.match(csv.text, /"Reyes","Ana","Tigers"/);
});

test('rejecting needs a reason, and a rejected fighter can re-enter', async () => {
  const { db, app } = await setup();
  const compId = openCompetition(db);
  const club = await signUpClub(app, 'Tigers', 'tigers@test.test');
  await addFighter(club, { date_of_birth: JUNIOR_DOB });
  const fighter = db.prepare('SELECT * FROM fighters').get();
  const enter = () =>
    post(
      club,
      `/club/competitions/${compId}/enter`,
      { fighter_ids: String(fighter.id), ...weightField(db, fighter, 50) },
      `/club/competitions/${compId}`
    );
  await enter();
  const reg = db.prepare('SELECT * FROM registrations').get();
  const admin = await login(app, 'admin@test.test');
  const review = `/admin/competitions/${compId}/registrations`;

  await post(admin, `${review}/review`, { single: `rejected:${reg.id}` }, review);
  assert.equal(db.prepare('SELECT status FROM registrations').get().status, 'pending');

  await post(admin, `${review}/review`, { single: `rejected:${reg.id}`, [`note_${reg.id}`]: 'Wrong belt' }, review);
  const rejected = db.prepare('SELECT * FROM registrations').get();
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.review_note, 'Wrong belt');

  await enter();
  const again = db.prepare('SELECT * FROM registrations').all();
  assert.equal(again.length, 1);
  assert.equal(again[0].status, 'pending');
  assert.equal(again[0].review_note, '');
});

test('a fighter cannot be entered twice', async () => {
  const { db, app } = await setup();
  const compId = openCompetition(db);
  const club = await signUpClub(app, 'Tigers', 'tigers@test.test');
  await addFighter(club, { date_of_birth: JUNIOR_DOB });
  const fighter = db.prepare('SELECT * FROM fighters').get();
  const fields = { fighter_ids: String(fighter.id), ...weightField(db, fighter, 50) };
  await post(club, `/club/competitions/${compId}/enter`, fields, `/club/competitions/${compId}`);
  await post(club, `/club/competitions/${compId}/enter`, fields, `/club/competitions/${compId}`);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM registrations').get().n, 1);
});

test('clubs cannot touch another club\'s fighters or registrations', async () => {
  const { db, app } = await setup();
  const compId = openCompetition(db);
  const tigers = await signUpClub(app, 'Tigers', 'tigers@test.test');
  const dragons = await signUpClub(app, 'Dragons', 'dragons@test.test');
  await addFighter(tigers, { date_of_birth: JUNIOR_DOB });
  const fighter = db.prepare('SELECT * FROM fighters').get();
  const form = `/club/competitions/${compId}`;

  const edit = await dragons.get(`/club/fighters/${fighter.id}/edit`);
  assert.equal(edit.status, 404);

  const del = await post(dragons, `/club/fighters/${fighter.id}/delete`, {}, form);
  assert.equal(del.status, 404);
  assert.ok(db.prepare('SELECT 1 FROM fighters WHERE id = ?').get(fighter.id));

  await post(dragons, `/club/competitions/${compId}/enter`, { fighter_ids: String(fighter.id), ...weightField(db, fighter, 50) }, form);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM registrations').get().n, 0);

  await post(tigers, `/club/competitions/${compId}/enter`, { fighter_ids: String(fighter.id), ...weightField(db, fighter, 50) }, form);
  const reg = db.prepare('SELECT * FROM registrations').get();
  await post(dragons, `/club/competitions/${compId}/withdraw/${reg.id}`, {}, form);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM registrations').get().n, 1);
});

test('clubs cannot reach admin pages and visitors must log in', async () => {
  const { db, app } = await setup();
  const compId = openCompetition(db);
  const club = await signUpClub(app, 'Tigers', 'tigers@test.test');
  assert.equal((await club.get('/admin')).status, 403);
  assert.equal((await club.get(`/admin/competitions/${compId}/registrations`)).status, 403);
  assert.equal((await club.get(`/admin/competitions/${compId}/export.csv`)).status, 403);

  const anonymous = await request(app).get('/club');
  assert.equal(anonymous.status, 302);
  assert.equal(anonymous.headers.location, '/login');
});

test('entries are refused after the deadline, when closed, and for drafts', async () => {
  const { db, app } = await setup();
  const past = openCompetition(db, { registration_deadline: '2020-01-01' });
  const closed = openCompetition(db, { status: 'closed' });
  const draft = openCompetition(db, { status: 'draft' });
  const club = await signUpClub(app, 'Tigers', 'tigers@test.test');
  await addFighter(club, { date_of_birth: JUNIOR_DOB });
  const fighter = db.prepare('SELECT * FROM fighters').get();
  const fields = { fighter_ids: String(fighter.id), ...weightField(db, fighter, 50) };

  await post(club, `/club/competitions/${past}/enter`, fields, `/club/competitions/${past}`);
  await post(club, `/club/competitions/${closed}/enter`, fields, `/club/competitions/${closed}`);
  const draftAttempt = await post(club, `/club/competitions/${draft}/enter`, fields, '/club');
  assert.equal(draftAttempt.status, 404);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM registrations').get().n, 0);
});

test('coaches choose a weight class, limited to the fighter\'s age group and gender', async () => {
  const { db, app } = await setup();
  const compId = openCompetition(db);
  const club = await signUpClub(app, 'Tigers', 'tigers@test.test');
  await addFighter(club, { date_of_birth: JUNIOR_DOB });
  await addFighter(club, { first_name: 'Tot', date_of_birth: TODDLER_DOB });
  const [teen, toddler] = db.prepare('SELECT * FROM fighters ORDER BY id').all();
  const form = `/club/competitions/${compId}`;
  const enter = (fighter, classId) => post(club, `/club/competitions/${compId}/enter`, { fighter_ids: String(fighter.id), [`weight_class_${fighter.id}`]: String(classId) }, form);
  const classId = (gender, ageGroup, label) => db.prepare(
    `SELECT w.id FROM weight_classes w JOIN age_groups a ON a.id = w.age_group_id
     WHERE w.competition_id = ? AND w.gender = ? AND a.name = ? AND w.label = ?`
  ).get(compId, gender, ageGroup, label).id;
  const count = () => db.prepare('SELECT COUNT(*) AS n FROM registrations').get().n;

  const page = await club.get(form);
  assert.match(page.text, /-42 kg/, 'female junior classes are offered');
  assert.match(page.text, /No age group for age 2/);

  await post(club, `/club/competitions/${compId}/enter`, { fighter_ids: String(teen.id) }, form);
  assert.match((await club.get(form)).text, /Select a weight class/);
  await enter(teen, classId('M', 'Junior', '-45 kg'));
  await enter(teen, classId('F', 'Cadet', '-29 kg'));
  await enter(teen, 999999);
  assert.equal(count(), 0, 'classes from another gender or age group are refused');

  await enter(toddler, classId('F', 'Junior', '-42 kg'));
  assert.equal(count(), 0);

  await enter(teen, classId('F', 'Junior', '-49 kg'));
  assert.match((await club.get(form)).text, /Female · Junior · Black Belt · -49 kg/);
  const reg = db.prepare('SELECT * FROM registrations').get();
  assert.equal(reg.weight_class_id, classId('F', 'Junior', '-49 kg'));
  assert.ok(!('declared_weight_kg' in reg));
});

test('a fighter with an active registration cannot be edited', async () => {
  const { db, app } = await setup();
  const compId = openCompetition(db);
  const club = await signUpClub(app, 'Tigers', 'tigers@test.test');
  await addFighter(club, { date_of_birth: JUNIOR_DOB });
  const fighter = db.prepare('SELECT * FROM fighters').get();
  const form = `/club/competitions/${compId}`;
  await post(club, `${form}/enter`, { fighter_ids: String(fighter.id), ...weightField(db, fighter, 50) }, form);

  await post(
    club,
    `/club/fighters/${fighter.id}`,
    { first_name: 'Changed', last_name: 'Reyes', gender: 'M', date_of_birth: JUNIOR_DOB, belt_rank: '4' },
    form
  );
  assert.equal(db.prepare('SELECT gender FROM fighters').get().gender, 'F');
});

test('division setup locks once registrations exist', async () => {
  const { db, app } = await setup();
  const compId = openCompetition(db);
  const admin = await login(app, 'admin@test.test');
  const setupPath = `/admin/competitions/${compId}/setup`;
  const fields = {
    age_name: 'Only', age_min: '5', age_max: '99', age_male: '-50,+50', age_female: '-50,+50',
    belt_name: 'All', belt_min: '1', belt_max: '9',
  };
  await post(admin, setupPath, fields, setupPath);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM age_groups WHERE competition_id = ?').get(compId).n, 1);

  const club = await signUpClub(app, 'Tigers', 'tigers@test.test');
  await addFighter(club, { date_of_birth: JUNIOR_DOB });
  const fighter = db.prepare('SELECT * FROM fighters').get();
  const form = `/club/competitions/${compId}`;
  await post(club, `${form}/enter`, { fighter_ids: String(fighter.id), ...weightField(db, fighter, 50) }, form);

  await post(admin, setupPath, { ...fields, age_name: 'Changed' }, setupPath);
  assert.equal(db.prepare('SELECT name FROM age_groups WHERE competition_id = ?').get(compId).name, 'Only');
});

test('in production, login works behind an HTTPS proxy with a Secure cookie', async () => {
  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', PASSWORD);
  const app = createApp({ db, sessionSecret: 'test-secret', production: true });

  const plain = await request(app).get('/login');
  assert.equal(plain.headers['set-cookie'], undefined);

  const page = await request(app).get('/login').set('X-Forwarded-Proto', 'https');
  const [cookie] = page.headers['set-cookie'];
  assert.match(cookie, /; Secure/);
  assert.match(cookie, /; HttpOnly/);
  const _csrf = page.text.match(/name="_csrf" value="([^"]+)"/)[1];

  const res = await request(app)
    .post('/login')
    .set('X-Forwarded-Proto', 'https')
    .set('Cookie', cookie.split(';')[0])
    .type('form')
    .send({ _csrf, email: 'admin@test.test', password: PASSWORD });
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, '/admin');
});

async function closedCompetitionWithFighters(db, app, fighters) {
  const compId = openCompetition(db);
  const club = await signUpClub(app, 'Tigers', 'tigers@test.test');
  const other = await signUpClub(app, 'Dragons', 'dragons@test.test');
  const form = `/club/competitions/${compId}`;
  for (const [agent, lastName] of fighters.map(([c, n]) => [c === 'T' ? club : other, n])) {
    await addFighter(agent, { last_name: lastName, date_of_birth: JUNIOR_DOB });
    const fighter = db.prepare('SELECT id FROM fighters ORDER BY id DESC').get();
    await post(agent, `${form}/enter`, { fighter_ids: String(fighter.id), ...weightField(db, fighter, 48) }, form);
  }
  db.prepare("UPDATE registrations SET status = 'approved'").run();
  db.prepare("UPDATE competitions SET status = 'closed' WHERE id = ?").run(compId);
  const admin = await login(app, 'admin@test.test');
  return { compId, admin, club };
}

test('the bout list is only generated after registration closes', async () => {
  const { db, app } = await setup();
  const compId = openCompetition(db);
  const admin = await login(app, 'admin@test.test');
  const path = `/admin/competitions/${compId}/bouts`;
  await post(admin, `${path}/generate`, {}, '/admin');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bouts').get().n, 0);
  assert.equal((await admin.get(`${path}.pdf`)).status, 302);
});

test('generating draws approved fighters only and separates club-mates', async () => {
  const { db, app } = await setup();
  const { compId, admin } = await closedCompetitionWithFighters(db, app, [
    ['T', 'Alpha'], ['T', 'Bravo'], ['D', 'Charlie'], ['D', 'Delta'], ['D', 'Excluded'],
  ]);
  db.prepare(
    "UPDATE registrations SET status = 'pending' WHERE fighter_id = (SELECT id FROM fighters WHERE last_name = 'Excluded')"
  ).run();

  const path = `/admin/competitions/${compId}/bouts`;
  await post(admin, `${path}/generate`, {}, path);
  const page = await admin.get(path);
  assert.match(page.text, /Alpha/);
  assert.ok(!page.text.includes('Excluded'));
  assert.match(page.text, /<svg class="bracket"/);
  assert.match(page.text, /KYORUGI BLACK BELT, Junior \d{4}-\d{4}, Female, -49 kg/);

  const firstRound = db.prepare('SELECT * FROM bouts WHERE round = 1 ORDER BY position').all();
  assert.equal(firstRound.length, 2);
  const clubOf = (regId) => db.prepare('SELECT club_id FROM registrations WHERE id = ?').get(regId).club_id;
  firstRound.forEach((bout) => {
    assert.notEqual(clubOf(bout.blue_registration_id), clubOf(bout.red_registration_id));
  });
  assert.deepEqual(db.prepare('SELECT bout_number FROM bouts ORDER BY bout_number').all().map((b) => b.bout_number), [1, 2, 3]);
});

test('a bout list blocks approval changes and reopening until deleted', async () => {
  const { db, app } = await setup();
  const { compId, admin } = await closedCompetitionWithFighters(db, app, [['T', 'Alpha'], ['D', 'Bravo']]);
  const path = `/admin/competitions/${compId}/bouts`;
  const review = `/admin/competitions/${compId}/registrations`;
  await post(admin, `${path}/generate`, {}, path);
  const reg = db.prepare('SELECT id FROM registrations').get();

  await post(admin, `${review}/review`, { single: `rejected:${reg.id}`, [`note_${reg.id}`]: 'No' }, review);
  assert.equal(db.prepare('SELECT status FROM registrations WHERE id = ?').get(reg.id).status, 'approved');

  await post(admin, `/admin/competitions/${compId}/status`, { status: 'open' }, path);
  assert.equal(db.prepare('SELECT status FROM competitions WHERE id = ?').get(compId).status, 'closed');

  await post(admin, `${path}/delete`, {}, path);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bouts').get().n, 0);
  await post(admin, `${review}/review`, { single: `rejected:${reg.id}`, [`note_${reg.id}`]: 'No' }, review);
  assert.equal(db.prepare('SELECT status FROM registrations WHERE id = ?').get(reg.id).status, 'rejected');
});

test('the bout list downloads as a PDF for admins only', async () => {
  const { db, app } = await setup();
  const { compId, admin, club } = await closedCompetitionWithFighters(db, app, [['T', 'Alpha'], ['D', 'Bravo']]);
  const path = `/admin/competitions/${compId}/bouts`;
  await post(admin, `${path}/generate`, {}, path);

  const pdf = await admin
    .get(`${path}.pdf`)
    .buffer(true)
    .parse((res, callback) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => callback(null, Buffer.concat(chunks)));
    });
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers['content-type'], 'application/pdf');
  assert.match(pdf.headers['content-disposition'], /attachment; filename="bout-list-competition-\d+\.pdf"/);
  assert.equal(pdf.body.subarray(0, 5).toString(), '%PDF-');
  assert.equal((pdf.body.toString('latin1').match(/\/Type \/Page\b/g) || []).length, 1, 'one page per division');

  assert.equal((await club.get(path)).status, 403);
  assert.equal((await club.get(`${path}.pdf`)).status, 403);
});

test('the weigh-in checks weight classes, moves athletes and leaves no-shows out of the draw', async () => {
  const { db, app } = await setup();
  const { compId, admin, club } = await closedCompetitionWithFighters(db, app, [
    ['T', 'Alpha'], ['T', 'Bravo'], ['D', 'Charlie'], ['D', 'Delta'], ['T', 'Echo'],
  ]);
  const path = `/admin/competitions/${compId}/weigh-in`;
  const reg = (lastName) => db
    .prepare('SELECT r.* FROM registrations r JOIN fighters f ON f.id = r.fighter_id WHERE f.last_name = ?')
    .get(lastName);
  const weigh = (lastName, fields) => post(admin, `${path}/${reg(lastName).id}`, fields, path);

  const page = await admin.get(path);
  assert.equal(page.status, 200);
  assert.match(page.text, /Not weighed <strong>5<\/strong>/);

  // Making weight for the entered class passes straight away.
  await weigh('Alpha', { action: 'check', weight_kg: '47.5' });
  assert.equal(reg('Alpha').weigh_status, 'passed');

  // Too heavy: nothing changes until the official decides, and the page offers the right class.
  const entered = reg('Bravo').weight_class_id;
  const classes = db.prepare('SELECT * FROM weight_classes WHERE age_group_id = ? AND gender = ?').all(reg('Bravo').age_group_id, 'F');
  const heavier = findWeightClass(classes, 51.2);
  assert.notEqual(heavier.id, entered);
  await weigh('Bravo', { action: 'check', weight_kg: '51.2' });
  assert.equal(reg('Bravo').weigh_status, null);
  const deciding = await admin.get(path);
  assert.match(deciding.text, new RegExp(`Move to ${heavier.label}`));
  assert.doesNotMatch(deciding.text, /51\.2/, 'the weight itself is never shown back or kept');
  assert.doesNotMatch(deciding.text, /value="keep"/, 'a heavier athlete cannot stay in their class');
  await weigh('Bravo', { action: 'keep' });
  assert.equal(reg('Bravo').weigh_status, null, 'keeping is refused for an athlete over their class');
  await weigh('Bravo', { action: 'move', weight_class_id: String(heavier.id) });
  assert.deepEqual(
    (({ weigh_status, weight_class_id, entered_weight_class_id }) => ({ weigh_status, weight_class_id, entered_weight_class_id }))(reg('Bravo')),
    { weigh_status: 'passed', weight_class_id: heavier.id, entered_weight_class_id: entered }
  );
  // The weight class filter lists only athletes now in that class, and stays on after each step.
  const filtered = (await admin.get(`${path}?weight=${heavier.id}`)).text;
  assert.match(filtered, new RegExp(`<option value="${heavier.id}" selected>[^<]*${heavier.label}</option>`));
  assert.match(filtered, /Bravo/);
  assert.doesNotMatch(filtered, /Alpha|Charlie|Delta|Echo/);
  const kept = await post(admin, `${path}/${reg('Alpha').id}`, { action: 'cancel', weight: String(heavier.id) }, path);
  assert.equal(kept.headers.location, `${path}?weight=${heavier.id}#reg-${reg('Alpha').id}`);

  // A class from another age group or gender is refused.
  const otherClass = db.prepare('SELECT id FROM weight_classes WHERE competition_id = ? AND gender = ?').get(compId, 'M').id;
  await weigh('Alpha', { action: 'move', weight_class_id: String(otherClass) });
  assert.notEqual(reg('Alpha').weight_class_id, otherClass);

  // Lighter than the class: the official may keep them in it.
  const echoClass = reg('Echo').weight_class_id;
  await weigh('Echo', { action: 'check', weight_kg: '30' });
  assert.match((await admin.get(path)).text, /value="keep"/);
  await weigh('Echo', { action: 'keep' });
  assert.equal(reg('Echo').weigh_status, 'passed');
  assert.equal(reg('Echo').weight_class_id, echoClass);

  await weigh('Charlie', { action: 'no_show' });
  assert.equal(reg('Charlie').weigh_status, 'no_show');
  assert.equal((await weigh('Delta', { action: 'check', weight_kg: '5' })).status, 302);
  assert.equal(reg('Delta').weigh_status, null, 'impossible weights are refused');

  // Coaches see their athletes' result.
  assert.match((await club.get(`/club/competitions/${compId}`)).text, /Made weight/);

  // The draw leaves the no-show out but keeps anyone not weighed yet.
  const bouts = `/admin/competitions/${compId}/bouts`;
  const boutPage = (await admin.get(bouts)).text;
  assert.match(boutPage, /1 approved athlete hasn&#39;t been weighed in yet/);
  assert.match(boutPage, /<strong>4<\/strong> athletes will be drawn/);
  await post(admin, `${bouts}/generate`, { courts: '1', start: '09:00', minutes: '10', rest: '0' }, bouts);
  const drawn = db.prepare('SELECT blue_registration_id AS a, red_registration_id AS b FROM bouts').all().flatMap((b) => [b.a, b.b]).filter(Boolean);
  assert.ok(!drawn.includes(reg('Charlie').id), 'no-shows are not drawn');
  assert.ok(drawn.includes(reg('Delta').id) && drawn.includes(reg('Bravo').id));

  // After the draw the weigh-in goes on, but nobody changes class, and a moved athlete stays moved.
  await weigh('Delta', { action: 'move', weight_class_id: String(heavier.id) });
  assert.notEqual(reg('Delta').weight_class_id, heavier.id);
  await weigh('Bravo', { action: 'reset' });
  assert.equal(reg('Bravo').weight_class_id, heavier.id);
  // A no-show gives their opponent a walkover; undoing it takes the walkover back.
  await weigh('Delta', { action: 'no_show' });
  assert.equal(reg('Delta').weigh_status, 'no_show');
  const lost = () => db.prepare('SELECT * FROM bouts WHERE ? IN (blue_registration_id, red_registration_id) AND is_bye = 0 ORDER BY round').get(reg('Delta').id);
  if (lost()) {
    assert.equal(lost().walkover, 1);
    assert.notEqual(lost().winner_registration_id, reg('Delta').id);
  }
  await weigh('Delta', { action: 'reset' });
  assert.equal(reg('Delta').weigh_status, null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bouts WHERE walkover = 1').get().n, 0);

  // Undo puts a moved athlete back in the class their coach entered.
  await post(admin, `${bouts}/delete`, {}, bouts);
  await weigh('Bravo', { action: 'reset' });
  assert.deepEqual(
    (({ weigh_status, weight_class_id, entered_weight_class_id }) => ({ weigh_status, weight_class_id, entered_weight_class_id }))(reg('Bravo')),
    { weigh_status: null, weight_class_id: entered, entered_weight_class_id: null }
  );

  const log = db.prepare("SELECT summary FROM activity_log WHERE action = 'weighin.recorded' ORDER BY id").all().map((r) => r.summary);
  assert.equal(log.length, 7);
  assert.ok(log.every((summary) => !/47\.5|51\.2|30/.test(summary)), 'weights stay out of the activity log');
});

test('schedule settings set courts without changing the draw, and bout times are neither asked for nor shown', async () => {
  const { db, app } = await setup();
  const { compId, admin } = await closedCompetitionWithFighters(db, app, [
    ['T', 'Alpha'], ['T', 'Bravo'], ['D', 'Charlie'], ['D', 'Delta'],
  ]);
  const path = `/admin/competitions/${compId}/bouts`;
  const timing = () => db.prepare('SELECT bout_courts, bout_start, bout_minutes, bout_rest_minutes FROM competitions WHERE id = ?').get(compId);
  const saved = timing();
  // Times sent anyway are ignored: they stay as saved and only order each court.
  await post(admin, `${path}/generate`, { courts: '2', start: '10:30', minutes: '15', rest: '20' }, path);
  assert.deepEqual(timing(), { ...saved, bout_courts: 2 });

  const pairs = () => db.prepare('SELECT blue_registration_id, red_registration_id FROM bouts ORDER BY id').all();
  const before = pairs();
  await post(admin, `${path}/schedule`, { courts: '1', start: '08:00', minutes: '20' }, path);
  assert.deepEqual(pairs(), before);
  assert.deepEqual(timing(), { ...saved, bout_courts: 1 });
  assert.deepEqual([...new Set(db.prepare('SELECT court FROM bouts').all().map((b) => b.court))], [1]);

  await post(admin, `${path}/schedule`, { courts: '0' }, path);
  assert.equal(timing().bout_courts, 1, 'out-of-range courts are refused');

  const page = (await admin.get(path)).text;
  assert.doesNotMatch(page, /name="(start|minutes|rest|p_minutes|p_rest)"/, 'the form asks for no times');
  const times = db.prepare('SELECT start_time FROM bouts WHERE start_time IS NOT NULL').all().map((b) => b.start_time);
  assert.ok(times.length > 0);
  await post(admin, `${path}/publish`, {}, path);
  const shown = [page, (await admin.get(`/competitions/${compId}/bouts`)).text];
  times.forEach((time) => shown.forEach((text) => assert.ok(!text.includes(`>${time}<`), `${time} is not shown`)));
});

test('rest time delays a fighter\'s next bout and divisions can be pinned to a day', async () => {
  const { db, app } = await setup();
  const { compId, admin } = await closedCompetitionWithFighters(db, app, [
    ['T', 'Alpha'], ['T', 'Bravo'], ['D', 'Charlie'], ['D', 'Delta'],
  ]);
  saveEventDates(db, compId, [`${EVENT_YEAR}-12-01`, `${EVENT_YEAR}-12-02`]);
  const path = `/admin/competitions/${compId}/bouts`;
  // Rest is no longer on any form; a competition drawn before keeps its own.
  db.prepare("UPDATE competitions SET bout_start = '10:00', bout_minutes = 15, bout_rest_minutes = 30 WHERE id = ?").run(compId);
  await post(admin, `${path}/generate`, { courts: '1' }, path);

  const times = () => db.prepare('SELECT start_time FROM bouts WHERE is_bye = 0 ORDER BY bout_number').all().map((b) => b.start_time);
  // The final waits for 30 minutes after the second semifinal ends at 10:30.
  assert.deepEqual(times(), ['10:00', '10:15', '11:00']);

  await post(admin, `${path}/schedule`, { courts: '1', rest: '0' }, path);
  assert.equal(db.prepare('SELECT bout_rest_minutes FROM competitions WHERE id = ?').get(compId).bout_rest_minutes, 30, 'rest can no longer be changed from a form');

  const page = await admin.get(path);
  const key = page.text.match(/name="day_([MF]-\d+-\d+-\d+)"/)[1];
  const pairs = db.prepare('SELECT blue_registration_id, red_registration_id FROM bouts ORDER BY id').all();
  await post(admin, `${path}/days`, { [`day_${key}`]: '2', 'day_M-999-1-1': '1' }, path);
  assert.deepEqual([...new Set(db.prepare('SELECT day FROM bouts').all().map((b) => b.day))], [2]);
  assert.deepEqual(db.prepare('SELECT blue_registration_id, red_registration_id FROM bouts ORDER BY id').all(), pairs, 'the draw is unchanged');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM division_days').get().n, 1, 'unknown divisions are ignored');

  // A redraw keeps the chosen day.
  await post(admin, `${path}/generate`, { courts: '1' }, path);
  assert.deepEqual([...new Set(db.prepare('SELECT day FROM bouts').all().map((b) => b.day))], [2]);

  await post(admin, `${path}/days`, { [`day_${key}`]: '' }, path);
  assert.deepEqual([...new Set(db.prepare('SELECT day FROM bouts').all().map((b) => b.day))], [1]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM division_days').get().n, 0);
});

test('schedule migration clears old draws and keeps competitions', () => {
  const db = openDb(':memory:');
  const compId = createCompetition(db, {
    name: 'Old', event_date: '2030-01-01', registration_deadline: '2029-01-01', venue: 'Hall', description: 'Details.',
  });
  const [age] = db.prepare('SELECT id FROM age_groups').all();
  const [belt] = db.prepare('SELECT id FROM belt_groups').all();
  const [weight] = db.prepare('SELECT id FROM weight_classes').all();
  db.prepare(
    `INSERT INTO bouts (competition_id, gender, age_group_id, belt_group_id, weight_class_id, round, total_rounds, position)
     VALUES (?, 'M', ?, ?, ?, 1, 1, 0)`
  ).run(compId, age.id, belt.id, weight.id);
  db.pragma('user_version = 1');

  migrate(db);

  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bouts').get().n, 0);
  assert.equal(db.prepare('SELECT bout_courts FROM competitions WHERE id = ?').get(compId).bout_courts, 2);
  assert.equal(db.pragma('user_version', { simple: true }), 55);
});

test('admin creates a club, a coach applies, and only approval unlocks athlete registration', async () => {
  const { db, app } = await setup();
  const admin = await login(app, 'admin@test.test');
  await post(admin, '/admin/clubs', { name: 'Tigers', affiliate_email: 'tigers@club.test', whatsapp: '+63 917 123 4567' }, '/admin/clubs');
  const club = db.prepare("SELECT id FROM clubs WHERE name = 'Tigers'").get();
  assert.ok(club);

  const coach = await signUpCoach(app, 'coach@test.test');
  assert.equal((await coach.get('/club')).headers.location, '/coach');

  await post(coach, '/coach/apply', { club_id: String(club.id) }, '/coach');
  assert.match((await coach.get('/coach')).text, /Waiting for approval/);
  assert.equal((await coach.get('/club')).headers.location, '/coach', 'pending coaches stay locked out');
  assert.equal(db.prepare('SELECT club_id FROM users WHERE email = ?').get('coach@test.test').club_id, null);

  const application = db.prepare('SELECT id FROM club_applications').get();
  assert.match((await admin.get('/admin/clubs')).text, /coach@test\.test/);
  await post(admin, `/admin/clubs/applications/${application.id}/approve`, {}, '/admin/clubs');

  assert.equal((await coach.get('/club')).status, 200);
  await addFighter(coach, { date_of_birth: JUNIOR_DOB });
  assert.equal(db.prepare('SELECT club_id FROM fighters').get().club_id, club.id);
});

test('a rejected coach sees why and can apply again', async () => {
  const { db, app } = await setup();
  const clubId = createClub(db, { name: 'Tigers', city: 'Manila' });
  const admin = await login(app, 'admin@test.test');
  const coach = await signUpCoach(app, 'coach@test.test');
  await post(coach, '/coach/apply', { club_id: String(clubId) }, '/coach');
  const { id } = db.prepare('SELECT id FROM club_applications').get();

  await post(admin, `/admin/clubs/applications/${id}/reject`, {}, '/admin/clubs');
  assert.equal(db.prepare('SELECT status FROM club_applications').get().status, 'pending', 'a reason is required');

  await post(admin, `/admin/clubs/applications/${id}/reject`, { note: 'Not on our staff list' }, '/admin/clubs');
  assert.match((await coach.get('/coach')).text, /Not on our staff list/);
  assert.equal((await coach.get('/club')).status, 302);

  await post(coach, '/coach/apply', { club_id: String(clubId) }, '/coach');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM club_applications WHERE status = 'pending'").get().n, 1);
});

test('a coach has one open application and cannot create clubs or approve themselves', async () => {
  const { db, app } = await setup();
  const clubId = createClub(db, { name: 'Tigers', city: 'Manila' });
  const coach = await signUpCoach(app, 'coach@test.test');
  await post(coach, '/coach/apply', { club_id: String(clubId) }, '/coach');
  await post(coach, '/coach/apply', { club_id: String(clubId) }, '/coach');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM club_applications').get().n, 1);

  const { id } = db.prepare('SELECT id FROM club_applications').get();
  assert.equal((await post(coach, `/admin/clubs/applications/${id}/approve`, {}, '/coach')).status, 403);
  assert.equal((await post(coach, '/admin/clubs', { name: 'Mine', city: 'X' }, '/coach')).status, 403);
  assert.equal((await coach.get('/admin/clubs')).status, 403);
  assert.equal(db.prepare('SELECT club_id FROM users WHERE email = ?').get('coach@test.test').club_id, null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM clubs').get().n, 1);
});

test('removing a coach locks them out but the club keeps its fighters', async () => {
  const { db, app } = await setup();
  const coach = await signUpClub(app, 'Tigers', 'coach@test.test');
  await addFighter(coach, { date_of_birth: JUNIOR_DOB });
  const admin = await login(app, 'admin@test.test');
  const { id } = db.prepare('SELECT id FROM users WHERE email = ?').get('coach@test.test');

  const clubId = db.prepare('SELECT id FROM clubs').get().id;
  await post(admin, `/admin/clubs/${clubId}/delete`, {}, '/admin/clubs');
  assert.ok(db.prepare('SELECT 1 FROM clubs WHERE id = ?').get(clubId), 'clubs in use are not deleted');

  await post(admin, `/admin/clubs/coaches/${id}/remove`, {}, '/admin/clubs');
  assert.equal((await coach.get('/club')).headers.location, '/coach');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM fighters').get().n, 1);
});

test('registration closes by itself when the date and time pass', async () => {
  const { db, app } = await setup();
  const now = new Date();
  const todayText = now.toLocaleDateString('en-CA');
  const earlier = openCompetition(db, { registration_deadline: todayText, registration_deadline_time: '00:00' });
  const later = openCompetition(db);
  // Only a run in the first minute after midnight could see this as still open.
  await request(app).get('/');
  const status = (id) => db.prepare('SELECT status FROM competitions WHERE id = ?').get(id).status;
  if (now.getHours() !== 0 || now.getMinutes() !== 0) assert.equal(status(earlier), 'closed');
  assert.equal(status(later), 'open');
});

test('a passed deadline blocks reopening until the admin sets a later one', async () => {
  const { db, app } = await setup();
  const compId = openCompetition(db, { registration_deadline: '2020-01-01', event_date: `${EVENT_YEAR}-12-01` });
  const admin = await login(app, 'admin@test.test');
  const status = () => db.prepare('SELECT status FROM competitions WHERE id = ?').get(compId).status;
  assert.equal(status(), 'closed');

  await post(admin, `/admin/competitions/${compId}/status`, { status: 'open' }, '/admin');
  assert.equal(status(), 'closed');

  await post(
    admin,
    `/admin/competitions/${compId}`,
    {
      name: 'Open', venue: 'Hall', description: 'Details.', event_dates: `${EVENT_YEAR}-12-01`,
      registration_deadline: `${EVENT_YEAR}-11-01`, registration_deadline_time: '17:30',
    },
    `/admin/competitions/${compId}/edit`
  );
  await post(admin, `/admin/competitions/${compId}/status`, { status: 'open' }, '/admin');
  assert.equal(status(), 'open');
  assert.match((await request(app).get('/')).text, /17:30/);
});

test('deadline helpers report what is left', () => {
  const at = (ms) => {
    const d = new Date(Date.now() + ms);
    const pad = (n) => String(n).padStart(2, '0');
    return {
      registration_deadline: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
      registration_deadline_time: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
    };
  };
  const hour = 3600000;
  // Deadlines are whole minutes, so pad by one: run in a minute's last second,
  // an unpadded deadline lands just short of the mark and rounds down.
  const minute = 60000;
  assert.equal(timeLeft(at(5 * 24 * hour + minute)), '5 days left');
  assert.equal(timeLeft(at(5 * hour + minute)), '5 hours left');
  assert.equal(timeLeft(at(10 * 60000)), 'Closing soon');
  assert.equal(deadlinePassed(at(hour)), false);
  assert.equal(deadlinePassed(at(-2 * 60000)), true);
});

test('migrating old club accounts keeps logins and fighters and approves each coach', () => {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE clubs (id INTEGER PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE, coach_name TEXT NOT NULL,
      phone TEXT NOT NULL, city TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL COLLATE NOCASE UNIQUE, password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin', 'club')), club_id INTEGER REFERENCES clubs(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL DEFAULT (datetime('now')));
    INSERT INTO clubs (id, name, coach_name, phone, city) VALUES (1, 'Tigers', 'Coach Ana', '555', 'Manila');
    INSERT INTO users (id, email, password_hash, role, club_id) VALUES (1, 'a@test.test', 'hash1', 'admin', NULL);
    INSERT INTO users (id, email, password_hash, role, club_id) VALUES (2, 'c@test.test', 'hash2', 'club', 1);
  `);
  db.pragma('user_version = 2');

  initialise(db);

  const coach = db.prepare('SELECT * FROM users WHERE id = 2').get();
  assert.equal(coach.role, 'coach');
  assert.equal(coach.full_name, 'Coach Ana');
  assert.equal(coach.phone, '555');
  assert.equal(coach.password_hash, 'hash2');
  assert.equal(coach.club_id, 1);
  assert.equal(db.prepare('SELECT role FROM users WHERE id = 1').get().role, 'admin');
  const application = db.prepare('SELECT * FROM club_applications').all();
  assert.equal(application.length, 1);
  assert.equal(application[0].status, 'approved');
  const clubColumns = db.pragma('table_info(clubs)').map((c) => c.name);
  assert.ok(!clubColumns.includes('coach_name'));
  assert.equal(db.pragma('foreign_key_check').length, 0);
  assert.equal(db.pragma('user_version', { simple: true }), 55);
});

test('a fighter alone in a division has no bout number', async () => {
  const { db, app } = await setup();
  const { compId, admin } = await closedCompetitionWithFighters(db, app, [['T', 'Alpha']]);
  const path = `/admin/competitions/${compId}/bouts`;
  await post(admin, `${path}/generate`, {}, path);
  const [row] = db.prepare('SELECT * FROM bouts').all();
  assert.equal(row.bout_number, null);
  assert.match((await admin.get(path)).text, /No opponent/);
});

test('the belt migration converts old ranks and moves registrations', () => {
  const db = openDb(':memory:');
  db.pragma('user_version = 0');
  const compId = db
    .prepare("INSERT INTO competitions (name, event_date, registration_deadline, venue) VALUES ('Old', '2030-01-01', '2029-01-01', 'Hall')")
    .run().lastInsertRowid;
  const age = db.prepare("INSERT INTO age_groups (competition_id, name, min_age, max_age) VALUES (?, 'A', 1, 99)").run(compId).lastInsertRowid;
  const weight = db.prepare("INSERT INTO weight_classes (competition_id, age_group_id, gender, label, max_kg) VALUES (?, ?, 'F', '+1 kg', NULL)").run(compId, age).lastInsertRowid;
  const oldBelt = db.prepare("INSERT INTO belt_groups (competition_id, name, min_rank, max_rank) VALUES (?, 'Old group', 1, 9)").run(compId).lastInsertRowid;
  const club = db.prepare("INSERT INTO clubs (name, city) VALUES ('C', 'C')").run().lastInsertRowid;

  const addOld = (name, rank) => {
    const fighter = db
      .prepare("INSERT INTO fighters (club_id, first_name, last_name, gender, date_of_birth, belt_rank) VALUES (?, ?, 'X', 'F', '2010-01-01', ?)")
      .run(club, name, rank).lastInsertRowid;
    db.prepare(
      `INSERT INTO registrations (competition_id, fighter_id, club_id, age_at_event, age_group_id, belt_group_id, weight_class_id)
       VALUES (?, ?, ?, 20, ?, ?, ?)`
    ).run(compId, fighter, club, age, oldBelt, weight);
  };
  [['White', 1], ['Blue', 5], ['Purple', 6], ['Red', 8], ['Black', 9]].forEach(([n, r]) => addOld(n, r));

  migrate(db);

  const placed = db
    .prepare(
      `SELECT f.first_name AS name, f.belt_rank AS rank, b.name AS grp FROM registrations r
       JOIN fighters f ON f.id = r.fighter_id JOIN belt_groups b ON b.id = r.belt_group_id ORDER BY f.id`
    )
    .all();
  assert.deepEqual(placed, [
    { name: 'White', rank: 4, grp: 'Blue Belt' },
    { name: 'Blue', rank: 4, grp: 'Blue Belt' },
    { name: 'Purple', rank: 5, grp: 'Red Belt' },
    { name: 'Red', rank: 5, grp: 'Red Belt' },
    { name: 'Black', rank: 7, grp: 'Black Belt' },
  ]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM belt_groups WHERE competition_id = ?').get(compId).n, 6);
  // Poom shares Black's group where clubs have entered, and the new lower belts stay out.
  assert.deepEqual(db.prepare('SELECT name, min_rank, max_rank, no_kyorugi, no_poomsae FROM belt_groups WHERE competition_id = ? ORDER BY min_rank').raw().all(compId), [
    ['White Belt', 1, 1, 1, 1], ['Yellow Belt', 2, 2, 1, 1], ['Green Belt', 3, 3, 1, 1], ['Blue Belt', 4, 4, 0, 0], ['Red Belt', 5, 5, 0, 0], ['Black Belt', 6, 7, 0, 0],
  ]);

  // Running again must not convert anything a second time.
  migrate(db);
  assert.equal(db.prepare("SELECT belt_rank FROM fighters WHERE first_name = 'Black'").get().belt_rank, 7);
});

test('a competition can run over two separate weekends', async () => {
  const { db, app } = await setup();
  const admin = await login(app, 'admin@test.test');
  const y = EVENT_YEAR;
  await post(
    admin,
    '/admin/competitions',
    {
      name: 'Two Weekends', venue: 'Hall', description: 'Details.', status: 'draft',
      // Out of order, with a duplicate and a blank box, as a form could send them.
      event_dates: [`${y}-02-13`, `${y}-02-06`, `${y}-02-07`, `${y}-02-14`, `${y}-02-07`, ''],
      registration_deadline: `${y}-01-20`, registration_deadline_time: '17:00',
    },
    '/admin/competitions/new'
  );
  const competition = db.prepare("SELECT * FROM competitions WHERE name = 'Two Weekends'").get();
  assert.equal(competition.event_date, `${y}-02-06`);
  assert.deepEqual(getEventDates(db, competition.id), [`${y}-02-06`, `${y}-02-07`, `${y}-02-13`, `${y}-02-14`]);

  saveCompetitionLogo(db, competition.id, { data: CARD_PNG, contentType: 'image/png' });
  await post(admin, `/admin/competitions/${competition.id}/status`, { status: 'open' }, '/admin');
  assert.match((await request(app).get('/')).text, new RegExp(`6-7 &amp; 13-14 Feb ${y}`));
  assert.match((await request(app).get(`/competitions/${competition.id}`)).text, new RegExp(`6-7 &amp; 13-14 Feb ${y}`));
});

test('event date validation needs one valid date, before which the deadline falls', async () => {
  const { db, app } = await setup();
  const admin = await login(app, 'admin@test.test');
  const y = EVENT_YEAR;
  const base = { name: 'Bad', venue: 'Hall', description: 'Details.', registration_deadline: `${y}-01-01`, registration_deadline_time: '17:00' };
  const form = '/admin/competitions/new';
  const count = () => db.prepare('SELECT COUNT(*) AS n FROM competitions').get().n;

  assert.equal((await post(admin, '/admin/competitions', { ...base, event_dates: '' }, form)).status, 400);
  assert.equal((await post(admin, '/admin/competitions', { ...base, event_dates: `${y}-02-30` }, form)).status, 400);
  assert.equal((await post(admin, '/admin/competitions', { ...base, registration_deadline: `${y}-03-01`, event_dates: `${y}-02-01` }, form)).status, 400);
  assert.equal(count(), 0);
});

test('after entries, later days can change but the first day cannot', async () => {
  const { db, app } = await setup();
  const compId = openCompetition(db);
  const club = await signUpClub(app, 'Tigers', 'tigers@test.test');
  await addFighter(club, { date_of_birth: JUNIOR_DOB });
  const fighter = db.prepare('SELECT * FROM fighters').get();
  const entry = `/club/competitions/${compId}`;
  await post(club, `${entry}/enter`, { fighter_ids: String(fighter.id), ...weightField(db, fighter, 50) }, entry);

  const admin = await login(app, 'admin@test.test');
  const edit = `/admin/competitions/${compId}`;
  const first = `${EVENT_YEAR}-12-01`;
  const base = { name: 'Open', venue: 'Hall', description: 'Details.', registration_deadline: `${EVENT_YEAR}-11-01`, registration_deadline_time: '17:00' };

  await post(admin, edit, { ...base, event_dates: `${EVENT_YEAR}-12-08` }, `${edit}/edit`);
  assert.deepEqual(getEventDates(db, compId), [first, `${EVENT_YEAR}-12-08`]);

  const earlier = await post(admin, edit, { ...base, event_dates: `${EVENT_YEAR}-11-20` }, `${edit}/edit`);
  assert.equal(earlier.status, 400);
  assert.deepEqual(getEventDates(db, compId), [first, `${EVENT_YEAR}-12-08`]);

  await post(admin, edit, base, `${edit}/edit`);
  assert.deepEqual(getEventDates(db, compId), [first]);
});

test('bouts are spread across the event days and move when days change', async () => {
  const { db, app } = await setup();
  const compId = openCompetition(db);
  const club = await signUpClub(app, 'Tigers', 'tigers@test.test');
  const other = await signUpClub(app, 'Dragons', 'dragons@test.test');
  const form = `/club/competitions/${compId}`;
  const enter = async (agent, gender, weight) => {
    await addFighter(agent, { gender, date_of_birth: JUNIOR_DOB });
    const fighter = db.prepare('SELECT id FROM fighters ORDER BY id DESC').get();
    await post(agent, `${form}/enter`, { fighter_ids: String(fighter.id), ...weightField(db, fighter, String(weight)) }, form);
  };
  await enter(club, 'M', 50);
  await enter(other, 'M', 50);
  await enter(club, 'F', 50);
  await enter(other, 'F', 50);
  db.prepare("UPDATE registrations SET status = 'approved'").run();
  db.prepare("UPDATE competitions SET status = 'closed' WHERE id = ?").run(compId);

  const admin = await login(app, 'admin@test.test');
  const path = `/admin/competitions/${compId}/bouts`;
  await post(admin, `${path}/generate`, {}, path);
  const days = () => db.prepare('SELECT DISTINCT day FROM bouts ORDER BY day').all().map((b) => b.day);
  const pairs = () => db.prepare('SELECT blue_registration_id, red_registration_id FROM bouts ORDER BY id').all();
  assert.deepEqual(days(), [1]);
  const before = pairs();

  await post(
    admin,
    `/admin/competitions/${compId}`,
    {
      name: 'Open', venue: 'Hall', description: 'Details.', registration_deadline: `${EVENT_YEAR}-11-01`, registration_deadline_time: '17:00',
      event_dates: `${EVENT_YEAR}-12-08`,
    },
    `/admin/competitions/${compId}/edit`
  );
  assert.deepEqual(days(), [1, 2]);
  assert.deepEqual(pairs(), before, 'changing days keeps the draw');
  assert.match((await admin.get(path)).text, /2 \(\w{3} 8 Dec\)/);
});

test('migration turns a day count into consecutive dates', () => {
  const db = openDb(':memory:');
  db.exec('ALTER TABLE competitions ADD COLUMN bout_days INTEGER NOT NULL DEFAULT 1');
  db.prepare(
    "INSERT INTO competitions (name, event_date, registration_deadline, venue, bout_days) VALUES ('Old', '2030-01-30', '2030-01-01', 'Hall', 3)"
  ).run();
  db.pragma('user_version = 3');

  migrate(db);

  const { id } = db.prepare('SELECT id FROM competitions').get();
  assert.deepEqual(getEventDates(db, id), ['2030-01-30', '2030-01-31', '2030-02-01']);
  assert.ok(!db.pragma('table_info(competitions)').some((c) => c.name === 'bout_days'));
  assert.equal(db.pragma('user_version', { simple: true }), 55);
});

const tokenIn = (message) => message.text.match(/reset-password\/([0-9a-f]{64})/)[1];

test('password reset changes the password once and logs out old sessions', async () => {
  const { db, app, mailer } = await setup();
  const old = await login(app, 'admin@test.test');
  assert.equal((await old.get('/admin')).status, 200);

  const visitor = request.agent(app);
  const res = await post(visitor, '/forgot-password', { email: 'ADMIN@test.test' }, '/forgot-password');
  assert.match(res.text, /If that email has an account/);
  assert.equal(mailer.sent.length, 1);
  assert.equal(mailer.sent[0].to, 'admin@test.test');
  assert.match(mailer.sent[0].text, /https:\/\/gms\.test\/reset-password\//, 'links use the configured address');
  const token = tokenIn(mailer.sent[0]);
  assert.ok(!db.prepare('SELECT token_hash FROM password_resets').get().token_hash.includes(token), 'only a hash is stored');

  const path = `/reset-password/${token}`;
  const short = await post(visitor, path, { password: 'short' }, path);
  assert.equal(short.status, 400);

  const done = await post(visitor, path, { password: 'a-brand-new-password' }, path);
  assert.equal(done.headers.location, '/login');

  assert.equal((await old.get('/admin')).status, 302, 'existing sessions are logged out');
  const again = request.agent(app);
  assert.equal((await post(again, '/login', { email: 'admin@test.test', password: PASSWORD }, '/login')).status, 401);
  assert.equal((await post(again, '/login', { email: 'admin@test.test', password: 'a-brand-new-password' }, '/login')).status, 302);

  assert.equal((await request(app).get(path)).status, 400, 'a link works only once');
});

test('password reset does not reveal accounts, and links expire', async () => {
  const { db, app, mailer } = await setup();
  const visitor = request.agent(app);
  const known = await post(visitor, '/forgot-password', { email: 'admin@test.test' }, '/forgot-password');
  const unknown = await post(visitor, '/forgot-password', { email: 'nobody@test.test' }, '/forgot-password');
  assert.equal(known.status, unknown.status);
  assert.match(unknown.text, /If that email has an account/);
  assert.equal(mailer.sent.length, 1, 'no email for unknown addresses');

  await post(visitor, '/forgot-password', { email: 'admin@test.test' }, '/forgot-password');
  assert.equal(mailer.sent.length, 1, 'repeat requests within minutes send nothing more');

  const { id } = db.prepare('SELECT id FROM users').get();
  db.prepare('DELETE FROM password_resets').run();
  const stale = createPasswordReset(db, id, Date.now() - 2 * 3600000);
  assert.ok(stale);
  assert.equal((await request(app).get(`/reset-password/${stale}`)).status, 400);
  assert.equal((await request(app).get('/reset-password/not-a-token')).status, 404);
});

test('coach application decisions and registration decisions send email', async () => {
  const { db, app, mailer } = await setup();
  const clubId = createClub(db, { name: 'Tigers', city: 'Manila' });
  const admin = await login(app, 'admin@test.test');
  const coach = await signUpCoach(app, 'coach@test.test');
  const sentTo = (address) => mailer.sent.filter((m) => m.to === address).map((m) => m.subject);

  await post(coach, '/coach/apply', { club_id: String(clubId) }, '/coach');
  assert.deepEqual(sentTo('admin@test.test'), ['Coach application: Tigers']);

  const application = db.prepare('SELECT id FROM club_applications').get();
  await post(admin, `/admin/clubs/applications/${application.id}/approve`, {}, '/admin/clubs');
  assert.deepEqual(sentTo('coach@test.test'), ["You're approved for Tigers"]);

  const compId = openCompetition(db);
  await addFighter(coach, { date_of_birth: JUNIOR_DOB });
  const fighter = db.prepare('SELECT * FROM fighters').get();
  const form = `/club/competitions/${compId}`;
  await post(coach, `/club/competitions/${compId}/enter`, { fighter_ids: String(fighter.id), ...weightField(db, fighter, 50) }, form);
  const reg = db.prepare('SELECT id FROM registrations').get();
  const review = `/admin/competitions/${compId}/registrations`;

  await post(admin, `/admin/competitions/${compId}/registrations/review`, { single: `rejected:${reg.id}`, [`note_${reg.id}`]: 'Wrong belt' }, review);
  const rejected = mailer.sent[mailer.sent.length - 1];
  assert.equal(rejected.subject, 'Registrations rejected: Open');
  assert.match(rejected.text, /Reyes: Wrong belt/);

  const before = mailer.sent.length;
  checkCards(db); // These approvals aren't about cards; the card checks have their own tests.
  await post(admin, `/admin/competitions/${compId}/registrations/review`, { single: `approved:${reg.id}` }, review);
  assert.equal(mailer.sent.length, before + 1);
  await post(admin, `/admin/competitions/${compId}/registrations/review`, { single: `approved:${reg.id}` }, review);
  assert.equal(mailer.sent.length, before + 1, 'no email when nothing changed');
});

test('coaches and admins see their notifications, even with the email turned off', async () => {
  const { db, app } = await setup();
  const clubId = createClub(db, { name: 'Tigers', city: 'Manila' });
  const admin = await login(app, 'admin@test.test');
  const coach = await signUpCoach(app, 'coach@test.test');
  db.prepare(`UPDATE users SET email_opt_out = '["decisions"]' WHERE email = 'coach@test.test'`).run();

  await post(coach, '/coach/apply', { club_id: String(clubId) }, '/coach');
  let page = await admin.get('/admin');
  assert.match(page.text, /Notifications<span class="nav-count">1</, 'admins see an unread count');
  page = await admin.get('/notifications');
  assert.match(page.text, /class="unread"[\s\S]*has applied to join Tigers/);
  assert.doesNotMatch(page.text, /class="nav-count"/, 'opening the page marks them read');
  assert.doesNotMatch((await admin.get('/notifications')).text, /class="unread"/);

  const application = db.prepare('SELECT id FROM club_applications').get();
  await post(admin, `/admin/clubs/applications/${application.id}/approve`, {}, '/admin/clubs');
  const compId = openCompetition(db);
  await addFighter(coach, { date_of_birth: JUNIOR_DOB });
  const fighter = db.prepare('SELECT * FROM fighters').get();
  await post(coach, `/club/competitions/${compId}/enter`, { fighter_ids: String(fighter.id), ...weightField(db, fighter, 50) }, `/club/competitions/${compId}`);
  const reg = db.prepare('SELECT id FROM registrations').get();
  checkCards(db); // These approvals aren't about cards; the card checks have their own tests.
  await post(admin, `/admin/competitions/${compId}/registrations/review`, { single: `approved:${reg.id}` }, `/admin/competitions/${compId}/registrations`);

  page = await coach.get('/notifications');
  assert.match(page.text, /1 registration for Open approved: [^<]*Reyes/, 'in-app notices ignore email opt-outs');
  assert.match(page.text, /You&#39;re approved as a coach for Tigers/);
  assert.equal((await request(app).get('/notifications')).status, 302, 'visitors are sent to log in');
});

test('notifications reach open pages live, without a reload', async () => {
  const http = require('http');
  const { addNotifications } = require('../src/services');
  const { db, app } = await setup();
  const clubId = createClub(db, { name: 'Tigers', city: 'Manila' });
  const admin = await login(app, 'admin@test.test');
  const coach = await signUpCoach(app, 'coach@test.test');
  const adminId = db.prepare("SELECT id FROM users WHERE email = 'admin@test.test'").get().id;

  // A logged-in session cookie for the raw stream.
  const browser = request.agent(app);
  const token = await csrfFrom(browser, '/login');
  const signIn = await browser.post('/login').type('form').send({ _csrf: token, email: 'admin@test.test', password: PASSWORD });
  const cookie = signIn.headers['set-cookie'].map((c) => c.split(';')[0]).join('; ');

  const server = app.listen(0);
  const { port } = server.address();
  let received = '';
  const stream = await new Promise((resolve, reject) => {
    const req = http.get({ port, path: '/notifications/events', headers: { Cookie: cookie } }, (res) => {
      assert.equal(res.statusCode, 200);
      assert.match(res.headers['content-type'], /^text\/event-stream/);
      res.setEncoding('utf8');
      res.on('data', (chunk) => { received += chunk; });
      resolve(req);
    });
    req.on('error', reject);
  });
  const waitFor = async (pattern) => {
    for (let i = 0; i < 50 && !pattern.test(received); i += 1) await new Promise((r) => setTimeout(r, 50));
    return pattern.test(received);
  };
  try {
    assert.ok(await waitFor(/event: unread\ndata: 0\n/), 'the stream opens with the current count');

    received = '';
    await post(coach, '/coach/apply', { club_id: String(clubId) }, '/coach');
    assert.ok(await waitFor(/event: unread\ndata: 1\n/), 'a new notice reaches the open page at once');

    received = '';
    await admin.get('/notifications');
    assert.ok(await waitFor(/event: unread\ndata: 0\n/), 'reading them clears the badge in other tabs');

    // Someone else's notices don't reach this stream.
    received = '';
    const coachId = db.prepare("SELECT id FROM users WHERE email = 'coach@test.test'").get().id;
    addNotifications(db, [coachId], 'For the coach only');
    await new Promise((r) => setTimeout(r, 500));
    assert.doesNotMatch(received, /event: unread/);
    addNotifications(db, [adminId], 'For the admin');
    assert.ok(await waitFor(/event: unread\ndata: 1\n/));
  } finally {
    stream.destroy();
    server.close();
  }

  const anonymous = await new Promise((resolve) => {
    const s = app.listen(0);
    const visit = http.get({ port: s.address().port, path: '/notifications/events' }, (res) => { resolve(res.statusCode); visit.destroy(); s.close(); });
  });
  assert.equal(anonymous, 302, 'visitors get no stream');
});

test('deadline reminders go out once, only inside the 3-day window, and again after a new deadline', async () => {
  const { db, app, mailer } = await setup();
  await signUpClub(app, 'Tigers', 'tigers@test.test');
  await signUpCoach(app, 'waiting@test.test');
  const dateIn = (days) => new Date(Date.now() + days * 86400000).toLocaleDateString('en-CA');
  const near = openCompetition(db, { name: 'Near', registration_deadline: dateIn(2) });
  openCompetition(db, { name: 'Far', registration_deadline: dateIn(30) });
  const ctx = { db, mailer, publicUrl: 'https://gms.test' };

  assert.equal(await sendDeadlineReminders(ctx), 1);
  assert.deepEqual(mailer.sent.map((m) => m.to), ['tigers@test.test'], 'only coaches in a club are reminded');
  assert.match(mailer.sent[0].subject, /Near/);
  assert.equal(await sendDeadlineReminders(ctx), 0, 'each competition is reminded once');

  const admin = await login(app, 'admin@test.test');
  await post(
    admin,
    `/admin/competitions/${near}`,
    { name: 'Near', venue: 'Hall', description: 'Details.', event_dates: `${EVENT_YEAR}-12-01`, registration_deadline: dateIn(1), registration_deadline_time: '12:00' },
    `/admin/competitions/${near}/edit`
  );
  assert.equal(await sendDeadlineReminders(ctx), 1);
});

async function publishedFour(db, app) {
  const made = await closedCompetitionWithFighters(db, app, [['T', 'Alpha'], ['T', 'Bravo'], ['D', 'Charlie'], ['D', 'Delta']]);
  const path = `/admin/competitions/${made.compId}/bouts`;
  await post(made.admin, `${path}/generate`, {}, path);
  return { ...made, path, results: `/admin/competitions/${made.compId}/results` };
}

const realBouts = (db) => db.prepare('SELECT * FROM bouts WHERE is_bye = 0 ORDER BY round, position').all();

test('winners advance, and results can be undone only from the latest bout back', async () => {
  const { db, app } = await setup();
  const { admin, results, compId } = await publishedFour(db, app);
  const [semiA, semiB, final] = realBouts(db);
  const record = (bout, winner) => post(admin, `${results}/${bout.id}`, { winner }, results);
  const clear = (bout) => post(admin, `${results}/${bout.id}`, { action: 'clear' }, results);
  const row = (bout) => db.prepare('SELECT * FROM bouts WHERE id = ?').get(bout.id);

  await record(final, 'blue');
  assert.equal(row(final).winner_registration_id, null, 'a bout without both fighters is refused');

  await record(semiA, 'red');
  assert.equal(row(final).blue_registration_id, semiA.red_registration_id);
  await record(semiA, 'blue');
  assert.equal(row(final).blue_registration_id, semiA.blue_registration_id, 'a winner can be changed before the next bout');

  await record(semiB, 'blue');
  assert.equal(row(final).red_registration_id, semiB.blue_registration_id);
  await record(final, 'red');
  assert.equal(row(final).winner_registration_id, semiB.blue_registration_id);

  await record(semiA, 'red');
  assert.equal(row(semiA).winner_registration_id, semiA.blue_registration_id, 'locked once the next bout has a result');
  await clear(semiA);
  assert.equal(row(semiA).winner_registration_id, semiA.blue_registration_id, 'undo is blocked too');

  await clear(final);
  await clear(semiA);
  assert.equal(row(final).blue_registration_id, null, 'undo removes the fighter from the next bout');

  const page = await admin.get(results);
  assert.match(page.text, /Winner of Bout/);
  assert.equal(db.prepare('SELECT status FROM competitions WHERE id = ?').get(compId).status, 'closed');
});

test('medals follow the final and semifinals, and a recorded draw cannot be replaced', async () => {
  const { db, app } = await setup();
  const { admin, results, path, compId } = await publishedFour(db, app);
  const [semiA, semiB, final] = realBouts(db);
  const clubOf = (regId) => db.prepare('SELECT c.name FROM registrations r JOIN clubs c ON c.id = r.club_id WHERE r.id = ?').get(regId).name;
  const sideOf = (bout, club) => (clubOf(bout.blue_registration_id) === club ? 'blue' : 'red');
  await post(admin, `${results}/${semiA.id}`, { winner: sideOf(semiA, 'Tigers') }, results);
  await post(admin, `${results}/${semiB.id}`, { winner: sideOf(semiB, 'Dragons') }, results);
  await post(admin, `${results}/${final.id}`, { winner: 'blue' }, results);

  const page = await admin.get(results);
  const cells = (name) => [...page.text.split(`<strong>${name}</strong>`)[1].matchAll(/medal-count">(\d+)</g)].slice(0, 3).map((m) => Number(m[1]));
  assert.deepEqual(cells('Tigers'), [1, 0, 1], 'gold, plus bronze for the losing semifinalist');
  assert.deepEqual(cells('Dragons'), [0, 1, 1], 'silver, plus bronze for the losing semifinalist');

  const pairs = () => db.prepare('SELECT blue_registration_id FROM bouts ORDER BY id').all();
  const before = pairs();
  await post(admin, `${path}/generate`, {}, path);
  await post(admin, `${path}/delete`, {}, path);
  assert.deepEqual(pairs(), before);

  await post(admin, `${results}/clear-all`, {}, results);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bouts WHERE winner_registration_id IS NOT NULL').get().n, 0);
  assert.equal(db.prepare('SELECT blue_registration_id AS id FROM bouts WHERE round = 2').get().id, null);
  await post(admin, `${path}/delete`, {}, path);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bouts WHERE competition_id = ?').get(compId).n, 0);
});

test('coaches see a bout list only once published, limited to their divisions', async () => {
  const { db, app, mailer } = await setup();
  const { admin, path, compId, club } = await publishedFour(db, app);
  const coachPage = `/club/competitions/${compId}/bouts`;
  assert.equal((await club.get(coachPage)).status, 404);
  assert.equal((await club.get(`${coachPage}.pdf`)).status, 404);

  const before = mailer.sent.length;
  await post(admin, `${path}/publish`, {}, path);
  assert.deepEqual(
    mailer.sent.slice(before).map((m) => m.to).sort(),
    ['dragons@test.test', 'tigers@test.test']
  );

  const page = await club.get(coachPage).redirects(1);
  assert.equal(page.status, 200);
  assert.match(page.text, /Your athletes/);
  assert.match(page.text, /Reyes|Alpha/);
  assert.match(page.text, /<td class="nowrap">Bout \d+<\/td>/);
  assert.doesNotMatch(page.text, /<td class="nowrap">\d\d:\d\d<\/td>/, 'no bout times');
  assert.equal((await club.get(`${coachPage}.pdf`)).headers['content-type'], 'application/pdf');
  assert.match((await club.get(`/club/competitions/${compId}`)).text, new RegExp(`href="/competitions/${compId}/bouts\\?club=mine">Our bouts`));

  // A club with no athletes in the draw sees none of its fighters.
  const other = await signUpClub(app, 'Phoenix', 'phoenix@test.test');
  const outsider = await other.get(coachPage).redirects(1);
  assert.ok(!outsider.text.includes('Alpha'));
  assert.equal((await other.get(`${coachPage}.pdf`)).status, 404);

  assert.equal((await request(app).get(coachPage)).status, 302, 'visitors must log in');
  assert.equal((await club.get(path)).status, 403, 'coaches cannot open the admin page');
  assert.equal((await post(club, `${path}/publish`, {}, coachPage)).status, 403);

  await post(admin, `${path}/generate`, {}, path);
  assert.equal((await club.get(coachPage)).status, 404, 'a redraw hides the list until published again');
});

test('coaches see where each athlete stands as results come in', async () => {
  const { db, app } = await setup();
  const { admin, path, results, compId, club } = await publishedFour(db, app);
  await post(admin, `${path}/publish`, {}, path);
  const [semiA, semiB, final] = realBouts(db);
  const tigersId = db.prepare("SELECT id FROM clubs WHERE name = 'Tigers'").get().id;
  const isTiger = (regId) => db.prepare('SELECT club_id FROM registrations WHERE id = ?').get(regId).club_id === tigersId;
  const side = (bout) => (isTiger(bout.blue_registration_id) ? 'blue' : 'red');

  await post(admin, `${results}/${semiA.id}`, { winner: side(semiA) }, results);
  await post(admin, `${results}/${semiB.id}`, { winner: side(semiB) }, results);
  await post(admin, `${results}/${final.id}`, { winner: 'blue' }, results);

  const page = await club.get(`/club/competitions/${compId}/bouts`).redirects(1);
  assert.match(page.text, /<td>Gold<\/td>/);
  assert.match(page.text, /<td>Silver<\/td>/);
  assert.match(page.text, /class="winner/);
});

test('the results migration removes declared weights and keeps registrations', () => {
  const db = openDb(':memory:');
  db.exec('ALTER TABLE registrations ADD COLUMN declared_weight_kg REAL');
  db.pragma('user_version = 4');
  migrate(db);
  assert.ok(!db.pragma('table_info(registrations)').some((c) => c.name === 'declared_weight_kg'));
  assert.equal(db.pragma('user_version', { simple: true }), 55);
});

test('athletes need the right document before they can enter', async () => {
  const { db, app } = await setup();
  const compId = openCompetition(db);
  const club = await signUpClub(app, 'Tigers', 'tigers@test.test');
  const form = `/club/competitions/${compId}`;
  const count = () => db.prepare('SELECT COUNT(*) AS n FROM registrations').get().n;

  const black = await addFighter(club, { date_of_birth: JUNIOR_DOB, belt_rank: '7' }, { withDocument: false });
  const blue = await addFighter(club, { date_of_birth: JUNIOR_DOB, belt_rank: '4', first_name: 'Bo' }, { withDocument: false });
  assert.match((await club.get(`/club/fighters/${black}/document`)).text, /needs a black belt certificate/);
  assert.match((await club.get(`/club/fighters/${blue}/document`)).text, /needs a grading card/);
  assert.match((await club.get(form)).text, /Upload black belt certificate first/);

  const fighter = { id: black };
  await post(club, `${form}/enter`, { fighter_ids: String(black), ...weightField(db, fighter, 50) }, form);
  assert.equal(count(), 0, 'no document, no entry');
  assert.match((await club.get(form)).text, /Upload their black belt certificate first/);

  await uploadDocument(club, black, CARD_PNG);
  assert.equal(db.prepare('SELECT doc_type FROM fighter_documents WHERE fighter_id = ?').get(black).doc_type, 'black_belt_certificate');
  await post(club, `${form}/enter`, { fighter_ids: String(black), ...weightField(db, fighter, 50) }, form);
  assert.equal(count(), 1);
  await uploadDocument(club, blue, CARD_PNG);
  assert.equal(db.prepare('SELECT doc_type FROM fighter_documents WHERE fighter_id = ?').get(blue).doc_type, 'grading_card');
});

test('uploads are checked by their contents and size', async () => {
  const { db, app } = await setup();
  const club = await signUpClub(app, 'Tigers', 'tigers@test.test');
  const id = await addFighter(club, {}, { withDocument: false });
  const stored = () => db.prepare('SELECT COUNT(*) AS n FROM fighter_documents').get().n;

  const script = await uploadDocument(club, id, Buffer.from('<script>alert(1)</script>padding'), 'card.png');
  assert.equal(script.status, 400);
  assert.match(script.text, /file type is not accepted/);

  const big = Buffer.concat([CARD_PNG, Buffer.alloc(5 * 1024 * 1024 + 1)]);
  const large = await uploadDocument(club, id, big);
  assert.equal(large.status, 400, 'an oversized file gets a message, not a CSRF error');
  assert.match(large.text, /over the 5 MB limit/);

  const path = `/club/fighters/${id}/document`;
  const token = await csrfFrom(club, path);
  const none = await club.post(path).field('_csrf', token);
  assert.equal(none.status, 400);
  assert.equal(stored(), 0);

  const pdf = await uploadDocument(club, id, Buffer.from('%PDF-1.7 a scanned certificate'), 'scan.pdf');
  assert.equal(pdf.status, 302);
  const served = await club.get(`${path}/file`);
  assert.equal(served.headers['content-type'], 'application/pdf');
  assert.match(served.headers['cache-control'], /no-store/);
  assert.equal(served.headers['x-content-type-options'], 'nosniff');

  const noToken = await club.post(path).attach('document', CARD_PNG, 'card.png');
  assert.equal(noToken.status, 403, 'uploads still need a CSRF token');
});

test('documents are private to the club and admins', async () => {
  const { db, app } = await setup();
  const tigers = await signUpClub(app, 'Tigers', 'tigers@test.test');
  const dragons = await signUpClub(app, 'Dragons', 'dragons@test.test');
  const id = await addFighter(tigers, {});
  const file = `/club/fighters/${id}/document/file`;

  assert.equal((await tigers.get(file)).status, 200);
  assert.equal((await dragons.get(file)).status, 404);
  assert.equal((await dragons.get(`/club/fighters/${id}/document`)).status, 404);
  assert.equal((await request(app).get(file)).status, 302);
  assert.equal((await tigers.get(`/admin/fighters/${id}/document`)).status, 403);
  assert.equal((await request(app).get(`/admin/fighters/${id}/document`)).status, 302);

  const other = await uploadDocument(dragons, id, CARD_PNG).catch(() => null);
  assert.ok(!other || other.status === 404 || other.status === 403);
  assert.equal(db.prepare('SELECT uploaded_by FROM fighter_documents').get().uploaded_by, db.prepare("SELECT id FROM users WHERE email = 'tigers@test.test'").get().id);

  const admin = await login(app, 'admin@test.test');
  const seen = await admin.get(`/admin/fighters/${id}/document`);
  assert.equal(seen.status, 200);
  assert.equal(seen.headers['content-type'], 'image/png');
});

test('an approved athlete keeps their document, and a belt change needs a new one', async () => {
  const { db, app } = await setup();
  const compId = openCompetition(db);
  const club = await signUpClub(app, 'Tigers', 'tigers@test.test');
  const id = await addFighter(club, { date_of_birth: JUNIOR_DOB, belt_rank: '4' });
  const form = `/club/competitions/${compId}`;

  await post(club, `/club/fighters/${id}`, { first_name: 'Ana', last_name: 'Reyes', gender: 'F', date_of_birth: JUNIOR_DOB, belt_rank: '5' }, `/club/fighters/${id}/edit`);
  assert.ok(db.prepare('SELECT 1 FROM fighter_documents').get(), 'blue to red both use a grading card');

  const toBlack = await post(club, `/club/fighters/${id}`, { first_name: 'Ana', last_name: 'Reyes', gender: 'F', date_of_birth: JUNIOR_DOB, belt_rank: '7' }, `/club/fighters/${id}/edit`);
  assert.equal(toBlack.headers.location, `/club/fighters/${id}/document`);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM fighter_documents').get().n, 0);

  await uploadDocument(club, id, CARD_PNG);
  await post(club, `${form}/enter`, { fighter_ids: String(id), ...weightField(db, { id }, 50) }, form);
  db.prepare("UPDATE registrations SET status = 'approved'").run();
  const before = db.prepare('SELECT uploaded_at, length(data) AS size FROM fighter_documents').get();
  const locked = await uploadDocument(club, id, Buffer.concat([CARD_PNG, Buffer.alloc(100)]));
  assert.equal(locked.status, 400);
  assert.deepEqual(db.prepare('SELECT uploaded_at, length(data) AS size FROM fighter_documents').get(), before);

  // Athletes approved before documents existed can still add theirs, once.
  db.prepare('DELETE FROM fighter_documents').run();
  assert.match((await club.get(`/club/fighters/${id}/document`)).text, /enctype="multipart\/form-data"/);
  assert.equal((await uploadDocument(club, id, CARD_PNG)).status, 302);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM fighter_documents').get().n, 1);
  assert.equal((await uploadDocument(club, id, CARD_PNG)).status, 400);
});

test('the admin review page links to each document', async () => {
  const { db, app } = await setup();
  const compId = openCompetition(db);
  const club = await signUpClub(app, 'Tigers', 'tigers@test.test');
  const id = await addFighter(club, { date_of_birth: JUNIOR_DOB });
  const form = `/club/competitions/${compId}`;
  await post(club, `${form}/enter`, { fighter_ids: String(id), ...weightField(db, { id }, 50) }, form);
  const admin = await login(app, 'admin@test.test');
  const review = `/admin/competitions/${compId}/registrations`;
  assert.match((await admin.get(review)).text, /Check black belt certificate/, 'an unchecked card links to Check cards');

  db.prepare('DELETE FROM fighter_documents').run();
  assert.match((await admin.get(review)).text, /No document/);
});

const logged = (db) => db.prepare('SELECT * FROM activity_log ORDER BY id').all();
const lastLog = (db) => db.prepare('SELECT * FROM activity_log ORDER BY id DESC').get();

test('the activity log records who made each decision', async () => {
  const { db, app } = await setup();
  const compId = openCompetition(db);
  const club = await signUpClub(app, 'Tigers', 'tigers@test.test');
  const id = await addFighter(club, { date_of_birth: JUNIOR_DOB });
  const form = `/club/competitions/${compId}`;
  await post(club, `${form}/enter`, { fighter_ids: String(id), ...weightField(db, { id }, 50) }, form);
  assert.equal(lastLog(db).action, 'registration.entered');
  assert.match(lastLog(db).actor, /tigers@test\.test/);
  assert.equal(lastLog(db).competition_id, compId);

  const admin = await login(app, 'admin@test.test');
  const review = `/admin/competitions/${compId}/registrations`;
  const reg = db.prepare('SELECT id FROM registrations').get();
  await post(admin, `${review}/review`, { single: `rejected:${reg.id}`, [`note_${reg.id}`]: 'Blurry certificate' }, review);
  const entry = lastLog(db);
  assert.equal(entry.action, 'registration.rejected');
  assert.equal(entry.actor, 'admin@test.test');
  assert.match(entry.summary, /Rejected Ana Reyes \(Tigers\).*Reason: Blurry certificate/);

  const before = logged(db).length;
  await post(admin, `${review}/review`, { single: `rejected:${reg.id}`, [`note_${reg.id}`]: 'Blurry certificate' }, review);
  assert.equal(logged(db).length, before, 'nothing is logged when nothing changed');

  const noisy = JSON.stringify(logged(db));
  assert.ok(!noisy.includes(JUNIOR_DOB), 'dates of birth are not logged');
  assert.ok(!noisy.includes(PASSWORD), 'passwords are not logged');
});

test('results, draws and automatic closing are logged', async () => {
  const { db, app } = await setup();
  const { admin, results, path } = await publishedFour(db, app);
  assert.equal(lastLog(db).action, 'bouts.generated');
  await post(admin, `${path}/generate`, {}, path);
  assert.equal(lastLog(db).action, 'bouts.redrawn');
  await post(admin, `${path}/publish`, {}, path);
  assert.equal(lastLog(db).action, 'bouts.published');

  const [semi] = realBouts(db);
  await post(admin, `${results}/${semi.id}`, { winner: 'blue' }, results);
  assert.equal(lastLog(db).action, 'result.recorded');
  assert.match(lastLog(db).summary, /won Bout 1 \(Day 1, Court \d\)/);
  await post(admin, `${results}/${semi.id}`, { winner: 'red' }, results);
  assert.match(lastLog(db).summary, /changed from/);
  await post(admin, `${results}/${semi.id}`, { action: 'clear' }, results);
  assert.equal(lastLog(db).action, 'result.cleared');
  assert.match(lastLog(db).summary, /The winner had been/);

  openCompetition(db, { name: 'Expired', registration_deadline: '2020-01-01' });
  await request(app).get('/');
  assert.equal(lastLog(db).action, 'competition.auto_closed');
  assert.equal(lastLog(db).actor, 'System');
  await request(app).get('/');
  assert.equal(logged(db).filter((e) => e.action === 'competition.auto_closed').length, 1, 'closing is logged once');
});

test('club, coach and account actions are logged', async () => {
  const { db, app, mailer } = await setup();
  const admin = await login(app, 'admin@test.test');
  await post(admin, '/admin/clubs', { name: 'Tigers', affiliate_email: 'tigers@club.test', whatsapp: '+63 917 123 4567' }, '/admin/clubs');
  // The club, then its own account (logged without its password).
  assert.deepEqual(db.prepare('SELECT action FROM activity_log ORDER BY id DESC LIMIT 2').all().map((r) => r.action), ['club.account_created', 'club.created']);

  const coach = await signUpCoach(app, 'coach@test.test');
  assert.deepEqual(db.prepare('SELECT action FROM activity_log ORDER BY id DESC LIMIT 3').all().map((r) => r.action), ['login.ok', 'account.email_confirmed', 'account.created']);
  const clubId = db.prepare('SELECT id FROM clubs').get().id;
  await post(coach, '/coach/apply', { club_id: String(clubId) }, '/coach');
  assert.equal(lastLog(db).action, 'coach.applied');

  const application = db.prepare('SELECT id FROM club_applications').get();
  await post(admin, `/admin/clubs/applications/${application.id}/approve`, {}, '/admin/clubs');
  assert.equal(lastLog(db).action, 'coach.approved');
  assert.match(lastLog(db).summary, /coach@test\.test.*Tigers/);

  const visitor = request.agent(app);
  await post(visitor, '/forgot-password', { email: 'coach@test.test' }, '/forgot-password');
  const reset = mailer.sent.find((m) => m.subject === 'Reset your password');
  const link = `/reset-password/${tokenIn(reset)}`;
  await post(visitor, link, { password: 'another-new-password' }, link);
  assert.equal(lastLog(db).action, 'account.password_reset');
  assert.match(lastLog(db).actor, /coach@test\.test/);
  assert.ok(!JSON.stringify(logged(db)).includes(tokenIn(reset)), 'reset tokens are not logged');
});

test('only admins can read the activity log, which filters and exports', async () => {
  const { db, app } = await setup();
  const first = openCompetition(db, { name: 'First' });
  openCompetition(db, { name: 'Second' });
  const club = await signUpClub(app, 'Tigers', 'tigers@test.test');
  const admin = await login(app, 'admin@test.test');
  await post(admin, `/admin/competitions/${first}/status`, { status: 'closed' }, '/admin');

  assert.equal((await club.get('/admin/activity')).status, 403);
  assert.equal((await club.get('/admin/activity.csv')).status, 403);
  assert.equal((await request(app).get('/admin/activity')).status, 302);

  const all = await admin.get('/admin/activity');
  assert.match(all.text, /Closed registration for First/);
  assert.match((await admin.get('/admin/activity?category=competition')).text, /Closed registration/);
  assert.ok(!(await admin.get('/admin/activity?category=club')).text.includes('Closed registration'));
  assert.ok((await admin.get(`/admin/activity?competition=${first}`)).text.includes('Closed registration'));
  assert.ok(!(await admin.get(`/admin/activity?competition=${first + 1}`)).text.includes('Closed registration'));
  assert.equal((await admin.get('/admin/activity?category=bad&competition=x&page=-1')).status, 200);

  db.prepare("INSERT INTO activity_log (actor, action, summary) VALUES ('=SUM(1)', 'club.created', '=cmd')").run();
  const csv = await admin.get('/admin/activity.csv');
  assert.match(csv.headers['content-type'], /text\/csv/);
  assert.match(csv.text, /Closed registration for First/);
  assert.ok(csv.text.includes(`"'=cmd"`), 'spreadsheet formulas are neutralised');
});

test('admins can list every account and filter by type or search', async () => {
  const { db, app } = await setup();
  await signUpClub(app, 'Tigers', 'tigers@test.test');
  const waiting = await signUpCoach(app, 'waiting@test.test');
  await signUpCoach(app, 'loose@test.test');
  await post(waiting, '/coach/apply', { club_id: String(db.prepare('SELECT id FROM clubs').get().id) }, '/coach');
  const admin = await login(app, 'admin@test.test');
  const emailsOn = async (query) => [...(await admin.get(`/admin/accounts${query}`)).text.matchAll(/<(?:strong|div class="hint")>([^<]+@test\.test)<\//g)].map((m) => m[1]).sort();

  assert.deepEqual(await emailsOn(''), ['admin@test.test', 'loose@test.test', 'tigers@test.test', 'waiting@test.test']);
  assert.deepEqual(await emailsOn('?type=admin'), ['admin@test.test']);
  assert.deepEqual(await emailsOn('?type=coach'), ['tigers@test.test']);
  assert.deepEqual(await emailsOn('?type=pending'), ['waiting@test.test']);
  assert.deepEqual(await emailsOn('?type=unattached'), ['loose@test.test']);
  assert.deepEqual(await emailsOn('?q=TIGERS'), ['tigers@test.test']);
  assert.deepEqual(await emailsOn('?type=pending&q=tigers'), []);
  assert.deepEqual(await emailsOn('?q=%25'), [], 'a % is searched for literally');
  assert.deepEqual(await emailsOn('?type=nonsense'), await emailsOn(''));

  const page = await admin.get('/admin/accounts');
  assert.match(page.text, /Applied to Tigers/);
  assert.match(page.text, /Coaches awaiting approval \(1\)/);
  assert.ok(!page.text.includes('password_hash') && !page.text.includes('$2'), 'no password hashes');

  const coach = await login(app, 'tigers@test.test');
  assert.equal((await coach.get('/admin/accounts')).status, 403);
  assert.equal((await request(app).get('/admin/accounts')).status, 302);
});

test('anyone logged in can update their name and phone', async () => {
  const { db, app } = await setup();
  const coach = await signUpClub(app, 'Tigers', 'tigers@test.test');
  assert.equal((await request(app).get('/account')).headers.location, '/login');

  const page = await coach.get('/account');
  assert.equal(page.status, 200);
  assert.match(page.text, /My account/);
  assert.match(page.text, /You coach for Tigers\./);

  assert.equal((await post(coach, '/account/details', { full_name: '', phone: '1' }, '/account')).status, 400);
  await post(coach, '/account/details', { full_name: 'Coach Ana', phone: '555-9999' }, '/account');
  assert.deepEqual(db.prepare("SELECT full_name, phone FROM users WHERE email = 'tigers@test.test'").get(), { full_name: 'Coach Ana', phone: '555-9999' });
  assert.equal(lastLog(db).action, 'account.updated');

  const admin = await login(app, 'admin@test.test');
  await post(admin, '/account/details', { full_name: 'Head Organiser', phone: '' }, '/account');
  assert.equal(db.prepare("SELECT full_name FROM users WHERE role = 'admin'").get().full_name, 'Head Organiser');
  assert.ok(!(await admin.get('/account')).text.includes('Move to another club'), 'admins have no club section');
});

test('changing email needs the current password and warns the old address', async () => {
  const { db, app, mailer } = await setup();
  const coach = await signUpClub(app, 'Tigers', 'tigers@test.test');
  await signUpCoach(app, 'taken@test.test');
  const emailOf = () => db.prepare('SELECT email FROM users WHERE full_name = ? ORDER BY id').get('Coach').email;

  assert.equal((await post(coach, '/account/email', { email: 'new@test.test', current_password: 'wrong-password' }, '/account')).status, 401);
  assert.equal((await post(coach, '/account/email', { email: 'TAKEN@test.test', current_password: PASSWORD }, '/account')).status, 400);
  assert.equal((await post(coach, '/account/email', { email: 'not-an-email', current_password: PASSWORD }, '/account')).status, 400);
  assert.equal(emailOf(), 'tigers@test.test');

  const before = mailer.sent.length;
  await post(coach, '/account/email', { email: 'New@Test.test', current_password: PASSWORD }, '/account');
  assert.equal(emailOf(), 'new@test.test');
  const warning = mailer.sent.slice(before).find((m) => m.subject === 'Your account was changed');
  assert.equal(warning.to, 'tigers@test.test', 'the old address is told');
  assert.match(warning.text, /new@test\.test/);
  assert.match(lastLog(db).summary, /from tigers@test\.test to new@test\.test/);

  const fresh = request.agent(app);
  assert.equal((await post(fresh, '/login', { email: 'new@test.test', password: PASSWORD }, '/login')).status, 302);
  assert.equal((await post(request.agent(app), '/login', { email: 'tigers@test.test', password: PASSWORD }, '/login')).status, 401);
});

test('changing password needs the current one and logs out other devices', async () => {
  const { db, app, mailer } = await setup();
  const here = await signUpClub(app, 'Tigers', 'tigers@test.test');
  const elsewhere = await login(app, 'tigers@test.test');
  const change = (fields) => post(here, '/account/password', fields, '/account');

  assert.equal((await change({ current_password: 'wrong', new_password: 'brand-new-pass-1', confirm_password: 'brand-new-pass-1' })).status, 401);
  assert.equal((await change({ current_password: PASSWORD, new_password: 'short', confirm_password: 'short' })).status, 400);
  assert.equal((await change({ current_password: PASSWORD, new_password: 'brand-new-pass-1', confirm_password: 'different-pass-1' })).status, 400);
  assert.equal((await elsewhere.get('/club')).status, 200, 'nothing changed yet');

  const done = await change({ current_password: PASSWORD, new_password: 'brand-new-pass-1', confirm_password: 'brand-new-pass-1' });
  assert.equal(done.headers.location, '/account');
  assert.equal((await here.get('/club')).status, 200, 'this device stays logged in');
  assert.equal((await elsewhere.get('/club')).status, 302, 'other devices are logged out');
  assert.equal(mailer.sent[mailer.sent.length - 1].subject, 'Your account was changed');
  assert.equal(lastLog(db).action, 'account.password_changed');
  assert.ok(!JSON.stringify(logged(db)).includes('brand-new-pass-1'));
  assert.equal((await post(request.agent(app), '/login', { email: 'tigers@test.test', password: 'brand-new-pass-1' }, '/login')).status, 302);
});

test('a coach can only change club through admin approval', async () => {
  const { db, app, mailer } = await setup();
  const coach = await signUpClub(app, 'Tigers', 'tigers@test.test');
  const tigers = db.prepare("SELECT id FROM clubs WHERE name = 'Tigers'").get().id;
  const dragons = createClub(db, { name: 'Dragons', city: 'Cebu' });
  const clubOf = () => db.prepare("SELECT club_id FROM users WHERE email = 'tigers@test.test'").get().club_id;
  await addFighter(coach, {});

  assert.equal((await post(coach, '/account/club', { club_id: String(tigers) }, '/account')).status, 400, 'not your own club');
  await post(coach, '/account/club', { club_id: String(dragons) }, '/account');
  assert.equal(clubOf(), tigers, 'still in Tigers until approved');
  assert.match((await coach.get('/account')).text, /waiting for the club or an admin/);
  assert.match(mailer.sent[mailer.sent.length - 1].text, /move from Tigers to Dragons/);
  assert.match(lastLog(db).summary, /Asked to move from Tigers to Dragons/);

  const admin = await login(app, 'admin@test.test');
  assert.match((await admin.get('/admin/clubs')).text, /Moving from Tigers/);
  const { id } = db.prepare("SELECT id FROM club_applications WHERE status = 'pending'").get();
  await post(admin, `/admin/clubs/applications/${id}/approve`, {}, '/admin/clubs');
  assert.equal(clubOf(), dragons);
  assert.deepEqual(
    db.prepare("SELECT c.name, a.status FROM club_applications a JOIN clubs c ON c.id = a.club_id ORDER BY a.id").all(),
    [{ name: 'Tigers', status: 'removed' }, { name: 'Dragons', status: 'approved' }]
  );
  assert.equal(db.prepare('SELECT club_id FROM fighters').get().club_id, tigers, 'athletes stay with their club');
  assert.equal((await post(coach, '/coach/apply', { club_id: String(tigers) }, '/account')).headers.location, '/account');
});

test('a coach can withdraw a club request or leave their club', async () => {
  const { db, app } = await setup();
  const coach = await signUpClub(app, 'Tigers', 'tigers@test.test');
  const dragons = createClub(db, { name: 'Dragons', city: 'Cebu' });
  await post(coach, '/account/club', { club_id: String(dragons) }, '/account');
  await post(coach, '/account/club', { club_id: String(dragons) }, '/account');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM club_applications WHERE status = 'pending'").get().n, 1);
  await post(coach, '/account/club/withdraw', {}, '/account');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM club_applications WHERE status = 'pending'").get().n, 0);

  await post(coach, '/account/club/leave', {}, '/account');
  assert.equal(db.prepare("SELECT club_id FROM users WHERE email = 'tigers@test.test'").get().club_id, null);
  assert.equal(lastLog(db).action, 'coach.left');
  assert.equal((await coach.get('/club')).headers.location, '/coach');

  const admin = await login(app, 'admin@test.test');
  assert.equal((await post(admin, '/account/club', { club_id: String(dragons) }, '/account')).status, 403);
  assert.equal((await post(admin, '/account/club/leave', {}, '/account')).status, 403);
});

test('a coach can delete their own account; the club keeps its athletes', async () => {
  const { db, app, mailer } = await setup();
  const coach = await signUpClub(app, 'Tigers', 'tigers@test.test');
  const elsewhere = await login(app, 'tigers@test.test');
  await addFighter(coach, {});
  assert.ok((await coach.get('/account')).text.includes('action="/account/delete"'));

  assert.equal((await post(coach, '/account/delete', { current_password: 'wrong' }, '/account')).status, 401);
  assert.ok(db.prepare("SELECT 1 FROM users WHERE email = 'tigers@test.test'").get(), 'a wrong password deletes nothing');

  const done = await post(coach, '/account/delete', { current_password: PASSWORD }, '/account');
  assert.equal(done.headers.location, '/');
  assert.equal(db.prepare("SELECT 1 FROM users WHERE email = 'tigers@test.test'").get(), undefined);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM fighters').get().n, 1, 'the club keeps its athletes');
  assert.equal(lastLog(db).action, 'account.deleted');
  assert.equal(mailer.sent[mailer.sent.length - 1].subject, 'Your account was deleted');
  assert.equal((await coach.get('/club')).status, 302, 'logged out here');
  assert.equal((await elsewhere.get('/club')).status, 302, 'and on other devices');
  assert.equal((await post(request.agent(app), '/login', { email: 'tigers@test.test', password: PASSWORD }, '/login')).status !== 302, true, 'cannot log in');

  const admin = await login(app, 'admin@test.test');
  assert.equal((await post(admin, '/account/delete', { current_password: PASSWORD }, '/account')).status, 403, 'only coaches');
});

test('the privacy notice is public, linked in the footer and editable on Settings', async () => {
  const { app } = await setup();
  const visitor = request(app);
  assert.ok((await visitor.get('/')).text.includes('href="/privacy">Privacy<'));
  const page = await visitor.get('/privacy');
  assert.equal(page.status, 200);
  assert.match(page.text, /Personal Data Protection Act/);

  const admin = await login(app, 'admin@test.test');
  const settings = (await admin.get('/admin/settings')).text;
  assert.match(settings, /name="privacy_notice"[^>]*>This notice explains/);
  const form = Object.fromEntries([...settings.matchAll(/<input[^>]*name="([a-z_]+)"[^>]*value="([^"]*)"/g)].map((m) => [m[1], m[2]]));
  await post(admin, '/admin/settings', { ...form, privacy_notice: 'Our own notice <b>here</b>.' + String.fromCharCode(10, 10) + 'Second paragraph.' }, '/admin/settings');
  const mine = (await visitor.get('/privacy')).text;
  assert.ok(mine.includes('Our own notice &lt;b&gt;here&lt;/b&gt;.'), 'escaped');
  assert.doesNotMatch(mine, /Personal Data Protection Act/);
});

test('POST without a CSRF token is refused', async () => {
  const { app } = await setup();
  const res = await request(app).post('/login').type('form').send({ email: 'admin@test.test', password: PASSWORD });
  assert.equal(res.status, 403);
});

test('page output escapes user text', async () => {
  const { db, app } = await setup();
  const club = await signUpClub(app, '<script>alert(1)</script>', 'x@test.test');
  const page = await club.get('/club');
  assert.ok(!page.text.includes('<script>alert(1)</script>'));
  assert.ok(db.prepare('SELECT 1 FROM clubs').get());
});

test('public pages hide drafts and fighter details', async () => {
  const { db, app } = await setup();
  const draft = openCompetition(db, { status: 'draft', name: 'Secret draft' });
  const compId = openCompetition(db);
  const club = await signUpClub(app, 'Tigers', 'tigers@test.test');
  await addFighter(club, { date_of_birth: JUNIOR_DOB, last_name: 'Hiddenname' });
  const fighter = db.prepare('SELECT * FROM fighters').get();
  const form = `/club/competitions/${compId}`;
  await post(club, `${form}/enter`, { fighter_ids: String(fighter.id), ...weightField(db, fighter, 50) }, form);

  const visitor = request(app);
  assert.equal((await visitor.get(`/competitions/${draft}`)).status, 404);
  assert.ok(!(await visitor.get('/')).text.includes('Secret draft'));
  assert.ok(!(await visitor.get(`/competitions/${compId}`)).text.includes('Hiddenname'));
});

test('CSV export neutralises spreadsheet formulas', async () => {
  const { db, app } = await setup();
  const compId = openCompetition(db);
  const club = await signUpClub(app, 'Tigers', 'tigers@test.test');
  await addFighter(club, { date_of_birth: JUNIOR_DOB, last_name: '=HYPERLINK("x")' });
  const fighter = db.prepare('SELECT * FROM fighters').get();
  const form = `/club/competitions/${compId}`;
  await post(club, `${form}/enter`, { fighter_ids: String(fighter.id), ...weightField(db, fighter, 50) }, form);
  db.prepare("UPDATE registrations SET status = 'approved'").run();

  const admin = await login(app, 'admin@test.test');
  const csv = await admin.get(`/admin/competitions/${compId}/export.csv`);
  assert.ok(csv.text.includes(`"'=HYPERLINK(""x"")"`));
});

// Officials, manual bracket changes and court screens.

const boutsOf = (db) => db.prepare('SELECT * FROM bouts ORDER BY round, position').all();
const regOf = (db, lastName) => db
  .prepare('SELECT r.* FROM registrations r JOIN fighters f ON f.id = r.fighter_id WHERE f.last_name = ?')
  .get(lastName);
const divisionKeyOf = (db) => {
  const b = db.prepare('SELECT gender, age_group_id, belt_group_id, weight_class_id FROM bouts LIMIT 1').get();
  return [b.gender, b.age_group_id, b.belt_group_id, b.weight_class_id].join('-');
};
const firstRound = (db) => db.prepare('SELECT * FROM bouts WHERE round = 1 ORDER BY position').all()
  .flatMap((b) => [b.blue_registration_id, b.red_registration_id]);

test('officials run the weigh-in and results, and nothing else', async () => {
  const { db, app } = await setup();
  const { compId, admin } = await closedCompetitionWithFighters(db, app, [['T', 'Alpha'], ['D', 'Bravo']]);

  const accounts = '/admin/accounts';
  const short = await post(admin, `${accounts}/officials`, { account_name: 'Olive Official', password: 'short', permissions: ['weigh_in', 'results', 'poomsae_scoring', 'poomsae_judge', 'calls'], all_competitions: '1', station: 'home' }, accounts);
  assert.equal(short.status, 302);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'official'").get().n, 0, 'a short password is refused');
  await post(admin, `${accounts}/officials`, { account_name: 'Olive Official', password: PASSWORD, permissions: ['weigh_in', 'results', 'poomsae_scoring', 'poomsae_judge', 'calls'], all_competitions: '1', station: 'home' }, accounts);
  assert.match((await admin.get(`${accounts}?type=official`)).text, /Olive Official[\s\S]*Official/);

  const official = request.agent(app);
  const token = await csrfFrom(official, '/login');
  const signIn = await official.post('/login').type('form').send({ _csrf: token, email: 'OLIVE official', password: PASSWORD });
  assert.equal(signIn.headers.location, '/official');
  const home = await official.get('/official');
  assert.match(home.text, /Competition day/);
  assert.match(home.text, new RegExp(`/admin/competitions/${compId}/weigh-in`));

  // Weigh-in and results are open to them.
  assert.equal((await official.get(`/admin/competitions/${compId}/weigh-in`)).status, 200);
  const alpha = regOf(db, 'Alpha');
  await post(official, `/admin/competitions/${compId}/weigh-in/${alpha.id}`, { action: 'no_show' }, `/admin/competitions/${compId}/weigh-in`);
  assert.equal(regOf(db, 'Alpha').weigh_status, 'no_show');
  // Scan card: the weigh-in offers it, and a scanned athlete opens their row.
  const weighPage = (await official.get(`/admin/competitions/${compId}/weigh-in`)).text;
  assert.match(weighPage, new RegExp(`data-scan-card="${compId}" hidden>Scan card<`));
  const scanned = await official.get(`/admin/competitions/${compId}/weigh-in/athlete/${alpha.fighter_id}`);
  assert.equal(scanned.status, 302);
  assert.equal(scanned.headers.location, `/admin/competitions/${compId}/weigh-in?q=Ana+Alpha#reg-${alpha.id}`);
  assert.equal((await official.get(`/admin/competitions/${compId}/weigh-in/athlete/999999`)).status, 404);
  assert.equal((await request(app).get(`/admin/competitions/${compId}/weigh-in/athlete/${alpha.fighter_id}`)).headers.location, '/login');
  const decoder = await request(app).get('/vendor/jsQR.js');
  assert.equal(decoder.status, 200);
  assert.match(decoder.headers['content-type'], /javascript/);
  const results = await official.get(`/admin/competitions/${compId}/results`);
  assert.equal(results.status, 200);
  // The competition's tabs show officials only their pages.
  const tabs = results.text.match(/<div class="comp-tabs">[\s\S]*?<\/div>/)[0];
  assert.match(tabs, /href="[^"]*\/results" aria-current="page">Results</);
  assert.match(tabs, /Weigh-in[\s\S]*Bout calling[\s\S]*Screens/);
  assert.doesNotMatch(tabs, /Registrations|Bout list|Stats|Settings/);
  const adminTabs = (await admin.get(`/admin/competitions/${compId}/registrations`)).text;
  assert.match(adminTabs, />Overview<\/a>[\s\S]*>Setup<\/a>[\s\S]*aria-current="page">Entries<[\s\S]*Bout list[\s\S]*Competition day[\s\S]*Downloads[\s\S]*class="comp-subtabs"[\s\S]*aria-current="page">Registrations<[\s\S]*Divisions[\s\S]*Stats/);
  assert.doesNotMatch(adminTabs, /<summary>Settings</, 'Setup is a tab now, not a menu');

  // The Stats page counts the competition's athletes and entries.
  const stats = await admin.get(`/admin/competitions/${compId}/stats`);
  assert.equal(stats.status, 200);
  assert.match(stats.text, /Athletes<\/span>\s*<strong class="stat-value">2</);
  assert.match(stats.text, /Kyorugi entries<\/span>\s*<strong class="stat-value">2<\/strong>\s*<span class="stat-detail">2 approved · 0 pending/);
  assert.match(stats.text, /<h2>Kyorugi<\/h2>[\s\S]*<th scope="row">Female<\/th>\s*<td class="num">2<\/td>/, 'both test athletes are female');

  // Everything else stays admin-only.
  for (const page of ['/admin', `/admin/competitions/${compId}/bouts`, `/admin/competitions/${compId}/stats`, '/admin/accounts', '/admin/clubs', '/admin/backups', `/admin/competitions/${compId}/registrations`]) {
    assert.equal((await official.get(page)).status, 403, page);
  }
  const clear = await post(official, `/admin/competitions/${compId}/results/clear-all`, {}, '/official');
  assert.equal(clear.status, 403);
  assert.equal((await official.get('/home')).headers.location, '/official');

  // A competition still open for registration isn't theirs to touch.
  const open = openCompetition(db, { name: 'Later' });
  assert.equal((await official.get(`/admin/competitions/${open}/weigh-in`)).status, 404);

  // Removing the account ends their access at once.
  const { id: officialId } = db.prepare("SELECT id FROM users WHERE role = 'official'").get();
  await post(admin, `${accounts}/officials/${officialId}/remove`, {}, accounts);
  assert.equal((await official.get('/official')).headers.location, '/login');
  const log = db.prepare("SELECT action FROM activity_log WHERE action LIKE 'account.official%' ORDER BY id").all().map((r) => r.action);
  assert.deepEqual(log, ['account.official_added', 'account.official_removed']);
  assert.ok(!db.prepare("SELECT summary FROM activity_log WHERE action = 'account.official_added'").get().summary.includes(PASSWORD));
});

test('admins swap, withdraw and reinstate athletes in one division', async () => {
  const { db, app } = await setup();
  const { compId, admin, club } = await closedCompetitionWithFighters(db, app, [
    ['T', 'Alpha'], ['T', 'Bravo'], ['D', 'Charlie'], ['D', 'Delta'],
  ]);
  const bouts = `/admin/competitions/${compId}/bouts`;
  await post(admin, `${bouts}/generate`, { courts: '1', start: '09:00', minutes: '10', rest: '0' }, bouts);
  const key = divisionKeyOf(db);
  assert.match((await admin.get(bouts)).text, /Change this division/);

  // Swap: two athletes trade places and nothing else moves.
  const before = firstRound(db);
  const [a, b] = [before[0], before[2]];
  await post(admin, `${bouts}/swap`, { division: key, first: String(a), second: String(b) }, bouts);
  const swapped = firstRound(db);
  assert.deepEqual(swapped, [b, before[1], a, before[3]]);
  assert.ok(boutsOf(db).every((bout) => bout.is_bye || bout.bout_number), 'bouts are still numbered and timed');

  // Withdraw with an opponent: the opponent gets a bye and the withdrawn athlete is kept out of later draws.
  const opponent = swapped[1];
  await post(admin, `${bouts}/withdraw`, { division: key, registration: String(b), note: 'Injured knee' }, bouts);
  const afterWithdraw = db.prepare('SELECT * FROM bouts WHERE round = 1 ORDER BY position').all();
  assert.equal(afterWithdraw[0].is_bye, 1);
  assert.equal(afterWithdraw[0].red_registration_id, opponent);
  assert.ok(db.prepare('SELECT withdrawn_at FROM registrations WHERE id = ?').get(b).withdrawn_at);
  const second = db.prepare('SELECT * FROM bouts WHERE round = 2').get();
  assert.equal(second.blue_registration_id, opponent, 'the bye moves them into the next round');
  const name = db.prepare('SELECT f.last_name FROM registrations r JOIN fighters f ON f.id = r.fighter_id WHERE r.id = ?').get(b).last_name;
  const coachPage = await club.get(`/club/competitions/${compId}`);
  if (['Alpha', 'Bravo'].includes(name)) assert.match(coachPage.text, /Withdrawn by the organiser[\s\S]*Injured knee/);

  // Withdrawing the athlete with the bye lays the division out again in seed order.
  const reseed = await post(admin, `${bouts}/withdraw`, { division: key, registration: String(opponent) }, bouts);
  assert.equal(reseed.status, 302);
  const twoLeft = boutsOf(db);
  assert.equal(twoLeft.length, 1, 'two athletes left means one bout');
  assert.equal(twoLeft[0].is_bye, 0);

  // A full redraw leaves both withdrawn athletes out.
  await post(admin, `${bouts}/generate`, { courts: '1', start: '09:00', minutes: '10', rest: '0' }, bouts);
  const drawn = boutsOf(db).flatMap((x) => [x.blue_registration_id, x.red_registration_id]).filter(Boolean);
  assert.ok(!drawn.includes(b) && !drawn.includes(opponent));

  // Reinstating puts them back by redrawing the division.
  assert.match((await admin.get(bouts)).text, /Withdrawn athletes[\s\S]*Injured knee/);
  await post(admin, `${bouts}/reinstate`, { registration: String(b) }, bouts);
  assert.equal(db.prepare('SELECT withdrawn_at FROM registrations WHERE id = ?').get(b).withdrawn_at, null);
  assert.ok(boutsOf(db).some((x) => x.blue_registration_id === b || x.red_registration_id === b));

  // Once a division has a result, its bracket is locked.
  const playable = db.prepare('SELECT id FROM bouts WHERE is_bye = 0 AND blue_registration_id IS NOT NULL AND red_registration_id IS NOT NULL').get();
  await post(admin, `/admin/competitions/${compId}/results/${playable.id}`, { winner: 'blue' }, `/admin/competitions/${compId}/results`);
  const locked = firstRound(db);
  const [x, y] = locked.filter(Boolean);
  await post(admin, `${bouts}/swap`, { division: key, first: String(x), second: String(y) }, bouts);
  assert.deepEqual(firstRound(db), locked, 'no swap once results exist');
  assert.match((await admin.get(bouts)).text, /This division has results, so its bracket can&#39;t change|This division has results, so its bracket can't change/);

  const log = db.prepare("SELECT action FROM activity_log WHERE action IN ('bouts.swapped', 'bouts.withdrawn', 'bouts.reinstated') ORDER BY id").all().map((r) => r.action);
  assert.deepEqual(log, ['bouts.swapped', 'bouts.withdrawn', 'bouts.withdrawn', 'bouts.reinstated']);
});

test('court screens show the bout on now, what is next and recent results', async () => {
  const { db, app } = await setup();
  const { compId, admin, club } = await closedCompetitionWithFighters(db, app, [
    ['T', 'Alpha'], ['T', 'Bravo'], ['D', 'Charlie'], ['D', 'Delta'],
  ]);
  const bouts = `/admin/competitions/${compId}/bouts`;
  await post(admin, `${bouts}/generate`, { courts: '1', start: '09:00', minutes: '10', rest: '0' }, bouts);

  const index = await admin.get(`/screens/${compId}`);
  assert.equal(index.status, 200);
  assert.match(index.text, new RegExp(`href="/screens/${compId}/court/1/1">Open screen`));

  const screen = await admin.get(`/screens/${compId}/court/1/1`);
  assert.equal(screen.status, 200);
  assert.match(screen.text, /<meta http-equiv="refresh" content="15">/);
  assert.match(screen.text, /Now fighting[\s\S]*class="screen-bout-number">Bout 1</);
  assert.match(screen.text, /Up next[\s\S]*Winner of Bout 1/);
  assert.match(screen.text, /No results yet/);
  assert.doesNotMatch(screen.text, /class="nav"/, 'no site menu on a court screen');

  // After a result, the next bout is on and the winner appears under recent results.
  const first = db.prepare('SELECT * FROM bouts WHERE bout_number = 1').get();
  await post(admin, `/admin/competitions/${compId}/results/${first.id}`, { winner: 'blue' }, `/admin/competitions/${compId}/results`);
  const winner = db.prepare('SELECT f.last_name, f.first_name FROM registrations r JOIN fighters f ON f.id = r.fighter_id WHERE r.id = ?').get(first.blue_registration_id);
  const later = (await admin.get(`/screens/${compId}/court/1/1`)).text;
  assert.match(later, /Now fighting[\s\S]*class="screen-bout-number">Bout 2</);
  assert.match(later, new RegExp(`Recent results[\\s\\S]*${winner.last_name} ${winner.first_name}</strong> won`));

  // Coaches only once published, visitors never, and unknown courts don't exist.
  assert.equal((await club.get(`/screens/${compId}/court/1/1`)).status, 404);
  await post(admin, `${bouts}/publish`, {}, bouts);
  assert.equal((await club.get(`/screens/${compId}/court/1/1`)).status, 200);
  // Coaches find them from their bout list, which Home leads to.
  const courtLink = new RegExp(`href="/screens/${compId}">Live screens`);
  assert.match((await club.get(`/club/competitions/${compId}/bouts`).redirects(1)).text, courtLink);
  assert.match((await club.get('/home')).text, new RegExp(`href="/competitions/${compId}/bouts\\?club=mine">Our bouts`));
  const coachIndex = await club.get(`/screens/${compId}`);
  assert.equal(coachIndex.status, 200);
  assert.match(coachIndex.text, new RegExp(`href="/competitions/${compId}/bouts\\?club=mine">Our bouts`), 'the way back goes to their bout list');
  // Visitors see the published screens too, without logging in.
  const visitorScreen = await request(app).get(`/screens/${compId}/court/1/1`);
  assert.equal(visitorScreen.status, 200);
  assert.doesNotMatch(visitorScreen.text, /athlete-photo/, 'never photos');
  assert.equal((await request(app).get(`/screens/${compId}`)).status, 200);
  assert.doesNotMatch((await request(app).get(`/screens/${compId}`)).text, /Kyorugi mat|Call bouts/, 'no staff buttons');
  assert.equal((await admin.get(`/screens/${compId}/court/1/9`)).status, 404);
});

test('rebuilding the users table for officials keeps every linked row', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gms-migrate-')), 'gms.sqlite');
  let db = openDb(file);
  const clubId = createClub(db, { name: 'Tigers', city: 'City' });
  const coachId = await createCoachAccount(db, { full_name: 'Coach', phone: '1', email: 'c@test.test', password: PASSWORD });
  applyToClub(db, coachId, clubId);
  db.prepare('INSERT INTO password_resets (user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?)').run(coachId, 'h', 1, 1);
  db.prepare("INSERT INTO news_posts (title, body, author_id) VALUES ('T', 'B', ?)").run(coachId);
  // Put the users table back as it was before officials existed.
  db.pragma('foreign_keys = OFF');
  db.exec(`
    CREATE TABLE users_old (id INTEGER PRIMARY KEY, email TEXT NOT NULL COLLATE NOCASE UNIQUE, password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin', 'coach')), full_name TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '',
      club_id INTEGER REFERENCES clubs(id) ON DELETE SET NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')));
    INSERT INTO users_old SELECT id, email, password_hash, role, full_name, phone, club_id, created_at FROM users; DROP TABLE users; ALTER TABLE users_old RENAME TO users;
  `);
  db.pragma('foreign_keys = ON');
  db.pragma('user_version = 7');
  db.close();

  db = openDb(file);
  assert.equal(db.pragma('user_version', { simple: true }), 55);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM club_applications').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM password_resets').get().n, 1);
  assert.equal(db.prepare('SELECT author_id FROM news_posts').get().author_id, coachId);
  assert.ok(await createOfficialAccount(db, { full_name: 'O', email: 'o@test.test', password: PASSWORD }));
  assert.deepEqual(db.pragma('foreign_key_check'), []);
  db.close();
});

test('court screens get a live change event when a result is recorded', async () => {
  const http = require('http');
  const { db, app } = await setup();
  const { compId, admin } = await closedCompetitionWithFighters(db, app, [
    ['T', 'Alpha'], ['T', 'Bravo'], ['D', 'Charlie'], ['D', 'Delta'],
  ]);
  const bouts = `/admin/competitions/${compId}/bouts`;
  await post(admin, `${bouts}/generate`, { courts: '1', start: '09:00', minutes: '10', rest: '0' }, bouts);

  const page = (await admin.get(`/screens/${compId}/court/1/1`)).text;
  assert.match(page, new RegExp(`data-live-events="/screens/${compId}/court/1/1/events"`));
  assert.match(page, /<noscript><meta http-equiv="refresh"/, 'without JavaScript it still reloads itself');
  assert.match(page, /<script src="\/app.js\?v=[a-f0-9]+" defer><\/script>/);

  // A logged-in session cookie for the raw stream.
  const visitor = request.agent(app);
  const token = await csrfFrom(visitor, '/login');
  const signIn = await visitor.post('/login').type('form').send({ _csrf: token, email: 'admin@test.test', password: PASSWORD });
  const cookie = signIn.headers['set-cookie'].map((c) => c.split(';')[0]).join('; ');

  const server = app.listen(0);
  const { port } = server.address();
  let received = '';
  const stream = await new Promise((resolve, reject) => {
    const req = http.get({ port, path: `/screens/${compId}/court/1/1/events`, headers: { Cookie: cookie } }, (res) => {
      assert.equal(res.statusCode, 200);
      assert.match(res.headers['content-type'], /^text\/event-stream/);
      res.setEncoding('utf8');
      res.on('data', (chunk) => { received += chunk; });
      resolve(req);
    });
    req.on('error', reject);
  });
  const waitFor = async (pattern) => {
    for (let i = 0; i < 50 && !pattern.test(received); i += 1) await new Promise((r) => setTimeout(r, 50));
    return pattern.test(received);
  };
  assert.ok(await waitFor(/retry: 5000/), 'the stream opens');
  assert.equal(app.locals.live.listenerCount(compId), 1);

  const first = db.prepare('SELECT id FROM bouts WHERE bout_number = 1').get();
  await post(admin, `/admin/competitions/${compId}/results/${first.id}`, { winner: 'blue' }, `/admin/competitions/${compId}/results`);
  assert.ok(await waitFor(/event: change/), 'recording a result signals the screen');

  // Another competition's changes don't reach this screen.
  received = '';
  app.locals.live.notify(compId + 1);
  await new Promise((r) => setTimeout(r, 500));
  assert.doesNotMatch(received, /event: change/);

  // Visitors see screens only once the bout list is published, and it isn't here.
  const anonymous = await new Promise((resolve) => {
    const visit = http.get({ port, path: `/screens/${compId}/court/1/1/events` }, (res) => { resolve(res.statusCode); visit.destroy(); });
  });
  assert.equal(anonymous, 404);

  // Closing the screen stops listening.
  stream.destroy();
  for (let i = 0; i < 20 && app.locals.live.listenerCount(compId) > 0; i += 1) await new Promise((r) => setTimeout(r, 50));
  assert.equal(app.locals.live.listenerCount(compId), 0);
  await new Promise((r) => server.close(r));
});

test('admins delete coach accounts, and the club keeps its athletes and entries', async () => {
  const { db, app } = await setup();
  const { compId, admin } = await closedCompetitionWithFighters(db, app, [['T', 'Alpha'], ['D', 'Bravo']]);
  const coach = db.prepare("SELECT id, club_id FROM users WHERE email = 'tigers@test.test'").get();
  const fightersBefore = db.prepare('SELECT COUNT(*) AS n FROM fighters WHERE club_id = ?').get(coach.club_id).n;

  const accounts = '/admin/accounts';
  assert.match((await admin.get(accounts)).text, new RegExp(`/admin/accounts/coaches/${coach.id}/delete`));
  await post(admin, `${accounts}/coaches/${coach.id}/delete`, { type: 'coach' }, accounts);

  assert.equal(db.prepare('SELECT 1 FROM users WHERE id = ?').get(coach.id), undefined);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM club_applications WHERE user_id = ?').get(coach.id).n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM fighters WHERE club_id = ?').get(coach.club_id).n, fightersBefore, 'athletes stay with the club');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM registrations WHERE competition_id = ?').get(compId).n, 2, 'entries stay');
  assert.match(db.prepare("SELECT summary FROM activity_log WHERE action = 'account.coach_deleted'").get().summary, /\(tigers@test\.test\), coach of Tigers/);

  // Their login no longer works, and admins can't be deleted this way.
  const gone = request.agent(app);
  const token = await csrfFrom(gone, '/login');
  assert.equal((await gone.post('/login').type('form').send({ _csrf: token, email: 'tigers@test.test', password: PASSWORD })).status, 401);
  const adminId = db.prepare("SELECT id FROM users WHERE role = 'admin'").get().id;
  await post(admin, `${accounts}/coaches/${adminId}/delete`, {}, accounts);
  assert.ok(db.prepare('SELECT 1 FROM users WHERE id = ?').get(adminId));
  assert.deepEqual(db.pragma('foreign_key_check'), []);
});

test('deleting a finished competition needs its name typed, backs up first, and removes everything in it', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gms-delete-'));
  const db = openDb(path.join(root, 'gms.sqlite'));
  await ensureAdmin(db, 'admin@test.test', PASSWORD);
  const backupDir = path.join(root, 'backups');
  const app = createApp({ db, sessionSecret: 'test-secret', mailer: capturingMailer(), publicUrl: 'https://gms.test', backups: { dir: backupDir, keep: { daily: 7, manual: 10 } } });
  const { compId, admin } = await closedCompetitionWithFighters(db, app, [['T', 'Alpha'], ['T', 'Bravo'], ['D', 'Charlie'], ['D', 'Delta']]);
  const bouts = `/admin/competitions/${compId}/bouts`;
  await post(admin, `${bouts}/generate`, { courts: '1', start: '09:00', minutes: '10', rest: '0' }, bouts);
  const first = db.prepare('SELECT id FROM bouts WHERE bout_number = 1').get();
  await post(admin, `/admin/competitions/${compId}/results/${first.id}`, { winner: 'blue' }, `/admin/competitions/${compId}/results`);
  const fighters = db.prepare('SELECT COUNT(*) AS n FROM fighters').get().n;

  // An open competition must be closed first.
  const open = openCompetition(db, { name: 'Still open' });
  assert.equal((await admin.get(`/admin/competitions/${open}/delete`)).headers.location, '/admin/competitions');

  const del = `/admin/competitions/${compId}/delete`;
  assert.match((await admin.get('/admin/competitions')).text, new RegExp(`href="${del}">Delete`));
  const page = await admin.get(del);
  assert.match(page.text, /<strong>4<\/strong> registrations/);
  assert.match(page.text, /<strong>1<\/strong> recorded result/);
  assert.match(page.text, /A backup of the whole database is made first/);

  const wrong = await post(admin, del, { confirm_name: 'Something else' }, del);
  assert.equal(wrong.status, 400);
  assert.ok(db.prepare('SELECT 1 FROM competitions WHERE id = ?').get(compId), 'nothing deleted');

  const done = await post(admin, del, { confirm_name: ' open ' }, del);
  assert.equal(done.headers.location, '/admin/competitions');
  for (const table of ['competitions', 'bouts', 'registrations', 'competition_dates', 'weight_classes', 'age_groups', 'competition_logos', 'division_days']) {
    const column = table === 'competitions' ? 'id' : 'competition_id';
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`).get(compId).n, 0, table);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM fighters').get().n, fighters, 'athletes stay with their clubs');
  assert.ok(db.prepare("SELECT COUNT(*) AS n FROM activity_log WHERE competition_id = ? AND action != 'competition.deleted'").get(compId).n > 0, 'history stays');
  assert.deepEqual(db.pragma('foreign_key_check'), []);

  // The backup made first still has it.
  const [backup] = fs.readdirSync(backupDir).filter((n) => n.endsWith('-manual.sqlite'));
  assert.ok(backup);
  const copy = new Database(path.join(backupDir, backup), { readonly: true });
  assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM registrations WHERE competition_id = ?').get(compId).n, 4);
  copy.close();
  assert.match(db.prepare("SELECT summary FROM activity_log WHERE action = 'competition.deleted'").get().summary, /4 registrations and 1 results, after backup gms-/);
  db.close();
});

test('the admin dashboard gives an overview, and competitions are managed on their own page', async () => {
  const { db, app } = await setup();
  const { compId, admin } = await closedCompetitionWithFighters(db, app, [['T', 'Alpha'], ['D', 'Bravo']]);
  const draft = createCompetition(db, { name: 'Spring Draft', event_date: `${EVENT_YEAR}-06-01`, registration_deadline: `${EVENT_YEAR}-05-01`, venue: 'Hall' });

  const dash = (await admin.get('/admin')).text;
  // No competition cards or create buttons on the dashboard any more.
  assert.doesNotMatch(dash, /href="\/admin\/competitions\/new" class|New news post/);
  assert.doesNotMatch(dash, /Review registrations/);
  // What needs doing, with links.
  assert.match(dash, /Needs attention/);
  // The same next step the competition's pages show: here, the weigh-in.
  assert.match(dash, new RegExp(`Open: 2 athletes are not weighed yet\\.[\\s\\S]*href="/admin/competitions/${compId}/weigh-in"`));
  assert.match(dash, new RegExp(`Spring Draft: It needs a logo and a description[\\s\\S]*href="/admin/competitions/${draft}/files"`));
  // Totals for the site.
  assert.match(dash, /Competitions<\/span>\s*<strong class="stat-value">2<\/strong>/);
  assert.match(dash, /0 open · 1 closed · 1 draft/);
  assert.match(dash, /Clubs<\/span>\s*<strong class="stat-value">2<\/strong>/);
  assert.match(dash, /Athletes<\/span>\s*<strong class="stat-value">2<\/strong>/);
  // Coming up, recent activity and news, each linking onwards.
  // Coming up links each competition to its next job, here the weigh-in.
  assert.match(dash, new RegExp(`Coming up[\\s\\S]*class="title-link" href="/admin/competitions/${compId}/weigh-in"`));
  assert.match(dash, /Recent activity[\s\S]*href="\/admin\/activity"/);
  assert.match(dash, /Latest news[\s\S]*No news posted yet/);
  assert.match(dash, /<a href="\/admin" aria-current="page">Dashboard<\/a>/);

  // The Competitions page has the cards and New competition, and the menu points there.
  const list = (await admin.get('/admin/competitions')).text;
  assert.match(list, /<a class="btn" href="\/admin\/competitions\/new">New competition<\/a>/);
  assert.match(list, new RegExp(`id="competition-${compId}"[\\s\\S]*?<p class="hint">Next: [^<]+</p>[\\s\\S]*?<a class="btn small" href="/admin/competitions/${compId}"[^>]*>Manage</a>`), 'one button, Manage, with the next step named');
  assert.match(list, /<a href="\/admin\/competitions" aria-current="page">Competitions<\/a>/);
  // A competition's own pages lead back to it.
  assert.match((await admin.get(`/admin/competitions/${compId}/registrations`)).text, /class="breadcrumb"><a href="\/admin\/competitions">Competitions<\/a>/);
  const status = await post(admin, `/admin/competitions/${draft}/status`, { status: 'open' }, '/admin/competitions');
  assert.equal(status.headers.location, `/admin/competitions/${draft}/files`, 'publishing without a logo sends you to add one');
  // A status change goes straight on to the next job: closing leads to the weigh-in,
  // and a refusal from Setup's Registration card goes back to that card.
  assert.equal((await post(admin, `/admin/competitions/${compId}/status`, { status: 'closed' }, '/admin/competitions')).headers.location, `/admin/competitions/${compId}/weigh-in`);
  assert.equal((await post(admin, `/admin/competitions/${compId}/status`, { status: 'draft', back: 'edit' }, '/admin/competitions')).headers.location, `/admin/competitions/${compId}/edit#open-registration`);
  const setupPage = (await admin.get(`/admin/competitions/${draft}/edit`)).text;
  assert.match(setupPage, /id="open-registration"[\s\S]*<li class="todo">A logo/, 'Setup lists what must be ready before registration opens');
  assert.match(setupPage, /value="open" type="submit" disabled>Open registration</);

  // Coaches still see the public list under Competitions.
  const coachPage = (await (await login(app, 'tigers@test.test')).get('/home')).text;
  assert.match(coachPage, /<a href="\/">Competitions<\/a>/);
});

test('a news post can be emailed to every coach', async () => {
  const { db, app, mailer } = await setup();
  await signUpClub(app, 'Tigers', 'tigers@test.test');
  await signUpCoach(app, 'waiting@test.test');
  const admin = await login(app, 'admin@test.test');

  assert.match((await admin.get('/admin/news/new')).text, /name="email_coaches" value="1"/);
  // Without the box ticked, nobody is emailed.
  await post(admin, '/admin/news', { title: 'Quiet', body: 'No email.', audience: 'public' }, '/admin/news/new');
  assert.equal(mailer.sent.filter((m) => m.subject.startsWith('News:')).length, 0);

  const res = await post(admin, '/admin/news', { title: 'Weigh-in moved', body: 'Now at 8am.', audience: 'members', email_coaches: '1' }, '/admin/news/new');
  const id = Number(res.headers.location.match(/\/news\/(\d+)/)[1]);
  const news = mailer.sent.filter((m) => m.subject === 'News: Weigh-in moved');
  assert.deepEqual(news.map((m) => m.to).sort(), ['tigers@test.test', 'waiting@test.test'], 'every coach, each in their own email');
  assert.match(news[0].text, /Now at 8am\.[\s\S]*https:\/\/gms\.test\/news\//);
  assert.ok(!mailer.sent.some((m) => m.subject.startsWith('News:') && m.to === 'admin@test.test'), 'admins are not on the list');
  assert.match(db.prepare("SELECT summary FROM activity_log WHERE action = 'news.posted' ORDER BY id DESC").get().summary, /emailed to 2 coaches/);

  // Editing doesn't email again unless asked.
  await post(admin, `/admin/news/${id}`, { title: 'Weigh-in moved', body: 'Now at 8:30am.', audience: 'members' }, `/admin/news/${id}/edit`);
  assert.equal(mailer.sent.filter((m) => m.subject === 'News: Weigh-in moved').length, 2);
});

test('a lone athlete can be moved into another division, with undo and a coach email', async () => {
  const { db, app, mailer } = await setup();
  const { compId, admin } = await closedCompetitionWithFighters(db, app, [['T', 'Alpha'], ['T', 'Bravo'], ['D', 'Charlie']]);
  const reg = (lastName) => db.prepare('SELECT r.* FROM registrations r JOIN fighters f ON f.id = r.fighter_id WHERE f.last_name = ?').get(lastName);
  // Put Charlie alone in the next class up, as if their coach had entered them there.
  const main = reg('Alpha');
  const classes = db.prepare('SELECT * FROM weight_classes WHERE age_group_id = ? AND gender = ? AND max_kg IS NOT NULL ORDER BY max_kg').all(main.age_group_id, 'F');
  const heavier = classes[classes.findIndex((c) => c.id === main.weight_class_id) + 1];
  db.prepare('UPDATE registrations SET weight_class_id = ? WHERE id = ?').run(heavier.id, reg('Charlie').id);
  const key = (r) => ['F', r.age_group_id, r.belt_group_id, r.weight_class_id].join('-');
  const loneKey = key(reg('Charlie'));
  const mainKey = key(main);

  const path = `/admin/competitions/${compId}/divisions`;
  const page = (await admin.get(path)).text;
  assert.match(page, /1 division has no opponent yet/);
  assert.match(page, new RegExp(`name="from" value="${loneKey}"[\\s\\S]*?<option value="${mainKey}">[^<]*closest`), 'the main division is suggested first');

  // Only real divisions of the same gender are accepted.
  const male = db.prepare("SELECT id FROM weight_classes WHERE age_group_id = ? AND gender = 'M'").get(main.age_group_id).id;
  await post(admin, `${path}/merge`, { from: loneKey, to: `M-${main.age_group_id}-${main.belt_group_id}-${male}` }, path);
  assert.equal(reg('Charlie').merged_from, null);

  await post(admin, `${path}/merge`, { from: loneKey, to: mainKey }, path);
  const moved = reg('Charlie');
  assert.equal(key(moved), mainKey);
  assert.equal(moved.merged_from, loneKey);
  const email = mailer.sent.find((m) => m.subject === 'Division change: Open');
  assert.equal(email.to, 'dragons@test.test', 'only the athlete\'s own coach is told');
  assert.match(email.text, /Ana Charlie: from Female/);
  assert.match((await admin.get(path)).text, /moved here from Female[\s\S]*Undo move/);

  // A weigh-in undo can't split them from their new age group; undoing the move puts them back.
  await post(admin, `/admin/competitions/${compId}/weigh-in/${moved.id}`, { action: 'no_show' }, `/admin/competitions/${compId}/weigh-in`);
  await post(admin, `/admin/competitions/${compId}/weigh-in/${moved.id}`, { action: 'reset' }, `/admin/competitions/${compId}/weigh-in`);
  assert.equal(reg('Charlie').weigh_status, 'no_show', 'reset is refused while moved');
  await post(admin, `${path}/unmerge`, { registration: String(moved.id) }, path);
  assert.equal(key(reg('Charlie')), loneKey);
  assert.equal(reg('Charlie').merged_from, null);

  // Not once a bout list exists.
  const bouts = `/admin/competitions/${compId}/bouts`;
  await post(admin, `${bouts}/generate`, { courts: '1', start: '09:00', minutes: '10', rest: '0' }, bouts);
  await post(admin, `${path}/merge`, { from: loneKey, to: mainKey }, path);
  assert.equal(key(reg('Charlie')), loneKey);
  const actions = db.prepare("SELECT action FROM activity_log WHERE action LIKE 'registration.%merged' ORDER BY id").all().map((r) => r.action);
  assert.deepEqual(actions, ['registration.merged', 'registration.unmerged']);
});

test('a competition can limit how many athletes one club enters in a division', async () => {
  const { db, app } = await setup();
  const compId = openCompetition(db, { max_per_club_division: 2 });
  const tigers = await signUpClub(app, 'Tigers', 'tigers@test.test');
  const dragons = await signUpClub(app, 'Dragons', 'dragons@test.test');
  const form = `/club/competitions/${compId}`;
  const enter = async (agent, lastName, kg) => {
    await addFighter(agent, { last_name: lastName, date_of_birth: JUNIOR_DOB });
    const fighter = db.prepare('SELECT id FROM fighters WHERE last_name = ?').get(lastName);
    await post(agent, `${form}/enter`, { fighter_ids: String(fighter.id), ...weightField(db, fighter, kg) }, form);
    return db.prepare('SELECT * FROM registrations WHERE fighter_id = ?').get(fighter.id);
  };

  assert.match((await tigers.get(form)).text, /Your club can enter at most 2 athletes in each division/);
  assert.ok(await enter(tigers, 'One', 48));
  assert.ok(await enter(tigers, 'Two', 48));
  assert.equal(await enter(tigers, 'Three', 48), undefined, 'a third in the same division is refused');
  const refused = await tigers.get(form);
  assert.match(refused.text, /Three: Your club already has 2 athletes in -49 kg/);

  assert.ok(await enter(tigers, 'Light', 40), 'another division is fine');
  assert.ok(await enter(dragons, 'Other', 48), 'another club is not affected');

  // A rejected entry frees its place.
  db.prepare("UPDATE registrations SET status = 'rejected' WHERE fighter_id = (SELECT id FROM fighters WHERE last_name = 'One')").run();
  const three = db.prepare("SELECT id FROM fighters WHERE last_name = 'Three'").get();
  await post(tigers, `${form}/enter`, { fighter_ids: String(three.id), ...weightField(db, three, 48) }, form);
  assert.ok(db.prepare('SELECT 1 FROM registrations WHERE fighter_id = ?').get(three.id));

  // The admin sets it on the competition form; blank means no limit.
  const admin = await login(app, 'admin@test.test');
  const edit = `/admin/competitions/${compId}`;
  const base = { name: 'Open', venue: 'Hall', description: 'Details.', event_dates: `${EVENT_YEAR}-12-01`, registration_deadline: `${EVENT_YEAR}-11-01`, registration_deadline_time: '23:59' };
  assert.match((await admin.get(`${edit}/edit`)).text, /name="max_per_club_division"[^>]*value="2"/);
  assert.equal((await post(admin, edit, { ...base, max_per_club_division: '0' }, `${edit}/edit`)).status, 400);
  await post(admin, edit, { ...base, max_per_club_division: '3' }, `${edit}/edit`);
  assert.equal(db.prepare('SELECT max_per_club_division AS n FROM competitions WHERE id = ?').get(compId).n, 3);
  assert.match((await request(app).get(`/competitions/${compId}`)).text, /at most 3 athletes per division/);
  await post(admin, edit, { ...base, max_per_club_division: '' }, `${edit}/edit`);
  assert.equal(db.prepare('SELECT max_per_club_division AS n FROM competitions WHERE id = ?').get(compId).n, null);
  assert.doesNotMatch((await request(app).get(`/competitions/${compId}`)).text, /athletes per division/);
});

test('officials record results from a mat page for one court', async () => {
  const { db, app } = await setup();
  const { compId, admin, club } = await closedCompetitionWithFighters(db, app, [['T', 'Alpha'], ['T', 'Bravo'], ['D', 'Charlie'], ['D', 'Delta']]);
  const bouts = `/admin/competitions/${compId}/bouts`;
  await post(admin, `${bouts}/generate`, { courts: '1', start: '09:00', minutes: '10', rest: '0' }, bouts);
  const mat = `/admin/competitions/${compId}/mat/1/1`;
  const first = db.prepare('SELECT * FROM bouts WHERE bout_number = 1').get();

  const page = (await admin.get(mat)).text;
  assert.match(page, /<h2>Bout 1 /);
  assert.match(page, /Blue wins[\s\S]*Red wins/);
  assert.match(page, new RegExp(`data-live-events="/screens/${compId}/1/1/events"`), 'it updates live like the court screen');
  assert.doesNotMatch(page, /class="nav"/, 'no site menu on the tablet page');
  assert.match(page, /0 of 3 bouts done/);

  // Recording from the mat comes back to the mat, with the next bout on.
  const recorded = await post(admin, `/admin/competitions/${compId}/results/${first.id}`, { winner: 'blue', back: 'mat', day: '1', court: '1' }, mat);
  assert.equal(recorded.headers.location, mat);
  const after = (await admin.get(mat)).text;
  assert.match(after, /<h2>Bout 2 /);
  assert.match(after, /won bout 1[\s\S]*Undo this result/);
  // Undo from the mat works the same way.
  const undone = await post(admin, `/admin/competitions/${compId}/results/${first.id}`, { action: 'clear', back: 'mat', day: '1', court: '1' }, mat);
  assert.equal(undone.headers.location, mat);
  assert.equal(db.prepare('SELECT winner_registration_id FROM bouts WHERE id = ?').get(first.id).winner_registration_id, null);
  // Without the mat field, recording still returns to the results page.
  const plain = await post(admin, `/admin/competitions/${compId}/results/${first.id}`, { winner: 'red' }, mat);
  assert.equal(plain.headers.location, `/admin/competitions/${compId}/results?bout=${first.id}#bout-${first.id}`);
  // Divisions are folded on Results, except the one whose bout was just saved.
  const back = (await admin.get(`/admin/competitions/${compId}/results?bout=${first.id}`)).text;
  assert.match(back, new RegExp(`<details class="card fold" id="result-kyorugi-[^"]+" open>[\\s\\S]*id="bout-${first.id}"`));
  assert.doesNotMatch((await admin.get(`/admin/competitions/${compId}/results`)).text, /<details class="card fold" id="result-kyorugi-[^"]+" open>/);

  // Officials can use it; coaches can't; unknown courts don't exist.
  await post(admin, '/admin/accounts/officials', { account_name: 'Olive', password: PASSWORD, permissions: ['weigh_in', 'results', 'poomsae_scoring', 'poomsae_judge', 'calls'], all_competitions: '1', station: 'home' }, '/admin/accounts');
  assert.equal((await (await login(app, 'Olive')).get(mat)).status, 200);
  assert.equal((await club.get(mat)).status, 403);
  assert.equal((await admin.get(`/admin/competitions/${compId}/mat/1/9`)).status, 404);

  // It's linked from the court screens list and the filtered results page.
  assert.match((await admin.get(`/screens/${compId}`)).text, new RegExp(`href="${mat}">Kyorugi mat`));
  assert.match((await admin.get(`/admin/competitions/${compId}/results?day=1&court=1`)).text, new RegExp(`href="${mat}">Open mat view`));
  await post(admin, `${bouts}/publish`, {}, bouts);
  assert.doesNotMatch((await club.get(`/screens/${compId}`)).text, /Kyorugi mat/, 'coaches only get the screen');

  // The phone menu button is in the top bar, hidden until JavaScript shows it.
  const top = (await admin.get('/admin')).text;
  assert.match(top, /<button class="nav-toggle" type="button" aria-expanded="false" aria-controls="main-nav" hidden><span class="nav-toggle-label">Menu<\/span><\/button>/);
  assert.match(top, /<nav class="nav" id="main-nav" aria-label="Main">/);
});

test('poomsae: coaches enter individuals, pairs and teams, the admin approves, and officials score', async () => {
  const { app, db, mailer } = await setup();
  const compId = openCompetition(db, { name: 'Poomsae Open', events: 'both' });
  const club = await signUpClub(app, 'Tigers', 'tigers@test.test');
  const ana = await addFighter(club, { first_name: 'Ana', gender: 'F', date_of_birth: JUNIOR_DOB, belt_rank: '7' });
  const eve = await addFighter(club, { first_name: 'Eve', gender: 'F', date_of_birth: JUNIOR_DOB, belt_rank: '7' });
  const ben = await addFighter(club, { first_name: 'Ben', gender: 'M', date_of_birth: `${EVENT_YEAR - 13}-03-01`, belt_rank: '4' });
  const dan = await addFighter(club, { first_name: 'Dan', gender: 'M', date_of_birth: JUNIOR_DOB, belt_rank: '5' }, { withDocument: false });
  const page = `/club/competitions/${compId}/poomsae`;
  const enter = (fields) => post(club, `${page}/enter`, fields, page);
  const entries = () => db.prepare('SELECT * FROM poomsae_entries WHERE competition_id = ? ORDER BY id').all(compId);

  // Both events share one entry form.
  assert.match((await club.get(`/club/competitions/${compId}`)).text, /name="fighter_ids"[\s\S]*name="poomsae_individual"/);

  await enter({ event: 'individual', fighter_ids: [String(ana), String(eve), String(dan)] });
  assert.equal(entries().length, 2, 'Dan has no document');
  assert.match((await club.get(page)).text, /Dan Reyes: Upload/);
  await enter({ event: 'pair', member: [String(ana), String(ben)] });
  const [pair] = entries().filter((e) => e.event === 'pair');
  const junior = db.prepare("SELECT id FROM poomsae_age_groups WHERE competition_id = ? AND name = 'Junior (U18)' AND family = 'team'").get(compId).id;
  const black = db.prepare("SELECT id FROM belt_groups WHERE competition_id = ? AND min_rank = 7").get(compId).id;
  assert.deepEqual([pair.gender, pair.age_group_id, pair.belt_group_id], ['X', junior, black], 'mixed, oldest age, highest belt');

  // One entry per athlete per event.
  await enter({ event: 'pair', member: [String(ana), String(eve)] });
  assert.equal(entries().filter((e) => e.event === 'pair').length, 1);
  assert.match((await club.get(page)).text, /already in a pair entry/);
  await enter({ event: 'team', member: [String(ana), String(eve), String(ben)] });
  assert.equal(entries().length, 4);

  // Entered athletes are locked like kyorugi entries.
  assert.equal((await club.get(`/club/fighters/${ana}/edit`)).headers.location, '/club');
  await post(club, `/club/fighters/${ana}/delete`, {}, '/club');
  assert.ok(db.prepare('SELECT 1 FROM fighters WHERE id = ?').get(ana));
  const edit = (await (await login(app, 'admin@test.test')).get(`/admin/competitions/${compId}/edit`)).text;
  assert.match(edit, /<select id="events" name="events" disabled>/);

  // The admin reviews: a rejection needs a reason, then everything pending is approved.
  const admin = await login(app, 'admin@test.test');
  const review = `/admin/competitions/${compId}/poomsae`;
  assert.match((await admin.get(review.replace(/poomsae$/, 'divisions'))).text, /Individual · Female · Junior \(U18\) · Black Belt/);
  await post(admin, `${review}/review`, { single: `rejected:${pair.id}` }, review);
  assert.equal(entries().find((e) => e.id === pair.id).status, 'pending');
  checkCards(db); // These approvals aren't about cards; the card checks have their own tests.
  await post(admin, `${review}/review`, { bulk: 'approve-pending' }, review);
  assert.ok(entries().every((e) => e.status === 'approved'));
  assert.ok(mailer.sent.some((m) => m.subject === 'Poomsae entries approved: Poomsae Open' && /Ana Reyes, Ben Reyes \(pair\)/.test(m.text)));

  // Scores wait until registration closes. Officials then score; places follow.
  const [anaSolo, eveSolo] = entries();
  const score = (agent, entry, value) => post(agent, `${review}/${entry.id}/score`, { score: value }, review);
  await score(admin, anaSolo, '8.5');
  assert.equal(entries()[0].score, null);
  db.prepare("UPDATE competitions SET status = 'closed' WHERE id = ?").run(compId);
  assert.ok(await createOfficialAccount(db, { full_name: 'Olive', email: 'olive@test.test', password: PASSWORD }));
  const official = await login(app, 'olive@test.test');
  // One Record results button covers poomsae scores too.
  const officialHome = (await official.get('/official')).text;
  assert.match(officialHome, new RegExp(`href="${review.replace(/poomsae$/, 'results')}">Record results`));
  assert.doesNotMatch(officialHome, />Poomsae scores</);
  await score(official, anaSolo, '8.5');
  await score(official, eveSolo, '8.9');
  await score(official, eveSolo, '11');
  assert.deepEqual(entries().slice(0, 2).map((e) => e.score), [8.5, 8.9], 'a bad score changes nothing');
  assert.equal((await post(official, `${review}/review`, { single: `rejected:${anaSolo.id}`, [`note_${anaSolo.id}`]: 'x' }, review)).status, 403);

  // A scored entry can't be reviewed, and the competition can't reopen.
  await post(admin, `${review}/review`, { single: `rejected:${anaSolo.id}`, [`note_${anaSolo.id}`]: 'Wrong belt' }, review);
  assert.equal(entries()[0].status, 'approved');
  await post(admin, `/admin/competitions/${compId}/status`, { status: 'open' }, '/admin/competitions');
  assert.equal(db.prepare('SELECT status FROM competitions WHERE id = ?').get(compId).status, 'closed');
  assert.match((await admin.get(review.replace(/poomsae$/, 'results'))).text, /1st<\/strong>[\s\S]*Eve Reyes[\s\S]*2nd<\/strong>[\s\S]*Ana Reyes/);

  // The coach sees their places; a cleared score is logged and unplaces the entry.
  assert.match((await club.get(page)).text, /Ana Reyes<\/strong><\/td>[\s\S]*?<td>Silver<\/td>/, '2nd place in a ranked division is silver');
  await score(official, anaSolo, '');
  assert.equal(entries()[0].score, null);
  assert.ok(db.prepare("SELECT 1 FROM activity_log WHERE action = 'poomsae.score_cleared'").get());

  // Kyorugi-only competitions have no poomsae, and poomsae-only ones skip the kyorugi page.
  const kyorugi = openCompetition(db, { name: 'Kyorugi only' });
  assert.equal((await club.get(`/club/competitions/${kyorugi}/poomsae`)).status, 404);
  assert.equal((await admin.get(`/admin/competitions/${kyorugi}/poomsae`)).status, 404);
  const forms = openCompetition(db, { name: 'Forms only', events: 'poomsae' });
  const formsPage = (await club.get(`/club/competitions/${forms}`)).text;
  assert.match(formsPage, /name="poomsae_individual"/);
  assert.doesNotMatch(formsPage, /name="fighter_ids"/);
  assert.match((await request(app).get(`/competitions/${forms}`)).text, /Poomsae divisions/);
  assert.doesNotMatch((await request(app).get(`/competitions/${forms}`)).text, /Kyorugi divisions/);
});

test('poomsae has its own age groups, edited in division setup, and older entries move to them', async () => {
  const { app, db } = await setup();
  const admin = await login(app, 'admin@test.test');
  const both = openCompetition(db, { name: 'Both', events: 'both' });
  const forms = openCompetition(db, { name: 'Forms', events: 'poomsae' });
  const path = (id) => `/admin/competitions/${id}/setup`;
  const groups = (id) => db.prepare('SELECT name, min_age, max_age FROM poomsae_age_groups WHERE competition_id = ? ORDER BY min_age').all(id);

  // New competitions start with the default brackets, Under 30 as senior.
  assert.deepEqual(groups(both).find((g) => g.name === 'Senior (U30)'), { name: 'Senior (U30)', min_age: 18, max_age: 30 });
  assert.match((await admin.get(path(both))).text, /Poomsae age groups[\s\S]*Kyorugi age groups and weight classes/);
  const formsPage = (await admin.get(path(forms))).text;
  assert.match(formsPage, /Poomsae age groups/);
  assert.doesNotMatch(formsPage, /weight classes/, 'a poomsae-only competition has no weights to set');

  // Overlaps are refused; a good list replaces the old one. Kyorugi stays untouched.
  const kyorugiBefore = loadDivisionSetup(db, forms).weightClasses.length;
  const bad = await post(admin, path(forms), { poomsae_name: ['U18', 'U30'], poomsae_min: ['12', '17'], poomsae_max: ['17', '30'] }, path(forms));
  assert.equal(bad.status, 400);
  assert.match(bad.text, /Poomsae age groups U18 and U30 overlap/);
  await post(admin, path(forms), { poomsae_name: ['U18', 'U30', 'Over 30'], poomsae_min: ['12', '18', '31'], poomsae_max: ['17', '30', '99'] }, path(forms));
  assert.deepEqual(groups(forms).map((g) => g.name), ['U18', 'U30', 'Over 30']);
  assert.equal(loadDivisionSetup(db, forms).weightClasses.length, kyorugiBefore);
  assert.match((await request(app).get(`/competitions/${forms}`)).text, /Over 30<\/strong><\/td><td class="nowrap">31–99/);
});

test('migrating to version 13 moves poomsae entries onto poomsae age groups', () => {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  initialise(db);
  const club = createClub(db, { name: 'Club', city: 'City' });
  const comp = openCompetition(db, { events: 'poomsae' });
  const fighter = db.prepare("INSERT INTO fighters (club_id, first_name, last_name, gender, date_of_birth, belt_rank) VALUES (?, 'A', 'B', 'F', '2000-01-01', 7)").run(club).lastInsertRowid;
  const kyorugiAge = db.prepare('SELECT id FROM age_groups WHERE competition_id = ? ORDER BY min_age DESC').get(comp).id;
  const belt = db.prepare('SELECT id FROM belt_groups WHERE competition_id = ? AND min_rank = 3').get(comp).id;
  // Rebuild the version 12 shape: entries referencing age_groups, no poomsae groups.
  db.pragma('foreign_keys = OFF');
  db.exec(`DELETE FROM poomsae_age_groups; DROP TABLE poomsae_entries;
    CREATE TABLE poomsae_entries (id INTEGER PRIMARY KEY, competition_id INTEGER NOT NULL REFERENCES competitions(id) ON DELETE CASCADE,
      club_id INTEGER NOT NULL REFERENCES clubs(id) ON DELETE CASCADE, event TEXT NOT NULL, gender TEXT NOT NULL,
      age_group_id INTEGER NOT NULL REFERENCES age_groups(id), belt_group_id INTEGER NOT NULL REFERENCES belt_groups(id),
      status TEXT NOT NULL DEFAULT 'pending', review_note TEXT NOT NULL DEFAULT '', reviewed_at TEXT, score REAL, scored_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')));`);
  db.pragma('foreign_keys = ON');
  const entry = db.prepare("INSERT INTO poomsae_entries (competition_id, club_id, event, gender, age_group_id, belt_group_id, status) VALUES (?, ?, 'individual', 'F', ?, ?, 'approved')").run(comp, club, kyorugiAge, belt).lastInsertRowid;
  db.prepare('INSERT INTO poomsae_members (entry_id, fighter_id, age_at_event) VALUES (?, ?, 35)').run(entry, fighter);
  db.pragma('user_version = 12');

  migrate(db);
  assert.equal(db.pragma('user_version', { simple: true }), 55);
  const moved = db.prepare('SELECT a.name, e.status FROM poomsae_entries e JOIN poomsae_age_groups a ON a.id = e.age_group_id WHERE e.id = ?').get(entry);
  assert.deepEqual(moved, { name: 'U40', status: 'approved' });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM poomsae_members').get().n, 1);
  assert.deepEqual(db.pragma('foreign_key_check'), []);
});

test('poomsae score round then bracket: the top entries are seeded in, and officials record winners', async () => {
  const { app, db } = await setup();
  const compId = openCompetition(db, { name: 'Cut Cup', events: 'poomsae', poomsae_format: 'cut', poomsae_cut: 2 });
  const club = await signUpClub(app, 'Tigers', 'tigers@test.test');
  const names = ['Ana', 'Eve', 'Fay'];
  const ids = [];
  for (const first of names) ids.push(await addFighter(club, { first_name: first, gender: 'F', date_of_birth: JUNIOR_DOB, belt_rank: '7' }));
  const page = `/club/competitions/${compId}/poomsae`;
  await post(club, `${page}/enter`, { event: 'individual', fighter_ids: ids.map(String) }, page);
  const admin = await login(app, 'admin@test.test');
  const review = `/admin/competitions/${compId}/poomsae`;
  checkCards(db); // These approvals aren't about cards; the card checks have their own tests.
  await post(admin, `${review}/review`, { bulk: 'approve-pending' }, review);
  db.prepare("UPDATE competitions SET status = 'closed' WHERE id = ?").run(compId);
  const [ana, eve, fay] = db.prepare('SELECT id FROM poomsae_entries WHERE competition_id = ? ORDER BY id').all(compId).map((r) => r.id);
  const division = db.prepare('SELECT event, gender, age_group_id, belt_group_id FROM poomsae_entries WHERE id = ?').get(ana);
  const key = [division.event, division.gender, division.age_group_id, division.belt_group_id].join('-');
  const bouts = () => db.prepare('SELECT * FROM poomsae_bouts WHERE competition_id = ? ORDER BY round, position').all(compId);
  const score = (entry, value) => post(admin, `${review}/${entry}/score`, { score: value }, review);
  const draw = () => post(admin, `${review}/draw`, { division: key }, review);

  // Three entries and a cut of two: a score round first. Drawing waits for every score and no tie at the line.
  assert.match((await admin.get(review.replace(/poomsae$/, 'bouts'))).text, /Format: <strong>Score round, top 2<\/strong>[\s\S]*Score every entry first: 3 still need a score/);
  await score(ana, '8.5');
  await score(eve, '7');
  await score(fay, '7');
  await draw();
  assert.equal(bouts().length, 0);
  assert.match((await admin.get(review.replace(/poomsae$/, 'bouts'))).text, /tied on 7.00 at the cut line/);
  await score(eve, '7.2');
  await draw();
  const [final] = bouts();
  assert.deepEqual([bouts().length, final.blue_entry_id, final.red_entry_id, final.blue_seed, final.red_seed], [1, ana, eve, 1, 2], 'seeded by rank');

  // The draw locks the scores and approvals of that division.
  await score(eve, '9');
  assert.equal(db.prepare('SELECT score FROM poomsae_entries WHERE id = ?').get(eve).score, 7.2);
  await post(admin, `${review}/review`, { single: `rejected:${fay}`, [`note_${fay}`]: 'x' }, review);
  assert.equal(db.prepare('SELECT status FROM poomsae_entries WHERE id = ?').get(fay).status, 'approved');

  // An official records the final. Medals come from the bracket; the coach sees each result.
  assert.ok(await createOfficialAccount(db, { full_name: 'Olive', email: 'olive@test.test', password: PASSWORD }));
  const official = await login(app, 'olive@test.test');
  assert.equal((await post(official, `${review}/draw`, { division: key }, review)).status, 403, 'only admins draw');
  await post(official, `${review}/bouts/${final.id}`, { winner: 'red' }, review);
  assert.equal(bouts()[0].winner_entry_id, eve);
  const mine = (await club.get(page)).text;
  assert.match(mine, /Eve Reyes<\/strong><\/td>[\s\S]*?<td>Gold<\/td>/);
  assert.match(mine, /Ana Reyes<\/strong><\/td>[\s\S]*?<td>Silver<\/td>/);
  assert.match(mine, /Fay Reyes<\/strong><\/td>[\s\S]*?<td>Not in the top 2 \(3rd · 7.00\)<\/td>/);
  assert.doesNotMatch(mine, /<svg class="bracket"/, 'brackets wait for publishing');
  await post(admin, `${review}/publish`, { stage: 'brackets' }, review);
  assert.match((await club.get(page)).text, /<svg class="bracket"/);
  assert.match((await admin.get(review.replace(/poomsae$/, 'results'))).text, /Poomsae medal standings/);

  // Results keep the bracket; undoing them lets the admin delete and redraw it.
  await post(admin, `${review}/delete-bracket`, { division: key }, review);
  assert.equal(bouts().length, 1);
  await post(official, `${review}/bouts/${final.id}`, { action: 'clear' }, review);
  await post(admin, `/admin/competitions/${compId}/status`, { status: 'open' }, '/admin/competitions');
  assert.equal(db.prepare('SELECT status FROM competitions WHERE id = ?').get(compId).status, 'closed', 'no reopening with poomsae results');
  assert.match((await admin.get(`/admin/competitions/${compId}/edit`)).text, /<select id="poomsae_format" name="poomsae_format" disabled>/);
  await post(admin, `${review}/delete-bracket`, { division: key }, review);
  assert.equal(bouts().length, 0);
});

test('poomsae single elimination draws straight away, with byes and no scores', async () => {
  const { app, db } = await setup();
  const compId = openCompetition(db, { name: 'Bracket Cup', events: 'poomsae', poomsae_format: 'elimination' });
  const club = await signUpClub(app, 'Tigers', 'tigers@test.test');
  const ids = [];
  for (const first of ['Ana', 'Eve', 'Fay']) ids.push(await addFighter(club, { first_name: first, gender: 'F', date_of_birth: JUNIOR_DOB, belt_rank: '7' }));
  const page = `/club/competitions/${compId}/poomsae`;
  await post(club, `${page}/enter`, { event: 'individual', fighter_ids: ids.map(String) }, page);
  const admin = await login(app, 'admin@test.test');
  const review = `/admin/competitions/${compId}/poomsae`;
  checkCards(db); // These approvals aren't about cards; the card checks have their own tests.
  await post(admin, `${review}/review`, { bulk: 'approve-pending' }, review);
  db.prepare("UPDATE competitions SET status = 'closed' WHERE id = ?").run(compId);
  const before = (await admin.get(review.replace(/poomsae$/, 'results'))).text;
  assert.doesNotMatch(before, /class="score-input"/);
  const [entry] = db.prepare('SELECT id FROM poomsae_entries WHERE competition_id = ?').all(compId);
  await post(admin, `${review}/${entry.id}/score`, { score: '8' }, review);
  assert.equal(db.prepare('SELECT score FROM poomsae_entries WHERE id = ?').get(entry.id).score, null);
  await post(admin, `${review}/draw`, { division: 'all' }, review);
  const bouts = db.prepare('SELECT * FROM poomsae_bouts WHERE competition_id = ? ORDER BY round, position').all(compId);
  assert.deepEqual([bouts.length, bouts.filter((b) => b.is_bye).length, bouts.filter((b) => b.bout_number).length], [3, 1, 2], 'three entries: one bye, two bouts');
  assert.match((await admin.get(review.replace(/poomsae$/, 'bouts'))).text, /<svg class="bracket"/);
  assert.match((await request(app).get(`/competitions/${compId}`)).text, /single-elimination bracket/);
});

test('poomsae divisions choose their own format and day, and brackets get courts and times', async () => {
  const { app, db } = await setup();
  const compId = openCompetition(db, { name: 'Mixed Cup', events: 'poomsae', event_date: `${EVENT_YEAR}-12-01` });
  saveEventDates(db, compId, [`${EVENT_YEAR}-12-01`, `${EVENT_YEAR}-12-02`]);
  const club = await signUpClub(app, 'Tigers', 'tigers@test.test');
  const girls = [];
  for (const first of ['Ana', 'Eve', 'Fay']) girls.push(await addFighter(club, { first_name: first, gender: 'F', date_of_birth: JUNIOR_DOB, belt_rank: '7' }));
  const boys = [];
  for (const first of ['Ben', 'Cal']) boys.push(await addFighter(club, { first_name: first, gender: 'M', date_of_birth: JUNIOR_DOB, belt_rank: '7' }));
  const page = `/club/competitions/${compId}/poomsae`;
  await post(club, `${page}/enter`, { event: 'individual', fighter_ids: [...girls, ...boys].map(String) }, page);
  const admin = await login(app, 'admin@test.test');
  const review = `/admin/competitions/${compId}/poomsae`;
  checkCards(db); // These approvals aren't about cards; the card checks have their own tests.
  await post(admin, `${review}/review`, { bulk: 'approve-pending' }, review);
  db.prepare("UPDATE competitions SET status = 'closed' WHERE id = ?").run(compId);
  const keyOf = (gender) => {
    const e = db.prepare('SELECT event, gender, age_group_id, belt_group_id FROM poomsae_entries WHERE competition_id = ? AND gender = ?').get(compId, gender);
    return [e.event, e.gender, e.age_group_id, e.belt_group_id].join('-');
  };
  const [female, male] = [keyOf('F'), keyOf('M')];

  // The competition ranks by score; the girls' division switches to single elimination on day 2.
  // Times aren't on the form any more; they stay as saved and only order each court.
  await post(admin, `${review}/schedule`, { courts: '2' }, review);
  db.prepare("UPDATE competitions SET poomsae_start = '13:00', poomsae_minutes = 6 WHERE id = ?").run(compId);
  await post(admin, `${review}/division`, { division: female, format: 'elimination', cut: '', day: '2' }, review);
  const text = (await admin.get(review.replace(/poomsae$/, 'divisions'))).text;
  assert.match(text, new RegExp(`id="division-${female}".*?Format: <strong>Single elimination`, 's'));
  assert.match(text, new RegExp(`id="division-${male}".*?Format: <strong>Ranked by score`, 's'));
  await post(admin, `${review}/draw`, { division: 'all' }, review);
  const bouts = db.prepare('SELECT * FROM poomsae_bouts WHERE competition_id = ? AND is_bye = 0 ORDER BY bout_number').all(compId);
  assert.deepEqual(bouts.map((b) => [b.day, b.court, b.bout_number, b.start_time]), [[2, 1, 1, '13:00'], [2, 1, 2, '13:06']], 'only the girls are drawn, on day 2 from 13:00');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM poomsae_bouts WHERE division_key = ?').get(male).n, 0, 'the boys stay ranked by score');

  // Schedule changes retime the bracket; the format is fixed once drawn, the day isn't.
  db.prepare("UPDATE competitions SET poomsae_start = '09:30', poomsae_minutes = 5 WHERE id = ?").run(compId);
  await post(admin, `${review}/schedule`, { courts: '2' }, review);
  assert.equal(db.prepare('SELECT start_time FROM poomsae_bouts WHERE competition_id = ? AND bout_number = 1').get(compId).start_time, '09:30');
  await post(admin, `${review}/division`, { division: female, format: 'score', day: '1' }, review);
  assert.deepEqual(db.prepare('SELECT format, day FROM poomsae_divisions WHERE division_key = ?').get(female), { format: 'elimination', day: 1 });
  assert.equal(db.prepare('SELECT DISTINCT day FROM poomsae_bouts WHERE division_key = ?').get(female).day, 1);
  await post(admin, `${review}/publish`, { stage: 'brackets' }, review);
  const mine = (await club.get(page)).text;
  assert.match(mine, /Day: <strong>1 \([^)]+\)<\/strong><\/span><span>Court: <strong>1<\/strong>/);
  assert.doesNotMatch(mine, /09:30/, 'times are not shown');

  // Officials can't change the schedule.
  assert.ok(await createOfficialAccount(db, { full_name: 'Olive', email: 'olive@test.test', password: PASSWORD }));
  const official = await login(app, 'olive@test.test');
  assert.equal((await post(official, `${review}/schedule`, { courts: '1', start: '08:00', minutes: '5', rest: '0' }, review)).status, 403);
  assert.doesNotMatch((await official.get(review)).text, /Save schedule/);
});

test('ranked poomsae gets a random performance order with times, published to coaches and downloadable', async () => {
  const { app, db, mailer } = await setup();
  const compId = openCompetition(db, { name: 'Order Cup', events: 'poomsae' });
  const club = await signUpClub(app, 'Tigers', 'tigers@test.test');
  for (const first of ['Ana', 'Eve', 'Fay']) await addFighter(club, { first_name: first, gender: 'F', date_of_birth: JUNIOR_DOB, belt_rank: '7' });
  for (const first of ['Ben', 'Cal']) await addFighter(club, { first_name: first, gender: 'M', date_of_birth: JUNIOR_DOB, belt_rank: '7' });
  const ids = db.prepare('SELECT id FROM fighters ORDER BY id').all().map((r) => String(r.id));
  const page = `/club/competitions/${compId}/poomsae`;
  await post(club, `${page}/enter`, { event: 'individual', fighter_ids: ids }, page);
  const admin = await login(app, 'admin@test.test');
  const review = `/admin/competitions/${compId}/poomsae`;
  checkCards(db); // These approvals aren't about cards; the card checks have their own tests.
  await post(admin, `${review}/review`, { bulk: 'approve-pending' }, review);
  const pdf = (agent, path) => agent.get(path).buffer(true).parse((res, callback) => {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(chunk));
    res.on('end', () => callback(null, Buffer.concat(chunks)));
  });

  // Lists wait until registration closes. Then one button orders every ranked division.
  await post(admin, `${review}/order`, { division: 'all' }, review);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM poomsae_entries WHERE perform_order IS NOT NULL').get().n, 0);
  db.prepare("UPDATE competitions SET status = 'closed' WHERE id = ?").run(compId);
  assert.match((await admin.get(review.replace(/poomsae$/, 'bouts'))).text, /Make 2 performance lists/);
  await post(admin, `${review}/order`, { division: 'all' }, review);
  const lists = db.prepare('SELECT gender, perform_order, perform_time FROM poomsae_entries WHERE competition_id = ? ORDER BY perform_time').all(compId);
  assert.deepEqual(lists.map((e) => e.perform_time), ['09:00', '09:05', '09:10', '09:15', '09:20'], 'one court, five minutes each, one list after the other');
  ['M', 'F'].forEach((gender) => {
    assert.deepEqual(lists.filter((e) => e.gender === gender).map((e) => e.perform_order), gender === 'M' ? [1, 2] : [1, 2, 3]);
  });
  assert.match((await admin.get(review.replace(/poomsae$/, 'bouts'))).text, /Day: <strong>1 \([^)]+\)<\/strong><\/span><span>Court: <strong>1<\/strong>[\s\S]*?Performance order/);

  // An entry in a list can't be rejected, and a scored list can't be redrawn or cleared.
  const [first] = db.prepare("SELECT id, event, gender, age_group_id, belt_group_id FROM poomsae_entries WHERE gender = 'F' ORDER BY perform_order").all();
  const key = [first.event, first.gender, first.age_group_id, first.belt_group_id].join('-');
  await post(admin, `${review}/review`, { single: `rejected:${first.id}`, [`note_${first.id}`]: 'x' }, review);
  assert.equal(db.prepare('SELECT status FROM poomsae_entries WHERE id = ?').get(first.id).status, 'approved');
  await post(admin, `${review}/${first.id}/score`, { score: '8.2' }, review);
  const before = db.prepare('SELECT id, perform_order FROM poomsae_entries WHERE gender = ? ORDER BY id').all('F');
  await post(admin, `${review}/order`, { division: key }, review);
  await post(admin, `${review}/clear-order`, { division: key }, review);
  assert.deepEqual(db.prepare('SELECT id, perform_order FROM poomsae_entries WHERE gender = ? ORDER BY id').all('F'), before);

  // The PDF has every list. Coaches see their divisions once published, and are emailed.
  const all = await pdf(admin, `/admin/competitions/${compId}/poomsae.pdf`);
  assert.equal(all.status, 200);
  assert.equal(all.headers['content-type'], 'application/pdf');
  assert.equal(all.body.subarray(0, 5).toString(), '%PDF-');
  // With courts as they free up, the staff copy gains a QR code per division.
  db.prepare("UPDATE competitions SET court_mode = 'free' WHERE id = ?").run(compId);
  assert.ok((await pdf(admin, `/admin/competitions/${compId}/poomsae.pdf`)).body.length > all.body.length + 1000, 'QR codes drawn');
  db.prepare("UPDATE competitions SET court_mode = 'fixed' WHERE id = ?").run(compId);
  assert.equal((await pdf(club, `${page}.pdf`)).status, 404);
  assert.doesNotMatch((await club.get(page)).text, /Performance order and brackets/);
  await post(admin, `${review}/publish`, { stage: 'lists' }, review);
  assert.ok(mailer.sent.some((m) => m.subject === 'Poomsae performance order published: Order Cup'));
  const mine = (await club.get(page)).text;
  assert.match(mine, /Performance order and brackets[\s\S]*?class="own-row"/);
  assert.equal((await pdf(club, `${page}.pdf`)).status, 200);
  await post(admin, `${review}/unpublish`, { stage: 'lists' }, review);
  assert.equal((await pdf(club, `${page}.pdf`)).status, 404);

  // An unscored list can be redrawn in place or cleared.
  const boys = db.prepare("SELECT id, event, gender, age_group_id, belt_group_id FROM poomsae_entries WHERE gender = 'M'").get();
  const boysKey = [boys.event, boys.gender, boys.age_group_id, boys.belt_group_id].join('-');
  await post(admin, `${review}/clear-order`, { division: boysKey }, review);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM poomsae_entries WHERE gender = 'M' AND perform_order IS NOT NULL").get().n, 0);
  await post(admin, `/admin/competitions/${compId}/status`, { status: 'open' }, '/admin/competitions');
  assert.equal(db.prepare('SELECT status FROM competitions WHERE id = ?').get(compId).status, 'closed', 'no reopening while lists exist');
});

test('published bout lists are public: kyorugi, and poomsae order and brackets as separate stages', async () => {
  const { app, db } = await setup();
  const visitor = request(app);
  const pdfOf = (path) => visitor.get(path).buffer(true).parse((res, callback) => {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(chunk));
    res.on('end', () => callback(null, Buffer.concat(chunks)));
  });

  // Kyorugi: nothing public until the bout list is published.
  const { compId, admin } = await closedCompetitionWithFighters(db, app, [['T', 'Alpha'], ['D', 'Bravo']]);
  const path = `/admin/competitions/${compId}/bouts`;
  await post(admin, `${path}/generate`, {}, path);
  assert.equal((await visitor.get(`/competitions/${compId}/bouts`)).status, 404);
  const boutListLink = (id) => new RegExp(`href="/competitions/${id}/bouts">Bout list`);
  assert.doesNotMatch((await visitor.get(`/competitions/${compId}`)).text, boutListLink(compId));
  await post(admin, `${path}/publish`, {}, path);
  const bouts = (await visitor.get(`/competitions/${compId}/bouts`)).text;
  assert.match(bouts, /Ana Alpha|Alpha Ana/);
  assert.match(bouts, /<svg class="bracket"/);
  assert.doesNotMatch(bouts, new RegExp(JUNIOR_DOB), 'no birth dates');
  assert.match((await visitor.get(`/competitions/${compId}`)).text, boutListLink(compId));
  const kyorugiPdf = await pdfOf(`/competitions/${compId}/bouts.pdf`);
  assert.equal(kyorugiPdf.status, 200);
  assert.equal(kyorugiPdf.body.subarray(0, 5).toString(), '%PDF-');
  await post(admin, `${path}/unpublish`, {}, path);
  assert.equal((await visitor.get(`/competitions/${compId}/bouts`)).status, 404);

  // Poomsae: a score round of three with a cut of two, then a bracket.
  const formsId = openCompetition(db, { name: 'Forms', events: 'poomsae', poomsae_format: 'cut', poomsae_cut: 2 });
  const club = await signUpClub(app, 'Cranes', 'cranes@test.test');
  const ids = [];
  for (const first of ['Ana', 'Eve', 'Fay']) ids.push(String(await addFighter(club, { first_name: first, last_name: 'Crane', gender: 'F', date_of_birth: JUNIOR_DOB, belt_rank: '7' })));
  const page = `/club/competitions/${formsId}/poomsae`;
  await post(club, `${page}/enter`, { event: 'individual', fighter_ids: ids }, page);
  const review = `/admin/competitions/${formsId}/poomsae`;
  checkCards(db); // These approvals aren't about cards; the card checks have their own tests.
  await post(admin, `${review}/review`, { bulk: 'approve-pending' }, review);
  db.prepare("UPDATE competitions SET status = 'closed' WHERE id = ?").run(formsId);
  // Two poomsae courts: the score round takes court 1, so its bracket lands on court 2.
  await post(admin, `${review}/schedule`, { courts: '2', start: '09:00', minutes: '5', rest: '0' }, review);
  await post(admin, `${review}/order`, { division: 'all' }, review);
  const publicPage = `/competitions/${formsId}/bouts`;
  assert.equal((await visitor.get(publicPage)).status, 404, 'nothing until published');
  assert.equal((await visitor.get(`/competitions/${formsId}/poomsae`)).headers.location, `${publicPage}?event=poomsae`, 'old links still work');

  // Publish the first draw (the score round order) on its own.
  assert.doesNotMatch((await admin.get(review.replace(/poomsae$/, 'bouts'))).text, /Publish poomsae brackets/);
  await post(admin, `${review}/publish`, { stage: 'lists' }, review);
  let text = (await visitor.get(publicPage)).text;
  assert.match(text, /Performance order, drawn at random/);
  assert.match(text, /Ana Crane/);
  assert.doesNotMatch(text, /<svg class="bracket"/);
  assert.match((await visitor.get(`/competitions/${formsId}`)).text, boutListLink(formsId));

  // Score, draw the bracket: it stays hidden until its own publish.
  const entries = db.prepare('SELECT id FROM poomsae_entries WHERE competition_id = ? ORDER BY id').all(formsId);
  for (const [i, entry] of entries.entries()) await post(admin, `${review}/${entry.id}/score`, { score: String(8 - i) }, review);
  const e = db.prepare('SELECT event, gender, age_group_id, belt_group_id FROM poomsae_entries WHERE id = ?').get(entries[0].id);
  await post(admin, `${review}/draw`, { division: [e.event, e.gender, e.age_group_id, e.belt_group_id].join('-') }, review);
  // The admin page shows where each part runs: the list in the header, the bracket above it.
  assert.match((await admin.get(review.replace(/poomsae$/, 'bouts'))).text, /Court: <strong>1<\/strong>[\s\S]*?<h3>Bracket<\/h3>[\s\S]*?>Delete bracket<[\s\S]*?<p class="stats">[\s\S]*?Court: <strong>2<\/strong>/);
  assert.doesNotMatch((await visitor.get(publicPage)).text, /<svg class="bracket"/);
  assert.match((await admin.get(review.replace(/poomsae$/, 'bouts'))).text, /Publish poomsae brackets/);
  await post(admin, `${review}/publish`, { stage: 'brackets' }, review);
  text = (await visitor.get(publicPage)).text;
  assert.match(text, /<svg class="bracket"/);
  assert.match(text, /FINAL ROUND/);
  const poomsaePdf = await pdfOf(`${publicPage}.pdf`);
  assert.equal(poomsaePdf.status, 200);

  // Hiding the order leaves the brackets; hiding both takes the page down.
  await post(admin, `${review}/unpublish`, { stage: 'lists' }, review);
  text = (await visitor.get(publicPage)).text;
  assert.match(text, /<svg class="bracket"/);
  assert.doesNotMatch(text, /Performance order, drawn at random/);
  await post(admin, `${review}/unpublish`, { stage: 'brackets' }, review);
  assert.equal((await visitor.get(publicPage)).status, 404);
  assert.equal((await post(club, `${review}/publish`, { stage: 'lists' }, page)).status, 403, 'coaches cannot publish');
});

test('the bout list can be drawn before the weigh-in, and athletes out at the weigh-in give walkovers', async () => {
  const { app, db } = await setup();
  const { compId, admin } = await closedCompetitionWithFighters(db, app, [['T', 'Alpha'], ['D', 'Bravo'], ['T', 'Charlie']]);
  const bouts = `/admin/competitions/${compId}/bouts`;
  const weighIn = `/admin/competitions/${compId}/weigh-in`;
  assert.match((await admin.get(bouts)).text, /You can draw now and run the weigh-in afterwards/);
  await post(admin, `${bouts}/generate`, {}, bouts);
  const all = () => db.prepare('SELECT * FROM bouts WHERE competition_id = ? ORDER BY round, position').all(compId);
  const first = all().find((b) => b.round === 1 && !b.is_bye);
  const final = () => all().find((b) => b.round === 2);
  const [x, y] = [first.blue_registration_id, first.red_registration_id];
  const z = [final().blue_registration_id, final().red_registration_id].find(Boolean);
  const weigh = (id, fields) => post(admin, `${weighIn}/${id}`, fields, weighIn);
  const result = (bout, fields) => post(admin, `/admin/competitions/${compId}/results/${bout.id}`, fields, `/admin/competitions/${compId}/results`);

  // The weigh-in stays open after the draw, without moving anyone's class.
  const page = (await admin.get(weighIn)).text;
  assert.match(page, /The bout list is drawn, so athletes stay in their weight class/);
  // One row per first bout: both athletes of bout 1 side by side, and the bye on its own row.
  const rows = page.split('<li class="weigh-bout">').slice(1);
  assert.equal(rows.length, 2, 'the bout and the bye');
  assert.match(rows[0], new RegExp(`<strong>${first.bout_number}</strong>[\\s\\S]*id="reg-${x}"[\\s\\S]*id="reg-${y}"`));
  assert.match(rows[1], new RegExp(`<strong>Bye</strong>[\\s\\S]*then bout ${final().bout_number}[\\s\\S]*id="reg-${z}"`));
  assert.doesNotMatch(page, /Not in the bout list/, 'everyone is drawn');
  // A filter keeps the whole bout, so the opponent shows too.
  const lastName = db.prepare('SELECT f.last_name FROM registrations r JOIN fighters f ON f.id = r.fighter_id WHERE r.id = ?').get(y).last_name;
  const filtered = (await admin.get(`${weighIn}?q=${encodeURIComponent(lastName)}`)).text;
  assert.equal(filtered.split('<li class="weigh-bout">').length - 1, 1);
  assert.match(filtered, new RegExp(`id="reg-${x}"`), 'with their opponent');

  // The athlete with a bye misses the weigh-in: their opponent isn't known yet, so nothing happens until then.
  await weigh(z, { action: 'no_show' });
  assert.equal(final().winner_registration_id, null);
  await result(first, { winner: 'blue' });
  assert.deepEqual([final().winner_registration_id, final().walkover], [x, 1], 'the walkover follows as soon as the opponent is known');
  assert.ok(db.prepare("SELECT 1 FROM activity_log WHERE action = 'result.walkover'").get());

  // A walkover changes only through the weigh-in.
  await result(final(), { action: 'clear' });
  assert.equal(final().winner_registration_id, x);
  assert.match((await admin.get(bouts)).text, /<text class="winner [^"]*"[^>]*>W\.O\. /);

  // No silver for losing the final by walkover; the semifinal loser keeps bronze.
  const medals = computeMedals(loadBoutList(db, compId)).divisions[0];
  assert.deepEqual([medals.gold.registrationId, medals.silver, medals.bronze.map((b) => b.registrationId)], [x, null, [y]]);

  // Undoing the weigh-in takes the walkover back; disqualifying gives it again.
  await weigh(z, { action: 'reset' });
  assert.deepEqual([final().winner_registration_id, final().walkover], [null, 0]);
  await weigh(z, { action: 'check', weight_kg: '60' });
  assert.match((await admin.get(weighIn)).text, /Disqualify: walkover/);
  assert.doesNotMatch((await admin.get(weighIn)).text, /value="move"/);
  await weigh(z, { action: 'disqualify' });
  assert.deepEqual([final().winner_registration_id, final().walkover], [x, 1]);

  // An athlete whose walkover a later result built on can't be undone.
  await weigh(z, { action: 'reset' });
  await result(first, { action: 'clear' });
  await weigh(y, { action: 'disqualify' });
  assert.deepEqual([all().find((b) => b.id === first.id).winner_registration_id, all().find((b) => b.id === first.id).walkover], [x, 1]);
  await result(final(), { winner: final().blue_registration_id === x ? 'blue' : 'red' });
  await weigh(y, { action: 'reset' });
  assert.equal(db.prepare('SELECT weigh_status FROM registrations WHERE id = ?').get(y).weigh_status, 'disqualified');
});

test('poomsae on court screens and the mat page, judges\' scores, and final results for both events', async () => {
  const { app, db } = await setup();
  const visitor = request(app);
  const { compId, admin, club } = await closedCompetitionWithFighters(db, app, [['T', 'Alpha'], ['D', 'Bravo']]);
  db.prepare("UPDATE competitions SET events = 'both' WHERE id = ?").run(compId);
  const competition = () => db.prepare('SELECT * FROM competitions WHERE id = ?').get(compId);
  const tigers = db.prepare("SELECT id FROM clubs WHERE name = 'Tigers'").get().id;
  for (const first of ['Ana', 'Eve', 'Fay']) {
    const id = await addFighter(club, { first_name: first, last_name: 'Form', gender: 'F', date_of_birth: JUNIOR_DOB, belt_rank: '7' });
    assert.ok(enterPoomsae(db, competition(), tigers, 'individual', [db.prepare('SELECT * FROM fighters WHERE id = ?').get(id)]).ok);
  }
  db.prepare("UPDATE poomsae_entries SET status = 'approved'").run();
  const review = `/admin/competitions/${compId}/poomsae`;
  const score = (id) => db.prepare('SELECT score FROM poomsae_entries WHERE id = ?').get(id).score;
  const performer = (place) => db.prepare(
    `SELECT e.id, f.first_name FROM poomsae_entries e JOIN poomsae_members m ON m.entry_id = e.id JOIN fighters f ON f.id = m.fighter_id WHERE e.perform_order = ?`
  ).get(place);

  // Five judges: the highest and lowest marks are dropped.
  await post(admin, `${review}/schedule`, { courts: '1', start: '10:00', minutes: '5', rest: '0', judges: '5' }, review);
  assert.equal(competition().poomsae_judges, 5);
  await post(admin, `${review}/order`, { division: 'all' }, review);
  const mat = `${review}/mat/1/1`;
  const matPage = (await admin.get(mat)).text;
  assert.match(matPage, new RegExp(`${performer(1).first_name} Form[\\s\\S]*?name="judge_5"`), 'the first performer is on, with a box per judge');
  const atMat = { back: 'mat', day: '1', court: '1' };
  await post(admin, `${review}/${performer(1).id}/score`, { judge_1: '8', ...atMat }, mat);
  assert.equal(score(performer(1).id), null, 'every judge must be entered');
  const saved = await post(admin, `${review}/${performer(1).id}/score`, { judge_1: '7.0', judge_2: '7.8', judge_3: '7.9', judge_4: '8.0', judge_5: '9.5', ...atMat }, mat);
  assert.equal(saved.headers.location, mat, 'back to the mat page');
  assert.equal(score(performer(1).id), 7.9);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM poomsae_judge_scores WHERE entry_id = ?').get(performer(1).id).n, 5);
  assert.match((await admin.get(mat)).text, new RegExp(`<h2>${performer(2).first_name} Form `), 'the next performer is on');
  assert.match((await admin.get(mat)).text, /\(judges 7\.00, 7\.80, 7\.90, 8\.00, 9\.50\)/);
  await post(admin, `${review}/schedule`, { courts: '1', start: '10:00', minutes: '5', rest: '0', judges: '3' }, review);
  assert.equal(competition().poomsae_judges, 5, 'the judge count stays once there are scores');

  // The poomsae court screen: staff straight away, coaches once the order is published.
  const screen = `/screens/${compId}/court/1/1`;
  assert.equal((await admin.get(`/screens/${compId}/poomsae/1/1`)).headers.location, screen, 'the old poomsae court screen moved');
  assert.match((await admin.get(screen)).text, new RegExp(`Now performing[\\s\\S]*?${performer(2).first_name} Form`));
  assert.equal((await club.get(screen)).status, 404);
  await post(admin, `${review}/publish`, { stage: 'lists' }, review);
  assert.equal((await club.get(screen)).status, 200);
  assert.match((await club.get(`/screens/${compId}`)).text, new RegExp(`href="/screens/${compId}/court/1/1"`));
  for (const [place, marks] of [[2, ['8.1', '8.2', '8.3', '8.4', '8.5']], [3, ['6', '6', '6', '6', '6']]]) {
    await post(admin, `${review}/${performer(place).id}/score`, { ...Object.fromEntries(marks.map((m, i) => [`judge_${i + 1}`, m])), ...atMat }, mat);
  }
  assert.match((await admin.get(mat)).text, /Everything on this court is finished/);

  // Kyorugi: a result, unpublished for now.
  const bouts = `/admin/competitions/${compId}/bouts`;
  await post(admin, `${bouts}/generate`, {}, bouts);
  const bout = db.prepare('SELECT * FROM bouts WHERE competition_id = ? AND is_bye = 0').get(compId);
  await post(admin, `/admin/competitions/${compId}/results/${bout.id}`, { winner: 'blue' }, `/admin/competitions/${compId}/results`);

  // Final results: visitors see only published events; admins see everything.
  const results = `/competitions/${compId}/results`;
  let text = (await visitor.get(results)).text;
  assert.match(text, new RegExp(`${performer(2).first_name} Form`));
  assert.doesNotMatch(text, /KYORUGI/);
  assert.match((await admin.get(results)).text, /KYORUGI/);
  assert.match((await visitor.get(`/competitions/${compId}`)).text, new RegExp(`href="${results}">Results and medals`));
  await post(admin, `${bouts}/publish`, {}, bouts);
  text = (await visitor.get(results)).text;
  assert.match(text, /KYORUGI/);
  // One table for both: Tigers have three poomsae medals, and one of the clubs a kyorugi gold.
  const table = competitionResults(db, competition(), { published: true }).table;
  const total = (club) => { const row = table.find((r) => r.club === club) || { gold: 0, silver: 0, bronze: 0 }; return row.gold + row.silver + row.bronze; };
  assert.equal(total('Tigers') + total('Dragons'), 5);
  assert.ok(total('Tigers') >= 3);
  assert.equal(table.reduce((n, r) => n + r.gold, 0), 2, 'one gold per event division');

  // One bout list for both events, in running order, with the same filters as the results.
  const list = `/competitions/${compId}/bouts`;
  const both = (await visitor.get(list)).text;
  // Both events share Court 1: kyorugi first (the default), then poomsae after it.
  assert.match(both, /Running order[\s\S]*?Court 1<\/td>[\s\S]*?Kyorugi[\s\S]*?Court 1<\/td>[\s\S]*?Poomsae/, 'kyorugi first on the shared court, then poomsae');
  assert.match(both, /id="kyorugi-[^"]+"[\s\S]*?id="poomsae-list-[^"]+"/);
  assert.match(both, /<a href="\/competitions\/\d+\/results"[^>]*>Results and medals/);
  assert.doesNotMatch((await visitor.get(`${list}?event=kyorugi`)).text, /id="poomsae-/);
  assert.doesNotMatch((await visitor.get(`${list}?event=poomsae`)).text, /id="kyorugi-/);
  assert.doesNotMatch((await visitor.get(`${results}?event=kyorugi`)).text, /Form/, 'results filter by event too');
  // A coach can narrow it to their club; for a visitor that filter does nothing.
  assert.match((await club.get(list)).text, /My club/);
  assert.doesNotMatch(both, /My club/);
  const pdf = await visitor.get(`${list}.pdf`).buffer(true).parse((res, callback) => {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(chunk));
    res.on('end', () => callback(null, Buffer.concat(chunks)));
  });
  assert.equal(pdf.body.subarray(0, 5).toString(), '%PDF-');
  assert.equal((pdf.body.toString('latin1').match(/\/Type \/Page\b/g) || []).length, competitionProgramme(db, competition(), { published: true }).length, 'one page per division');
});

test('a competition can show its venue on a small Google map', async () => {
  const { app, db } = await setup();
  const admin = await login(app, 'admin@test.test');
  const compId = openCompetition(db, { name: 'Map Cup', venue: 'OCBC Arena' });
  const edit = `/admin/competitions/${compId}`;
  const fields = (map) => ({
    name: 'Map Cup', venue: 'OCBC Arena', description: 'Details.', event_dates: `${EVENT_YEAR}-12-01`,
    registration_deadline: `${EVENT_YEAR}-11-01`, registration_deadline_time: '23:59', age_basis: 'year', map_query: map,
  });
  const mapOf = () => db.prepare('SELECT map_query FROM competitions WHERE id = ?').get(compId).map_query;

  // No map until one is set.
  assert.doesNotMatch((await request(app).get(`/competitions/${compId}`)).text, /mini-map/);

  // A short share link can't be read, so nothing changes.
  const refused = await post(admin, edit, fields('https://maps.app.goo.gl/abc123'), `${edit}/edit`);
  assert.equal(refused.status, 400);
  assert.match(refused.text, /Short links/);
  assert.equal(mapOf(), '');

  // A full Google Maps link gives up its place, which the public page shows on a map.
  await post(admin, edit, fields('https://www.google.com/maps/place/OCBC+Arena/@1.30,103.87,17z'), `${edit}/edit`);
  assert.equal(mapOf(), 'OCBC Arena');
  const page = await request(app).get(`/competitions/${compId}`);
  assert.match(page.text, /<iframe src="https:\/\/www\.google\.com\/maps\?q=OCBC%20Arena&amp;output=embed"/);
  assert.match(page.text, /href="https:\/\/www\.google\.com\/maps\/search\/\?api=1&amp;query=OCBC%20Arena"/);
  assert.match(page.headers['content-security-policy'], /frame-src 'self' https:\/\/www\.google\.com/);
  assert.match((await admin.get(`${edit}/edit`)).text, /mini-map/, 'the edit form previews it');

  // Clearing the field removes the map.
  await post(admin, edit, fields(''), `${edit}/edit`);
  assert.equal(mapOf(), '');
});

test('kyorugi results record how a bout was won, and a bout with both athletes out is a no contest', async () => {
  const { app, db } = await setup();
  const { compId, admin } = await closedCompetitionWithFighters(db, app, [['T', 'Alpha'], ['D', 'Bravo'], ['T', 'Charlie'], ['D', 'Delta']]);
  const bouts = `/admin/competitions/${compId}/bouts`;
  const results = `/admin/competitions/${compId}/results`;
  const weighIn = `/admin/competitions/${compId}/weigh-in`;
  await post(admin, `${bouts}/generate`, {}, bouts);
  const bout = (round, position) => db.prepare('SELECT * FROM bouts WHERE competition_id = ? AND round = ? AND position = ?').get(compId, round, position);
  const record = (b, fields) => post(admin, `${results}/${b.id}`, fields, results);
  const weigh = (id, fields) => post(admin, `${weighIn}/${id}`, fields, weighIn);

  // How it was won: a result code and score, both optional; a bad score changes nothing.
  assert.match((await admin.get(results)).text, /<option value="RSC">RSC: Referee stops contest<\/option>/);
  await record(bout(1, 1), { winner: 'blue', win_type: 'RSC', score: '12' });
  assert.equal(bout(1, 1).winner_registration_id, null);
  await record(bout(1, 1), { winner: 'blue', win_type: 'RSC', score: '2 - 0' });
  assert.deepEqual([bout(1, 1).win_type, bout(1, 1).score], ['RSC', '2-0']);
  assert.match((await admin.get(results)).text, /Winner<\/span> <strong>[^<]+<\/strong> <span class="hint">RSC 2-0<\/span>/);
  assert.ok(db.prepare("SELECT 1 FROM activity_log WHERE action = 'result.recorded' AND summary LIKE '%(RSC 2-0)%'").get());
  await record(bout(1, 1), { action: 'clear' });
  assert.deepEqual([bout(1, 1).win_type, bout(1, 1).score], [null, null], 'undo clears them');

  // Both athletes of the first semifinal are out: a no contest, so nobody goes through from it.
  const [a, b] = [bout(1, 0).blue_registration_id, bout(1, 0).red_registration_id];
  await weigh(a, { action: 'no_show' });
  await weigh(b, { action: 'no_show' });
  assert.equal(bout(1, 0).no_contest, 1);
  assert.equal(bout(1, 0).winner_registration_id, null);
  assert.match((await admin.get(results)).text, /No contest<\/span>/);
  assert.ok(db.prepare("SELECT 1 FROM activity_log WHERE action = 'result.no_contest'").get());
  // The winner of the other semifinal gets the final by walkover once known.
  await record(bout(1, 1), { winner: 'red' });
  const winner = bout(1, 1).red_registration_id;
  assert.deepEqual([bout(2, 0).winner_registration_id, bout(2, 0).walkover], [winner, 1]);
  const medals = computeMedals(loadBoutList(db, compId)).divisions[0];
  assert.deepEqual([medals.gold.registrationId, medals.silver, medals.bronze.map((m) => m.registrationId)], [winner, null, [bout(1, 1).blue_registration_id]]);
  // The mat page has nothing waiting on court; no contest counts as done.
  assert.match((await admin.get(results)).text, /3 of 3 bouts recorded/);

  // Undoing one of them takes the no contest and the final's walkover back, and the other one out gives them a walkover.
  await weigh(a, { action: 'reset' });
  assert.equal(bout(1, 0).no_contest, 0);
  assert.deepEqual([bout(1, 0).winner_registration_id, bout(1, 0).walkover], [a, 1]);
  assert.equal(bout(2, 0).winner_registration_id, null);
  assert.equal(bout(2, 0).walkover, 0);
  // And then the final can be fought, with how it was won.
  await record(bout(2, 0), { winner: bout(2, 0).blue_registration_id === a ? 'blue' : 'red', win_type: 'PTF', score: '2-1' });
  assert.deepEqual([bout(2, 0).winner_registration_id, bout(2, 0).win_type], [a, 'PTF']);
});

test('poomsae judges score from their phones by logging in as officials, and the score saves once all have', async () => {
  const { app, db } = await setup();
  const compId = openCompetition(db, { name: 'Judge Cup', events: 'poomsae' });
  const club = await signUpClub(app, 'Tigers', 'tigers@test.test');
  const ids = [];
  for (const first of ['Ana', 'Eve']) ids.push(String(await addFighter(club, { first_name: first, last_name: 'Judo', gender: 'F', date_of_birth: JUNIOR_DOB, belt_rank: '7' })));
  const page = `/club/competitions/${compId}/poomsae`;
  await post(club, `${page}/enter`, { event: 'individual', fighter_ids: ids }, page);
  const admin = await login(app, 'admin@test.test');
  const review = `/admin/competitions/${compId}/poomsae`;
  checkCards(db); // These approvals aren't about cards; the card checks have their own tests.
  await post(admin, `${review}/review`, { bulk: 'approve-pending' }, review);
  db.prepare("UPDATE competitions SET status = 'closed' WHERE id = ?").run(compId);
  await post(admin, `${review}/schedule`, { courts: '1', start: '09:00', minutes: '5', rest: '0', judges: '3' }, review);
  await post(admin, `${review}/order`, { division: 'all' }, review);
  const first = db.prepare('SELECT id FROM poomsae_entries WHERE perform_order = 1').get().id;
  const firstName = db.prepare('SELECT f.first_name FROM poomsae_members m JOIN fighters f ON f.id = m.fighter_id WHERE m.entry_id = ?').get(first).first_name;
  const score = () => db.prepare('SELECT score FROM poomsae_entries WHERE id = ?').get(first).score;

  // Each judge is an official with their own login; the mat page links to each judge number.
  const phones = [];
  for (const n of [1, 2, 3]) {
    assert.ok(await createOfficialAccount(db, { full_name: `Judge ${n}`, email: `judge${n}@test.test`, password: PASSWORD }));
    phones.push(await login(app, `judge${n}@test.test`));
  }
  const mat = `${review}/mat/1/1`;
  const seat = (n) => `${review}/judge/1/1/${n}`;
  assert.match((await phones[0].get(mat)).text, new RegExp(`href="${seat(3)}">Score as judge 3`));
  // A WT sheet for one poomsae: minor and major mistakes, then the three presentation parts.
  const sheet = (form, minor, major, parts) => ({ entry: String(first), bout: '0', form: String(form), minor: String(minor), major: String(major), part_1: parts[0], part_2: parts[1], part_3: parts[2] });
  const send = (n, fields) => post(phones[n - 1], seat(n), fields, seat(n));
  const sheets = () => db.prepare('SELECT COUNT(*) AS n FROM poomsae_sheets WHERE entry_id = ?').get(first).n;

  // Without an official or admin login, there's no way in.
  assert.equal((await request(app).get(seat(1))).headers.location, '/login');
  assert.equal((await club.get(seat(1))).status, 403);
  assert.equal((await phones[0].get(`${review}/judge/1/1/4`)).status, 404, 'only judges 1 to 3');

  // A judge sees the performer on now and the sheet for the first poomsae.
  const phonePage = (await phones[0].get(seat(1))).text;
  assert.match(phonePage, new RegExp(`<h2[^>]*>${firstName} Judo</h2>`));
  assert.match(phonePage, /Poomsae 1 of 2[\s\S]*data-tap="major" data-step="1"[\s\S]*name="major"[\s\S]*name="minor"[\s\S]*name="part_3"[\s\S]*data-tap="minor" data-step="1"/, 'major on the left, minor on the right, the parts between');
  assert.match(phonePage, new RegExp(`data-live-events="/screens/${compId}/poomsae/1/1/events"`));
  // Judge 1: accuracy 4.0 − 0.2 − 0.3 = 3.5, presentation 4.8.
  await send(1, sheet(1, 2, 1, ['1.6', '1.5', '1.7']));
  assert.match((await phones[0].get(seat(1))).text, /Poomsae 2 of 2/, 'then the second poomsae');
  await send(1, sheet(2, 0, 0, ['2.5', '1.0', '1.0']));
  assert.equal(sheets(), 1, 'a part out of range changes nothing');
  await send(1, sheet(2, 2, 1, ['1.6', '1.5', '1.7']));
  assert.match((await phones[0].get(seat(1))).text, /Waiting for the other judges/);
  // A judge can send a sheet again until everyone has: judge 2 first sends a slip.
  await send(2, sheet(1, 0, 0, ['2.0', '2.0', '2.0']));
  await send(2, sheet(1, 1, 0, ['1.8', '1.8', '1.8']));
  await send(2, sheet(2, 1, 0, ['1.8', '1.8', '1.8']));
  await send(3, sheet(1, 5, 2, ['1.0', '1.0', '1.0']));
  assert.equal(score(), null, 'not until every judge has sent both sheets');
  assert.match((await admin.get(mat)).text, /Poomsae 2:[\s\S]*?2 of 3/, 'the mat shows who has sent');
  await send(3, sheet(2, 5, 2, ['1.0', '1.0', '1.0']));
  // Three judges keep every mark: accuracy (3.5 + 3.9 + 2.9) / 3, presentation (4.8 + 5.4 + 3.0) / 3.
  assert.equal(score(), 7.833);
  await send(2, sheet(2, 0, 0, ['2.0', '2.0', '2.0']));
  assert.equal(score(), 7.833, 'a complete performance can\'t be changed from a phone');

  // The mat: a penalty comes off, two warnings disqualify, and both can be taken back.
  const call = (fields) => post(admin, `${review}/performances/${first}/0/call`, { ...fields, back: 'mat', day: '1', court: '1' }, mat);
  await call({ penalty: 'time' });
  assert.equal(score(), 7.533);
  await call({ penalty: 'time', remove: '1' });
  assert.equal(score(), 7.833);
  await call({ warning: '1' });
  await call({ warning: '1' });
  assert.match((await admin.get(`/admin/competitions/${compId}/results?event=poomsae`)).text, /Disqualified/);
  await call({ warning: '-1' });
  assert.doesNotMatch((await admin.get(`/admin/competitions/${compId}/results?event=poomsae`)).text, /badge rejected">Disqualified/);
  // Clearing a judge's sheet takes the score back until they send it again.
  await post(admin, `${review}/performances/${first}/0/clear-judge`, { judge: '3', back: 'mat', day: '1', court: '1' }, mat);
  assert.equal(score(), null);
  // The performer is on again, so judge 3 sends both sheets again.
  await send(3, sheet(1, 5, 2, ['1.0', '1.0', '1.0']));
  await send(3, sheet(2, 5, 2, ['1.0', '1.0', '1.0']));
  assert.equal(score(), 7.833);

  // The staff-only scoreboard shows the breakdown; coaches never get it.
  const board = `/screens/${compId}/poomsae/1/1/scoreboard`;
  const boardPage = (await admin.get(board)).text;
  assert.match(boardPage, /Accuracy<\/th><td>3\.43<\/td>[\s\S]*Presentation<\/th><td>4\.40<\/td>[\s\S]*Total<\/th><td>7\.83<\/td>/);
  assert.match(boardPage, /<th scope="row">3<\/th>\s*<td class="">2\.90<\/td>/, 'a row per judge with their marks');
  // The next performer: rows fill in as judges send, the rest wait, and no total yet.
  const second = db.prepare('SELECT id FROM poomsae_entries WHERE perform_order = 2').get().id;
  await send(1, { ...sheet(1, 0, 0, ['1.5', '1.5', '1.5']), entry: String(second) });
  const judging = (await admin.get(board)).text;
  assert.match(judging, /Judging now[\s\S]*<th scope="row">1<\/th>\s*<td class="">4\.00<\/td>[\s\S]*<th scope="row">2<\/th>\s*<td colspan="2">Waiting/);
  assert.doesNotMatch(judging, /Total<\/th>/);
  assert.equal((await phones[0].get(board)).status, 200, 'officials open it');
  await post(admin, `${review}/publish`, { stage: 'lists' }, review);
  assert.equal((await club.get(board)).status, 404);
  // The activity log names the official who sent the sheet.
  assert.ok(db.prepare("SELECT 1 FROM activity_log WHERE action = 'poomsae.judge_sheet' AND actor LIKE '%Judge 3%'").get());
});

test('poomsae bracket bouts are decided by the judges\' sheets, and freestyle is entered and ranked by score', async () => {
  const { app, db } = await setup();
  const compId = openCompetition(db, { name: 'Bracket Cup', events: 'poomsae', poomsae_format: 'elimination' });
  const club = await signUpClub(app, 'Tigers', 'tigers@test.test');
  const ids = [];
  for (const first of ['Ana', 'Eve']) ids.push(String(await addFighter(club, { first_name: first, last_name: 'Duel', gender: 'F', date_of_birth: JUNIOR_DOB, belt_rank: '7' })));
  const page = `/club/competitions/${compId}/poomsae`;
  assert.match((await club.get(page)).text, /Freestyle individual[\s\S]*Freestyle team/);
  await post(club, `${page}/enter`, { event: 'individual', fighter_ids: ids }, page);
  await post(club, `${page}/enter`, { event: 'freestyle_individual', fighter_ids: ids }, page);
  const freestyle = db.prepare("SELECT e.*, a.name AS age FROM poomsae_entries e JOIN poomsae_age_groups a ON a.id = e.age_group_id WHERE event = 'freestyle_individual'").all();
  assert.deepEqual(freestyle.map((e) => e.age), ['Under 17', 'Under 17'], 'freestyle uses its own WT age groups');
  const admin = await login(app, 'admin@test.test');
  const review = `/admin/competitions/${compId}/poomsae`;
  checkCards(db); // These approvals aren't about cards; the card checks have their own tests.
  await post(admin, `${review}/review`, { bulk: 'approve-pending' }, review);
  db.prepare("UPDATE competitions SET status = 'closed' WHERE id = ?").run(compId);
  await post(admin, `${review}/schedule`, { courts: '1', start: '09:00', minutes: '5', rest: '0', judges: '1' }, review);
  const competition = db.prepare('SELECT * FROM competitions WHERE id = ?').get(compId);
  const individual = db.prepare("SELECT * FROM poomsae_entries WHERE event = 'individual' LIMIT 1").get();
  const key = [individual.event, individual.gender, individual.age_group_id, individual.belt_group_id].join('-');
  assert.ok(drawPoomsaeBracket(db, competition, key).ok);
  const bout = db.prepare('SELECT * FROM poomsae_bouts WHERE competition_id = ? AND is_bye = 0').get(compId);

  // One judge scores both sides of the bout from the mat's sheet link: blue, red, then poomsae 2.
  const mat = `${review}/mat/1/1`;
  const seat = `${review}/judge/1/1/1`;
  assert.match((await admin.get(mat)).text, new RegExp(`Bout ${bout.bout_number}[\\s\\S]*href="${seat}">Open the score sheet`));
  const sheetFor = (entry, form, parts) => ({ entry: String(entry), bout: String(bout.id), form: String(form), minor: '1', major: '0', part_1: parts, part_2: parts, part_3: parts });
  assert.match((await admin.get(seat)).text, /Blue · Poomsae 1 of 2/);
  for (const form of [1, 2]) {
    await post(admin, seat, sheetFor(bout.blue_entry_id, form, '1.8'), seat);
    await post(admin, seat, sheetFor(bout.red_entry_id, form, '1.6'), seat);
  }
  const decided = db.prepare('SELECT * FROM poomsae_bouts WHERE id = ?').get(bout.id);
  assert.deepEqual([decided.winner_entry_id, decided.win_type], [bout.blue_entry_id, 'PTS'], 'the higher score wins');
  // Two warnings for blue hand the bout to red by disqualification.
  const call = (entry, fields) => post(admin, `${review}/performances/${entry}/${bout.id}/call`, fields, mat);
  await call(bout.blue_entry_id, { warning: '1' });
  await call(bout.blue_entry_id, { warning: '1' });
  const after = db.prepare('SELECT * FROM poomsae_bouts WHERE id = ?').get(bout.id);
  assert.deepEqual([after.winner_entry_id, after.win_type], [bout.red_entry_id, 'DSQ']);

  // Freestyle: one sheet (technical and presentation), and ranked by score.
  await post(admin, `${review}/order`, { division: 'all' }, review);
  const free = db.prepare("SELECT id FROM poomsae_entries WHERE event = 'freestyle_individual' AND perform_order = 1").get().id;
  const freeSeat = (await admin.get(seat)).text;
  assert.match(freeSeat, /Freestyle[\s\S]*Technical skills[\s\S]*name="part_10"/);
  const parts = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`part_${i + 1}`, '0.8']));
  await post(admin, seat, { entry: String(free), bout: '0', form: '1', ...parts }, seat);
  assert.equal(db.prepare('SELECT score FROM poomsae_entries WHERE id = ?').get(free).score, 8);
});

test('each competition page says where it stands and the one thing to do next', async () => {
  const { competitionStage } = require('../src/services');
  const { db, app } = await setup();
  const stageOf = (id) => competitionStage(db, db.prepare('SELECT * FROM competitions WHERE id = ?').get(id));

  // A draft without its logo is sent to add one; with it, to open registration.
  const draft = createCompetition(db, { name: 'Draft Cup', event_date: `${EVENT_YEAR}-06-01`, registration_deadline: `${EVENT_YEAR}-05-01`, venue: 'Hall', description: 'x' });
  assert.deepEqual([stageOf(draft).stage, stageOf(draft).next.href], ['draft', `/admin/competitions/${draft}/files`]);

  const { compId, admin } = await closedCompetitionWithFighters(db, app, [['T', 'Alpha'], ['D', 'Bravo']]);
  // An entry waiting on an unchecked card: checking cards comes before reviewing.
  const held = db.prepare('SELECT id, fighter_id FROM registrations WHERE competition_id = ? LIMIT 1').get(compId);
  db.prepare("UPDATE registrations SET status = 'pending' WHERE id = ?").run(held.id);
  db.prepare('UPDATE fighter_documents SET checked_at = NULL WHERE fighter_id = ?').run(held.fighter_id);
  assert.deepEqual([stageOf(compId).next.href, stageOf(compId).next.label], [`/admin/competitions/${compId}/cards`, 'Check 1 card']);
  assert.match((await admin.get(`/admin/competitions/${compId}/registrations`)).text, /registrations"[^>]*>Registrations<span class="tab-next"/, 'Check cards is part of the Registrations tab');
  db.prepare("UPDATE registrations SET status = 'approved' WHERE id = ?").run(held.id);
  // Closed, nobody weighed: the weigh-in, which officials can reach too.
  let stage = stageOf(compId);
  assert.equal(stage.stage, 'closed');
  assert.deepEqual([stage.next.href, stage.next.staff], [`/admin/competitions/${compId}/weigh-in`, true]);
  const page = (await admin.get(`/admin/competitions/${compId}/registrations`)).text;
  assert.match(page, /href="\/admin\/competitions\/\d+\/weigh-in">Competition day<span class="tab-next"/, 'the next step has a dot on its tab, which opens it');
  assert.match(page, /class="next-step" data-stage="closed"[\s\S]*2 athletes are not weighed yet[\s\S]*Next: /);

  // Weighed: draw; drawn: publish; published: record results.
  db.prepare("UPDATE registrations SET weigh_status = 'passed'").run();
  assert.equal(stageOf(compId).next.label, 'Draw the bout list');
  await post(admin, `/admin/competitions/${compId}/bouts/generate`, { courts: '1', start: '09:00', minutes: '10', rest: '0' }, `/admin/competitions/${compId}/bouts`);
  assert.deepEqual([stageOf(compId).stage, stageOf(compId).next.label], ['drawn', 'Publish the bout list']);
  db.prepare("UPDATE competitions SET bouts_published_at = datetime('now') WHERE id = ?").run(compId);
  assert.deepEqual([stageOf(compId).stage, stageOf(compId).next.label], ['running', 'Record results']);
  // Drawn before the weigh-in: weigh in first, until the first result.
  db.prepare('UPDATE registrations SET weigh_status = NULL').run();
  assert.deepEqual([stageOf(compId).stage, stageOf(compId).next.label], ['running', 'Weigh-in']);
  db.prepare("UPDATE registrations SET weigh_status = 'passed'").run();
  // Once its days are over, it's finished and points at the results.
  db.prepare("UPDATE competition_dates SET event_date = '2020-01-01' WHERE competition_id = ?").run(compId);
  db.prepare("UPDATE competitions SET event_date = '2020-01-01' WHERE id = ?").run(compId);
  assert.deepEqual([stageOf(compId).stage, stageOf(compId).next.href], ['finished', `/competitions/${compId}/results`]);

  // Tabs that aren't ready yet show greyed with the reason, instead of vanishing.
  const open = openCompetition(db, { name: 'Later' });
  const tabs = (await admin.get(`/admin/competitions/${open}/registrations`)).text;
  assert.match(tabs, /class="comp-tab-off" aria-disabled="true" title="Available after registration closes">Bout list/);
});

test('Overview shows the competition as a whole, and Downloads has every file in one place', async () => {
  const { db, app } = await setup();
  const { compId, admin, club } = await closedCompetitionWithFighters(db, app, [['T', 'Alpha'], ['D', 'Bravo']]);
  const base = `/admin/competitions/${compId}`;
  // Before the draw: nothing weighed, and the files that need a bout list say so.
  const row = (html, label) => html.match(new RegExp(`>${label}</a></th><td class="num nowrap">([^<]+)<`));
  let overview = (await admin.get(base)).text;
  assert.equal(row(overview, 'Entries reviewed')[1], '2/2');
  assert.equal(row(overview, 'Athletes weighed in')[1], '0/2');
  assert.equal(row(overview, 'Kyorugi bouts finished'), null, 'a job that can\'t start yet is left out');
  assert.match(overview, /Kyorugi bout list<\/th><td><span class="badge draft">Not made yet/);
  let downloads = (await admin.get(`${base}/downloads`)).text;
  assert.doesNotMatch(downloads, /bouts\.pdf"|paper-pack\.pdf"/);
  assert.match(downloads, /entries\.xlsx"[\s\S]*weigh-in\/list\.xlsx"/);

  await post(admin, `${base}/bouts/generate`, { courts: '1', start: '09:00', minutes: '10', rest: '0' }, `${base}/bouts`);
  overview = (await admin.get(base)).text;
  assert.equal(row(overview, 'Kyorugi bouts finished')[1], '0/1');
  assert.match(overview, /Court 1<\/a><\/th>\s*<td class="nowrap">Bout 1<\/td>\s*<td class="num nowrap">0\/1</);
  assert.match(overview, /Kyorugi bout list<\/th><td><span class="badge draft">Hidden/);
  db.prepare("UPDATE registrations SET weigh_status = 'passed'").run();
  const bout = db.prepare('SELECT id FROM bouts WHERE competition_id = ? AND is_bye = 0').get(compId).id;
  await post(admin, `${base}/results/${bout}`, { winner: 'blue' }, `${base}/results`);
  overview = (await admin.get(base)).text;
  assert.equal(row(overview, 'Kyorugi bouts finished')[1], '1/1');
  assert.match(overview, /Top clubs/);

  downloads = (await admin.get(`${base}/downloads`)).text;
  for (const file of ['bouts.pdf', 'entries.xlsx', 'export.csv', 'cards.pdf', 'weigh-in/list.xlsx', 'paper-pack.pdf', 'results/export.xlsx', 'placings.xlsx']) {
    assert.ok(downloads.includes(`${base}/${file}"`), `${file} is listed`);
    assert.equal((await admin.get(`${base}/${file}`)).status, 200, file);
  }
  for (const path of [base, `${base}/downloads`]) assert.equal((await club.get(path)).status, 403, 'admins only');
});

test('officials reach each court\'s mat and every judge seat in one tap from their start page', async () => {
  const { db, app } = await setup();
  const { compId, admin } = await closedCompetitionWithFighters(db, app, [['T', 'Alpha'], ['D', 'Bravo']]);
  await post(admin, `/admin/competitions/${compId}/bouts/generate`, { courts: '1', start: '09:00', minutes: '10', rest: '0' }, `/admin/competitions/${compId}/bouts`);
  assert.ok(await createOfficialAccount(db, { full_name: 'Olive', email: 'olive@test.test', password: PASSWORD }));
  const official = await login(app, 'olive@test.test');
  const home = (await official.get('/official')).text;
  assert.match(home, new RegExp(`href="/admin/competitions/${compId}/mat/1/1">\\s*<strong>Court 1</strong>`));
  // Results lists the mats too, so no day and court filter is needed first.
  assert.match((await official.get(`/admin/competitions/${compId}/results`)).text, new RegExp(`Record at a mat[\\s\\S]*href="/admin/competitions/${compId}/mat/1/1"`));
  // The mat's way back goes to the official's start page.
  const mat = (await official.get(`/admin/competitions/${compId}/mat/1/1`)).text;
  assert.match(mat, /href="\/official">Competition day</);
  // Standing rules are folded into one section, not repeated under each block.
  assert.match(mat, /<details class="card fold how-page">\s*<summary><h2>How this page works<\/h2><\/summary>[\s\S]*only be undone while the next bout has no result/);
  assert.match((await official.get(`/admin/competitions/${compId}/weigh-in`)).text, /How this page works[\s\S]*Weights aren&#39;t saved, only the result/);
});

test('coaches follow their club on the shared bout list, and uploads return to the entry page', async () => {
  const { db, app } = await setup();
  const { compId, admin, club } = await closedCompetitionWithFighters(db, app, [['T', 'Alpha'], ['D', 'Bravo']]);
  await post(admin, `/admin/competitions/${compId}/bouts/generate`, { courts: '1', start: '09:00', minutes: '10', rest: '0' }, `/admin/competitions/${compId}/bouts`);
  db.prepare("UPDATE competitions SET bouts_published_at = datetime('now') WHERE id = ?").run(compId);
  // The old club bout page (still in older emails) leads to the one shared page.
  assert.equal((await club.get(`/club/competitions/${compId}/bouts`)).headers.location, `/competitions/${compId}/bouts?club=mine`);
  // Home is the hub: the published competition's one main button is the club's bouts.
  const home = (await club.get('/home')).text;
  assert.match(home, new RegExp(`class="btn" href="/competitions/${compId}/bouts\\?club=mine">Our bouts<`));
  assert.match(home, /<p>\d+ athletes?/);

  // A document opened from the entry page goes back there; anything else goes to the athlete list.
  // A new athlete, not entered yet, so their document can still be uploaded.
  await addFighter(club, { last_name: 'Charlie', date_of_birth: JUNIOR_DOB }, { withDocument: false });
  const fighter = db.prepare("SELECT id FROM fighters WHERE last_name = 'Charlie'").get();
  const back = `/club/competitions/${compId}`;
  const form = (await club.get(`/club/fighters/${fighter.id}/document?back=${encodeURIComponent(back)}`)).text;
  assert.match(form, new RegExp(`action="/club/fighters/${fighter.id}/document\\?back=${encodeURIComponent(back).replace(/%/g, '%')}"`));
  assert.match(form, new RegExp(`class="btn secondary" href="${back}">Back<`));
  const elsewhere = (await club.get(`/club/fighters/${fighter.id}/document?back=${encodeURIComponent('https://evil.test/')}`)).text;
  assert.match(elsewhere, /class="btn secondary" href="\/club">Back</, 'only club entry pages are accepted');

  // Once the event is over, Home keeps it with a Results button for a month.
  db.prepare("UPDATE competition_dates SET event_date = date('now', '-3 days') WHERE competition_id = ?").run(compId);
  db.prepare('UPDATE bouts SET winner_registration_id = blue_registration_id WHERE blue_registration_id IS NOT NULL AND red_registration_id IS NOT NULL').run();
  const after = (await club.get('/home')).text;
  assert.match(after, /badge closed">Finished</);
  assert.match(after, new RegExp(`class="btn" href="/competitions/${compId}/results\\?club=mine">Results<`));
});

test('visitors find an athlete on the bout list, matching only names as shown', async () => {
  const { saveSettings } = require('../src/settings');
  const { db, app } = await setup();
  const { compId, admin } = await closedCompetitionWithFighters(db, app, [['T', 'Alpha'], ['D', 'Bravo']]);
  await post(admin, `/admin/competitions/${compId}/bouts/generate`, { courts: '1', start: '09:00', minutes: '10', rest: '0' }, `/admin/competitions/${compId}/bouts`);
  db.prepare("UPDATE competitions SET bouts_published_at = datetime('now') WHERE id = ?").run(compId);
  const visitor = request(app);
  const find = async (q) => (await visitor.get(`/competitions/${compId}/bouts?q=${encodeURIComponent(q)}`)).text;
  assert.match(await find('alpha'), /Alpha/);
  assert.match(await find('dragons'), /Bravo/, 'a club name finds its athletes');
  assert.match(await find('nobody here'), /No one called &#34;nobody here&#34; is on the published bout list/);

  // With initials on, a visitor sees "Alpha A." for Ana Alpha, so her first name finds nothing.
  saveSettings(db, { public_names: 'initials' });
  assert.match(await find('alpha'), /Alpha A\./);
  assert.doesNotMatch(await find('ana alpha'), /Alpha A\./, 'a hidden full name is never confirmed');
  // Visitors get Competitions and News in the top bar.
  assert.match((await visitor.get('/')).text, /class="nav visitor-nav"[\s\S]*href="\/news">News</);
});

test('admins and officials tick each athlete\'s inspection at the weigh-in', async () => {
  const { weighInSheets } = require('../src/exports');
  const { db, app } = await setup();
  const { compId, club } = await closedCompetitionWithFighters(db, app, [['T', 'Alpha'], ['D', 'Bravo']]);
  assert.ok(await createOfficialAccount(db, { full_name: 'Olive', email: 'olive@test.test', password: PASSWORD }));
  const official = await login(app, 'olive@test.test');
  const weighIn = `/admin/competitions/${compId}/weigh-in`;
  const alpha = regOf(db, 'Alpha');

  // Nobody is inspected yet: every row offers the tick, and the filter counts them.
  let page = (await official.get(weighIn)).text;
  assert.match(page, />Not inspected <strong>2<\/strong>/);
  assert.match(page, new RegExp(`action="${weighIn}/${alpha.id}/inspection"[\\s\\S]*?name="inspected" value="1"[\\s\\S]*?aria-pressed="false"`));

  // One tap ticks it, kept apart from the weigh-in result, and logged.
  const ticked = await post(official, `${weighIn}/${alpha.id}/inspection`, { inspected: '1', show: 'uninspected' }, weighIn);
  assert.equal(ticked.headers.location, `${weighIn}?show=uninspected#reg-${alpha.id}`);
  assert.ok(regOf(db, 'Alpha').inspected_at);
  assert.equal(regOf(db, 'Alpha').weigh_status, null, 'the weigh-in result is untouched');
  page = (await official.get(weighIn)).text;
  assert.match(page, />Not inspected <strong>1<\/strong>/);
  assert.match(page, /class="tick ticked"[^>]*aria-pressed="true"/);
  assert.doesNotMatch((await official.get(`${weighIn}?show=uninspected`)).text, /Alpha, /, 'the filter leaves out inspected athletes');
  assert.equal(weighInSheets(db, db.prepare('SELECT * FROM competitions WHERE id = ?').get(compId))[0].data.find((r) => r[4].value === 'Alpha')[8].value, 'Passed');
  assert.match(db.prepare("SELECT summary FROM activity_log WHERE action = 'weighin.inspected'").get().summary, /Ticked the inspection of Ana Alpha/);

  // Another tap clears it.
  await post(official, `${weighIn}/${alpha.id}/inspection`, { inspected: '0' }, weighIn);
  assert.equal(regOf(db, 'Alpha').inspected_at, null);

  // Coaches can't tick, and nobody can before registration closes.
  assert.equal((await post(club, `${weighIn}/${alpha.id}/inspection`, { inspected: '1' }, '/home')).status, 403);
  assert.equal(regOf(db, 'Alpha').inspected_at, null);
  db.prepare("UPDATE competitions SET status = 'open' WHERE id = ?").run(compId);
  const admin = await login(app, 'admin@test.test');
  await post(admin, `${weighIn}/${alpha.id}/inspection`, { inspected: '1' }, `/admin/competitions/${compId}/registrations`);
  assert.equal(regOf(db, 'Alpha').inspected_at, null, 'only once registration has closed');
});

test('coaches upload many athletes\' documents and photos at once, each saved to its own athlete', async () => {
  const { readSheet } = require('read-excel-file/node');
  const { db, app } = await setup();
  // "Ana Locked" has an approved entry with her document; "Ana Other" is another club's.
  const { club } = await closedCompetitionWithFighters(db, app, [['T', 'Locked'], ['D', 'Other']]);
  const alpha = await addFighter(club, { first_name: 'Bea', last_name: 'Alpha' }, { withDocument: false });
  const bravo = await addFighter(club, { first_name: 'Cy', last_name: 'Bravo' }, { withDocument: false });
  const locked = db.prepare("SELECT id FROM fighters WHERE last_name = 'Locked'").get().id;
  const other = db.prepare("SELECT id FROM fighters WHERE last_name = 'Other'").get().id;
  const page = '/club/fighters/upload';

  // One row per athlete, missing documents first, the locked one without a document box.
  const form = (await club.get(page)).text;
  assert.match(form, new RegExp(`data-id="${alpha}" data-first="Bea" data-last="Alpha"`));
  assert.ok(form.indexOf(`data-id="${alpha}"`) < form.indexOf(`data-id="${locked}"`), 'missing documents first');
  assert.match(form, /badge closed">Locked</);
  assert.doesNotMatch(form, new RegExp(`name="document_${locked}"`));
  assert.doesNotMatch(form, new RegExp(`data-id="${other}"`), 'only the club\'s own athletes');

  const _csrf = await csrfFrom(club, page);
  const before = db.prepare('SELECT COUNT(*) AS n FROM activity_log').get().n;
  const saved = await club.post(page).field('_csrf', _csrf)
    .attach(`document_${alpha}`, CARD_PNG, 'Alpha Bea - card.png')
    .attach(`photo_${alpha}`, CARD_PNG, 'alpha bea photo.png')
    .attach(`document_${bravo}`, Buffer.from('%PDF-1.7 a scanned certificate'), 'bravo.pdf')
    .attach(`photo_${bravo}`, Buffer.from('not a picture'), 'bravo.png')
    .attach(`document_${locked}`, CARD_PNG, 'locked.png')
    .attach(`document_${other}`, CARD_PNG, 'other.png');
  assert.equal(saved.headers.location, page);
  const hasDocument = (id) => Boolean(db.prepare('SELECT 1 FROM fighter_documents WHERE fighter_id = ?').get(id));
  const hasPhoto = (id) => Boolean(db.prepare('SELECT 1 FROM fighter_photos WHERE fighter_id = ?').get(id));
  assert.ok(hasDocument(alpha) && hasPhoto(alpha));
  assert.ok(hasDocument(bravo) && !hasPhoto(bravo), 'a file that isn\'t a JPG or PNG is no photo');
  // Another club's athlete is ignored: nothing logged for them.
  const logged = db.prepare('SELECT summary FROM activity_log ORDER BY id').all().slice(before).map((r) => r.summary).join('\n');
  assert.doesNotMatch(logged, /Other/);
  assert.match(logged, /Uploaded a photo of Bea Alpha/);
  const after = (await club.get(page)).text;
  assert.match(after, /Saved 2 documents and 1 photo\./);
  assert.match(after, /Not saved: Cy Bravo: the photo must be a JPG or PNG; Ana Locked: the document is locked by an approved entry\./);

  // More than 20 files at once is refused, and nothing is saved.
  const manyToken = await csrfFrom(club, page);
  let many = club.post(page).field('_csrf', manyToken);
  for (let i = 0; i < 21; i += 1) many = many.attach(`photo_${bravo}`, CARD_PNG, `p${i}.png`);
  assert.equal((await many).headers.location, page);
  assert.match((await club.get(page)).text, /Save at most 20 files at a time\./);
  assert.ok(!hasPhoto(bravo));

  // The naming list gives the file names that match each athlete exactly.
  const names = await club.get('/club/fighters/file-names.xlsx').buffer(true).parse((res, cb) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
  });
  assert.match(names.headers['content-type'], /spreadsheetml/);
  const rows = await readSheet(names.body);
  assert.deepEqual(rows.find((r) => r[0] === 'Alpha').slice(2, 4).map((v) => v.split(' - ')[0]), ['Alpha Bea', 'Alpha Bea']);
  assert.ok(rows.find((r) => r[0] === 'Alpha')[3].endsWith(' - photo'));

  // Coaches waiting for a club can't reach it.
  const waiting = await signUpCoach(app, 'waiting@test.test');
  assert.equal((await waiting.get(page)).status, 302);
});

// The text drawn on a PDF made by pdf-lib: its content streams are compressed, and
// standard-font text is written as hex.
function pdfText(buffer) {
  const zlib = require('zlib');
  const raw = buffer.toString('latin1');
  let all = '';
  for (const match of raw.matchAll(/stream\r?\n/g)) {
    const start = match.index + match[0].length;
    const end = raw.indexOf('endstream', start);
    try { all += zlib.inflateSync(buffer.subarray(start, end)).toString('latin1'); } catch (error) { /* not compressed text */ }
  }
  return all.replace(/<([0-9A-Fa-f]+)>/g, (m, hex) => Buffer.from(hex, 'hex').toString('latin1'));
}
const binary = (res, cb) => { const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks))); };

test('the weigh-in prints a bout\'s TA sheet once both athletes made weight and passed inspection', async () => {
  const { taSheetBouts } = require('../src/services');
  const { db, app } = await setup();
  const { compId, admin, club } = await closedCompetitionWithFighters(db, app, [['T', 'Alpha'], ['D', 'Bravo']]);
  const bouts = `/admin/competitions/${compId}/bouts`;
  await post(admin, `${bouts}/generate`, { courts: '1', start: '09:00', minutes: '10', rest: '0' }, bouts);
  const competition = () => db.prepare('SELECT * FROM competitions WHERE id = ?').get(compId);
  const ready = () => taSheetBouts(db, competition());
  const weighIn = `/admin/competitions/${compId}/weigh-in`;
  const alpha = regOf(db, 'Alpha');
  const bravo = regOf(db, 'Bravo');

  // Made weight isn't enough: both athletes need the inspection tick too.
  db.prepare("UPDATE registrations SET weigh_status = 'passed'").run();
  assert.equal(ready().length, 0);
  await post(admin, `${weighIn}/${alpha.id}/inspection`, { inspected: '1' }, weighIn);
  assert.equal(ready().length, 0, 'one athlete inspected');
  await post(admin, `${weighIn}/${bravo.id}/inspection`, { inspected: '1' }, weighIn);
  const [bout] = ready();
  assert.ok(bout, 'both made weight and passed inspection');
  assert.deepEqual([bout.blue, bout.red].sort(), ['ALPHA Ana', 'BRAVO Ana'], 'WT style: surname in capitals');

  // NOC is the club, with the country code in brackets when the club has one.
  db.prepare("UPDATE clubs SET country = 'SGP' WHERE name = 'Tigers'").run();
  assert.deepEqual([ready()[0].blueNoc, ready()[0].redNoc].sort(), ['Dragons', 'Tigers (SGP)']);

  // The desk is told, and the weigh-in lists the sheet with a live stream for updates.
  const page = (await admin.get(weighIn)).text;
  assert.match(page, new RegExp(`Both athletes for Bout ${bout.bout_number} \\(Court ${bout.court}\\) are ready`));
  assert.match(page, new RegExp(`data-live-events="/admin/competitions/${compId}/weigh-in/events"`));
  assert.match(page, /id="ta-sheets" data-live-part="ta-sheets"[\s\S]*Print all not printed yet \(1\)[\s\S]*ALPHA Ana/);

  // Download saves the sheet as a file and doesn't count as printing it.
  const downloadToken = await csrfFrom(admin, weighIn);
  const downloaded = await admin.post(`/admin/competitions/${compId}/ta-sheets`).type('form').send({ _csrf: downloadToken, bout: String(bout.id), download: '1' }).buffer(true).parse(binary);
  assert.equal(downloaded.status, 200);
  assert.match(downloaded.headers['content-disposition'], new RegExp(`^attachment; filename="ta-sheet-day-${bout.day}-court-${bout.court}-bout-${bout.bout_number}\\.pdf"`));
  assert.equal(db.prepare('SELECT ta_printed_at FROM bouts WHERE id = ?').get(bout.id).ta_printed_at, null, 'still to print');
  assert.ok(db.prepare("SELECT 1 FROM activity_log WHERE action = 'ta_sheet.downloaded'").get());
  assert.match((await admin.get(weighIn)).text, /Print TA sheet<\/button>[\s\S]*?name="download" value="1"[\s\S]*?>Download<\/button>/);

  // The bout's weight class has a hit level and PSS size from Setup, printed in their boxes.
  const classId = db.prepare('SELECT weight_class_id FROM bouts WHERE id = ?').get(bout.id).weight_class_id;
  await post(admin, `/admin/competitions/${compId}/pss`, { [`hit_${classId}`]: '37', [`size_${classId}`]: '#4/5' }, `/admin/competitions/${compId}/setup`);
  assert.deepEqual(db.prepare('SELECT hit_level, pss_size FROM weight_classes WHERE id = ?').get(classId), { hit_level: '37', pss_size: '4/5' });

  // An official prints it: one A4 page with the bout's details, marked printed and logged.
  assert.ok(await createOfficialAccount(db, { full_name: 'Olive', email: 'olive@test.test', password: PASSWORD }));
  const official = await login(app, 'olive@test.test');
  const printToken = await csrfFrom(official, weighIn);
  const printed = await official.post(`/admin/competitions/${compId}/ta-sheets`).type('form').send({ _csrf: printToken, bout: String(bout.id) }).buffer(true).parse(binary);
  assert.equal(printed.status, 200);
  assert.match(printed.headers['content-type'], /application\/pdf/);
  const text = pdfText(printed.body);
  ['ALPHA Ana', 'BRAVO Ana', 'Tigers (SGP)', 'Dragons', 'Open', String(bout.bout_number), '1 Dec', '37', '4/5'].forEach((part) => assert.ok(text.includes(part), `the sheet shows ${part}`));
  assert.ok(db.prepare('SELECT ta_printed_at FROM bouts WHERE id = ?').get(bout.id).ta_printed_at);
  // A printed bout has been reported: it leaves To do for the Reported tab, sheet and all.
  const boutRow = new RegExp(`<span>Bout</span><strong>${bout.bout_number}</strong>`);
  const toDo = (await official.get(weighIn)).text;
  assert.match(toDo, /aria-current="page">To do <strong>\d+<\/strong><\/a><a href="\?list=reported">Reported <strong>1<\/strong>/);
  assert.doesNotMatch(toDo, boutRow);
  const reported = (await official.get(`${weighIn}?list=reported`)).text;
  assert.match(reported, /Reported bouts/);
  assert.match(reported, boutRow);
  assert.match(reported, /name="list" value="reported"/, 'each step keeps the tab');
  assert.match(db.prepare("SELECT summary FROM activity_log WHERE action = 'ta_sheet.printed'").get().summary, new RegExp(`bout ${bout.bout_number} \\(Court ${bout.court}\\)`));

  // Print all skips printed sheets; a single reprint still works.
  const again = await post(official, `/admin/competitions/${compId}/ta-sheets`, { pending: '1' }, weighIn);
  assert.equal(again.headers.location, `${weighIn}#ta-sheets`);
  assert.equal((await post(official, `/admin/competitions/${compId}/ta-sheets`, { bout: String(bout.id) }, weighIn)).status, 200, 'reprint');
  assert.match((await official.get(`${weighIn}?list=reported`)).text, /Printed \d\d:\d\d[\s\S]*Reprint TA sheet/);

  // Coaches can't print.
  assert.equal((await post(club, `/admin/competitions/${compId}/ta-sheets`, { bout: String(bout.id) }, '/home')).status, 403);
});

test('a later round\'s TA sheet is ready once earlier results decide who fights, never with a no-show', async () => {
  const { taSheetBouts, recordResult } = require('../src/services');
  const { db, app } = await setup();
  const { compId, admin } = await closedCompetitionWithFighters(db, app, [['T', 'Alpha'], ['T', 'Bravo'], ['D', 'Charlie'], ['D', 'Delta']]);
  const bouts = `/admin/competitions/${compId}/bouts`;
  await post(admin, `${bouts}/generate`, { courts: '1', start: '09:00', minutes: '10', rest: '0' }, bouts);
  db.prepare("UPDATE registrations SET weigh_status = 'passed', inspected_at = datetime('now')").run();
  const ready = () => taSheetBouts(db, db.prepare('SELECT * FROM competitions WHERE id = ?').get(compId)).map((b) => b.id);
  const firstRound = db.prepare('SELECT id FROM bouts WHERE competition_id = ? AND round = 1 AND is_bye = 0 ORDER BY position').all(compId).map((b) => b.id);
  const final = db.prepare('SELECT id FROM bouts WHERE competition_id = ? AND round = 2').get(compId).id;
  assert.deepEqual(ready().sort(), [...firstRound].sort(), 'the final waits for its athletes');
  firstRound.forEach((id) => recordResult(db, compId, id, 'blue'));
  assert.deepEqual(ready(), [final], 'decided bouts leave the list; the final is ready');

  // An athlete out at the weigh-in means no sheet for their bout.
  const fresh = await setup();
  const other = await closedCompetitionWithFighters(fresh.db, fresh.app, [['T', 'Alpha'], ['D', 'Bravo']]);
  const otherBouts = `/admin/competitions/${other.compId}/bouts`;
  await post(other.admin, `${otherBouts}/generate`, { courts: '1', start: '09:00', minutes: '10', rest: '0' }, otherBouts);
  fresh.db.prepare("UPDATE registrations SET weigh_status = 'passed', inspected_at = datetime('now')").run();
  fresh.db.prepare("UPDATE registrations SET weigh_status = 'no_show' WHERE id = ?").run(regOf(fresh.db, 'Bravo').id);
  assert.equal(taSheetBouts(fresh.db, fresh.db.prepare('SELECT * FROM competitions WHERE id = ?').get(other.compId)).length, 0);
});

test('station accounts: permissions, competitions, landing station and login QR', async () => {
  const { db, app } = await setup();
  const { compId, admin } = await closedCompetitionWithFighters(db, app, [['T', 'Alpha'], ['D', 'Bravo']]);
  const accounts = '/admin/accounts';
  const base = `/admin/competitions/${compId}`;
  // The competition is on today, so the station lands on its page for day 1.
  const day = new Date().toLocaleDateString('en-CA');
  db.prepare('UPDATE competitions SET event_date = ? WHERE id = ?').run(day, compId);
  db.prepare('UPDATE competition_dates SET event_date = ? WHERE competition_id = ?').run(day, compId);

  // A weigh-in station: only weigh-in, only this competition, landing on the weigh-in.
  const bad = await post(admin, `${accounts}/officials`, { account_name: 'Desk', password: PASSWORD, permissions: ['calls'], competitions: [String(compId)], station: 'weigh-in' }, accounts);
  assert.equal(bad.status, 302);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'official'").get().n, 0, 'a station needing an unticked permission is refused');
  await post(admin, `${accounts}/officials`, { account_name: 'Weigh-in station', password: PASSWORD, permissions: ['weigh_in'], competitions: [String(compId)], station: 'weigh-in' }, accounts);
  const station = db.prepare("SELECT * FROM users WHERE account_name = 'Weigh-in station'").get();
  assert.equal(station.email, null);
  const dup = await post(admin, `${accounts}/officials`, { account_name: 'weigh-in STATION', password: PASSWORD, permissions: ['weigh_in'], all_competitions: '1', station: 'home' }, accounts);
  assert.equal(dup.status, 302);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'official'").get().n, 1, 'account names are unique, ignoring case');

  const desk = request.agent(app);
  const signIn = await post(desk, '/login', { email: 'weigh-in station', password: PASSWORD }, '/login');
  assert.equal(signIn.headers.location, `${base}/weigh-in`);
  assert.equal((await desk.get(`${base}/weigh-in`)).status, 200);
  for (const path of [`${base}/results`, `${base}/calls`, `${base}/mat/1/1`]) {
    assert.equal((await desk.get(path)).status, 403, `${path} is refused without its permission`);
  }
  assert.doesNotMatch((await desk.get(`${base}/weigh-in`)).text, new RegExp(`href="${base}/results"`), 'the tabs leave out what it can\'t do');
  // My account can't change its password.
  assert.doesNotMatch((await desk.get('/account')).text, /Change password/);
  assert.equal((await post(desk, '/account/password', { current_password: PASSWORD, password: 'another-password-1' }, '/account')).status, 403);

  // Another competition it doesn't work is refused.
  const other = openCompetition(db, { name: 'Other Open', status: 'closed' });
  assert.equal((await desk.get(`/admin/competitions/${other}/weigh-in`)).status, 403);

  // Login QR: made once, logs in and lands on the station, logged; a new one replaces it; cancel stops it.
  const edit = `${accounts}/officials/${station.id}`;
  const made = await post(admin, `${edit}/qr`, {}, edit);
  assert.equal(made.status, 200);
  const url = made.text.match(/\/login\/qr\/([A-Za-z0-9_-]+)/);
  assert.ok(url, 'the QR page has the link in its SVG\'s data');
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT login_qr_hash FROM users WHERE id = ?').get(station.id)), new RegExp(url[1]), 'only a hash is stored');
  const phone = request.agent(app);
  const scanned = await phone.get(`/login/qr/${url[1]}`);
  assert.equal(scanned.headers.location, `${base}/weigh-in`);
  assert.equal((await phone.get(`${base}/weigh-in`)).status, 200);
  assert.ok(db.prepare("SELECT 1 FROM activity_log WHERE action = 'account.qr_login'").get());
  const remade = await post(admin, `${edit}/qr`, {}, edit);
  const second = remade.text.match(/\/login\/qr\/([A-Za-z0-9_-]+)/)[1];
  assert.equal((await request(app).get(`/login/qr/${url[1]}`)).status, 401, 'a new QR replaces the old');
  await post(admin, `${edit}/qr/cancel`, {}, edit);
  assert.equal((await request(app).get(`/login/qr/${second}`)).status, 401, 'a cancelled QR stops working');
  const adminId = db.prepare("SELECT id FROM users WHERE role = 'admin'").get().id;
  assert.equal((await post(admin, `${accounts}/officials/${adminId}/qr`, {}, edit)).status, 404, 'admins have no login QR');

  // Editing: a new competition list and permissions take effect at once.
  await post(admin, edit, { account_name: 'Weigh-in station', permissions: ['weigh_in', 'results'], all_competitions: '1', station: 'results' }, edit);
  assert.equal((await desk.get(`${base}/results`)).status, 200);
  assert.equal((await desk.get(`/admin/competitions/${other}/weigh-in`)).status, 200);
});

// Buttons in a page's main part: each place is reached once. A button-styled link
// may not go where a competition tab or another button already goes (filters,
// with a query, and anchors to a row are different places).
function repeatedButtons(html) {
  const main = (html.match(/<main[\s\S]*<\/main>/) || [''])[0];
  const targets = [];
  for (const m of main.matchAll(/<a\b([^>]*)>/g)) {
    const href = (m[1].match(/href="([^"]*)"/) || [])[1];
    // A tab opens one of the pages in its second row, so that row stands for both.
    const within = (name) => main.slice(0, m.index).lastIndexOf(`<div class="${name}">`) > main.slice(0, m.index).lastIndexOf('</div>');
    const tab = within('comp-subtabs') || (within('comp-tabs') && !new RegExp(`class="comp-subtabs">(?:(?!</div>)[\\s\\S])*href="${href}"`).test(main));
    if (href && (tab || /class="[^"]*\bbtn\b/.test(m[1]))) targets.push(href.replace(/&amp;/g, '&'));
  }
  const seen = new Set();
  return targets.filter((t) => (seen.has(t) ? true : (seen.add(t), false)));
}

test('no page has two buttons to the same place', async () => {
  const { app, db } = await setup();
  const { compId, admin, club } = await closedCompetitionWithFighters(db, app, [['T', 'Alpha'], ['D', 'Bravo'], ['T', 'Charlie']]);
  const base = `/admin/competitions/${compId}`;
  await post(admin, `${base}/bouts/generate`, {}, `${base}/bouts`);
  await createOfficialAccount(db, { account_name: 'Desk', password: PASSWORD });
  const official = await login(app, 'Desk');
  const athlete = db.prepare('SELECT id FROM registrations LIMIT 1').get().id;
  const pages = [
    [admin, ['/admin', '/admin/competitions', '/admin/accounts', '/admin/clubs', '/admin/settings',
      ...['edit', 'setup', 'files', 'registrations', 'divisions', 'weigh-in', 'bouts', 'results', 'calls', 'stats', 'downloads', `athletes/${athlete}`].map((p) => `${base}/${p}`), base, `/screens/${compId}`]],
    [official, ['/official', `${base}/weigh-in`, `${base}/results`, `${base}/calls`, `/screens/${compId}`]],
    [club, ['/home', '/club', `/club/competitions/${compId}`]],
  ];
  for (const [agent, paths] of pages) {
    for (const path of paths) {
      const res = await agent.get(path);
      assert.equal(res.status, 200, path);
      assert.deepEqual(repeatedButtons(res.text), [], `${path} repeats a button`);
    }
  }
});

test('courts as they free up: bouts wait in one running order and each mat loads the next by TA sheet or Next', async () => {
  const { app, db } = await setup();
  const { compId, admin } = await closedCompetitionWithFighters(db, app, [['T', 'Alpha'], ['T', 'Bravo'], ['D', 'Charlie'], ['D', 'Delta']]);
  const base = `/admin/competitions/${compId}`;
  await post(admin, `${base}/bouts/generate`, { courts: '2', court_mode: 'free', start: '09:00', minutes: '10', rest: '0' }, `${base}/bouts`);
  const bouts = () => db.prepare('SELECT * FROM bouts WHERE competition_id = ? AND is_bye = 0 ORDER BY bout_number').all(compId);
  assert.deepEqual(bouts().map((b) => [b.bout_number, b.court, b.start_time]), [[1, null, '09:00'], [2, null, '09:00'], [3, null, '09:10']], 'one order, no courts, estimated times');
  db.prepare("UPDATE registrations SET weigh_status = 'passed', inspected_at = datetime('now')").run();

  // A free court offers the next ready bout; loading it puts it on that court.
  const mat = (court) => `${base}/mat/1/${court}`;
  assert.match((await admin.get(mat(1))).text, /Court 1 is free[\s\S]*Load Bout 1/);
  await post(admin, `${mat(1)}/load`, {}, mat(1));
  assert.equal(bouts()[0].court, 1);
  assert.match((await admin.get(mat(1))).text, /Bout 1 [\s\S]*Blue wins/);
  // A court runs one bout at a time, and a bout one court.
  const busy = await post(admin, `${mat(1)}/load`, {}, mat(1));
  assert.equal(busy.status, 302);
  assert.equal(bouts()[1].court, null, 'court 1 is busy');
  await post(admin, `${mat(2)}/load`, { bout: String(bouts()[0].id) }, mat(2));
  assert.equal(bouts()[0].court, 1, 'already on court 1');
  // A scanned TA sheet loads its own bout; a wrong one can be put back.
  await post(admin, `${mat(2)}/load`, { bout: String(bouts()[1].id) }, mat(2));
  assert.equal(bouts()[1].court, 2);
  await post(admin, `${mat(2)}/unload`, { bout: String(bouts()[1].id) }, mat(2));
  assert.equal(bouts()[1].court, null);
  assert.ok(db.prepare("SELECT 1 FROM activity_log WHERE action = 'bout.loaded'").get());

  // The TA sheet's QR opens the bout with a button per court; the sheets still print.
  const page = (await admin.get(`${base}/mat/bout/${bouts()[1].id}`)).text;
  assert.match(page, new RegExp(`action="${base}/mat/1/1/load"[\\s\\S]*action="${base}/mat/1/2/load"`));
  const sheets = await post(admin, `${base}/ta-sheets`, { pending: '1', download: '1' }, `${base}/weigh-in`);
  assert.equal(sheets.headers['content-type'], 'application/pdf');

  // Screens show every court and what's waiting for any court.
  await post(admin, `${base}/bouts/publish`, {}, `${base}/bouts`);
  const screen = (await admin.get(`/screens/${compId}/main/1`)).text;
  assert.match(screen, /Court 1[\s\S]*Court 2[\s\S]*Next, any court[\s\S]*>2<\/span>/);
  assert.equal((await admin.get(`/screens/${compId}/court/1/2`)).status, 200);

  // The mode can't change once a bout has been loaded.
  await post(admin, `${base}/bouts/schedule`, { courts: '2', court_mode: 'fixed', start: '09:00', minutes: '10', rest: '0' }, `${base}/bouts`);
  assert.equal(db.prepare('SELECT court_mode FROM competitions WHERE id = ?').get(compId).court_mode, 'free');
});

test('courts as they free up: a poomsae division loads onto a court as a whole, from its sheet, an athlete card or Next', async () => {
  const { app, db } = await setup();
  const compId = openCompetition(db, { name: 'Free Forms', events: 'poomsae' });
  const club = await signUpClub(app, 'Tigers', 'tigers@test.test');
  const ids = [];
  for (const first of ['Ana', 'Eve', 'Fay']) ids.push(String(await addFighter(club, { first_name: first, last_name: 'Free', gender: 'F', date_of_birth: JUNIOR_DOB, belt_rank: '7' })));
  const page = `/club/competitions/${compId}/poomsae`;
  await post(club, `${page}/enter`, { event: 'individual', fighter_ids: ids }, page);
  const admin = await login(app, 'admin@test.test');
  const review = `/admin/competitions/${compId}/poomsae`;
  checkCards(db); // These approvals aren't about cards; the card checks have their own tests.
  await post(admin, `${review}/review`, { bulk: 'approve-pending' }, review);
  db.prepare("UPDATE competitions SET status = 'closed' WHERE id = ?").run(compId);
  // A poomsae-only competition picks courts as they free up on the poomsae schedule.
  assert.match((await admin.get(`/admin/competitions/${compId}/bouts`)).text, /id="p-court-mode"/);
  await post(admin, `${review}/schedule`, { courts: '2', start: '09:00', minutes: '5', rest: '0', judges: '1', court_mode: 'free' }, review);
  assert.equal(db.prepare('SELECT court_mode FROM competitions WHERE id = ?').get(compId).court_mode, 'free');
  await post(admin, `${review}/order`, { division: 'all' }, review);
  const division = () => db.prepare('SELECT * FROM poomsae_divisions WHERE competition_id = ?').get(compId);
  assert.equal(division().list_court, null, 'no court until a mat loads it');
  // Every court still has its live screen, before anything is loaded. On a poomsae court
  // staff get the scores screen in place of the court screen; coaches and visitors keep it.
  const screens = (await admin.get(`/screens/${compId}`)).text;
  assert.match(screens, new RegExp(`href="/screens/${compId}/poomsae/1/1/scoreboard">Scores screen`));
  assert.match(screens, new RegExp(`href="/screens/${compId}/poomsae/1/2/scoreboard">Scores screen`));
  assert.doesNotMatch(screens, new RegExp(`/screens/${compId}/court/1/1"`));
  assert.equal((await admin.get(`/screens/${compId}/poomsae/1/2/scoreboard`)).status, 200);
  assert.equal((await admin.get(`/screens/${compId}/court/1/2`)).status, 200);
  assert.equal((await admin.get(`/screens/${compId}/main/1`)).status, 200);

  // A free poomsae court offers what's waiting, with its division sheet.
  const mat = (court) => `${review}/mat/1/${court}`;
  const free = (await admin.get(mat(1))).text;
  const unit = free.match(/poomsae\/sheet\/([^"]+)"/)[1];
  assert.match(free, /Court 1 is free[\s\S]*Scan division sheet[\s\S]*Division sheet/);
  const sheet = await admin.get(`${review}/sheet/${unit}`).buffer(true).parse((res, done) => { const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => done(null, Buffer.concat(chunks))); });
  assert.equal(sheet.headers['content-type'], 'application/pdf');
  assert.match((await admin.get(`${review}/mat/unit/${unit}`)).text, new RegExp(`action="${review}/mat/1/2/load"`), 'its QR page offers each court');

  // Loading from the sheet puts the whole list on the court; another court can't take it too.
  await post(admin, `${mat(1)}/load`, { unit: decodeURIComponent(unit) }, mat(1));
  assert.equal(division().list_court, 1);
  await post(admin, `${review}/schedule`, { courts: '2', start: '09:00', minutes: '5', rest: '0', judges: '1', court_mode: 'fixed' }, review);
  assert.equal(db.prepare('SELECT court_mode FROM competitions WHERE id = ?').get(compId).court_mode, 'free', 'locked once a division is loaded');
  assert.match((await admin.get(mat(1))).text, /Free[\s\S]*1 of 3/);
  await post(admin, `${mat(2)}/load`, { unit: decodeURIComponent(unit) }, mat(2));
  assert.equal(division().list_court, 1);
  // Put back while nothing is scored, then load by an athlete's card on court 2.
  await post(admin, `${mat(1)}/unload`, { unit: decodeURIComponent(unit) }, mat(1));
  assert.equal(division().list_court, null);
  await post(admin, `${mat(2)}/load`, { fighter: ids[0] }, mat(2));
  assert.equal(division().list_court, 2);
  assert.ok(db.prepare("SELECT 1 FROM activity_log WHERE action = 'poomsae.loaded' AND summary LIKE '%athlete card%'").get());
});

test('the paper pack and the System page are for admins', async () => {
  const { app, db } = await setup();
  const { compId, admin, club } = await closedCompetitionWithFighters(db, app, [['T', 'Alpha'], ['D', 'Bravo'], ['T', 'Charlie']]);
  const base = `/admin/competitions/${compId}`;
  await post(admin, `${base}/bouts/generate`, {}, `${base}/bouts`);
  const pack = await admin.get(`${base}/paper-pack.pdf`).buffer(true).parse((res, done) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => done(null, Buffer.concat(chunks)));
  });
  assert.equal(pack.status, 200);
  assert.equal(pack.headers['content-type'], 'application/pdf');
  assert.equal(pack.body.subarray(0, 4).toString(), '%PDF');
  assert.ok(db.prepare("SELECT 1 FROM activity_log WHERE action = 'paper_pack.downloaded'").get());
  assert.match((await admin.get(`${base}/downloads`)).text, /paper-pack\.pdf/);
  assert.notEqual((await club.get(`${base}/paper-pack.pdf`)).status, 200);

  const system = await admin.get('/admin/system');
  assert.equal(system.status, 200);
  assert.match(system.text, /Scheduled backup/);
  assert.match(system.text, /Email/);
  assert.notEqual((await club.get('/admin/system')).status, 200);
});

test('logging in returns to the page that asked for it only when the account can open it', async () => {
  const { app } = await setup();
  await signUpCoach(app, 'saved@test.test');
  const coach = request.agent(app);
  // An admin page opened while logged out (an athlete card's QR, say) saves it for after logging in.
  assert.equal((await coach.get('/admin/competitions')).status, 302);
  const res = await post(coach, '/login', { email: 'saved@test.test', password: PASSWORD }, '/login');
  assert.ok(!res.headers.location.startsWith('/admin'), `a coach isn't sent to a page they can't open (${res.headers.location})`);
  const admin = request.agent(app);
  await admin.get('/admin/competitions');
  assert.equal((await post(admin, '/login', { email: 'admin@test.test', password: PASSWORD }, '/login')).headers.location, '/admin/competitions');
});

test('a coach adds an athlete with their card and photo at once, and a duplicate is questioned', async () => {
  const { db, app } = await setup();
  const club = await signUpClub(app, 'Tigers', 'tigers@test.test');
  const send = async (fields, files = {}) => {
    const req = club.post('/club/fighters').field('_csrf', await csrfFrom(club, '/club/fighters/new'));
    Object.entries({ first_name: 'Ana', last_name: 'Reyes', gender: 'F', birth_year: '2012', belt_rank: '4', consent: '1', ...fields }).forEach(([k, v]) => req.field(k, v));
    Object.entries(files).forEach(([k, v]) => req.attach(k, v, `${k}.png`));
    return req;
  };
  const count = () => db.prepare('SELECT COUNT(*) AS n FROM fighters').get().n;

  const added = await send({ another: '1' }, { document: CARD_PNG, photo: CARD_PNG });
  assert.equal(added.headers.location, '/club/fighters/new');
  assert.equal(db.prepare('SELECT doc_type FROM fighter_documents').get().doc_type, 'grading_card');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM fighter_photos').get().n, 1);

  const again = await send({ first_name: ' ana ' });
  assert.equal(again.status, 400);
  assert.match(again.text, /already on your athlete list[\s\S]*name="duplicate_ok"/);
  assert.equal(count(), 1);
  assert.equal((await send({ duplicate_ok: '1' })).headers.location, '/club');
  assert.equal(count(), 2);

  // A wrong file saves nothing and keeps what was typed.
  const wrong = await send({ first_name: 'Bea' }, { document: Buffer.from('not a picture at all') });
  assert.equal(wrong.status, 400);
  assert.match(wrong.text, /value="Bea"[\s\S]*Save and add another/);
  assert.match(wrong.text, /not accepted/);
  const big = await send({ first_name: 'Bea' }, { document: Buffer.alloc(5 * 1024 * 1024 + 1) });
  assert.match(big.text, /over the 5 MB limit/);
  assert.equal(count(), 2);
});

test('one form enters both events, keeps what failed, suggests the last weight class and can change it', async () => {
  const { db, app } = await setup();
  openCompetition(db, { name: 'Earlier', event_date: `${EVENT_YEAR}-11-01`, registration_deadline: `${EVENT_YEAR}-10-01` });
  const club = await signUpClub(app, 'Tigers', 'tigers@test.test');
  const rival = await signUpClub(app, 'Dragons', 'dragons@test.test');
  const ana = { id: await addFighter(club, { date_of_birth: JUNIOR_DOB }) };
  const bea = { id: await addFighter(club, { first_name: 'Bea', date_of_birth: JUNIOR_DOB }) };
  const tot = await addFighter(club, { first_name: 'Tot', date_of_birth: TODDLER_DOB });
  const first = db.prepare('SELECT id FROM competitions').get().id;
  await post(club, `/club/competitions/${first}/enter`, { fighter_ids: String(ana.id), ...weightField(db, ana, 50) }, `/club/competitions/${first}`);

  const compId = openCompetition(db, { name: 'Both', events: 'both', max_per_club_division: 1 });
  const page = `/club/competitions/${compId}`;
  const suggested = (await club.get(page)).text;
  assert.match(suggested, /Last time: /);
  assert.match(suggested, /Can&#39;t enter this competition|Can't enter this competition/);
  assert.ok(suggested.indexOf('Reyes, Tot') > suggested.indexOf("enter this competition ("), 'too young, under their own heading');

  // Ana goes in both; Bea has no weight class, so only her poomsae entry goes in and her tick stays.
  await post(club, `${page}/enter`, { fighter_ids: [String(ana.id), String(bea.id)], ...weightField(db, ana, 50), poomsae_individual: String(ana.id), poomsae_freestyle_individual: String(bea.id) }, page);
  const regs = () => db.prepare('SELECT * FROM registrations WHERE competition_id = ?').all(compId);
  assert.deepEqual(regs().map((r) => r.fighter_id), [ana.id]);
  assert.deepEqual(db.prepare('SELECT event FROM poomsae_entries WHERE competition_id = ? ORDER BY event').all(compId).map((e) => e.event), ['freestyle_individual', 'individual']);
  const kept = (await club.get(page)).text;
  assert.match(kept, /Bea Reyes: Select a weight class/);
  const tick = new RegExp(`name="fighter_ids" value="${bea.id}"[^>]*checked`);
  assert.match(kept, tick);
  assert.doesNotMatch((await club.get(page)).text, tick, 'kept once');

  // Bea changes class without withdrawing; the club's limit still counts, and other clubs can't.
  const [lighter, heavier] = [weightField(db, bea, 45), weightField(db, bea, 50)].map((f) => Object.values(f)[0]);
  await post(club, `${page}/enter`, { fighter_ids: String(bea.id), ...weightField(db, bea, 45) }, page);
  const bRow = () => regs().find((r) => r.fighter_id === bea.id);
  const change = (agent, id, weight) => post(agent, `${page}/weight-class/${id}`, { weight_class_id: weight }, page);
  await change(club, bRow().id, heavier);
  assert.equal(String(bRow().weight_class_id), lighter, "Ana already has the club's one place there");
  const other = Object.values(weightField(db, bea, 60))[0];
  assert.equal((await change(rival, bRow().id, other)).status, 404);
  await change(club, bRow().id, other);
  assert.equal(String(bRow().weight_class_id), other);
  assert.equal(bRow().status, 'pending');
  db.prepare("UPDATE registrations SET status = 'approved' WHERE id = ?").run(bRow().id);
  await change(club, bRow().id, lighter);
  assert.equal(String(bRow().weight_class_id), other, 'approved entries stay');
  assert.ok(tot);
});

test('without the card requirement, coaches can enter athletes who have no card', async () => {
  const { db, app } = await setup();
  db.prepare("INSERT INTO site_settings (key, value) VALUES ('require_document', '0') ON CONFLICT(key) DO UPDATE SET value = '0'").run();
  const compId = openCompetition(db, { events: 'both' });
  const club = await signUpClub(app, 'Tigers', 'tigers@test.test');
  const ana = await addFighter(club, { date_of_birth: JUNIOR_DOB }, { withDocument: false });
  const page = `/club/competitions/${compId}`;
  assert.match((await club.get(page)).text, new RegExp(`name="fighter_ids" value="${ana}"`));
  await post(club, `${page}/enter`, { fighter_ids: String(ana), ...weightField(db, { id: ana }, 50), poomsae_individual: String(ana) }, page);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM registrations').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM poomsae_entries').get().n, 1);
});

test('the organiser chooses which belts enter each event, checked for every member of a pair', async () => {
  const { db, app } = await setup();
  const compId = openCompetition(db, { events: 'both' });
  const page = `/club/competitions/${compId}`;
  const setupPath = `/admin/competitions/${compId}/setup`;
  const admin = await login(app, 'admin@test.test');
  const ages = { age_name: 'Junior', age_min: '15', age_max: '17', age_male: '-45,+45', age_female: '-45,+45', poomsae_name: 'Junior', poomsae_min: '15', poomsae_max: '17' };
  const belts = () => db.prepare('SELECT no_kyorugi, no_poomsae FROM belt_groups WHERE competition_id = ? AND min_rank IN (4, 5, 7) ORDER BY min_rank').all(compId).map((b) => [b.no_kyorugi, b.no_poomsae]);
  // New competitions start with kyorugi from Blue and poomsae from Yellow.
  assert.deepEqual(db.prepare('SELECT no_kyorugi, no_poomsae FROM belt_groups WHERE competition_id = ? ORDER BY min_rank').raw().all(compId), [[1, 1], [1, 0], [1, 0], [0, 0], [0, 0], [0, 0], [0, 0]]);

  // Every event needs a belt; then Blue leaves kyorugi and Red leaves poomsae.
  const none = await post(admin, setupPath, { ...ages, belt_events: '1', belt_kyorugi: ['7'] }, setupPath);
  assert.equal(none.status, 400);
  assert.match(none.text, /Tick at least one belt for poomsae\./);
  assert.equal((await post(admin, setupPath, { ...ages, belt_events: '1', belt_kyorugi: ['5', '7'], belt_poomsae: ['4', '7'] }, setupPath)).status, 302);
  assert.deepEqual(belts(), [[1, 0], [0, 1], [0, 0]]);
  assert.match((await request(app).get(`/competitions/${compId}`)).text, /Blue Belt<\/strong><\/td>\s*<td>No<\/td><td>Yes<\/td>/);

  const club = await signUpClub(app, 'Tigers', 'tigers@test.test');
  const [blue, red, black] = [await addFighter(club, { first_name: 'Bo', date_of_birth: JUNIOR_DOB, belt_rank: '4' }), await addFighter(club, { first_name: 'Ray', date_of_birth: JUNIOR_DOB, belt_rank: '5' }), await addFighter(club, { first_name: 'Kim', date_of_birth: JUNIOR_DOB, belt_rank: '7' })];
  const form = (await club.get(page)).text;
  assert.match(form, /Blue belts can(&#39;|')t enter kyorugi in this competition\./);
  assert.doesNotMatch(form, new RegExp(`name="fighter_ids" value="${blue}"`));
  assert.doesNotMatch(form, new RegExp(`name="poomsae_individual" value="${red}"`));

  // Posted anyway, they're refused; a pair's Red member counts though its Black one places it.
  const weight = db.prepare("SELECT id FROM weight_classes WHERE competition_id = ? AND gender = 'F' LIMIT 1").get(compId).id;
  await post(club, `${page}/enter`, { fighter_ids: [String(blue), String(red)], [`weight_class_${blue}`]: String(weight), [`weight_class_${red}`]: String(weight), poomsae_individual: [String(blue), String(red)] }, page);
  assert.deepEqual(db.prepare('SELECT fighter_id FROM registrations').all().map((r) => r.fighter_id), [red]);
  assert.deepEqual(db.prepare('SELECT fighter_id FROM poomsae_members').all().map((r) => r.fighter_id), [blue]);
  const pairs = () => db.prepare("SELECT COUNT(*) AS n FROM poomsae_entries WHERE event = 'pair'").get().n;
  await post(club, `${page}/poomsae/enter`, { event: 'pair', member: [String(red), String(black)] }, page);
  assert.equal(pairs(), 0);
  await post(club, `${page}/poomsae/enter`, { event: 'pair', member: [String(blue), String(black)] }, page);
  assert.equal(pairs(), 1);

  // Locked once clubs enter, and a new draft started from this one copies it.
  await post(admin, setupPath, { ...ages, belt_events: '1', belt_kyorugi: ['4', '5', '7'], belt_poomsae: ['4', '5', '7'] }, setupPath);
  assert.deepEqual(belts(), [[1, 0], [0, 1], [0, 0]]);
  const copy = openCompetition(db, { name: 'Next', events: 'both' });
  copyCompetitionSetup(db, compId, copy);
  assert.deepEqual(db.prepare('SELECT no_kyorugi, no_poomsae FROM belt_groups WHERE competition_id = ? AND min_rank IN (4, 5, 7) ORDER BY min_rank').all(copy).map((b) => [b.no_kyorugi, b.no_poomsae]), belts());
});
