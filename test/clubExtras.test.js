const test = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { openDb } = require('../src/db');
const { createApp } = require('../src/app');
const S = require('../src/services');
const { sendClubAccountReminders, sendDeadlineReminders } = require('../src/notifications');
const { saveSettings } = require('../src/settings');
const { png } = require('../src/demo');

const PASSWORD = 'test-password-123';
const YEAR = new Date().getFullYear() + 1;

async function login(app, email, password = PASSWORD) {
  const agent = request.agent(app);
  const csrf = (await agent.get('/login')).text.match(/name="_csrf" value="([^"]+)"/)[1];
  const res = await agent.post('/login').type('form').send({ _csrf: csrf, email, password });
  return Object.assign(agent, { loginRes: res });
}
const csrfOf = async (agent, path) => (await agent.get(path)).text.match(/name="_csrf" value="([^"]+)"/)[1];
const mailer = () => { const sent = []; return { sent, configured: true, send: async (m) => { sent.push(m); } }; };

test('club accounts keep their contact details, more can be added, and an unused one is reminded once', async () => {
  const db = openDb(':memory:');
  await S.ensureAdmin(db, 'admin@test.test', PASSWORD);
  const mail = mailer();
  const app = createApp({ db, sessionSecret: 'test-secret', mailer: mail, publicUrl: 'https://gms.test' });
  const clubId = S.createClub(db, { name: 'Acme', affiliate_email: 'acme@club.test', whatsapp: '+6591234567' });
  const first = await S.createClubAdmin(db, clubId);
  db.prepare('UPDATE users SET must_change_password = 0 WHERE id = ?').run(first.id);
  const acme = await login(app, 'acme@club.test', first.password);

  // WhatsApp changes freely; a new affiliate email needs the password and moves the main login.
  const save = async (fields) => acme.post('/club/details').type('form').send({ _csrf: await csrfOf(acme, '/club/coaches'), ...fields });
  await save({ affiliate_email: 'acme@club.test', whatsapp: '+65 8123 4567' });
  assert.equal(db.prepare('SELECT whatsapp FROM clubs WHERE id = ?').get(clubId).whatsapp, '+6581234567');
  await save({ affiliate_email: 'office@acme.test', whatsapp: '+6581234567', current_password: 'wrong' });
  assert.equal(db.prepare('SELECT affiliate_email FROM clubs WHERE id = ?').get(clubId).affiliate_email, 'acme@club.test', 'refused without the password');
  mail.sent.length = 0;
  await save({ affiliate_email: 'office@acme.test', whatsapp: '+6581234567', current_password: first.password });
  assert.equal(db.prepare('SELECT affiliate_email FROM clubs WHERE id = ?').get(clubId).affiliate_email, 'office@acme.test');
  assert.equal(db.prepare('SELECT email FROM users WHERE id = ?').get(first.id).email, 'office@acme.test');
  assert.deepEqual(mail.sent.map((m) => m.to), ['acme@club.test'], 'the old address is told');

  // An admin adds a second account with its own email, and resets either one's password.
  const admin = await login(app, 'admin@test.test');
  mail.sent.length = 0;
  await admin.post(`/admin/clubs/${clubId}/accounts`).type('form').send({ _csrf: await csrfOf(admin, '/admin/clubs'), email: 'second@acme.test' });
  const second = db.prepare("SELECT * FROM users WHERE email = 'second@acme.test'").get();
  assert.deepEqual([second.full_name, second.club_admin, second.club_id, second.must_change_password], ['Acme Admin 2', 1, clubId, 1]);
  assert.match(mail.sent[0].text, /One-time password: \S+/);
  await admin.post(`/admin/clubs/${clubId}/accounts`).type('form').send({ _csrf: await csrfOf(admin, '/admin/clubs'), email: 'office@acme.test' });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users WHERE club_admin = 1").get().n, 2, 'a taken email is refused');
  // A new affiliate email from the admin moves only the main account's login.
  await admin.post(`/admin/clubs/${clubId}`).type('form').send({ _csrf: await csrfOf(admin, '/admin/clubs'), name: 'Acme', affiliate_email: 'hq@acme.test', whatsapp: '+6581234567' });
  assert.deepEqual(db.prepare('SELECT email FROM users WHERE club_admin = 1 ORDER BY id').all().map((u) => u.email), ['hq@acme.test', 'second@acme.test']);

  // Reminders: once, three days after the invite, only while the one-time password is unused.
  mail.sent.length = 0;
  assert.equal(await sendClubAccountReminders({ db, mailer: mail, publicUrl: 'https://gms.test' }), 0, 'too soon');
  db.prepare("UPDATE users SET invited_at = datetime('now', '-4 days') WHERE id = ?").run(second.id);
  assert.equal(await sendClubAccountReminders({ db, mailer: mail, publicUrl: 'https://gms.test' }), 1);
  assert.equal(mail.sent[0].to, 'second@acme.test');
  assert.match(mail.sent[0].text, /hasn't been used yet[\s\S]*\/forgot-password/);
  assert.equal(await sendClubAccountReminders({ db, mailer: mail, publicUrl: 'https://gms.test' }), 0, 'only once');
  // A new password starts the wait again.
  await admin.post(`/admin/clubs/${clubId}/accounts/${second.id}/password`).type('form').send({ _csrf: await csrfOf(admin, '/admin/clubs') });
  assert.equal(db.prepare('SELECT invite_reminded_at FROM users WHERE id = ?').get(second.id).invite_reminded_at, null);
});

test('a new draft can start from a past competition, and deadline reminders name athletes held up by a card', async () => {
  const db = openDb(':memory:');
  await S.ensureAdmin(db, 'admin@test.test', PASSWORD);
  const mail = mailer();
  const app = createApp({ db, sessionSecret: 'test-secret', mailer: mail, publicUrl: 'https://gms.test' });
  const pastId = S.createCompetition(db, { name: 'Spring Open', event_date: `${YEAR}-04-01`, registration_deadline: `${YEAR}-03-01`, venue: 'Big Hall', description: 'Our yearly open.', events: 'both' });
  db.prepare("UPDATE competitions SET bout_courts = 5, bout_minutes = 7, court_order = 'poomsae' WHERE id = ?").run(pastId);
  db.prepare("UPDATE age_groups SET name = 'Little Tigers' WHERE competition_id = ? AND min_age = (SELECT MIN(min_age) FROM age_groups WHERE competition_id = ?)").run(pastId, pastId);
  S.saveCompetitionLogo(db, pastId, { data: png(64, () => [9, 9, 9, 255]), contentType: 'image/png' });

  const admin = await login(app, 'admin@test.test');
  const form = (await admin.get(`/admin/competitions/new?from=${pastId}`)).text;
  assert.match(form, /Starting from Spring Open/);
  assert.match(form, /value="Big Hall"/);
  assert.match(form, new RegExp(`name="copy_from" value="${pastId}"`));
  const created = await admin.post('/admin/competitions').field('_csrf', await csrfOf(admin, '/admin/competitions/new')).field('copy_from', String(pastId))
    .field('name', 'Autumn Open').field('event_dates', `${YEAR}-10-01`).field('registration_deadline', `${YEAR}-09-01`).field('registration_deadline_time', '23:59')
    .field('venue', 'Big Hall').field('description', 'Our yearly open.').field('age_basis', 'event').field('events', 'both').field('poomsae_format', 'score').field('poomsae_cut', '8');
  const newId = Number(created.headers.location.match(/competitions\/(\d+)\/edit/)[1]);
  const fresh = db.prepare('SELECT * FROM competitions WHERE id = ?').get(newId);
  assert.deepEqual([fresh.status, fresh.bout_courts, fresh.bout_minutes, fresh.court_order], ['draft', 5, 7, 'poomsae']);
  const setupOf = (id) => S.loadDivisionSetup(db, id);
  assert.ok(setupOf(newId).ageGroups.some((g) => g.name === 'Little Tigers'));
  assert.deepEqual(setupOf(newId).weightClasses.map((w) => [w.gender, w.label]), setupOf(pastId).weightClasses.map((w) => [w.gender, w.label]));
  assert.equal(setupOf(newId).poomsaeAgeGroups.length, setupOf(pastId).poomsaeAgeGroups.length);
  assert.ok(S.getCompetitionLogo(db, newId), 'logo copied');

  // Reminders: each coach's email names their own club's athletes still held up by a card.
  saveSettings(db, { require_document: '1' });
  const tigers = S.createClub(db, { name: 'Tigers' });
  const lions = S.createClub(db, { name: 'Lions' });
  const coachOf = async (email, clubId) => { const id = await S.createCoachAccount(db, { full_name: email, phone: '', email, password: PASSWORD }); db.prepare('UPDATE users SET club_id = ? WHERE id = ?').run(clubId, id); };
  await coachOf('tiger@test.test', tigers);
  await coachOf('lion@test.test', lions);
  db.prepare("INSERT INTO fighters (club_id, first_name, last_name, gender, date_of_birth, belt_rank) VALUES (?, 'Nia', 'Cardless', 'F', '2012-05-01', 4)").run(tigers);
  const soon = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  db.prepare("UPDATE competitions SET status = 'open', registration_deadline = ?, registration_deadline_time = '23:59' WHERE id = ?").run(soon, newId);
  mail.sent.length = 0;
  await sendDeadlineReminders({ db, mailer: mail, publicUrl: 'https://gms.test' });
  const to = (email) => mail.sent.find((m) => m.to === email).text;
  assert.match(to('tiger@test.test'), /no card yet[\s\S]*- Nia Cardless[\s\S]*\/club\/fighters\/upload/);
  assert.doesNotMatch(to('lion@test.test'), /Cardless|no card yet/);
});

test('an official account made for particular competitions expires after the last of them', async () => {
  const db = openDb(':memory:');
  await S.ensureAdmin(db, 'admin@test.test', PASSWORD);
  const app = createApp({ db, sessionSecret: 'test-secret', mailer: mailer() });
  const id = S.createCompetition(db, { name: 'Now Cup', event_date: S.today(), registration_deadline: S.today(), venue: 'Hall' });
  const official = await S.createOfficialAccount(db, { account_name: 'Mat 1 station', password: PASSWORD, competitions: [id] });
  await S.createOfficialAccount(db, { account_name: 'Every station', password: PASSWORD });
  const ref = await login(app, 'Mat 1 station');
  assert.equal(ref.loginRes.status, 302, 'works on its competition day');
  assert.equal((await ref.get('/official')).status, 200);

  // The day after its last day, its session ends and logging in again is refused.
  db.prepare("UPDATE competition_dates SET event_date = date('now', '-1 day') WHERE competition_id = ?").run(id);
  const after = await ref.get('/official');
  assert.equal(after.status, 302);
  assert.match((await ref.get('/login')).text, /This account has expired/);
  const again = await login(app, 'Mat 1 station');
  assert.equal(again.loginRes.status, 403);
  // Accounts for all competitions never expire; Accounts shows which one did.
  assert.equal((await login(app, 'Every station')).loginRes.status, 302);
  const admin = await login(app, 'admin@test.test');
  assert.match((await admin.get('/admin/accounts?type=official')).text, /Mat 1 station[\s\S]*?Expired<\/span>/);
  // A competition still to come renews it.
  const next = S.createCompetition(db, { name: 'Next Cup', event_date: `${YEAR}-01-10`, registration_deadline: `${YEAR}-01-01`, venue: 'Hall' });
  db.prepare('UPDATE users SET official_competitions = ? WHERE id = ?').run(JSON.stringify([id, next]), official);
  assert.equal((await login(app, 'Mat 1 station')).loginRes.status, 302);
});

test('coaches remove athletes (archived once they have entries), and admins manage a club\'s athletes', async () => {
  const db = openDb(':memory:');
  await S.ensureAdmin(db, 'admin@test.test', PASSWORD);
  const app = createApp({ db, sessionSecret: 'test-secret', mailer: mailer() });
  const clubId = S.createClub(db, { name: 'Tigers' });
  const otherClub = S.createClub(db, { name: 'Lions' });
  const coachId = await S.createCoachAccount(db, { full_name: 'Coach', phone: '', email: 'coach@test.test', password: PASSWORD });
  db.prepare('UPDATE users SET club_id = ? WHERE id = ?').run(clubId, coachId);
  const athlete = (first, club = clubId) => Number(db.prepare("INSERT INTO fighters (club_id, first_name, last_name, gender, date_of_birth, belt_rank) VALUES (?, ?, 'Tan', 'F', '2012-05-01', 4)").run(club, first).lastInsertRowid);
  const [entered, unused] = [athlete('Ada'), athlete('Bea')];
  db.prepare("INSERT INTO fighter_documents (fighter_id, doc_type, content_type, data) VALUES (?, 'grading_card', 'image/png', x'00')").run(entered);
  const compId = S.createCompetition(db, { name: 'Cup', event_date: `${YEAR}-04-01`, registration_deadline: `${YEAR}-03-01`, venue: 'Hall' });
  const first = (table) => db.prepare(`SELECT id FROM ${table} WHERE competition_id = ? LIMIT 1`).get(compId).id;
  const regId = Number(db.prepare('INSERT INTO registrations (competition_id, fighter_id, club_id, age_at_event, age_group_id, belt_group_id, weight_class_id) VALUES (?, ?, ?, 13, ?, ?, ?)')
    .run(compId, entered, clubId, first('age_groups'), first('belt_groups'), first('weight_classes')).lastInsertRowid);

  // A coach can't remove an entered athlete; once the entry is decided they're archived, card gone.
  const coach = await login(app, 'coach@test.test');
  const remove = async (agent, path) => agent.post(path).type('form').send({ _csrf: await csrfOf(agent, '/club') });
  await remove(coach, `/club/fighters/${entered}/delete`);
  assert.equal(db.prepare('SELECT archived_at FROM fighters WHERE id = ?').get(entered).archived_at, null);
  db.prepare("UPDATE registrations SET status = 'rejected' WHERE id = ?").run(regId);
  await remove(coach, `/club/fighters/${entered}/delete`);
  assert.ok(db.prepare('SELECT archived_at FROM fighters WHERE id = ?').get(entered).archived_at, 'kept for its past entry');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM fighter_documents WHERE fighter_id = ?').get(entered).n, 0);
  assert.doesNotMatch((await coach.get('/club')).text, /Ada/);
  assert.equal((await coach.get(`/club/fighters/${entered}/edit`)).status, 404);

  // Admins list, add, edit and remove a club's athletes, only through that club.
  const admin = await login(app, 'admin@test.test');
  const page = `/admin/clubs/${clubId}/athletes`;
  assert.match((await admin.get(page)).text, /Bea[\s\S]*Edit/);
  assert.doesNotMatch((await admin.get(page)).text, /Ada/);
  await admin.post(page).type('form').send({ _csrf: await csrfOf(admin, page), first_name: 'Cai', last_name: 'Lim', gender: 'M', date_of_birth: '2011-02-03', belt_rank: '5', consent: '1' });
  const cai = db.prepare("SELECT * FROM fighters WHERE first_name = 'Cai'").get();
  assert.equal(cai.club_id, clubId);
  await admin.post(`${page}/${unused}`).type('form').send({ _csrf: await csrfOf(admin, page), first_name: 'Bella', last_name: 'Tan', gender: 'F', birth_year: '2013', belt_rank: '4' });
  assert.deepEqual(Object.values(db.prepare('SELECT first_name, date_of_birth FROM fighters WHERE id = ?').get(unused)), ['Bella', '2013-01-01']);
  // Entered: the name changes, the birth date stays.
  db.prepare("UPDATE registrations SET status = 'pending', fighter_id = ? WHERE id = ?").run(unused, regId);
  await admin.post(`${page}/${unused}`).type('form').send({ _csrf: await csrfOf(admin, page), first_name: 'Belle', last_name: 'Tan', gender: 'F', date_of_birth: '2010-01-01', belt_rank: '7' });
  assert.deepEqual(Object.values(db.prepare('SELECT first_name, date_of_birth, belt_rank FROM fighters WHERE id = ?').get(unused)), ['Belle', '2013-01-01', 4]);
  await remove(admin, `${page}/${unused}/delete`);
  assert.ok(db.prepare('SELECT 1 FROM fighters WHERE id = ?').get(unused), 'entered: refused');
  await remove(admin, `${page}/${cai.id}/delete`);
  assert.equal(db.prepare('SELECT 1 FROM fighters WHERE id = ?').get(cai.id), undefined, 'no entries: deleted');
  const lion = athlete('Leo', otherClub);
  assert.equal((await admin.get(`${page}/${lion}/edit`)).status, 404, 'another club\'s athlete');

  // Accounts: the add forms fold into one card.
  const accounts = (await admin.get('/admin/accounts')).text;
  assert.match(accounts, /<h2>Add an account<\/h2>[\s\S]*id="add-admin"[\s\S]*id="add-coach"[\s\S]*id="add-official"/);
});

test('admins search competitions, clubs and athletes in one box', async () => {
  const db = openDb(':memory:');
  await S.ensureAdmin(db, 'admin@test.test', PASSWORD);
  const app = createApp({ db, sessionSecret: 'test-secret', mailer: mailer() });
  S.createCompetition(db, { name: 'Harbour Open', event_date: `${YEAR}-04-01`, registration_deadline: `${YEAR}-03-01`, venue: 'Marina Hall' });
  const clubId = S.createClub(db, { name: 'Harbour Tigers' });
  const add = (first, last, archived = null) => db.prepare("INSERT INTO fighters (club_id, first_name, last_name, gender, date_of_birth, belt_rank, archived_at) VALUES (?, ?, ?, 'F', '2012-05-01', 4, ?)").run(clubId, first, last, archived);
  add('Mei', 'Lim');
  add('Gone', 'Lim', '2026-01-01');
  const admin = await login(app, 'admin@test.test');
  const search = async (q) => (await admin.get(`/admin/search?q=${encodeURIComponent(q)}`)).text;

  const harbour = await search('harbour');
  assert.match(harbour, /Competitions \(1\)[\s\S]*Harbour Open[\s\S]*Clubs \(1\)[\s\S]*Harbour Tigers/);
  assert.match(await search('marina'), /Harbour Open/, 'by venue');
  const mei = await search('lim mei');
  assert.match(mei, /Athletes \(1\)[\s\S]*Lim, Mei[\s\S]*Harbour Tigers/, 'surname first works too');
  assert.doesNotMatch(mei, /Gone/, 'removed athletes stay out');
  assert.match(await search('%'), /Nothing matches/, '% is plain text');
  assert.match((await admin.get('/admin')).text, /action="\/admin\/search"/);
});

test('Competitions searches competitions only; Clubs and coaches searches clubs and athletes', async () => {
  const db = openDb(':memory:');
  await S.ensureAdmin(db, 'admin@test.test', PASSWORD);
  const app = createApp({ db, sessionSecret: 'test-secret', mailer: mailer() });
  S.createCompetition(db, { name: 'Harbour Open', event_date: `${YEAR}-04-01`, registration_deadline: `${YEAR}-03-01`, venue: 'Marina Hall' });
  S.createCompetition(db, { name: 'Hill Cup', event_date: `${YEAR}-05-01`, registration_deadline: `${YEAR}-04-01`, venue: 'Ridge Hall' });
  S.createClub(db, { name: 'Harbour Tigers' });
  const admin = await login(app, 'admin@test.test');

  const list = (await admin.get('/admin/competitions?q=harbour')).text;
  assert.match(list, /Harbour Open/);
  assert.doesNotMatch(list, /Hill Cup|Harbour Tigers/);
  assert.match((await admin.get('/admin/competitions?q=ridge')).text, /Hill Cup/, 'by venue');

  const clubsPage = (await admin.get('/admin/clubs')).text;
  assert.match(clubsPage, /action="\/admin\/search"[\s\S]*name="in" value="clubs"/);
  const found = (await admin.get('/admin/search?in=clubs&q=harbour')).text;
  assert.match(found, /Clubs \(1\)[\s\S]*Harbour Tigers/);
  assert.doesNotMatch(found, /Harbour Open/, 'no competitions here');
  assert.match(found, /href="\/admin\/clubs" aria-current="page"/);
});

test('v45 moves competitions without entries to the birth-year age rule and reads years of birth', () => {
  const { migrate } = require('../src/db');
  const { readBirthYear } = require('../src/divisions');
  assert.equal(readBirthYear('2012'), '2012-01-01');
  assert.equal(readBirthYear('2012-06-30'), '2012-01-01');
  assert.equal(readBirthYear('12'), null);
  assert.equal(readBirthYear(String(new Date().getFullYear() + 1)), null);

  const db = openDb(':memory:');
  const club = S.createClub(db, { name: 'Tigers', city: 'City' });
  const [empty, entered] = ['Empty Cup', 'Entered Cup'].map((name) => S.createCompetition(db, { name, event_date: `${YEAR}-04-01`, registration_deadline: `${YEAR}-03-01`, venue: 'Hall' }));
  const fighter = db.prepare("INSERT INTO fighters (club_id, first_name, last_name, gender, date_of_birth, belt_rank) VALUES (?, 'Ada', 'Tan', 'F', '2012-05-01', 4)").run(club).lastInsertRowid;
  const first = (table) => db.prepare(`SELECT id FROM ${table} WHERE competition_id = ? LIMIT 1`).get(entered).id;
  db.prepare('INSERT INTO registrations (competition_id, fighter_id, club_id, age_at_event, age_group_id, belt_group_id, weight_class_id) VALUES (?, ?, ?, 13, ?, ?, ?)')
    .run(entered, fighter, club, first('age_groups'), first('belt_groups'), first('weight_classes'));
  db.prepare("UPDATE competitions SET age_basis = 'date'").run();
  db.prepare("INSERT OR REPLACE INTO site_settings (key, value) VALUES ('default_age_basis', 'date')").run();
  db.pragma('user_version = 44');

  migrate(db);
  const basis = (id) => db.prepare('SELECT age_basis FROM competitions WHERE id = ?').get(id).age_basis;
  assert.equal(basis(empty), 'year');
  assert.equal(basis(entered), 'date', 'a competition with entries keeps its rule');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM site_settings WHERE key = 'default_age_basis'").get().n, 0);
});
