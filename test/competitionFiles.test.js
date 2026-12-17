const test = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { openDb } = require('../src/db');
const { createApp } = require('../src/app');
const { ensureAdmin } = require('../src/services');
const { detectAttachmentType, safeFilename } = require('../src/documents');

const PASSWORD = 'test-password-123';
const YEAR = new Date().getFullYear() + 1;
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64'
);
const PDF = Buffer.from('%PDF-1.4\n%fake prospectus\n');
const ZIP = Buffer.from('PK\u0003\u0004 pretend office file');

test('attachments are checked by content, and Word or Excel by name too', () => {
  assert.equal(detectAttachmentType(PDF, 'x.exe').contentType, 'application/pdf');
  assert.equal(detectAttachmentType(ZIP, 'Rules.DOCX').extension, 'docx');
  assert.equal(detectAttachmentType(ZIP, 'entries.xlsx').extension, 'xlsx');
  assert.equal(detectAttachmentType(ZIP, 'bundle.zip'), null);
  assert.equal(detectAttachmentType(Buffer.from('MZ not a document'), 'form.pdf'), null);
  assert.equal(safeFilename('Prospectus "2027"/../x.pdf', 'pdf'), 'Prospectus 2027..x.pdf');
});

async function csrfFrom(agent, path) {
  const page = await agent.get(path);
  return page.text.match(/name="_csrf" value="([^"]+)"/)[1];
}

test('creating a competition still takes a logo and files sent with it', async () => {
  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', PASSWORD);
  const app = createApp({ db, sessionSecret: 'test-secret', publicUrl: 'https://gms.test' });
  const admin = request.agent(app);
  const loginToken = await csrfFrom(admin, '/login');
  await admin.post('/login').type('form').send({ _csrf: loginToken, email: 'admin@test.test', password: PASSWORD });

  const form = await admin.get('/admin/competitions/new');
  // The form itself asks only for the basics; the rest is on Details and Logo and files.
  assert.doesNotMatch(form.text, /name="files"|<textarea[^>]*name="description"|name="registration_deadline"/);
  const _csrf = form.text.match(/name="_csrf" value="([^"]+)"/)[1];

  const fill = (req) => req
    .field('_csrf', _csrf)
    .field('name', 'Harbour Cup').field('venue', 'Arena').field('description', 'Open to all clubs.')
    .field('event_dates', `${YEAR}-05-02`).field('event_dates', `${YEAR}-05-03`).field('event_dates', '')
    .field('registration_deadline', `${YEAR}-04-01`).field('registration_deadline_time', '17:00')
    .field('age_basis', 'year');

  // One bad file means nothing is saved, and the admin is told to choose them again.
  const bad = await fill(admin.post('/admin/competitions'))
    .attach('logo', PNG, 'logo.png').attach('files', PDF, 'rules.pdf').attach('files', Buffer.from('MZ'), 'setup.exe');
  assert.equal(bad.status, 400);
  assert.match(bad.text, /setup.exe is not an accepted file type/);
  assert.match(bad.text, /choose the logo and files again/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM competitions').get().n, 0);

  const tooBigLogo = await fill(admin.post('/admin/competitions')).attach('logo', Buffer.concat([PNG, Buffer.alloc(1024 * 1024)]), 'big.png');
  assert.equal(tooBigLogo.status, 400);
  assert.match(tooBigLogo.text, /logo is over the 1 MB limit/);

  const ok = await fill(admin.post('/admin/competitions'))
    .attach('logo', PNG, 'logo.png').attach('files', PDF, 'Prospectus.pdf').attach('files', ZIP, 'Entry form.xlsx');
  assert.equal(ok.status, 302);
  const id = Number(ok.headers.location.match(/competitions\/(\d+)\/edit/)[1]);
  const comp = db.prepare('SELECT name, status, description FROM competitions WHERE id = ?').get(id);
  assert.deepEqual(comp, { name: 'Harbour Cup', status: 'draft', description: 'Open to all clubs.' });
  assert.deepEqual(db.prepare('SELECT event_date FROM competition_dates WHERE competition_id = ? ORDER BY event_date').all(id).map((r) => r.event_date), [`${YEAR}-05-02`, `${YEAR}-05-03`]);
  assert.equal(db.prepare('SELECT content_type FROM competition_logos WHERE competition_id = ?').get(id).content_type, 'image/png');
  assert.deepEqual(db.prepare('SELECT title, filename FROM competition_files WHERE competition_id = ? ORDER BY id').all(id), [
    { title: 'Prospectus', filename: 'Prospectus.pdf' },
    { title: 'Entry form', filename: 'Entry form.xlsx' },
  ]);

  // With the logo already in, it can be published straight away.
  const publishToken = await csrfFrom(admin, `/admin/competitions/${id}/files`);
  await admin.post(`/admin/competitions/${id}/status`).type('form').send({ _csrf: publishToken, status: 'open' });
  assert.equal(db.prepare('SELECT status FROM competitions WHERE id = ?').get(id).status, 'open');

  // Without any files, the form still works as before.
  const plain = await fill(admin.post('/admin/competitions'));
  assert.equal(plain.status, 302);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM competitions').get().n, 2);

  // Editing keeps its plain form and points to Logo and files.
  const edit = await admin.get(`/admin/competitions/${id}/edit`);
  assert.doesNotMatch(edit.text, /multipart/);
  assert.match(edit.text, new RegExp(`href="/admin/competitions/${id}/files">Logo and files`));
});

