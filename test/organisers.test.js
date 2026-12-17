// The organiser role: each runs the competitions they were given, and reaches nothing else.
const test = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { openDb, migrate } = require('../src/db');
const { createApp } = require('../src/app');
const S = require('../src/services');
const { png } = require('../src/demo');

const PASSWORD = 'test-password-123';
const YEAR = new Date().getFullYear() + 1;

async function csrfFrom(agent, path) {
  const match = (await agent.get(path).redirects(2)).text.match(/name="_csrf" value="([^"]+)"/);
  assert.ok(match, `no CSRF token on ${path}`);
  return match[1];
}
async function post(agent, path, fields, formPath) {
  const _csrf = await csrfFrom(agent, formPath);
  return agent.post(path).type('form').send({ _csrf, ...fields });
}
async function login(app, email, password = PASSWORD) {
  const agent = request.agent(app);
  assert.equal((await post(agent, '/login', { email, password }, '/login')).status, 302);
  return agent;
}

// Two competitions of different organisations, an athlete entered in each, and an organiser of the first.
async function setup() {
  const db = openDb(':memory:');
  await S.ensureAdmin(db, 'owner@test.test', PASSWORD);
  const sent = [];
  const app = createApp({ db, sessionSecret: 'test-secret', mailer: { configured: true, send: async (m) => { sent.push(m); } }, publicUrl: 'https://gms.test' });
  const [mine, theirs] = ['Mine Open', 'Theirs Open'].map((name) => {
    const id = S.createCompetition(db, { name, event_date: `${YEAR}-12-01`, registration_deadline: `${YEAR}-11-01`, venue: 'Hall', description: 'Details.', status: 'open' });
    S.saveCompetitionLogo(db, id, { data: png(8, () => [1, 2, 3, 255]), contentType: 'image/png' });
    const clubId = S.createClub(db, { name: `${name} Club`, city: 'City' });
    const fighterId = Number(db.prepare("INSERT INTO fighters (club_id, first_name, last_name, gender, date_of_birth, belt_rank) VALUES (?, ?, 'Lee', 'F', ?, 7)").run(clubId, name.split(' ')[0], `${YEAR - 16}-01-01`).lastInsertRowid);
    S.saveFighterDocument(db, db.prepare('SELECT * FROM fighters WHERE id = ?').get(fighterId), { contentType: 'image/png', data: png(8, () => [9, 9, 9, 255]) });
    const competition = db.prepare('SELECT * FROM competitions WHERE id = ?').get(id);
    const fighter = db.prepare('SELECT * FROM fighters WHERE id = ?').get(fighterId);
    const { divisionOptions } = require('../src/divisions');
    assert.ok(S.enterFighter(db, competition, fighter, divisionOptions({ fighter, competition, ...S.loadDivisionSetup(db, id) }).classes[0].id).ok);
    return { id, fighterId, regId: db.prepare('SELECT id FROM registrations WHERE competition_id = ?').get(id).id };
  });
  const owner = await login(app, 'owner@test.test');
  const added = await post(owner, `/admin/competitions/${mine.id}/organisers`, { full_name: 'Olga Org', email: 'olga@test.test' }, `/admin/competitions/${mine.id}/edit`);
  assert.equal(added.status, 302);
  const oneTime = sent.at(-1).text.match(/One-time password: (\S+)/)[1];
  const olga = await login(app, 'olga@test.test', oneTime);
  assert.equal((await olga.get('/admin/competitions')).headers.location, '/account#password', 'chooses a password first');
  await post(olga, '/account/password', { current_password: oneTime, new_password: 'my-own-password-1', confirm_password: 'my-own-password-1' }, '/account');
  return { db, app, sent, mine, theirs, owner, olga, oneTime, olgaId: db.prepare("SELECT id FROM users WHERE email = 'olga@test.test'").get().id };
}

