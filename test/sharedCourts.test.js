const test = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { openDb } = require('../src/db');
const { createApp } = require('../src/app');
const {
  ensureAdmin, createCompetition, createClub, enterFighter, enterPoomsae, loadDivisionSetup, generateBoutList, drawPoomsaeBracket,
  deleteBoutList,
} = require('../src/services');
const { divisionOptions, findWeightClass } = require('../src/divisions');
const { saveSettings } = require('../src/settings');

const PASSWORD = 'test-password-123';
const YEAR = new Date().getFullYear() + 1;

test('kyorugi and poomsae share Court 1: the event that goes second starts after the first, its numbers carrying on', async () => {
  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', PASSWORD);
  saveSettings(db, { require_document: '0' });
  const clubId = createClub(db, { name: 'Tigers' });
  const id = createCompetition(db, { name: 'Shared Cup', event_date: `${YEAR}-12-01`, registration_deadline: `${YEAR}-11-01`, venue: 'Hall', status: 'open', events: 'both', poomsae_format: 'elimination' });
  db.prepare("UPDATE competitions SET bout_courts = 1, bout_start = '09:00', bout_minutes = 10, poomsae_courts = 1, poomsae_start = '09:00', poomsae_minutes = 5 WHERE id = ?").run(id);
  const competition = db.prepare('SELECT * FROM competitions WHERE id = ?').get(id);
  const add = (first) => db.prepare('SELECT * FROM fighters WHERE id = ?').get(
    db.prepare("INSERT INTO fighters (club_id, first_name, last_name, gender, date_of_birth, belt_rank) VALUES (?, ?, 'Lee', 'F', ?, 7)").run(clubId, first, `${YEAR - 16}-03-01`).lastInsertRowid
  );
  const ana = add('Ana');
  const bea = add('Bea');
  const weight = findWeightClass(divisionOptions({ fighter: ana, competition, ...loadDivisionSetup(db, id) }).classes, 48).id;
  [ana, bea].forEach((f) => {
    assert.ok(enterFighter(db, competition, f, weight).ok);
    assert.ok(enterPoomsae(db, competition, clubId, 'individual', [f]).ok);
  });
  db.prepare("UPDATE registrations SET status = 'approved'").run();
  db.prepare("UPDATE poomsae_entries SET status = 'approved'").run();
  db.prepare("UPDATE competitions SET status = 'closed' WHERE id = ?").run(id);
  const kyorugiBout = () => db.prepare('SELECT court, bout_number, start_time FROM bouts WHERE competition_id = ? AND is_bye = 0').get(id);
  const poomsaeBout = () => db.prepare('SELECT court, bout_number, start_time FROM poomsae_bouts WHERE competition_id = ? AND is_bye = 0').get(id);

  // Both events are set up and drawn from one card on the Bout list's Both events tab;
  // the Kyorugi and Poomsae tabs keep their own cards, without the court order.
  const app = createApp({ db, sessionSecret: 'test-secret', mailer: { configured: true, send: async () => {} } });
  const admin = request.agent(app);
  const loginCsrf = (await admin.get('/login')).text.match(/name="_csrf" value="([^"]+)"/)[1];
  await admin.post('/login').type('form').send({ _csrf: loginCsrf, email: 'admin@test.test', password: PASSWORD });
  const bouts = `/admin/competitions/${id}/bouts`;
  const both = (await admin.get(bouts)).text;
  assert.match(both, /id="draw-both"/);
  assert.equal(both.match(/<h2>Draw and schedule<\/h2>/g).length, 1, 'one card for both events');
  assert.doesNotMatch(both, /name="(start|minutes|rest|p_start|p_minutes|p_rest)"/, 'no times on the form');
  for (const tab of ['kyorugi', 'poomsae']) {
    const page = (await admin.get(`${bouts}?event=${tab}`)).text;
    assert.doesNotMatch(page, /name="court_order"/);
    assert.match(page, /<h2>Draw and schedule<\/h2>/);
  }
  const csrf = both.match(/name="_csrf" value="([^"]+)"/)[1];
  const form = (action, order) => admin.post(`/admin/competitions/${id}/bouts/both`).type('form').send({
    _csrf: csrf, action, court_order: order, court_mode: 'fixed',
    courts: '1', start: '09:00', minutes: '10', rest: '0',
    p_courts: '1', p_minutes: '5', p_rest: '0', judges: '1',
  });

  // Kyorugi first: Draw both events draws the kyorugi bout list and the poomsae bracket,
  // and poomsae waits for the kyorugi bout on Court 1, as bout 2.
  assert.equal((await form('draw', 'kyorugi')).headers.location, `${bouts}#draw-both`);
  assert.deepEqual(kyorugiBout(), { court: 1, bout_number: 1, start_time: '09:00' });
  assert.deepEqual(poomsaeBout(), { court: 1, bout_number: 2, start_time: '09:10' });
  assert.ok(db.prepare("SELECT 1 FROM activity_log WHERE action = 'poomsae.bracket_drawn'").get());
  assert.doesNotMatch((await admin.get(bouts)).text, />Draw both events</, 'nothing left to draw');
  const setOrder = (order) => form('save', order);

  // Poomsae first: the poomsae bout opens the day, and kyorugi follows it as bout 2.
  assert.equal((await setOrder('poomsae')).headers.location, `${bouts}#draw-both`);
  assert.deepEqual(poomsaeBout(), { court: 1, bout_number: 1, start_time: '09:00' });
  assert.deepEqual(kyorugiBout(), { court: 1, bout_number: 2, start_time: '09:05' });
  assert.deepEqual(db.prepare('SELECT bout_start, poomsae_start FROM competitions WHERE id = ?').get(id), { bout_start: '09:00', poomsae_start: '09:00' }, 'times sent anyway are ignored');

  // Back to kyorugi first, then the kyorugi bout list deleted: poomsae no longer waits.
  await setOrder('kyorugi');
  assert.deepEqual(poomsaeBout(), { court: 1, bout_number: 2, start_time: '09:10' });
  deleteBoutList(db, id);
  assert.deepEqual(poomsaeBout(), { court: 1, bout_number: 1, start_time: '09:00' });
});

