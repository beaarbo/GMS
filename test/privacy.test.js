const test = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { openDb, migrate } = require('../src/db');
const { createApp } = require('../src/app');
const { createClub, cleanUpOldAthletes, cleanUpActivityLog } = require('../src/services');

test('v53 keeps only the year of birth', () => {
  const db = openDb(':memory:');
  const clubId = createClub(db, { name: 'Tigers' });
  db.prepare("INSERT INTO fighters (club_id, first_name, last_name, gender, date_of_birth, belt_rank) VALUES (?, 'Ana', 'Reyes', 'F', '2012-07-24', 4)").run(clubId);
  db.pragma('user_version = 52');
  migrate(db);
  assert.equal(db.prepare('SELECT date_of_birth FROM fighters').get().date_of_birth, '2012-01-01');
  assert.equal(db.pragma('user_version', { simple: true }), 55);
});

test('time limits remove athletes nobody entered and old log entries', () => {
  const db = openDb(':memory:');
  const clubId = createClub(db, { name: 'Tigers' });
  const add = (first, created) => db.prepare("INSERT INTO fighters (club_id, first_name, last_name, gender, date_of_birth, belt_rank, created_at) VALUES (?, ?, 'Tan', 'F', '2012-01-01', 4, datetime('now', ?))").run(clubId, first, created);
  add('Old', '-4 years');
  add('New', '-1 years');
  assert.equal(cleanUpOldAthletes(db, 3), 1);
  assert.deepEqual(db.prepare('SELECT first_name FROM fighters').all().map((f) => f.first_name), ['New']);

  db.prepare("INSERT INTO activity_log (at, actor, action, summary) VALUES (datetime('now', '-30 months'), 'x', 'login.ok', 'old'), (datetime('now'), 'x', 'login.ok', 'new')").run();
  assert.equal(cleanUpActivityLog(db, 24), 1);
  assert.deepEqual(db.prepare('SELECT summary FROM activity_log').all().map((r) => r.summary), ['new']);
});

test('the privacy page names the data protection officer', async () => {
  const db = openDb(':memory:');
  const app = createApp({ db, sessionSecret: 'test-secret-test-secret-test-secret' });
  const insert = db.prepare('INSERT INTO site_settings (key, value) VALUES (?, ?)');
  insert.run('dpo_name', 'Mei Tan');
  insert.run('dpo_email', 'dpo@club.test');
  const page = await request(app).get('/privacy');
  assert.match(page.text, /Data protection officer: Mei Tan, <a href="mailto:dpo@club.test">/);
  assert.match(page.text, /year of birth/);
});
