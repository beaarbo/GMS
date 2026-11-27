// World Taekwondo poomsae scoring: sheets, drops, penalties and tie-breaks.
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  SCORE_SHEETS, readSheet, sheetTotals, performanceScore, rankEntries, ageGroupsFor, placeEntry, divisionMode, validatePoomsaeAgeGroups, DEFAULT_POOMSAE_AGE_GROUPS,
} = require('../src/poomsae');

const R = SCORE_SHEETS.recognized;
const F = SCORE_SHEETS.freestyle;
const rec = (minor, major, ...parts) => ({ minor, major, parts });

test('a recognized sheet: accuracy loses 0.1 and 0.3 a mistake, presentation adds its parts', () => {
  assert.deepEqual(sheetTotals(R, rec(2, 1, 1.6, 1.5, 1.7)), { first: 3.5, second: 4.8 });
  assert.deepEqual(sheetTotals(R, rec(20, 10, 0.5, 0.5, 0.5)), { first: 0, second: 1.5 }, 'accuracy never goes below 0');
  assert.deepEqual(readSheet(R, { minor: '2', major: '1', part_1: '1.6', part_2: '1.5', part_3: '1.7' }), { ok: true, marks: rec(2, 1, 1.6, 1.5, 1.7) });
  assert.equal(readSheet(R, { minor: '0', major: '0', part_1: '2.1', part_2: '1', part_3: '1' }).ok, false, 'parts stay in 0.5–2.0');
  assert.equal(readSheet(R, { minor: '-1', major: '0', part_1: '1', part_2: '1', part_3: '1' }).ok, false);
  assert.equal(readSheet(R, { minor: '0', major: '0', part_1: '1.25', part_2: '1', part_3: '1' }).ok, false, 'steps of 0.1');
});

test('a freestyle sheet: technical skills and presentation are each the sum of their parts', () => {
  const body = Object.fromEntries([0.8, 0.9, 1, 0.7, 0.6, 0.9, 0.8, 0.8, 0.9, 1].map((v, i) => [`part_${i + 1}`, String(v)]));
  const read = readSheet(F, body);
  assert.ok(read.ok);
  assert.deepEqual(sheetTotals(F, read.marks), { first: 4.9, second: 3.5 });
  assert.equal(readSheet(F, { ...body, part_3: '1.1' }).ok, false, 'freestyle parts stay in 0–1.0');
});

test('five judges: each half drops its own highest and lowest, two poomsae are averaged, penalties come off', () => {
  // Accuracy 3.5, 3.9, 2.9, 4.0, 3.4 → 3.6; presentation 4.8, 5.4, 3.0, 6.0, 4.5 → 4.9.
  const form = [rec(2, 1, 1.6, 1.5, 1.7), rec(1, 0, 1.8, 1.8, 1.8), rec(5, 2, 1, 1, 1), rec(0, 0, 2, 2, 2), rec(3, 1, 1.5, 1.5, 1.5)];
  const one = performanceScore(R, [form]);
  assert.deepEqual([one.first, one.second, one.total, one.allTotal], [3.6, 4.9, 8.5, 8.28]);
  // The second poomsae 0.2 lower in accuracy for every judge: average of the two.
  const lower = form.map((m) => ({ ...m, minor: m.minor + 2 }));
  const both = performanceScore(R, [form, lower], ['time', 'restart']);
  assert.deepEqual([both.first, both.second, both.penalty, both.score], [3.5, 4.9, 0.9, 7.5]);
  // Three judges keep every mark.
  assert.equal(performanceScore(R, [form.slice(0, 3)]).first, 3.433);
});

test('ties go to presentation (technical in freestyle), then every mark, then a re-performance', () => {
  const e = (id, fields) => ({ id, event: 'individual', score: 8, second_score: 5, first_score: 3, all_total: 8, ...fields });
  const order = (list) => rankEntries(list).map((x) => [x.id, x.place, x.tied]);
  assert.deepEqual(order([e(1), e(2, { second_score: 5.1 }), e(3, { all_total: 8.1 })]), [[2, 1, false], [3, 2, false], [1, 3, false]]);
  assert.deepEqual(order([e(1), e(2)]), [[1, 1, true], [2, 1, true]], 'still tied: they share the place and re-perform');
  assert.deepEqual(order([e(1), e(2, { tie_break: 1 })]), [[2, 1, false], [1, 2, false]], 'the re-performance winner goes above');
  const f = (id, fields) => e(id, { event: 'freestyle_individual', ...fields });
  assert.deepEqual(order([f(1, { second_score: 6 }), f(2, { first_score: 3.2 })]), [[2, 1, false], [1, 2, false]], 'freestyle looks at technical first');
  // Two warnings disqualify: no place.
  const dq = rankEntries([e(1, { warnings: 2, score: 9 }), e(2)]);
  assert.deepEqual(dq.map((x) => [x.id, x.place, x.disqualified]), [[2, 1, false], [1, null, true]]);
});

test('WT age groups: each family of events has its own, and freestyle is ranked by score', () => {
  assert.deepEqual(validatePoomsaeAgeGroups(DEFAULT_POOMSAE_AGE_GROUPS), [], 'rows may repeat across families');
  assert.deepEqual(ageGroupsFor(DEFAULT_POOMSAE_AGE_GROUPS, 'pair').map((g) => g.name).slice(-3), ['U50', 'U60', 'Over 60']);
  assert.deepEqual(ageGroupsFor(DEFAULT_POOMSAE_AGE_GROUPS, 'freestyle_team').map((g) => g.name), ['Under 17', 'Over 17']);
  const old = [{ name: 'Senior', min_age: 18, max_age: 99 }];
  assert.deepEqual(ageGroupsFor(old, 'freestyle_pair'), old, 'competitions without families use their groups for everything');
  const groups = DEFAULT_POOMSAE_AGE_GROUPS.map((g, i) => ({ ...g, id: i + 1 }));
  const competition = { event_date: '2027-03-01', age_basis: 'year' };
  const athlete = { id: 1, date_of_birth: '1992-05-01', gender: 'F', belt_rank: 3 };
  const belts = [{ id: 1, name: 'Black', min_rank: 1, max_rank: 3 }];
  assert.equal(placeEntry({ event: 'individual', members: [athlete], competition, ageGroups: groups, beltGroups: belts }).ageGroup.name, 'U40');
  assert.equal(placeEntry({ event: 'freestyle_individual', members: [athlete], competition, ageGroups: groups, beltGroups: belts }).ageGroup.name, 'Over 17');
  assert.equal(placeEntry({ event: 'pair', members: [athlete], competition, ageGroups: groups, beltGroups: belts, checkSize: false }).ageGroup.name, 'U50');
  assert.equal(divisionMode({ poomsae_format: 'elimination' }, 4, 'freestyle_individual'), 'score');
  assert.equal(divisionMode({ poomsae_format: 'elimination' }, 4, 'individual'), 'bracket');
});