const today = () => S.today();
const plusDays = (n) => { const d = new Date(`${today()}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

test('an organiser runs their own competition and reaches no other, nor the site\'s own pages', async () => {
  const { db, mine, theirs, olga, oneTime } = await setup();
  assert.ok(!db.prepare('SELECT summary FROM activity_log').all().some((r) => r.summary.includes(oneTime)), 'the one-time password is never logged');
  const list = (await olga.get('/admin/competitions')).text;
  assert.match(list, /Mine Open/);
  assert.doesNotMatch(list, /Theirs Open|competitions\/new|\/delete/);

  const pages = ['', '/edit', '/files', '/setup', '/registrations', '/cards', '/divisions', '/stats', '/bouts', '/downloads', '/entries.xlsx', '/export.csv', '/weigh-in', '/results', '/calls'];
  for (const page of pages) {
    const own = await olga.get(`/admin/competitions/${mine.id}${page}`);
    assert.ok([200, 302].includes(own.status), `${page || '/'} opens: ${own.status}`);
    if (own.status === 302) assert.doesNotMatch(own.headers.location, /login/);
    assert.equal((await olga.get(`/admin/competitions/${theirs.id}${page}`)).status, 403, `another competition's ${page || '/'} is refused`);
  }
  for (const page of ['/admin', '/admin/', '/admin/search?q=Lee', '/admin/accounts', '/admin/activity', '/admin/activity.csv', '/admin/clubs', '/admin/news', '/admin/settings', '/admin/backups', '/admin/email', '/admin/system', '/admin/competitions/new', `/admin/competitions/${mine.id}/delete`, `/admin/COMPETITIONS/${theirs.id}`, `/admin/competitions/${mine.id}/DELETE`]) {
    assert.equal((await olga.get(page)).status, 403, `${page} is refused`);
  }
  const form = `/admin/competitions/${mine.id}/edit`;
  for (const path of ['/admin/competitions', `/admin/competitions/${mine.id}/delete`, `/admin/competitions/${mine.id}/organisers`, `/admin/competitions/${theirs.id}/status`, `/admin/competitions/${theirs.id}/poomsae/publish`, '/admin/accounts/admins', '/admin/accounts/coaches', '/admin/demo', '/admin/settings']) {
    assert.equal((await post(olga, path, { name: 'X', status: 'closed', confirm_name: 'Mine Open', email: 'x@test.test', full_name: 'X' }, form)).status, 403, `POST ${path} is refused`);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM competitions').get().n, 2);
  assert.equal(db.prepare('SELECT status FROM competitions WHERE id = ?').get(theirs.id).status, 'open');

  // Cards: only athletes entered in their competition, and a shared file doesn't name anyone else.
  assert.equal((await olga.get(`/admin/fighters/${mine.fighterId}/document`)).status, 200);
  assert.equal((await olga.get(`/admin/fighters/${theirs.fighterId}/document`)).status, 404);
  const registrations = (await olga.get(`/admin/competitions/${mine.id}/registrations`)).text;
  assert.match(registrations, /another athlete/);
  assert.doesNotMatch(registrations, /Theirs/);

  // Another competition's registration sent to their own review changes nothing.
  db.prepare('UPDATE fighter_documents SET checked_at = datetime(\'now\')').run();
  const review = `/admin/competitions/${mine.id}/registrations`;
  await post(olga, `${review}/review`, { single: `approved:${theirs.regId}` }, review);
  assert.equal(db.prepare('SELECT status FROM registrations WHERE id = ?').get(theirs.regId).status, 'pending');
  await post(olga, `${review}/review`, { single: `approved:${mine.regId}` }, review);
  assert.equal(db.prepare('SELECT status FROM registrations WHERE id = ?').get(mine.regId).status, 'approved');

  // Everything else in their competition, such as closing registration, is theirs to do.
  await post(olga, `/admin/competitions/${mine.id}/status`, { status: 'closed' }, form);
  assert.equal(db.prepare('SELECT status FROM competitions WHERE id = ?').get(mine.id).status, 'closed');
  assert.equal((await olga.get(`/screens/${mine.id}`)).status, 200);
  db.prepare("UPDATE competitions SET status = 'closed' WHERE id = ?").run(theirs.id);
  assert.equal((await olga.get(`/screens/${theirs.id}`)).status, 404, 'unpublished screens of another competition stay hidden');
  db.prepare("UPDATE competitions SET status = 'draft' WHERE id = ?").run(theirs.id);
  assert.equal((await olga.get(`/competitions/${theirs.id}`)).status, 404, 'and so do its drafts');
});

test('access ends 30 days after the last day, can be extended, and stops when removed', async () => {
  const { db, sent, mine, theirs, owner, olga, olgaId } = await setup();
  const lastDay = (date) => { db.prepare('DELETE FROM competition_dates WHERE competition_id = ?').run(mine.id); db.prepare('INSERT INTO competition_dates VALUES (?, ?)').run(mine.id, date); };
  const open = async () => (await olga.get(`/admin/competitions/${mine.id}/registrations`)).status;
  lastDay(plusDays(-30));
  assert.equal(await open(), 200, 'the 30th day still counts');
  assert.ok(S.managerIds(db, mine.id).includes(olgaId));
  lastDay(plusDays(-31));
  assert.equal(await open(), 403);
  assert.ok(!S.managerIds(db, mine.id).includes(olgaId), 'and their notices stop');
  assert.match((await olga.get('/admin/competitions')).text, /no competitions to organise/);

  const path = `/admin/competitions/${mine.id}/organisers`;
  const edit = `/admin/competitions/${mine.id}/edit`;
  await post(owner, `${path}/${olgaId}/extend`, { until: plusDays(-1) }, edit);
  assert.equal(await open(), 403, 'a past date changes nothing');
  await post(owner, `${path}/${olgaId}/extend`, { until: plusDays(5) }, edit);
  assert.equal(await open(), 200);

  // One account, several competitions; a coach's or admin's email can't be reused.
  await post(owner, `/admin/competitions/${theirs.id}/organisers`, { full_name: 'Olga', email: 'OLGA@test.test' }, edit);
  assert.equal((await olga.get(`/admin/competitions/${theirs.id}`)).status, 200);
  assert.doesNotMatch(sent.at(-1).text, /One-time password/);
  await post(owner, path, { full_name: 'Owner', email: 'owner@test.test' }, edit);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM competition_organisers WHERE competition_id = ?').get(mine.id).n, 1);

  await post(owner, `${path}/${olgaId}/remove`, {}, edit);
  assert.equal(await open(), 403);
  assert.match((await owner.get('/admin/accounts?type=organiser')).text, /Theirs Open/);
  await post(owner, `/admin/accounts/organisers/${olgaId}/remove`, {}, '/admin/accounts');
  assert.equal((await olga.get('/admin/competitions')).headers.location, '/login', 'a deleted account is logged out');
});

