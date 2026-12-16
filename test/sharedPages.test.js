// Busy public pages: visitors share one copy until something changes, each with their own form
// token, and nobody gets a copy meant for someone else.
const test = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { openDb } = require('../src/db');
const { createApp } = require('../src/app');
const { ensureAdmin } = require('../src/services');
const { createDemoCompetition } = require('../src/demo');

const PASSWORD = 'test-password-123';
const tokenIn = (html) => html.match(/name="_csrf" value="([^"]*)"/)[1];

test('visitors share public pages until a change, with their own tokens and names as the settings allow', async () => {
  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', PASSWORD);
  await createDemoCompetition(db);
  const app = createApp({ db, sessionSecret: 'test-secret', mailer: { configured: true, send: async () => {} } });
  const { id } = db.prepare('SELECT id FROM competitions').get();
  const bouts = `/competitions/${id}/bouts`;
  const rename = (name) => db.prepare('UPDATE competitions SET name = ? WHERE id = ?').run(name, id);
  const admin = request.agent(app);
  const loginToken = tokenIn((await admin.get('/login')).text);
  const login = await admin.post('/login').type('form').send({ _csrf: loginToken, email: 'admin@test.test', password: PASSWORD });
  assert.equal(login.headers.location, '/admin');

  const [one, two] = [request.agent(app), request.agent(app)];
  for (const path of ['/', `/competitions/${id}`, bouts, `${bouts}?event=kyorugi`, `/competitions/${id}/results`]) {
    const page = (await one.get(path)).text;
    const other = (await two.get(path)).text;
    assert.notEqual(tokenIn(page), tokenIn(other), `${path}: each visitor has their own token`);
    assert.equal(page.replaceAll(tokenIn(page), ''), other.replaceAll(tokenIn(other), ''), path);
    // The token in a shared copy works for the visitor who got it.
    assert.equal((await two.post('/language').type('form').send({ _csrf: tokenIn(other), language: 'en', back: path })).status, 302, path);
  }

  // Shared: a change nobody signalled doesn't show yet. Logged-in people aren't given the copy.
  rename('Quiet Cup');
  assert.doesNotMatch((await one.get(bouts)).text, /Quiet Cup/);
  const staff = (await admin.get(bouts)).text;
  assert.match(staff, /Quiet Cup/);
  assert.match(staff, /admin@test\.test/);
  assert.doesNotMatch((await one.get(bouts)).text, /admin@test\.test/, 'and theirs is never kept');
  assert.match((await request(app).get(bouts).set('Accept-Language', 'ja')).text, /<html lang="ja"/, 'a copy per language');
  // Any logged change drops it, on every page.
  app.locals.live.notify(id);
  for (const path of ['/', bouts]) assert.match((await one.get(path)).text, /Quiet Cup/, path);

  // Shorter names, saved on Settings, show at once: on the page and in a search.
  const athlete = db.prepare("SELECT first_name, last_name FROM fighters f JOIN registrations r ON r.fighter_id = f.id JOIN bouts b ON b.blue_registration_id = r.id LIMIT 1").get();
  const full = `${athlete.first_name} ${athlete.last_name}`;
  assert.ok((await one.get(bouts)).text.includes(full));
  const raw = { ...require('../src/settings').loadSettings(db).raw, public_names: 'initials' };
  const saved = await admin.post('/admin/settings').type('form').send({ _csrf: tokenIn((await admin.get('/admin/settings')).text), ...raw });
  assert.equal(saved.status, 302);
  assert.ok(!(await one.get(bouts)).text.includes(full));
  assert.match((await one.get(`${bouts}?q=${encodeURIComponent(full)}`)).text, /No one called/);
  assert.ok((await admin.get(bouts)).text.includes(full), 'staff still see full names');

  // Unpublished: gone for visitors straight away, and back as soon as it's published.
  const unpublish = await admin.post(`/admin/competitions/${id}/bouts/unpublish`).type('form').send({ _csrf: tokenIn((await admin.get('/admin')).text) });
  assert.equal(unpublish.status, 302);
  db.prepare('UPDATE competitions SET poomsae_published_at = NULL, poomsae_brackets_published_at = NULL WHERE id = ?').run(id);
  app.locals.live.notify(id);
  assert.equal((await one.get(bouts)).status, 404);
  await admin.post(`/admin/competitions/${id}/bouts/publish`).type('form').send({ _csrf: tokenIn((await admin.get('/admin')).text) });
  assert.equal((await one.get(`${bouts}?event=kyorugi`)).status, 200);
});

test('a message for one visitor is never shared', async () => {
  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', PASSWORD);
  const app = createApp({ db, sessionSecret: 'test-secret', mailer: { configured: true, send: async () => {} } });
  const agent = request.agent(app);
  await agent.get('/admin'); // leaves "Please log in to continue."
  assert.match((await agent.get('/')).text, /Please log in to continue/);
  assert.doesNotMatch((await request(app).get('/')).text, /Please log in to continue/);
});
