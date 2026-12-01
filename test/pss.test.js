const test = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { openDb } = require('../src/db');
const { createApp } = require('../src/app');
const S = require('../src/services');
const { wtPssReference, readPssSize, readHitLevel } = require('../src/divisions');

const PASSWORD = 'test-password-123';
const YEAR = new Date().getFullYear() + 1;

test('hit levels and PSS sizes: read, referenced from WT, kept on a setup save and copied to a new draft', async () => {
  assert.deepEqual(['3', '4/5', '#3', ' 2 ', 'x', '3/'].map(readPssSize), ['3', '4/5', '3', '2', null, null]);
  assert.deepEqual(['30', '', '0', '100', '2.5'].map(readHitLevel), ['30', '', null, null, null]);
  assert.deepEqual(wtPssReference({ min_age: 18 }, 'M', '-58 kg'), { hitLevel: '30', size: '3' });
  assert.equal(wtPssReference({ min_age: 12 }, 'M', '-58 kg'), null, 'senior groups only');
  assert.equal(wtPssReference({ min_age: 18 }, 'M', '-63 kg'), null, 'no published value');

  const db = openDb(':memory:');
  await S.ensureAdmin(db, 'admin@test.test', PASSWORD);
  const app = createApp({ db, sessionSecret: 'test-secret', mailer: { configured: true, send: async () => {} } });
  const agent = request.agent(app);
  const loginCsrf = (await agent.get('/login')).text.match(/name="_csrf" value="([^"]+)"/)[1];
  await agent.post('/login').type('form').send({ _csrf: loginCsrf, email: 'admin@test.test', password: PASSWORD });
  const id = S.createCompetition(db, { name: 'Spring Open', event_date: `${YEAR}-04-01`, registration_deadline: `${YEAR}-03-01`, venue: 'Hall', description: 'x' });
  const page = (await agent.get(`/admin/competitions/${id}/setup`)).text;
  assert.match(page, /id="pss"/);
  const csrf = page.match(/name="_csrf" value="([^"]+)"/)[1];
  const classOf = (age, gender, label) => db.prepare('SELECT w.* FROM weight_classes w JOIN age_groups a ON a.id = w.age_group_id WHERE w.competition_id = ? AND a.name = ? AND w.gender = ? AND w.label = ?').get(id, age, gender, label);
  const senior58 = classOf('Senior', 'M', '-58 kg');
  const senior63 = classOf('Senior', 'M', '-63 kg');
  assert.ok(senior58 && senior63, 'the default Senior classes');

  // Fill from WT: blanks with a reference take it; a typed value stays; others stay blank.
  await agent.post(`/admin/competitions/${id}/pss`).type('form').send({ _csrf: csrf, action: 'wt', [`hit_${senior63.id}`]: '29', [`size_${senior63.id}`]: '3' });
  assert.deepEqual([classOf('Senior', 'M', '-58 kg').hit_level, classOf('Senior', 'M', '-58 kg').pss_size], ['30', '3']);
  assert.deepEqual([classOf('Senior', 'M', '-63 kg').hit_level, classOf('Senior', 'M', '-63 kg').pss_size], ['29', '3']);
  // A wrong value refuses the whole save.
  await agent.post(`/admin/competitions/${id}/pss`).type('form').send({ _csrf: csrf, [`hit_${senior58.id}`]: 'high' });
  assert.equal(classOf('Senior', 'M', '-58 kg').hit_level, '30');

  // Saving the age groups again (classes are made afresh) keeps the values.
  const setup = S.loadDivisionSetup(db, id);
  const limits = (g, gender) => setup.weightClasses.filter((w) => w.age_group_id === g.id && w.gender === gender).map((w) => w.label.replace(/\s*kg$/, '')).join(',');
  S.saveDivisionSetup(db, id, { ageGroups: setup.ageGroups.map((g) => ({ name: g.name, min_age: g.min_age, max_age: g.max_age, male: limits(g, 'M'), female: limits(g, 'F') })), beltGroups: setup.beltGroups });
  assert.equal(classOf('Senior', 'M', '-63 kg').hit_level, '29');

  // A new draft started from it takes them too.
  const copy = S.createCompetition(db, { name: 'Autumn Open', event_date: `${YEAR}-10-01`, registration_deadline: `${YEAR}-09-01`, venue: 'Hall' });
  S.copyCompetitionSetup(db, id, copy);
  const copied = db.prepare("SELECT w.hit_level, w.pss_size FROM weight_classes w JOIN age_groups a ON a.id = w.age_group_id WHERE w.competition_id = ? AND a.name = 'Senior' AND w.gender = 'M' AND w.label = '-63 kg'").get(copy);
  assert.deepEqual(copied, { hit_level: '29', pss_size: '3' });
});