test('an organiser makes station logins for their own competitions only', async () => {
  const { db, app, mine, theirs, olga } = await setup();
  const page = '/admin/accounts/officials';
  const station = { account_name: 'Olga desk', password: 'quiet-harbour-71', permissions: 'weigh_in', station: 'home' };
  await post(olga, page, { ...station, all_competitions: '1' }, page);
  await post(olga, page, { ...station, competitions: String(theirs.id) }, page);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'official'").get().n, 0);
  const made = await post(olga, page, { ...station, competitions: [String(mine.id), String(theirs.id)] }, page);
  const row = db.prepare("SELECT id, official_competitions FROM users WHERE account_name = 'Olga desk'").get();
  assert.equal(made.headers.location, `${page}/${row.id}#login-qr`);
  assert.deepEqual(JSON.parse(row.official_competitions), [mine.id]);
  assert.match((await olga.get(page)).text, /Olga desk/);
  assert.equal((await olga.get(`${page}/${row.id}`)).status, 200);

  // The site's other stations, and ones shared with another competition, stay the admins'.
  const others = [null, [theirs.id], [mine.id, theirs.id]];
  for (const [i, competitions] of others.entries()) {
    const id = await S.createOfficialAccount(db, { account_name: `Other ${i}`, password: PASSWORD, competitions });
    assert.equal((await olga.get(`${page}/${id}`)).status, 404);
    for (const action of ['', '/qr']) assert.equal((await post(olga, `${page}/${id}${action}`, { ...station, competitions: String(mine.id) }, page)).status, 404);
    for (const action of ['/qr/cancel', '/remove']) await post(olga, `${page}/${id}${action}`, {}, page);
    assert.ok(db.prepare('SELECT 1 FROM users WHERE id = ?').get(id), 'not removed');
  }
  assert.doesNotMatch((await olga.get(page)).text, /Other \d/);

  // A station of one competition sees another's screens as a coach does.
  db.prepare("UPDATE competitions SET status = 'closed'").run();
  const desk = await login(app, 'Olga desk', 'quiet-harbour-71');
  assert.equal((await desk.get(`/admin/competitions/${mine.id}/weigh-in`)).status, 200);
  assert.equal((await desk.get(`/screens/${theirs.id}`)).status, 404);
  await post(olga, `${page}/${row.id}/remove`, {}, page);
  assert.equal(db.prepare('SELECT 1 FROM users WHERE id = ?').get(row.id), undefined);
});

test('v49 rebuilds users for the organiser role and keeps every account, column and index', () => {
  const db = openDb(':memory:');
  const users = (type) => db.prepare("SELECT name, sql FROM sqlite_master WHERE type = ? AND tbl_name = 'users' AND sql IS NOT NULL ORDER BY name").all(type);
  // Back to the table as it was at v48.
  const indexes = users('index');
  const old = users('table')[0].sql.replace(/^CREATE TABLE "?users"?/, 'CREATE TABLE users').replace(", 'organiser'", '');
  db.pragma('foreign_keys = OFF');
  db.exec(`DROP TABLE users; ${old};`);
  indexes.forEach((i) => db.exec(i.sql));
  db.pragma('foreign_keys = ON');
  db.prepare("INSERT INTO users (id, email, password_hash, role, full_name, owner) VALUES (3, 'a@test.test', 'h', 'admin', 'Ann', 1)").run();
  db.prepare("INSERT INTO users (id, account_name, password_hash, role) VALUES (9, 'Desk', 'h', 'official')").run();
  db.prepare("INSERT INTO notifications (user_id, text) VALUES (3, 'Hello')").run();
  const before = db.prepare('SELECT * FROM users ORDER BY id').all();
  db.pragma('user_version = 48');
  migrate(db);
  assert.equal(db.pragma('user_version', { simple: true }), 52);
  assert.deepEqual(db.prepare('SELECT * FROM users ORDER BY id').all(), before);
  assert.deepEqual(users('index').map((i) => i.name), indexes.map((i) => i.name));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notifications').get().n, 1, 'rows pointing at users stay');
  assert.equal(db.pragma('foreign_key_check').length, 0);
  assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
  db.prepare("INSERT INTO users (email, password_hash, role) VALUES ('o@test.test', 'h', 'organiser')").run();
});