test('a competition needs a logo and description to open, and shows its files', async () => {
  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', PASSWORD);
  const app = createApp({ db, sessionSecret: 'test-secret', publicUrl: 'https://gms.test' });
  const admin = request.agent(app);
  const loginToken = await csrfFrom(admin, '/login');
  await admin.post('/login').type('form').send({ _csrf: loginToken, email: 'admin@test.test', password: PASSWORD });

  const fields = {
    name: 'City Open', venue: 'Hall', event_dates: `${YEAR}-03-01`,
    registration_deadline: `${YEAR}-02-01`, registration_deadline_time: '17:00',
  };
  let _csrf = await csrfFrom(admin, '/admin/competitions/new');
  const created = await admin.post('/admin/competitions').type('form').send({ _csrf, ...fields, description: 'Kyorugi only.\n\nInfo: https://gms.test/info' });
  assert.equal(created.status, 302);
  const id = Number(created.headers.location.match(/competitions\/(\d+)\/edit/)[1]);
  const files = `/admin/competitions/${id}/files`;

  // Publishing without a logo is refused and leads to the upload page.
  _csrf = await csrfFrom(admin, files);
  const refused = await admin.post(`/admin/competitions/${id}/status`).type('form').send({ _csrf, status: 'open' });
  assert.equal(refused.headers.location, files);
  assert.equal(db.prepare('SELECT status FROM competitions WHERE id = ?').get(id).status, 'draft');

  const badLogo = await admin.post(`/admin/competitions/${id}/logo`).field('_csrf', _csrf).attach('logo', PDF, 'logo.pdf');
  assert.equal(badLogo.status, 400);
  assert.equal((await admin.post(`/admin/competitions/${id}/logo`).field('_csrf', _csrf).attach('logo', PNG, 'logo.png')).status, 302);

  await admin.post(`/admin/competitions/${id}/files`).field('_csrf', _csrf).field('title', 'Prospectus').attach('file', PDF, 'prospectus.pdf');
  await admin.post(`/admin/competitions/${id}/files`).field('_csrf', _csrf).attach('file', ZIP, 'Entry form.docx');
  const rejected = await admin.post(`/admin/competitions/${id}/files`).field('_csrf', _csrf).attach('file', Buffer.from('#!/bin/sh\necho hi\n'), 'run.sh');
  assert.equal(rejected.status, 400);
  assert.deepEqual(db.prepare('SELECT title, filename FROM competition_files ORDER BY id').all(), [
    { title: 'Prospectus', filename: 'prospectus.pdf' },
    { title: 'Entry form', filename: 'Entry form.docx' },
  ]);

  // Visitors can't see a draft, its logo or its files.
  const visitor = request(app);
  const fileId = db.prepare("SELECT id FROM competition_files WHERE title = 'Prospectus'").get().id;
  assert.equal((await visitor.get(`/competitions/${id}`)).status, 404);
  assert.equal((await visitor.get(`/competitions/${id}/logo`)).status, 404);
  assert.equal((await visitor.get(`/competitions/${id}/files/${fileId}`)).status, 404);

  await admin.post(`/admin/competitions/${id}/status`).type('form').send({ _csrf, status: 'open' });
  assert.equal(db.prepare('SELECT status FROM competitions WHERE id = ?').get(id).status, 'open');

  const page = await visitor.get(`/competitions/${id}`);
  assert.match(page.text, new RegExp(`<img class="comp-logo lg" loading="lazy" decoding="async" src="/competitions/${id}/logo\\?v=`));
  assert.match(page.text, /<p>Kyorugi only\.<\/p>/);
  assert.match(page.text, /<a href="https:\/\/gms.test\/info"/);
  assert.match(page.text, /Prospectus<\/a>[\s\S]*PDF/);
  assert.match((await visitor.get('/')).text, /class="comp-logo md"/);

  const logo = await visitor.get(`/competitions/${id}/logo`);
  assert.equal(logo.headers['content-type'], 'image/png');
  const download = await visitor.get(`/competitions/${id}/files/${fileId}`);
  assert.equal(download.status, 200);
  assert.equal(download.headers['content-type'], 'application/pdf');
  assert.match(download.headers['content-disposition'], /^attachment; filename="prospectus.pdf"/);
  assert.equal((await visitor.get(`/competitions/${id + 1}/files/${fileId}`)).status, 404, 'files belong to their competition');

  await admin.post(`/admin/competitions/${id}/files/${fileId}/delete`).type('form').send({ _csrf });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM competition_files').get().n, 1);
  const actions = db.prepare("SELECT action FROM activity_log WHERE action LIKE 'competition.%' ORDER BY id").all().map((r) => r.action);
  assert.deepEqual(actions, ['competition.created', 'competition.logo', 'competition.file_added', 'competition.file_added', 'competition.status', 'competition.file_removed']);
});