test('the Bout list sets each poomsae division\'s day', async () => {
  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', PASSWORD);
  saveSettings(db, { require_document: '0' });
  const clubId = createClub(db, { name: 'Tigers' });
  const id = createCompetition(db, { name: 'Two Day Cup', event_date: `${YEAR}-12-01`, registration_deadline: `${YEAR}-11-01`, venue: 'Hall', status: 'open', events: 'poomsae', poomsae_format: 'elimination' });
  db.prepare("INSERT INTO competition_dates (competition_id, event_date) VALUES (?, ?)").run(id, `${YEAR}-12-02`);
  const competition = db.prepare('SELECT * FROM competitions WHERE id = ?').get(id);
  ['Ana', 'Bea'].forEach((first) => {
    const f = db.prepare('SELECT * FROM fighters WHERE id = ?').get(
      db.prepare("INSERT INTO fighters (club_id, first_name, last_name, gender, date_of_birth, belt_rank) VALUES (?, ?, 'Lee', 'F', ?, 7)").run(clubId, first, `${YEAR - 16}-03-01`).lastInsertRowid
    );
    assert.ok(enterPoomsae(db, competition, clubId, 'individual', [f]).ok);
  });
  db.prepare("UPDATE poomsae_entries SET status = 'approved'").run();
  db.prepare("UPDATE competitions SET status = 'closed' WHERE id = ?").run(id);
  const entry = db.prepare('SELECT * FROM poomsae_entries').get();
  const key = [entry.event, entry.gender, entry.age_group_id, entry.belt_group_id].join('-');
  assert.ok(drawPoomsaeBracket(db, db.prepare('SELECT * FROM competitions WHERE id = ?').get(id), key).ok);

  const app = createApp({ db, sessionSecret: 'test-secret', mailer: { configured: true, send: async () => {} } });
  const admin = request.agent(app);
  const loginCsrf = (await admin.get('/login')).text.match(/name="_csrf" value="([^"]+)"/)[1];
  await admin.post('/login').type('form').send({ _csrf: loginCsrf, email: 'admin@test.test', password: PASSWORD });
  const bouts = `/admin/competitions/${id}/bouts`;
  const page = (await admin.get(bouts)).text;
  assert.match(page, /id="poomsae-days"/);
  assert.match(page, new RegExp(`name="day_${key}"`));
  const csrf = page.match(/name="_csrf" value="([^"]+)"/)[1];
  const saved = await admin.post(`/admin/competitions/${id}/poomsae/days`).type('form').send({ _csrf: csrf, [`day_${key}`]: '2', back: 'bouts' });
  assert.equal(saved.headers.location, `${bouts}#poomsae-days`);
  assert.equal(db.prepare('SELECT day FROM poomsae_divisions WHERE division_key = ?').get(key).day, 2);
  assert.equal(db.prepare('SELECT day FROM poomsae_bouts WHERE competition_id = ? AND is_bye = 0').get(id).day, 2, 'the bracket moved to day 2');
});

