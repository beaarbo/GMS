const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { openDb } = require('../src/db');
const { loadSettings, saveSettings } = require('../src/settings');
const { createClub, createCompetition, enterPoomsae, listPoomsaeEntries, getEventDates, saveEventDates } = require('../src/services');

const YEAR = new Date().getFullYear() + 1;

// Counts the statements run while fn runs.
function countQueries(db, fn) {
  let count = 0;
  const prepare = db.prepare;
  db.prepare = (sql) => {
    const statement = prepare(sql);
    ['get', 'all', 'run'].forEach((name) => {
      const call = statement[name].bind(statement);
      statement[name] = (...args) => { count += 1; return call(...args); };
    });
    return statement;
  };
  try { fn(); } finally { db.prepare = prepare; }
  return count;
}

test('cached reads change as soon as the data does, and never keep a rolled-back write', () => {
  const db = openDb(':memory:');
  assert.equal(loadSettings(db).siteName, 'Game Management System');
  saveSettings(db, { site_name: 'Lion City Open' });
  assert.equal(loadSettings(db).siteName, 'Lion City Open');
  // Changing what a caller is given doesn't change the cache.
  loadSettings(db).raw.site_name = 'Changed by a caller';
  assert.equal(loadSettings(db).raw.site_name, 'Lion City Open');

  assert.throws(() => db.transaction(() => {
    saveSettings(db, { site_name: 'Never saved' });
    assert.equal(loadSettings(db).siteName, 'Never saved');
    throw new Error('roll back');
  })());
  assert.equal(loadSettings(db).siteName, 'Lion City Open');

  const id = createCompetition(db, { name: 'Cup', event_date: `${YEAR}-03-01`, registration_deadline: `${YEAR}-02-01`, venue: 'Hall' });
  assert.deepEqual(getEventDates(db, id), [`${YEAR}-03-01`]);
  saveEventDates(db, id, [`${YEAR}-03-01`, `${YEAR}-03-02`]);
  assert.deepEqual(getEventDates(db, id), [`${YEAR}-03-01`, `${YEAR}-03-02`]);
});

test('listing poomsae entries takes the same number of queries however many there are', () => {
  const db = openDb(':memory:');
  saveSettings(db, { require_document: '0' });
  const clubId = createClub(db, { name: 'Tigers' });
  const id = createCompetition(db, { name: 'Cup', event_date: `${YEAR}-03-01`, registration_deadline: `${YEAR}-02-01`, venue: 'Hall', status: 'open', events: 'poomsae', poomsae_format: 'score' });
  const competition = db.prepare('SELECT * FROM competitions WHERE id = ?').get(id);
  const enter = (first) => {
    const fighterId = db.prepare("INSERT INTO fighters (club_id, first_name, last_name, gender, date_of_birth, belt_rank) VALUES (?, ?, 'Lee', 'F', ?, 7)")
      .run(clubId, first, `${YEAR - 16}-01-01`).lastInsertRowid;
    const fighter = db.prepare('SELECT * FROM fighters WHERE id = ?').get(fighterId);
    assert.ok(enterPoomsae(db, competition, clubId, 'individual', [fighter]).ok);
  };
  enter('Ana');
  const few = countQueries(db, () => listPoomsaeEntries(db, id));
  ['Bea', 'Cat', 'Dee', 'Eve', 'Fay', 'Gia'].forEach(enter);
  const entries = [];
  const many = countQueries(db, () => entries.push(...listPoomsaeEntries(db, id)));
  assert.equal(entries.length, 7);
  assert.equal(many, few);
  assert.ok(entries.every((e) => e.athletes.length === 1 && e.names.endsWith('Lee')));
});

test('views include partials from the views folder, so EJS never checks the disk per include', () => {
  const root = path.join(__dirname, '..', 'views');
  const relative = [];
  (function walk(dir) {
    fs.readdirSync(dir, { withFileTypes: true }).forEach((entry) => {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) return walk(file);
      if (!file.endsWith('.ejs')) return;
      (fs.readFileSync(file, 'utf8').match(/include\(['"][^'"]+/g) || [])
        .filter((call) => !/include\(['"]\//.test(call))
        .forEach((call) => relative.push(`${path.relative(root, file)}: ${call}`));
    });
  })(root);
  assert.deepEqual(relative, []);
});