test('a competition shows up to ten photos, added on creation or from Logo and files', async () => {
  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', PASSWORD);
  const app = createApp({ db, sessionSecret: 'test-secret', publicUrl: 'https://gms.test' });
  const admin = request.agent(app);
  const loginCsrf = await csrfFrom(admin, '/login');
  await admin.post('/login').type('form').send({ _csrf: loginCsrf, email: 'admin@test.test', password: PASSWORD });

  const _csrf = await csrfFrom(admin, '/admin/competitions/new');
  const created = await admin.post('/admin/competitions')
    .field('_csrf', _csrf).field('name', 'Photo Cup').field('venue', 'Arena').field('description', 'Open.')
    .field('event_dates', `${YEAR}-05-02`).field('registration_deadline', `${YEAR}-04-01`).field('registration_deadline_time', '17:00').field('age_basis', 'year')
    .attach('logo', PNG, 'logo.png').attach('photos', PNG, 'a.png').attach('photos', PNG, 'b.png');
  assert.equal(created.status, 302);
  const id = db.prepare('SELECT id FROM competitions').get().id;
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM competition_photos').get().n, 2);

  const add = async (count, file = PNG, name = 'p.png') => {
    const token = await csrfFrom(admin, `/admin/competitions/${id}/files`);
    let req = admin.post(`/admin/competitions/${id}/photos`).field('_csrf', token);
    for (let i = 0; i < count; i += 1) req = req.attach('photos', file, name);
    return req;
  };
  assert.equal((await add(1, Buffer.from('MZ not a picture'), 'x.exe')).status, 400);
  assert.equal((await add(8)).status, 302);
  const full = await add(1);
  assert.equal(full.status, 400);
  assert.match(full.text, /can have 10 photos/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM competition_photos').get().n, 10);

  // A draft's photos are the admin's alone; once published, anyone sees the gallery.
  const photoId = db.prepare('SELECT id FROM competition_photos ORDER BY id').get().id;
  assert.equal((await request(app).get(`/competitions/${id}/photos/${photoId}`)).status, 404);
  db.prepare("UPDATE competitions SET status = 'open' WHERE id = ?").run(id);
  const page = (await request(app).get(`/competitions/${id}`)).text;
  assert.equal((page.match(/class="photo-grid"[\s\S]*?<\/div>/)[0].match(/<img /g) || []).length, 10);
  assert.equal((await request(app).get(`/competitions/${id}/photos/${photoId}`)).status, 200);

  const removeCsrf = await csrfFrom(admin, `/admin/competitions/${id}/files`);
  const remove = await admin.post(`/admin/competitions/${id}/photos/${photoId}/delete`).type('form').send({ _csrf: removeCsrf });
  assert.equal(remove.status, 302);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM competition_photos').get().n, 9);
});

test('a new competition starts from the basics: deadline, description headings and the organiser logo', async () => {
  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', PASSWORD);
  db.prepare("INSERT INTO site_logo (id, content_type, data, uploaded_at) VALUES (1, 'image/png', ?, datetime('now'))").run(PNG);
  const app = createApp({ db, sessionSecret: 'test-secret', publicUrl: 'https://gms.test' });
  const admin = request.agent(app);
  const loginToken = await csrfFrom(admin, '/login');
  await admin.post('/login').type('form').send({ _csrf: loginToken, email: 'admin@test.test', password: PASSWORD });

  let _csrf = await csrfFrom(admin, '/admin/competitions/new');
  const created = await admin.post('/admin/competitions').type('form')
    .send({ _csrf, name: 'Summer Open', venue: 'Hall', events: 'kyorugi', event_dates: `${YEAR}-06-10` });
  assert.equal(created.status, 302);
  const id = Number(created.headers.location.match(/competitions\/(\d+)\/edit$/)[1]);
  const comp = db.prepare('SELECT * FROM competitions WHERE id = ?').get(id);
  assert.equal(comp.registration_deadline, `${YEAR}-05-27`, 'two weeks before the first day');
  assert.match(comp.description, /^About the competition:/);
  assert.equal(db.prepare('SELECT content_type FROM competition_logos WHERE competition_id = ?').get(id).content_type, 'image/png', 'the organiser logo');

  // Details shows who each age group takes, and the headings alone don't open it.
  const details = (await admin.get(`/admin/competitions/${id}/edit`)).text;
  assert.match(details, /Who each age group takes/);
  assert.match(details, new RegExp(`<td>Cadet</td><td class="nowrap">12–14</td><td class="nowrap">${YEAR - 14}–${YEAR - 12}</td>`));
  assert.match(details, /<li class="todo">A description/);
  assert.match((await admin.get(`/admin/competitions/${id}/setup`)).text, /Who each age group takes/);
  _csrf = await csrfFrom(admin, `/admin/competitions/${id}/edit`);
  await admin.post(`/admin/competitions/${id}/status`).type('form').send({ _csrf, status: 'open' });
  assert.equal(db.prepare('SELECT status FROM competitions WHERE id = ?').get(id).status, 'draft');

  const saved = await admin.post(`/admin/competitions/${id}`).type('form').send({
    _csrf, name: 'Summer Open', venue: 'Hall', events: 'kyorugi', event_dates: `${YEAR}-06-10`, registration_deadline: comp.registration_deadline,
    registration_deadline_time: '23:59', age_basis: 'year', entry_fee: 'SGD 30 per athlete',
    description: `${comp.description.replace('About the competition:', 'About the competition:\nOpen to all clubs.')}`,
  });
  assert.equal(saved.status, 302);
  await admin.post(`/admin/competitions/${id}/status`).type('form').send({ _csrf, status: 'open' });
  assert.equal(db.prepare('SELECT status FROM competitions WHERE id = ?').get(id).status, 'open');
  assert.match((await request(app).get(`/competitions/${id}`)).text, /Entry fee: SGD 30 per athlete/);
});

test('a draft can be announced to everyone before registration opens', async () => {
  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', PASSWORD);
  db.prepare("INSERT INTO site_logo (id, content_type, data, uploaded_at) VALUES (1, 'image/png', ?, datetime('now'))").run(PNG);
  const app = createApp({ db, sessionSecret: 'test-secret', publicUrl: 'https://gms.test' });
  const admin = request.agent(app);
  const loginToken = await csrfFrom(admin, '/login');
  await admin.post('/login').type('form').send({ _csrf: loginToken, email: 'admin@test.test', password: PASSWORD });
  const _csrf = await csrfFrom(admin, '/admin/competitions/new');
  const created = await admin.post('/admin/competitions').type('form').send({ _csrf, name: 'Winter Open', venue: 'Hall', events: 'kyorugi', event_dates: `${YEAR}-12-10` });
  const id = Number(created.headers.location.match(/competitions\/(\d+)\/edit$/)[1]);
  const visitor = request(app);
  const announce = (value) => admin.post(`/admin/competitions/${id}/announce`).type('form').send({ _csrf, announce: value });
  const announcedAt = () => db.prepare('SELECT announced_at FROM competitions WHERE id = ?').get(id).announced_at;

  await announce('1');
  assert.equal(announcedAt(), null, 'not with only the description headings');
  db.prepare("UPDATE competitions SET description = 'Open to all clubs.' WHERE id = ?").run(id);
  assert.equal((await visitor.get(`/competitions/${id}`)).status, 404);
  assert.match((await admin.get(`/admin/competitions/${id}/edit`)).text, /Announce without opening registration/);

  await announce('1');
  assert.ok(announcedAt());
  const page = await visitor.get(`/competitions/${id}`);
  assert.equal(page.status, 200);
  assert.match(page.text, /Registration opens soon/);
  assert.ok((await visitor.get('/')).text.includes('Winter Open'), 'listed on the home page');
  assert.equal(db.prepare('SELECT status FROM competitions WHERE id = ?').get(id).status, 'draft', 'still closed to entries');
  assert.equal((await visitor.get(`/competitions/${id}/logo`)).status, 200);

  await announce('0');
  assert.equal(announcedAt(), null);
  assert.equal((await visitor.get(`/competitions/${id}`)).status, 404, 'hidden again');

  await announce('1');
  await admin.post(`/admin/competitions/${id}/status`).type('form').send({ _csrf, status: 'open' });
  assert.equal(db.prepare('SELECT status FROM competitions WHERE id = ?').get(id).status, 'open');
  assert.doesNotMatch((await visitor.get(`/competitions/${id}`)).text, /Registration opens soon/);
  assert.deepEqual(db.prepare("SELECT summary FROM activity_log WHERE action = 'competition.announced' ORDER BY id").all().map((r) => r.summary),
    ['Announced Winter Open', 'Hid again Winter Open', 'Announced Winter Open']);
});

test('news posts carry documents, which follow the post\'s audience', async () => {
  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', PASSWORD);
  const app = createApp({ db, sessionSecret: 'test-secret', mailer: { configured: false, send: async () => {} } });
  const agent = request.agent(app);
  const csrfOf = async (path) => (await agent.get(path)).text.match(/name="_csrf" value="([^"]+)"/)[1];
  const loginToken = await csrfOf('/login');
  await agent.post('/login').type('form').send({ _csrf: loginToken, email: 'admin@test.test', password: PASSWORD });
  // Fetch the token first: the agent's cookies attach when a request is made.
  const post = (path, fields) => {
    const req = agent.post(path);
    Object.entries(fields).forEach(([k, v]) => req.field(k, v));
    return req;
  };

  // A wrong file type stops the whole post; nothing is saved.
  let token = await csrfOf('/admin/news/new');
  const refused = await post('/admin/news', { _csrf: token, title: 'Grading', body: 'Dates inside.', audience: 'members' })
    .attach('files', PDF, 'dates.pdf').attach('files', Buffer.from('MZ'), 'run.exe');
  assert.equal(refused.status, 400);
  assert.match(refused.text, /run\.exe isn&#39;t accepted/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM news_posts').get().n, 0);

  token = await csrfOf('/admin/news/new');
  const made = await post('/admin/news', { _csrf: token, title: 'Grading', body: 'Dates inside.', audience: 'members' })
    .attach('files', PDF, 'Grading dates.pdf');
  const id = Number(made.headers.location.match(/news\/(\d+)/)[1]);
  const file = db.prepare('SELECT id, filename FROM news_files WHERE news_id = ?').get(id);
  assert.equal(file.filename, 'Grading dates.pdf');
  assert.match((await agent.get(`/news/${id}`)).text, new RegExp(`/news/${id}/files/${file.id}`));
  const download = await agent.get(`/news/${id}/files/${file.id}`);
  assert.match(download.headers['content-disposition'], /^attachment/);
  // For coaches and organisers only, so visitors can't download it.
  assert.equal((await request(app).get(`/news/${id}/files/${file.id}`)).status, 404);

  // Editing adds more, up to five, and each can be removed.
  const add = (n) => {
    const req = post(`/admin/news/${id}`, { title: 'Grading', body: 'Dates inside.', audience: 'public' });
    for (let i = 0; i < n; i += 1) req.attach('files', PDF, `extra ${i}.pdf`);
    return req;
  };
  token = await csrfOf(`/admin/news/${id}/edit`);
  const tooMany = await add(5).field('_csrf', token);
  assert.match(tooMany.text, /at most 5 documents/);
  token = await csrfOf(`/admin/news/${id}/edit`);
  await add(1).field('_csrf', token);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM news_files WHERE news_id = ?').get(id).n, 2);
  assert.equal((await request(app).get(`/news/${id}/files/${file.id}`)).status, 200, 'public now');
  token = await csrfOf(`/admin/news/${id}/edit`);
  await agent.post(`/admin/news/${id}/files/${file.id}/delete`).type('form').send({ _csrf: token });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM news_files WHERE news_id = ?').get(id).n, 1);
  // Deleting the post deletes its documents.
  token = await csrfOf('/admin/news');
  await agent.post(`/admin/news/${id}/delete`).type('form').send({ _csrf: token });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM news_files').get().n, 0);
});
