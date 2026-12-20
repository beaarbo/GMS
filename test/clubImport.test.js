const test = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { openDb } = require('../src/db');
const { createApp } = require('../src/app');
const { ensureAdmin, createClub, createCoachAccount } = require('../src/services');
const { previewClubImport, parseSchoolLevels, clubTemplateXlsx } = require('../src/clubImport');
const { readRows } = require('../src/athleteImport');

const PASSWORD = 'test-password-123';
const HEADER = ['Club name', 'Country', 'Affiliate email', 'WhatsApp', 'School levels'];

async function login(app, email) {
  const agent = request.agent(app);
  const csrf = (await agent.get('/login')).text.match(/name="_csrf" value="([^"]+)"/)[1];
  await agent.post('/login').type('form').send({ _csrf: csrf, email, password: PASSWORD });
  return agent;
}
const csrfOf = async (agent, path) => (await agent.get(path)).text.match(/name="_csrf" value="([^"]+)"/)[1];
const decode = (html) => html.replace(/&#34;/g, '"').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

test('the club sheet is checked row by row: school levels only for schools, Singapore numbers get +65', () => {
  assert.equal(parseSchoolLevels(''), '');
  assert.equal(parseSchoolLevels('Tertiary (JC, poly, ITE), Secondary'), 'secondary,tertiary');
  assert.equal(parseSchoolLevels('Uni and Primary'), 'primary,university');
  assert.equal(parseSchoolLevels('Kindergarten'), null);

  const { entries, ready } = previewClubImport([
    ['Clubs for 2027'],
    ['club name', 'COUNTRY', 'Email', 'WhatsApp number', 'School levels'],
    ['Lion City Taekwondo', 'sgp', 'Admin@LionCity.test', 91234567, ''],
    ['Harimau Club', 'Malaysia', 'harimau@club.test', '+60 12-345 6789', ''],
    ['Northview Secondary', 'SGP', 'tkd@northview.test', '+65 8123 4567', 'Secondary'],
    ['Old Club', '', 'old2@club.test', '+6591112222', ''],
    ['Broken', 'Atlantis', 'not-an-email', '12', 'Kindergarten'],
    ['Taken', '', 'coach@test.test', '+6591234560', ''],
    ['lion city taekwondo', '', 'again@club.test', '+6591234561', ''],
    ['', '', '', '', ''],
  ], { existing: { names: ['OLD CLUB'], emails: ['coach@test.test'] } });

  assert.deepEqual(entries.map((e) => e.row), [3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(ready, [
    { name: 'Lion City Taekwondo', country: 'SGP', affiliate_email: 'admin@lioncity.test', whatsapp: '+6591234567', school_levels: '' },
    { name: 'Harimau Club', country: 'MAS', affiliate_email: 'harimau@club.test', whatsapp: '+60123456789', school_levels: '' },
    { name: 'Northview Secondary', country: 'SGP', affiliate_email: 'tkd@northview.test', whatsapp: '+6581234567', school_levels: 'secondary' },
  ]);
  assert.equal(entries[3].duplicate, true, 'a club already on the site is skipped, in any case');
  assert.equal(entries[4].errors.length, 4);
  assert.match(entries[5].errors.join(' '), /already has an account/);
  assert.match(entries[6].errors.join(' '), /earlier row/);

  assert.throws(() => previewClubImport([['Name', 'Country']]), /No header row/);
  assert.throws(() => previewClubImport([['Club name', 'Country', 'Affiliate email']]), /missing these columns: WhatsApp/);
  assert.throws(() => previewClubImport([HEADER]), /no clubs under it/);
});

test('admins import clubs from a sheet, then send their logins when ready', async () => {
  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', PASSWORD);
  createClub(db, { name: 'Old Club', affiliate_email: '', whatsapp: '' });
  const coachClub = createClub(db, { name: 'Coach Club' });
  const coachId = await createCoachAccount(db, { full_name: 'Cora Coach', email: 'coach@test.test', phone: '1', password: PASSWORD });
  db.prepare('UPDATE users SET club_id = ? WHERE id = ?').run(coachClub, coachId);
  const sent = [];
  const app = createApp({ db, sessionSecret: 'test-secret', mailer: { configured: true, send: async (m) => { sent.push(m); } }, publicUrl: 'https://gms.test' });
  const admin = await login(app, 'admin@test.test');

  // Only admins: a coach gets nowhere, and can't send a sheet.
  const coach = await login(app, 'coach@test.test');
  assert.notEqual((await coach.get('/admin/clubs/import')).status, 200);

  const page = await admin.get('/admin/clubs');
  assert.match(page.text, /href="\/admin\/clubs\/import">Import them from a spreadsheet/);
  assert.doesNotMatch(page.text, /Clubs waiting for their login/);
  const template = await admin.get('/admin/clubs/import/template.xlsx').buffer(true).parse((res, done) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => done(null, Buffer.concat(chunks)));
  });
  assert.equal(template.status, 200);
  assert.deepEqual((await readRows(template.body))[0], HEADER);
  assert.equal((await readRows(await clubTemplateXlsx())).length, 1, 'no sample row to import by mistake');

  const csv = [
    HEADER.join(','),
    'Lion City Taekwondo,SGP,admin@lioncity.test,91234567,',
    'Northview Secondary,Singapore,tkd@northview.test,+65 8123 4567,"Secondary, Tertiary"',
    'Old Club,,old@club.test,+6591112222,',
    'Bad Row,,coach@test.test,+6591234560,',
  ].join('\r\n');
  const preview = await admin.post('/admin/clubs/import')
    .field('_csrf', await csrfOf(admin, '/admin/clubs/import'))
    .attach('sheet', Buffer.from(csv), 'clubs.csv');
  assert.equal(preview.status, 200);
  assert.match(preview.text, /2 clubs will be added/);
  assert.match(preview.text, /Already on the site/);
  assert.match(preview.text, /already has an account on the site/);
  assert.match(preview.text, /Secondary, Tertiary \(JC, poly, ITE\)/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM clubs').get().n, 2, 'nothing saved before confirming');
  const rows = decode(preview.text.match(/name="rows" value="([^"]+)"/)[1]);

  // Confirmed without sending logins: the clubs are made, without accounts or emails.
  await admin.post('/admin/clubs/import/confirm').type('form')
    .send({ _csrf: await csrfOf(admin, '/admin/clubs/import'), rows });
  const lion = db.prepare("SELECT * FROM clubs WHERE name = 'Lion City Taekwondo'").get();
  const school = db.prepare("SELECT * FROM clubs WHERE name = 'Northview Secondary'").get();
  assert.deepEqual([lion.country, lion.whatsapp, lion.school_levels], ['SGP', '+6591234567', '']);
  assert.deepEqual([school.country, school.school_levels], ['SGP', 'secondary,tertiary']);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users WHERE club_admin = 1').get().n, 0);
  assert.equal(sent.length, 0);
  assert.ok(db.prepare("SELECT 1 FROM activity_log WHERE action = 'club.imported'").get());
  const after = await admin.get('/admin/clubs');
  assert.match(after.text, /2 clubs imported\./);
  assert.match(after.text, /Clubs waiting for their login/);
  assert.match(after.text, /2 clubs have no club account yet: Lion City Taekwondo, Northview Secondary/);

  // Sending the same rows again adds nothing.
  await admin.post('/admin/clubs/import/confirm').type('form').send({ _csrf: await csrfOf(admin, '/admin/clubs'), rows });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM clubs').get().n, 4);

  // Send logins: each waiting club gets its account and one email.
  await admin.post('/admin/clubs/send-logins').type('form').send({ _csrf: await csrfOf(admin, '/admin/clubs') });
  const accounts = db.prepare('SELECT email, club_id, must_change_password FROM users WHERE club_admin = 1 ORDER BY email').all();
  assert.deepEqual(accounts.map((a) => a.email), ['admin@lioncity.test', 'tkd@northview.test']);
  assert.ok(accounts.every((a) => a.must_change_password === 1));
  assert.deepEqual(sent.map((m) => m.to).sort(), ['admin@lioncity.test', 'tkd@northview.test']);
  const done = await admin.get('/admin/clubs');
  assert.match(done.text, /Logins emailed to 2 clubs/);
  assert.doesNotMatch(done.text, /Clubs waiting for their login/);
});

test('ticking Email each club its login now sends them with the import', async () => {
  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', PASSWORD);
  const sent = [];
  const app = createApp({ db, sessionSecret: 'test-secret', mailer: { configured: true, send: async (m) => { sent.push(m); } }, publicUrl: 'https://gms.test' });
  const admin = await login(app, 'admin@test.test');
  const csv = `${HEADER.join(',')}\nTigers,MAS,tigers@club.test,+60123456789,\n`;
  const preview = await admin.post('/admin/clubs/import')
    .field('_csrf', await csrfOf(admin, '/admin/clubs/import'))
    .attach('sheet', Buffer.from(csv), 'clubs.csv');
  assert.match(preview.text, /Email each club its login now/);
  await admin.post('/admin/clubs/import/confirm').type('form')
    .send({ _csrf: await csrfOf(admin, '/admin/clubs/import'), rows: decode(preview.text.match(/name="rows" value="([^"]+)"/)[1]), send_logins: '1' });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users WHERE club_admin = 1 AND email = 'tigers@club.test'").get().n, 1);
  assert.deepEqual(sent.map((m) => m.to), ['tigers@club.test']);
  assert.match((await admin.get('/admin/clubs')).text, /Login emailed to 1 club/);
});

test('without email set up, the import makes clubs and Send logins waits for email', async () => {
  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', PASSWORD);
  const app = createApp({ db, sessionSecret: 'test-secret', mailer: { configured: false, send: async () => {} } });
  const admin = await login(app, 'admin@test.test');
  const csv = `${HEADER.join(',')}\nTigers,,tigers@club.test,+60123456789,\n`;
  const preview = await admin.post('/admin/clubs/import')
    .field('_csrf', await csrfOf(admin, '/admin/clubs/import'))
    .attach('sheet', Buffer.from(csv), 'clubs.csv');
  assert.doesNotMatch(preview.text, /name="send_logins"/);
  assert.match(preview.text, /Email isn&#39;t set up/);
  await admin.post('/admin/clubs/import/confirm').type('form')
    .send({ _csrf: await csrfOf(admin, '/admin/clubs/import'), rows: decode(preview.text.match(/name="rows" value="([^"]+)"/)[1]), send_logins: '1' });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM clubs').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users WHERE club_admin = 1').get().n, 0);
  const page = await admin.get('/admin/clubs');
  assert.match(page.text, /set up email first/);
  assert.doesNotMatch(page.text, /action="\/admin\/clubs\/send-logins"/);
  await admin.post('/admin/clubs/send-logins').type('form').send({ _csrf: await csrfOf(admin, '/admin/clubs') });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users WHERE club_admin = 1').get().n, 0);
});
