// Who can enter a competition: every club, Singapore clubs, schools by level, or invited clubs.
const test = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const { openDb } = require('../src/db');
const { createApp } = require('../src/app');
const S = require('../src/services');
const { divisionOptions } = require('../src/divisions');
const { sendDeadlineReminders } = require('../src/notifications');
const { png } = require('../src/demo');

const PASSWORD = 'test-password-123';
const YEAR = new Date().getFullYear() + 1;

async function post(agent, path, fields, formPath) {
  const page = (await agent.get(formPath).redirects(2)).text;
  const _csrf = page.match(/name="_csrf" value="([^"]+)"/)[1];
  return agent.post(path).type('form').send({ _csrf, ...fields });
}
async function login(app, email) {
  const agent = request.agent(app);
  assert.equal((await post(agent, '/login', { email, password: PASSWORD }, '/login')).status, 302);
  return agent;
}

async function setup() {
  const db = openDb(':memory:');
  await S.ensureAdmin(db, 'owner@test.test', PASSWORD);
  const app = createApp({ db, sessionSecret: 'test-secret', publicUrl: 'https://gms.test' });
  const id = S.createCompetition(db, { name: 'Rule Open', event_date: `${YEAR}-12-01`, registration_deadline: `${YEAR}-11-01`, venue: 'Hall', description: 'Details.', status: 'open', events: 'both' });
  const club = (name, values) => {
    const clubId = S.createClub(db, { name, ...values });
    db.prepare("INSERT INTO users (email, password_hash, role, full_name, club_id) VALUES (?, ?, 'coach', ?, ?)").run(`${name.toLowerCase()}@test.test`, bcrypt.hashSync(PASSWORD, 4), name, clubId);
    const fighterId = Number(db.prepare("INSERT INTO fighters (club_id, first_name, last_name, gender, date_of_birth, belt_rank) VALUES (?, 'Ann', ?, 'F', ?, 7)").run(clubId, name, `${YEAR - 16}-01-01`).lastInsertRowid);
    const fighter = db.prepare('SELECT * FROM fighters WHERE id = ?').get(fighterId);
    S.saveFighterDocument(db, fighter, { contentType: 'image/png', data: png(8, () => [9, 9, 9, 255]) });
    return { clubId, fighter };
  };
  const competition = () => db.prepare('SELECT * FROM competitions WHERE id = ?').get(id);
  const owner = await login(app, 'owner@test.test');
  const save = (fields) => post(owner, `/admin/competitions/${id}`, {
    name: 'Rule Open', venue: 'Hall', description: 'Details.', events: 'both', event_dates: `${YEAR}-12-01`, registration_deadline: `${YEAR}-11-01`, ...fields,
  }, `/admin/competitions/${id}/edit`);
  return { db, app, id, club, competition, save, owner };
}

test('each choice lets in only its clubs', async () => {
  const { db, club, competition, save } = await setup();
  const clubs = {
    sg: club('Local', { country: 'SGP' }),
    my: club('Abroad', { country: 'MAS' }),
    none: club('Unset', {}),
    primary: club('Primary', { country: 'SGP', school_levels: 'primary' }),
    both: club('Integrated', { country: 'SGP', school_levels: 'secondary,tertiary' }),
  };
  const allowed = () => Object.keys(clubs).filter((key) => !S.clubBarred(db, competition(), clubs[key].clubId));
  assert.deepEqual(allowed(), Object.keys(clubs), 'international is the default');
  await save({ open_to: 'local' });
  assert.deepEqual(allowed(), ['sg', 'primary', 'both'], 'a club with no country is kept out');
  await save({ open_to: 'schools', school_levels: ['primary', 'secondary'] });
  assert.deepEqual(allowed(), ['primary', 'both'], 'one matching level is enough');
  await save({ open_to: 'schools', school_levels: 'tertiary' });
  assert.deepEqual(allowed(), ['both']);
  assert.equal((await save({ open_to: 'schools' })).status, 400, 'schools needs a level');
  await save({ open_to: 'invite', invited: [clubs.my.clubId, 9999] });
  assert.deepEqual(allowed(), ['my']);
  await save({});
  assert.deepEqual(allowed(), ['my'], 'a form without the choice changes nothing');
  await save({ open_to: 'invite' });
  assert.deepEqual(allowed(), []);

  // Both kinds of entry are refused, not just hidden.
  const { fighter, clubId } = clubs.sg;
  const weight = divisionOptions({ fighter, competition: competition(), ...S.loadDivisionSetup(db, competition().id) }).classes[0].id;
  assert.match(S.enterFighter(db, competition(), fighter, weight).error, /invite only/);
  assert.match(S.enterPoomsae(db, competition(), clubId, 'individual', [fighter]).error, /invite only/);
  await save({ open_to: 'local' });
  assert.ok(S.enterFighter(db, competition(), fighter, weight).ok);
  assert.ok(S.enterPoomsae(db, competition(), clubId, 'individual', [fighter]).ok);
});

