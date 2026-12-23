const test = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { openDb } = require('../src/db');
const { createApp } = require('../src/app');
const {
  ensureAdmin, createCompetition, createClub, enterFighter, enterPoomsae, loadDivisionSetup, generateBoutList,
  generatePoomsaeOrder, drawDivisionPoomsae, createCoachAccount,
} = require('../src/services');
const { divisionOptions, findWeightClass } = require('../src/divisions');
const { saveSettings } = require('../src/settings');

const PASSWORD = 'test-password-123';
const YEAR = new Date().getFullYear() + 1;

test('My club on the bout list lists only the coach\'s own competitors, kyorugi and poomsae, with what\'s next', async () => {
  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', PASSWORD);
  saveSettings(db, { require_document: '0' });
  const tigers = createClub(db, { name: 'Tigers' });
  const dragons = createClub(db, { name: 'Dragons' });
  const id = createCompetition(db, { name: 'Club Cup', event_date: `${YEAR}-12-01`, registration_deadline: `${YEAR}-11-01`, venue: 'Hall', status: 'open', events: 'both', poomsae_format: 'score' });
  const competition = db.prepare('SELECT * FROM competitions WHERE id = ?').get(id);
  const add = (clubId, first) => db.prepare('SELECT * FROM fighters WHERE id = ?').get(
    db.prepare("INSERT INTO fighters (club_id, first_name, last_name, gender, date_of_birth, belt_rank) VALUES (?, ?, 'Lee', 'F', ?, 7)").run(clubId, first, `${YEAR - 16}-03-01`).lastInsertRowid
  );
  const ana = add(tigers, 'Ana');
  const dee = add(dragons, 'Dee');
  const { classes } = divisionOptions({ fighter: ana, competition, ...loadDivisionSetup(db, id) });
  const weight = findWeightClass(classes, 48).id;
  assert.ok(enterFighter(db, competition, ana, weight).ok);
  assert.ok(enterFighter(db, competition, dee, weight).ok);
  assert.ok(enterPoomsae(db, competition, tigers, 'individual', [ana]).ok);
  db.prepare("UPDATE registrations SET status = 'approved'").run();
  db.prepare("UPDATE poomsae_entries SET status = 'approved'").run();
  db.prepare("UPDATE competitions SET status = 'closed' WHERE id = ?").run(id);
  const closed = db.prepare('SELECT * FROM competitions WHERE id = ?').get(id);
  generateBoutList(db, id);
  assert.ok(generatePoomsaeOrder(db, closed, 'all').ok);
  const entry = db.prepare('SELECT * FROM poomsae_entries').get();
  const key = [entry.event, entry.gender, entry.age_group_id, entry.belt_group_id].join('-');
  const drawn = drawDivisionPoomsae(db, closed, key, 'list');
  assert.ok(drawn.ok);
  db.prepare("UPDATE competitions SET bouts_published_at = datetime('now'), poomsae_published_at = datetime('now') WHERE id = ?").run(id);

  await createCoachAccount(db, { full_name: 'Coach', phone: '', email: 'coach@test.test', password: PASSWORD });
  db.prepare("UPDATE users SET club_id = ? WHERE email = 'coach@test.test'").run(tigers);
  const app = createApp({ db, sessionSecret: 'test-secret', mailer: { configured: true, send: async () => {} } });
  const coach = request.agent(app);
  const csrf = (await coach.get('/login')).text.match(/name="_csrf" value="([^"]+)"/)[1];
  await coach.post('/login').type('form').send({ _csrf: csrf, email: 'coach@test.test', password: PASSWORD });

  const mine = (await coach.get(`/competitions/${id}/bouts?club=mine`)).text;
  const table = mine.slice(mine.indexOf('Your athletes'), mine.indexOf('</table>', mine.indexOf('Your athletes')));
  assert.match(table, /Lee Ana<\/strong><\/td>\s*<td>Kyorugi/, 'their kyorugi athlete');
  assert.match(table, /Bout \d+/);
  assert.match(table, /Ana Lee<\/strong><\/td>\s*<td>Poomsae/, 'their poomsae entry');
  assert.match(table, /Performs 1 of 1/);
  assert.match(table, new RegExp(drawn.names.join(' · ')), 'the drawn poomsae');
  assert.doesNotMatch(table, /Dee/, 'never another club\'s');
  assert.doesNotMatch(mine, /<h2>Running order<\/h2>/);

  // The same list as a PDF to print, for the coach only.
  assert.match(mine, new RegExp(`href="/competitions/${id}/bouts/my-club.pdf\\?event=kyorugi">Download kyorugi \\(PDF\\)`));
  assert.match(mine, new RegExp(`href="/competitions/${id}/bouts/my-club.pdf\\?event=poomsae">Download poomsae \\(PDF\\)`));
  const pdf = await coach.get(`/competitions/${id}/bouts/my-club.pdf?event=poomsae`).buffer(true).parse((res, done) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => done(null, Buffer.concat(chunks)));
  });
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers['content-type'], 'application/pdf');
  assert.equal(pdf.body.subarray(0, 4).toString(), '%PDF');
  assert.match(pdf.headers['content-disposition'], new RegExp(`my-club-poomsae-competition-${id}\\.pdf`));
  assert.equal((await request(app).get(`/competitions/${id}/bouts/my-club.pdf`)).status, 404, 'visitors have no club');

  // The event tab narrows it; everyone else gets the normal bout list.
  assert.doesNotMatch((await coach.get(`/competitions/${id}/bouts?club=mine&event=kyorugi`)).text, /<td>Poomsae<\/td>/);
  const visitor = (await request(app).get(`/competitions/${id}/bouts?club=mine`)).text;
  assert.doesNotMatch(visitor, /Your athletes/);
  assert.match(visitor, /<h2>Running order<\/h2>/);

  // A search answers first: their next bout and court (no time), and nobody else's.
  const found = (await request(app).get(`/competitions/${id}/bouts?q=dee`)).text;
  const answers = found.slice(found.indexOf('id="answers"'), found.indexOf('</ul>', found.indexOf('id="answers"')));
  assert.match(answers, /Lee Dee<\/strong>[\s\S]*Bout 1 · Court 1</);
  assert.doesNotMatch(answers, /\d\d:\d\d/);
  assert.doesNotMatch(answers, /Ana/);
  assert.doesNotMatch(found, /<h2>Running order<\/h2>/);
  assert.doesNotMatch((await request(app).get(`/competitions/${id}/bouts?q=nobody`)).text, /id="answers"/);

  // Either name order finds both events, though kyorugi shows "Lee Ana" and poomsae "Ana Lee".
  for (const q of ['Ana Lee', 'Lee Ana', 'lee, ana']) {
    const both = (await request(app).get(`/competitions/${id}/bouts?q=${encodeURIComponent(q)}`)).text;
    const list = both.slice(both.indexOf('id="answers"'), both.indexOf('</ul>', both.indexOf('id="answers"')));
    assert.match(list, /Lee Ana<\/strong>/, `${q}: kyorugi`);
    assert.match(list, /Ana Lee<\/strong>/, `${q}: poomsae`);
    assert.doesNotMatch(list, /Dee/, `${q}: nobody else`);
  }
  assert.doesNotMatch((await request(app).get(`/competitions/${id}/bouts?q=${encodeURIComponent('Ana Nobody')}`)).text, /id="answers"/, 'every word must match');

  // With initials only, a visitor can't find (or be shown) the full name.
  saveSettings(db, { public_names: 'initials' });
  app.locals.live.notify(id);
  assert.doesNotMatch((await request(app).get(`/competitions/${id}/bouts?q=dee`)).text, /id="answers"/);
  assert.match((await request(app).get(`/competitions/${id}/bouts?q=lee`)).text, /Lee D\.<\/strong>/);
});

