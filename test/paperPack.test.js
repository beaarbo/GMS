const test = require('node:test');
const assert = require('node:assert');
const { runningOrders, athletesByClub } = require('../src/paperPack');
const { systemChecks } = require('../src/routes/adminSystem');

const side = (name, club = 'Tigers') => ({ name, club });
const bout = (day, court, number, extra = {}) => ({ day, court, number, time: '09:00', title: 'Div', blue: side(`B${number}`), red: side(`R${number}`, 'Dragons'), ...extra });

test('running orders group by day and court, in bout order, with results and the court order', () => {
  const orders = runningOrders({
    bouts: [bout(1, 2, 1), bout(1, 1, 2), bout(1, 1, 1, { winner: side('B1'), winType: 'PTS', score: '12-3' }), bout(2, 1, 1, { noContest: true })],
    poomsaeItems: [{ kind: 'perform', day: 1, court: 1, time: '10:00', title: 'P', name: 'Pat', club: 'Tigers', place: 1, of: 3, score: 7.5 }],
    poomsaeFirst: true,
  });
  assert.deepEqual(orders.map((o) => [o.day, o.court]), [[1, 1], [1, 2], [2, 1]]);
  assert.deepEqual(orders[0].rows.map((r) => r.number), ['', 1, 2]); // poomsae first on this court
  assert.equal(orders[0].rows[0].result, 'Score 7.50');
  assert.equal(orders[0].rows[1].result, 'B1 · PTS · 12-3');
  assert.equal(orders[2].rows[0].result, 'No contest');
  // Courts as they free up: one order per day, whatever court a bout was loaded on.
  const free = runningOrders({ bouts: [bout(1, 2, 2), bout(1, null, 1)], poomsaeItems: [], freeMode: true });
  assert.equal(free.length, 1);
  assert.equal(free[0].courtLabel, 'Any court, in this order');
  assert.deepEqual(free[0].rows.map((r) => r.number), [1, 2]);
});

test('athletes by club list each athlete once with every division', () => {
  const clubs = athletesByClub([
    { title: 'K1', bouts: [{ blue: side('Ann'), red: side('Bo', 'Dragons') }, { blue: side('Ann'), red: null }] },
    { title: 'P1', performers: [side('Ann')] },
  ]);
  assert.deepEqual(clubs.map((c) => c.name), ['Dragons', 'Tigers']);
  assert.deepEqual(clubs[1].athletes, [{ name: 'Ann', divisions: ['K1', 'P1'] }]);
});

test('system checks flag a full disk, stopped backups and missing email first', () => {
  const GB = 1024 ** 3;
  const now = new Date(2026, 11, 13, 12);
  const base = { frequency: 'daily', offsite: null, storage: null, offsiteEmail: '', encrypted: false, emailConfigured: true, memory: { free: 4 * GB, total: 8 * GB, site: 200e6 }, now };
  const bad = systemChecks({ ...base, disk: { free: 1 * GB, total: 256 * GB }, backups: [{ kind: 'daily', createdAt: '2026-12-01 03:00' }], emailConfigured: false });
  assert.deepEqual(bad.filter((c) => c.state === 'bad').map((c) => c.label).sort(), ['Disk space', 'Email', 'Scheduled backup']);
  assert.equal(bad[0].state, 'bad');
  const good = systemChecks({ ...base, disk: { free: 100 * GB, total: 256 * GB }, backups: [{ kind: 'daily', createdAt: '2026-12-13 03:00' }] });
  assert.deepEqual(good.filter((c) => c.state !== 'ok').map((c) => c.label), ['Off-site copy']);
});