test('Draw and schedule puts a whole event on one day, and a division\'s own day turns it to Custom', async () => {
  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', PASSWORD);
  saveSettings(db, { require_document: '0' });
  const clubId = createClub(db, { name: 'Tigers' });
  const id = createCompetition(db, { name: 'Day Cup', event_date: `${YEAR}-12-01`, registration_deadline: `${YEAR}-11-01`, venue: 'Hall', status: 'open', events: 'both', poomsae_format: 'elimination' });
  db.prepare('INSERT INTO competition_dates (competition_id, event_date) VALUES (?, ?)').run(id, `${YEAR}-12-02`);
  const competition = db.prepare('SELECT * FROM competitions WHERE id = ?').get(id);
  const add = (first) => db.prepare('SELECT * FROM fighters WHERE id = ?').get(
    db.prepare("INSERT INTO fighters (club_id, first_name, last_name, gender, date_of_birth, belt_rank) VALUES (?, ?, 'Lee', 'F', ?, 7)").run(clubId, first, `${YEAR - 16}-03-01`).lastInsertRowid
  );
  const [ana, bea] = [add('Ana'), add('Bea')];
  const weight = findWeightClass(divisionOptions({ fighter: ana, competition, ...loadDivisionSetup(db, id) }).classes, 48).id;
  [ana, bea].forEach((f) => {
    assert.ok(enterFighter(db, competition, f, weight).ok);
    assert.ok(enterPoomsae(db, competition, clubId, 'individual', [f]).ok);
  });
  db.prepare("UPDATE registrations SET status = 'approved'").run();
  db.prepare("UPDATE poomsae_entries SET status = 'approved'").run();
  db.prepare("UPDATE competitions SET status = 'closed' WHERE id = ?").run(id);
  const days = () => ({
    kyorugi: db.prepare('SELECT day FROM bouts WHERE competition_id = ? AND is_bye = 0').get(id).day,
    poomsae: db.prepare('SELECT day FROM poomsae_bouts WHERE competition_id = ? AND is_bye = 0').get(id).day,
  });

  const app = createApp({ db, sessionSecret: 'test-secret', mailer: { configured: true, send: async () => {} } });
  const admin = request.agent(app);
  const loginCsrf = (await admin.get('/login')).text.match(/name="_csrf" value="([^"]+)"/)[1];
  await admin.post('/login').type('form').send({ _csrf: loginCsrf, email: 'admin@test.test', password: PASSWORD });
  const bouts = `/admin/competitions/${id}/bouts`;
  const page = (await admin.get(bouts)).text;
  assert.match(page, /name="kyorugi_day"/);
  assert.match(page, /name="poomsae_day"/);
  const csrf = page.match(/name="_csrf" value="([^"]+)"/)[1];
  const both = (action, kyorugiDay, poomsaeDay) => admin.post(`/admin/competitions/${id}/bouts/both`).type('form').send({
    _csrf: csrf, action, court_order: 'kyorugi', court_mode: 'fixed', courts: '1', start: '09:00', minutes: '10', rest: '0',
    p_courts: '1', p_minutes: '5', p_rest: '0', judges: '1', kyorugi_day: kyorugiDay, poomsae_day: poomsaeDay,
  });
  const chosen = async (event) => (await admin.get(bouts)).text.match(new RegExp(`name="${event}_day"[\\s\\S]*?<option value="([^"]*)" selected`))[1];

  // Families see each event's day on the public page: to be confirmed until one is chosen.
  const publicLine = async () => (await request(app).get(`/competitions/${id}`)).text.match(/<strong>Kyorugi<\/strong>[^<]*<strong>Poomsae<\/strong>[^<]*/)[0];
  assert.equal(await publicLine(), '<strong>Kyorugi</strong>: day to be confirmed · <strong>Poomsae</strong>: day to be confirmed');

  // Setup › Details sets the same choice, as the Bout list isn't open before registration closes.
  const details = (await admin.get(`/admin/competitions/${id}/edit`)).text;
  assert.match(details, /name="kyorugi_day"/);
  assert.match(details, /name="poomsae_day"/);
  const saveDetails = (kyorugiDay, poomsaeDay) => admin.post(`/admin/competitions/${id}`).type('form').send({
    _csrf: csrf, name: 'Day Cup', venue: 'Hall', events: 'both', poomsae_format: 'elimination', poomsae_cut: '16',
    event_dates: [`${YEAR}-12-01`, `${YEAR}-12-02`], registration_deadline: `${YEAR}-11-01`, registration_deadline_time: '23:59',
    age_basis: 'year', description: 'Two days', kyorugi_day: kyorugiDay, poomsae_day: poomsaeDay,
  });
  assert.equal((await saveDetails('1', '')).status, 302);
  assert.match(await publicLine(), /^<strong>Kyorugi<\/strong>: Day 1 \(\w{3} 1 Dec\) · <strong>Poomsae<\/strong>: day to be confirmed$/);
  assert.equal((await saveDetails('3', '')).status, 400, 'a day the competition doesn\'t have');

  // Both events on day 2, then drawn there.
  await both('draw', '2', '2');
  assert.deepEqual(days(), { kyorugi: 2, poomsae: 2 });
  assert.equal(await chosen('kyorugi'), '2');
  assert.match(await publicLine(), /^<strong>Kyorugi<\/strong>: Day 2 \(\w{3} 2 Dec\) · <strong>Poomsae<\/strong>: Day 2 \(\w{3} 2 Dec\)$/);

  // A kyorugi division on its own day: the kyorugi choice shows Custom, poomsae stays.
  const k = db.prepare('SELECT gender, age_group_id, belt_group_id, weight_class_id FROM bouts WHERE competition_id = ? LIMIT 1').get(id);
  const kyorugiKey = [k.gender, k.age_group_id, k.belt_group_id, k.weight_class_id].join('-');
  await admin.post(`/admin/competitions/${id}/bouts/days`).type('form').send({ _csrf: csrf, [`day_${kyorugiKey}`]: '1' });
  assert.deepEqual(days(), { kyorugi: 1, poomsae: 2 });
  assert.equal(await chosen('kyorugi'), 'custom');
  assert.equal(await chosen('poomsae'), '2');

  // Saving Custom keeps the division's day; a day for the whole event clears it.
  await both('save', 'custom', '2');
  assert.equal(days().kyorugi, 1);
  await both('save', '2', '1');
  assert.deepEqual(days(), { kyorugi: 2, poomsae: 1 });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM division_days').get().n, 0);
  assert.equal(await chosen('kyorugi'), '2');

  // A day the competition doesn't have is refused, and nothing changes.
  await both('save', '5', '1');
  assert.deepEqual(days(), { kyorugi: 2, poomsae: 1 });
});