test('the weigh-in shows one court at a time, a name search looks on every court, and Looks right ticks the classes', async () => {
  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', PASSWORD);
  saveSettings(db, { require_document: '0' });
  const clubs = ['Tigers', 'Dragons'].map((name) => createClub(db, { name }));
  const id = createCompetition(db, { name: 'Two Courts', event_date: `${YEAR}-12-01`, registration_deadline: `${YEAR}-11-01`, venue: 'Hall', status: 'open', events: 'kyorugi' });
  const competition = db.prepare('SELECT * FROM competitions WHERE id = ?').get(id);
  ['F', 'M'].forEach((gender) => clubs.forEach((club, i) => {
    const fighter = db.prepare('SELECT * FROM fighters WHERE id = ?').get(
      db.prepare('INSERT INTO fighters (club_id, first_name, last_name, gender, date_of_birth, belt_rank) VALUES (?, ?, ?, ?, ?, 7)').run(club, `${gender}${i}`, 'Lee', gender, `${YEAR - 16}-03-01`).lastInsertRowid
    );
    const { classes } = divisionOptions({ fighter, competition, ...loadDivisionSetup(db, id) });
    assert.ok(enterFighter(db, competition, fighter, findWeightClass(classes, 50).id).ok);
  }));
  db.prepare("UPDATE registrations SET status = 'approved'").run();
  db.prepare("UPDATE competitions SET status = 'closed', bout_courts = 2 WHERE id = ?").run(id);
  generateBoutList(db, id);
  const admin = request.agent(createApp({ db, sessionSecret: 'test-secret', mailer: { configured: true, send: async () => {} } }));
  const token = async (path) => (await admin.get(path)).text.match(/name="_csrf" value="([^"]+)"/)[1];
  const loginToken = await token('/login');
  await admin.post('/login').type('form').send({ _csrf: loginToken, email: 'admin@test.test', password: PASSWORD });

  const weighIn = `/admin/competitions/${id}/weigh-in`;
  const shown = async (query) => ((await admin.get(`${weighIn}${query}`)).text.match(/class="weigh-bout"/g) || []).length;
  assert.equal(await shown(''), 1, 'the first court');
  assert.equal(await shown('?court=1-2'), 1);
  assert.equal(await shown('?court=all'), 2);
  assert.equal(await shown('?show=waiting'), 2, 'any other filter starts on every court');
  assert.equal(await shown('?court=1-1&q=lee'), 2, 'a search looks on every court');
  assert.match((await admin.get(weighIn)).text, /<input type="hidden" name="court" value="1-1">/, 'each step stays on its court');

  const setup = `/admin/competitions/${id}/setup`;
  const setupToken = await token(setup);
  const checked = await admin.post(`${setup}/checked`).type('form').send({ _csrf: setupToken });
  assert.equal(checked.headers.location, `/admin/competitions/${id}/edit#open-registration`);
  assert.ok(db.prepare('SELECT classes_checked_at FROM competitions WHERE id = ?').get(id).classes_checked_at);
});
