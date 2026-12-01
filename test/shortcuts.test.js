const test = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { openDb } = require('../src/db');
const { createApp } = require('../src/app');
const { ensureAdmin, createCoachAccount, createClubAdmin, applyToClub, today } = require('../src/services');
const { createDemoCompetition } = require('../src/demo');

const PASSWORD = 'test-password-123';

async function login(app, email, password = PASSWORD) {
  const agent = request.agent(app);
  const csrf = (await agent.get('/login')).text.match(/name="_csrf" value="([^"]+)"/)[1];
  await agent.post('/login').type('form').send({ _csrf: csrf, email, password });
  return agent;
}
const csrfOf = async (agent, path) => (await agent.get(path)).text.match(/name="_csrf" value="([^"]+)"/)[1];

test('fewer clicks: live courts on the cards, a first password goes home, entry pages come back, club accounts see who waits', async () => {
  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', PASSWORD);
  const sent = [];
  const app = createApp({ db, sessionSecret: 'test-secret', mailer: { configured: true, send: async (m) => { sent.push(m); } } });
  await createDemoCompetition(db);
  const competition = db.prepare('SELECT * FROM competitions').get();

  // On a competition day the home page's card links straight to that day's live courts.
  assert.doesNotMatch((await request(app).get('/')).text, />Live courts</, 'not before the day');
  db.prepare('UPDATE competition_dates SET event_date = ? WHERE competition_id = ?').run(today(), competition.id);
  db.prepare('UPDATE competitions SET event_date = ? WHERE id = ?').run(today(), competition.id);
  assert.match((await request(app).get('/')).text, new RegExp(`href="/screens/${competition.id}/main/1">Live courts<`));

  // A club account's first password change goes straight to its Home, which says who waits.
  const clubId = db.prepare("SELECT id FROM clubs WHERE name = 'Lion City Taekwondo'").get().id;
  db.prepare("UPDATE clubs SET affiliate_email = 'lion@club.test', whatsapp = '+6591234567' WHERE id = ?").run(clubId);
  const account = await createClubAdmin(db, clubId);
  const waiting = await createCoachAccount(db, { full_name: 'Wendy Wait', phone: '', email: 'wendy@test.test', password: PASSWORD });
  applyToClub(db, waiting, clubId);
  const club = await login(app, 'lion@club.test', account.password);
  const changed = await club.post('/account/password').type('form').send({ _csrf: await csrfOf(club, '/account'), current_password: account.password, new_password: 'lion-own-password-1', confirm_password: 'lion-own-password-1' });
  assert.equal(changed.headers.location, '/home');
  const home = (await club.get('/home')).text;
  assert.match(home, /1 coach is waiting for your approval\./);
  assert.match(home, /href="\/club\/coaches"[^>]*>Coaches<span class="nav-count">1</);
  // A later password change stays on My account.
  const again = await club.post('/account/password').type('form').send({ _csrf: await csrfOf(club, '/account'), current_password: 'lion-own-password-1', new_password: 'lion-own-password-2', confirm_password: 'lion-own-password-2' });
  assert.equal(again.headers.location, '/account');

  // Adding an athlete from an entry page goes on to their card, then back to that entry page.
  const back = `/club/competitions/${competition.id}`;
  const form = (await club.get(`/club/fighters/new?back=${encodeURIComponent(back)}`)).text;
  assert.match(form, new RegExp(`name="back" value="${back}"`));
  const added = await club.post('/club/fighters').type('form').send({ _csrf: await csrfOf(club, '/club/fighters/new'), back, first_name: 'Nia', last_name: 'Ng', gender: 'F', date_of_birth: '2012-05-01', belt_rank: '1' });
  assert.match(added.headers.location, new RegExp(`^/club/fighters/\\d+/document\\?back=${encodeURIComponent(back)}$`));
  // Any other address is ignored.
  const elsewhere = await club.post('/club/fighters').type('form').send({ _csrf: await csrfOf(club, '/club/fighters/new'), back: 'https://evil.test/', first_name: 'Ola', last_name: 'Ng', gender: 'F', date_of_birth: '2012-05-01', belt_rank: '1' });
  assert.match(elsewhere.headers.location, /^\/club\/fighters\/\d+\/document$/);
});