test('bout calling covers poomsae: ranges include its bracket bouts, and a whole division can be called', async () => {
  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', PASSWORD);
  saveSettings(db, { require_document: '0' });
  const clubId = createClub(db, { name: 'Tigers' });
  const id = createCompetition(db, { name: 'Call Cup', event_date: `${YEAR}-12-01`, registration_deadline: `${YEAR}-11-01`, venue: 'Hall', status: 'open', events: 'both', poomsae_format: 'elimination' });
  db.prepare("UPDATE competitions SET bout_courts = 1, bout_start = '09:00', bout_minutes = 10, poomsae_courts = 1, poomsae_start = '09:00', poomsae_minutes = 5 WHERE id = ?").run(id);
  const competition = db.prepare('SELECT * FROM competitions WHERE id = ?').get(id);
  const add = (first) => db.prepare('SELECT * FROM fighters WHERE id = ?').get(
    db.prepare("INSERT INTO fighters (club_id, first_name, last_name, gender, date_of_birth, belt_rank) VALUES (?, ?, 'Lee', 'F', ?, 7)").run(clubId, first, `${YEAR - 16}-03-01`).lastInsertRowid
  );
  const ana = add('Ana');
  const bea = add('Bea');
  const weight = findWeightClass(divisionOptions({ fighter: ana, competition, ...loadDivisionSetup(db, id) }).classes, 48).id;
  [ana, bea].forEach((f) => {
    assert.ok(enterFighter(db, competition, f, weight).ok);
    assert.ok(enterPoomsae(db, competition, clubId, 'individual', [f]).ok);
  });
  // Two boys in poomsae only: a second category to call.
  const boy = (first) => db.prepare('SELECT * FROM fighters WHERE id = ?').get(
    db.prepare("INSERT INTO fighters (club_id, first_name, last_name, gender, date_of_birth, belt_rank) VALUES (?, ?, 'Tan', 'M', ?, 7)").run(clubId, first, `${YEAR - 16}-03-01`).lastInsertRowid
  );
  [boy('Cal'), boy('Dan')].forEach((f) => assert.ok(enterPoomsae(db, competition, clubId, 'individual', [f]).ok));
  db.prepare("UPDATE registrations SET status = 'approved'").run();
  db.prepare("UPDATE poomsae_entries SET status = 'approved'").run();
  db.prepare("UPDATE competitions SET status = 'closed', bouts_published_at = datetime('now') WHERE id = ?").run(id);
  const keyOf = (gender) => {
    const entry = db.prepare('SELECT * FROM poomsae_entries WHERE gender = ?').get(gender);
    return [entry.event, entry.gender, entry.age_group_id, entry.belt_group_id].join('-');
  };
  const key = keyOf('F');
  const boys = keyOf('M');
  generateBoutList(db, id);
  assert.ok(drawPoomsaeBracket(db, db.prepare('SELECT * FROM competitions WHERE id = ?').get(id), key).ok);
  assert.ok(drawPoomsaeBracket(db, db.prepare('SELECT * FROM competitions WHERE id = ?').get(id), boys).ok);

  const app = createApp({ db, sessionSecret: 'test-secret', mailer: { configured: true, send: async () => {} } });
  const admin = request.agent(app);
  const loginCsrf = (await admin.get('/login')).text.match(/name="_csrf" value="([^"]+)"/)[1];
  await admin.post('/login').type('form').send({ _csrf: loginCsrf, email: 'admin@test.test', password: PASSWORD });
  const calls = `/admin/competitions/${id}/calls`;
  const call = async (fields) => {
    const _csrf = (await admin.get(calls)).text.match(/name="_csrf" value="([^"]+)"/)[1];
    return admin.post(calls).type('form').send({ _csrf, day: 1, ...fields });
  };

  // Bouts 1-2 on Court 1: the kyorugi bout, then the poomsae bracket bout after it.
  await call({ court: 0, from: 1, to: 2 });
  const screen = (await admin.get(`/screens/${id}/calls/1`)).text;
  assert.equal((screen.match(/class="screen-number">/g) || []).length, 2, 'both bouts');

  // A whole poomsae division: its bracket, with both entrants. Categories wait under To call, ticked one by one.
  const page = (await admin.get(calls)).text;
  assert.match(page, new RegExp(`name="poomsae" value="${key}\\|bracket"> <span>Court 1 · `));
  assert.match(page, /To call <strong>2<\/strong>[\s\S]*Called <strong>0<\/strong>/);
  assert.equal((await call({ next: '1', poomsae: `${key}|bracket` })).headers.location, `${calls}?day=1`);
  const divisionCall = (await admin.get(`/screens/${id}/calls/1`)).text;
  assert.match(divisionCall, /Poomsae: Individual[^<]*bracket on court 1/);
  assert.match(divisionCall, /Ana Lee/);
  assert.match(divisionCall, /Bea Lee/);
  assert.match((await admin.get(`/screens/${id}/main/1`)).text, /Bea Lee/);

  // Visitors see the call, but not the names until the poomsae brackets are published.
  const visitor = (await request(app).get(`/screens/${id}/calls/1`)).text;
  assert.match(visitor, /Poomsae: Individual/);
  assert.doesNotMatch(visitor, /Bea Lee/);

  // Once called, a category moves to the Called tab, where it can be ticked again.
  const afterCall = (await admin.get(calls)).text;
  assert.match(afterCall, /To call <strong>1<\/strong>[\s\S]*Called <strong>1<\/strong>/);
  assert.doesNotMatch(afterCall, new RegExp(`value="${key}\\|bracket"`), 'not under To call any more');
  assert.match((await admin.get(`${calls}?day=1&tab=called`)).text, new RegExp(`name="poomsae" value="${key}\\|bracket"`));

  // Nothing ticked calls nothing.
  const before = db.prepare('SELECT COUNT(*) AS n FROM bout_calls').get().n;
  await call({ next: '1', court: 0, from: 1, to: 1 });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bout_calls').get().n, before, 'the bouts box was not ticked');

  // One press calls bout 1 and both categories together: the screens show them as one call.
  assert.equal((await call({ next: '1', bouts: '1', court: 0, from: 1, to: 1, poomsae: [`${key}|bracket`, `${boys}|bracket`], tab: 'called' })).headers.location, `${calls}?day=1&tab=called`);
  const batch = db.prepare('SELECT * FROM bout_calls ORDER BY id DESC LIMIT 3').all();
  assert.equal(new Set(batch.map((c) => c.batch_id)).size, 1, 'one batch');
  assert.deepEqual(batch.map((c) => c.division_key).reverse(), [null, key, boys]);
  const together = (await admin.get(`/screens/${id}/calls/1`)).text;
  assert.match(together, /<p class="screen-call">Bout 1<\/p><p class="screen-call">Poomsae: [^<]*<\/p><p class="screen-call">Poomsae: /);
  ['Ana Lee', 'Bea Lee', 'Cal Tan', 'Dan Tan'].forEach((name) => assert.match(together, new RegExp(name)));
  assert.match(together, /Athletes called, please report/);
  assert.match(together, /Called before: poomsae: Individual/, 'the press before is the one call before');
  const called = (await admin.get(calls)).text;
  assert.match(called, /To call <strong>0<\/strong>[\s\S]*Called <strong>2<\/strong>/);
  assert.match(called, /Every poomsae category of this day has been called/);
  assert.match((await admin.get(`/screens/${id}/main/1`)).text, /Cal Tan/, 'the bout screen\'s band too');

  // A bad category spoils the whole press: nothing is called.
  const count = db.prepare('SELECT COUNT(*) AS n FROM bout_calls').get().n;
  await call({ next: '1', bouts: '1', court: 0, from: 2, to: 2, poomsae: ['nope|bracket'] });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bout_calls').get().n, count);
});