test('coaches see whether their club can enter, and only those who can are reminded', async () => {
  const { db, app, id, club, competition, save } = await setup();
  club('Local', { country: 'SGP' });
  club('Abroad', { country: 'MAS' });
  await save({ open_to: 'local' });
  const abroad = await login(app, 'abroad@test.test');
  const page = (await abroad.get(`/club/competitions/${id}`)).text;
  assert.match(page, /Only Singapore clubs can enter this competition\./);
  assert.doesNotMatch(page, /data-entry-form/);
  const home = (await abroad.get('/home')).text;
  assert.match(home, /your club can&#39;t enter/);
  assert.doesNotMatch(home, /Enter athletes/);
  // An entry from before the rule changed stays, so the card leads to it instead.
  const mine = db.prepare("SELECT * FROM fighters WHERE last_name = 'Abroad'").get();
  await save({ open_to: 'international' });
  assert.ok(S.enterPoomsae(db, competition(), mine.club_id, 'individual', [mine]).ok);
  await save({ open_to: 'local' });
  const later = (await abroad.get('/home')).text;
  assert.match(later, /Your entries/);
  assert.doesNotMatch(later, /Enter athletes/);
  const local = await login(app, 'local@test.test');
  assert.match((await local.get(`/club/competitions/${id}`)).text, /data-entry-form/);
  assert.match((await request(app).get(`/competitions/${id}`)).text, /Who can enter: Local: Singapore clubs only/);

  const sent = [];
  const closes = new Date(`${competition().registration_deadline}T12:00:00`).getTime();
  await sendDeadlineReminders({ db, publicUrl: 'https://gms.test', mailer: { configured: true, send: async (m) => { sent.push(m.to); return true; } } }, closes);
  assert.deepEqual(sent.flat(), ['local@test.test']);
});

test('an admin marks a school, and a new competition copies who was invited', async () => {
  const { db, id, club, save, owner } = await setup();
  const { clubId } = club('Northside', {});
  await post(owner, `/admin/clubs/${clubId}`, { name: 'Northside', country: 'SGP', school_levels: ['university', 'primary', 'nonsense'] }, '/admin/clubs');
  assert.equal(db.prepare('SELECT school_levels FROM clubs WHERE id = ?').get(clubId).school_levels, 'primary,university');
  assert.match((await owner.get('/admin/clubs')).text, /School: Primary, University/);
  await save({ open_to: 'invite', invited: clubId });
  const made = await post(owner, '/admin/competitions', { name: 'Next Open', venue: 'Hall', events: 'both', event_dates: `${YEAR + 1}-12-01`, copy_from: id }, `/admin/competitions/new?from=${id}`);
  const next = db.prepare("SELECT * FROM competitions WHERE name = 'Next Open'").get();
  assert.equal(made.status, 302);
  assert.equal(next.open_to, 'invite');
  assert.equal(S.clubBarred(db, next, clubId), null);
});

test('invited clubs are told once registration is open, each club once', async () => {
  const { db, app, id, club, save, owner } = await setup();
  const sent = [];
  app.locals.notify.mailer = { configured: true, send: async (m) => { sent.push(m); return true; } };
  const [a, b, c] = ['Alpha', 'Bravo', 'Charlie'].map((name) => club(name, {}));
  db.prepare("UPDATE users SET email_opt_out = '[\"invites\"]' WHERE email = 'bravo@test.test'").run();
  const notices = () => db.prepare("SELECT u.email FROM notifications n JOIN users u ON u.id = n.user_id WHERE n.text LIKE '%invited to Rule Open%' ORDER BY n.id").all().map((n) => n.email);
  const status = (value) => db.prepare('UPDATE competitions SET status = ? WHERE id = ?').run(value, id);

  status('draft');
  await save({ open_to: 'invite', invited: [a.clubId, b.clubId] });
  assert.deepEqual(notices(), [], 'not while it is a draft');
  S.saveCompetitionLogo(db, id, { data: png(8, () => [9, 9, 9, 255]), contentType: 'image/png' });
  await post(owner, `/admin/competitions/${id}/status`, { status: 'open' }, `/admin/competitions/${id}/edit`);
  assert.deepEqual(notices(), ['alpha@test.test', 'bravo@test.test']);
  assert.deepEqual(sent.map((m) => m.to), ['alpha@test.test'], 'Bravo turned these emails off');
  assert.match(sent[0].text, new RegExp(`https://gms.test/club/competitions/${id}`));

  await save({ open_to: 'invite', invited: [a.clubId, b.clubId, c.clubId] });
  assert.deepEqual(notices(), ['alpha@test.test', 'bravo@test.test', 'charlie@test.test'], 'only the new one');
  await save({ open_to: 'invite', invited: [a.clubId, b.clubId, c.clubId] });
  await save({ open_to: 'international' });
  assert.equal(notices().length, 3);
  assert.equal(sent.length, 2);
});