test('the admin puts kyorugi and poomsae divisions on chosen courts', async () => {
  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', PASSWORD);
  saveSettings(db, { require_document: '0' });
  const clubId = createClub(db, { name: 'Tigers' });
  const id = createCompetition(db, { name: 'Court Cup', event_date: `${YEAR}-12-01`, registration_deadline: `${YEAR}-11-01`, venue: 'Hall', status: 'open', events: 'both', poomsae_format: 'elimination' });
  db.prepare("UPDATE competitions SET bout_courts = 2, bout_start = '09:00', bout_minutes = 10, poomsae_courts = 1, poomsae_start = '09:00', poomsae_minutes = 5 WHERE id = ?").run(id);
  const competition = db.prepare('SELECT * FROM competitions WHERE id = ?').get(id);
  const add = (first) => db.prepare('SELECT * FROM fighters WHERE id = ?').get(
    db.prepare("INSERT INTO fighters (club_id, first_name, last_name, gender, date_of_birth, belt_rank) VALUES (?, ?, 'Lee', 'F', ?, 7)").run(clubId, first, `${YEAR - 16}-03-01`).lastInsertRowid
  );
  const ana = add('Ana');
  const bea = add('Bea');
  const weight = findWeightClass(divisionOptions({ fighter: ana, competition, ...loadDivisionSetup(db, id) }).classes, 48).id;
  [ana, bea].forEach((f) => {
    assert.ok(enterFighter(db, competition, f, weight).ok);
    assert.ok(enterPoomsae(db, competition, clubId, 'individual', [f]).ok);
  });
  db.prepare("UPDATE registrations SET status = 'approved'").run();
  db.prepare("UPDATE poomsae_entries SET status = 'approved'").run();
  db.prepare("UPDATE competitions SET status = 'closed' WHERE id = ?").run(id);
  const entry = db.prepare('SELECT * FROM poomsae_entries').get();
  const poomsaeKey = [entry.event, entry.gender, entry.age_group_id, entry.belt_group_id].join('-');
  generateBoutList(db, id);
  assert.ok(drawPoomsaeBracket(db, db.prepare('SELECT * FROM competitions WHERE id = ?').get(id), poomsaeKey).ok);
  const bout = db.prepare('SELECT gender, age_group_id, belt_group_id, weight_class_id FROM bouts WHERE competition_id = ? AND is_bye = 0').get(id);
  const kyorugiKey = [bout.gender, bout.age_group_id, bout.belt_group_id, bout.weight_class_id].join('-');
  const kyorugiBout = () => db.prepare('SELECT court, bout_number, start_time FROM bouts WHERE competition_id = ? AND is_bye = 0').get(id);
  const poomsaeBout = () => db.prepare('SELECT court, bout_number, start_time FROM poomsae_bouts WHERE competition_id = ? AND is_bye = 0').get(id);
  assert.equal(kyorugiBout().court, 1, 'Auto: the first court');

  const app = createApp({ db, sessionSecret: 'test-secret', mailer: { configured: true, send: async () => {} } });
  const admin = request.agent(app);
  const loginCsrf = (await admin.get('/login')).text.match(/name="_csrf" value="([^"]+)"/)[1];
  await admin.post('/login').type('form').send({ _csrf: loginCsrf, email: 'admin@test.test', password: PASSWORD });
  const bouts = `/admin/competitions/${id}/bouts`;
  const page = (await admin.get(bouts)).text;
  assert.match(page, /Division courts/);
  assert.match(page, new RegExp(`name="court_${kyorugiKey}"`));
  assert.match(page, new RegExp(`name="court_${poomsaeKey}"`), 'poomsae can use any shared court');
  const csrf = page.match(/name="_csrf" value="([^"]+)"/)[1];

  // Kyorugi on Court 2.
  await admin.post(`/admin/competitions/${id}/bouts/days`).type('form').send({ _csrf: csrf, [`court_${kyorugiKey}`]: '2' });
  assert.deepEqual(kyorugiBout(), { court: 2, bout_number: 1, start_time: '09:00' });
  assert.deepEqual(poomsaeBout(), { court: 1, bout_number: 1, start_time: '09:00' }, 'poomsae has Court 1 to itself now');

  // The main screen names each bout's event and division.
  const main = (await admin.get(`/screens/${id}/main/1`)).text;
  assert.match(main, /class="main-category">Poomsae · Individual/);
  assert.match(main, /class="main-category">KYORUGI/);

  // Poomsae on Court 2 too: after the kyorugi there (kyorugi first), as bout 2.
  await admin.post(`/admin/competitions/${id}/poomsae/days`).type('form').send({ _csrf: csrf, [`court_${poomsaeKey}`]: '2', back: 'bouts' });
  assert.deepEqual(poomsaeBout(), { court: 2, bout_number: 2, start_time: '09:10' });

  // Back to Auto.
  await admin.post(`/admin/competitions/${id}/bouts/days`).type('form').send({ _csrf: csrf, [`court_${kyorugiKey}`]: '' });
  assert.equal(kyorugiBout().court, 1);
});
