const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const { openDb } = require('../src/db');
const { createApp } = require('../src/app');
const { ensureAdmin, recordResult, listBouts, competitionPlacings } = require('../src/services');
const { createDemoCompetition } = require('../src/demo');
const { bracketPlacings } = require('../src/bracket');
const { signRequest, uploadBackup, sendOffsite, offsiteConfig, offsiteStatus } = require('../src/offsite');
const { saveSettings } = require('../src/settings');

const PASSWORD = 'test-password-123';

test('every athlete of a decided bracket gets a place: 1, 2, 3, 3, then 5 for quarter-final losers', () => {
  const side = (id) => ({ registrationId: id });
  const bout = (round, position, blue, red, winner, extra = {}) => ({ round, position, isBye: false, blue: side(blue), red: side(red), winner: side(winner), ...extra });
  const division = {
    bouts: [
      bout(1, 1, 1, 2, 1), bout(1, 2, 3, 4, 3), bout(1, 3, 5, 6, 5, { walkover: true }), bout(1, 4, 7, 8, 7),
      bout(2, 1, 1, 3, 1), bout(2, 2, 5, 7, 7),
      bout(3, 1, 1, 7, 1),
    ],
  };
  const places = Object.fromEntries(bracketPlacings(division).map((p) => [p.side.registrationId, [p.place, p.note]]));
  assert.deepEqual(places, {
    1: [1, ''], 7: [2, ''], 3: [3, ''], 5: [3, ''], 2: [5, ''], 4: [5, ''], 6: [null, 'Walkover'], 8: [5, ''],
  });
  assert.equal(bracketPlacings({ bouts: division.bouts.map((b) => (b.round === 3 ? { ...b, winner: null } : b)) }), null, 'not decided yet');
  assert.deepEqual(bracketPlacings({ bouts: [{ round: 1, position: 1, isBye: true, blue: side(9), red: null }] }), [{ side: side(9), place: null, note: 'Unopposed' }]);
});

test('the placings workbook lists every athlete of every decided division, for admins only', async () => {
  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', PASSWORD);
  const { competitionId } = await createDemoCompetition(db);
  const competition = () => db.prepare('SELECT * FROM competitions WHERE id = ?').get(competitionId);
  assert.equal(competitionPlacings(db, competition()).filter((r) => r.event === 'Kyorugi').length, 0, 'nothing decided yet');
  // Blue wins every bout, round by round, until every division is decided.
  for (let round = 0; round < 6; round += 1) {
    listBouts(db, competitionId).filter((b) => b.blue && b.red && !b.winner).forEach((b) => recordResult(db, competitionId, b.id, 'blue'));
  }
  const kyorugi = competitionPlacings(db, competition()).filter((r) => r.event === 'Kyorugi');
  const drawn = db.prepare('SELECT COUNT(*) AS n FROM registrations WHERE competition_id = ? AND status = \'approved\'').get(competitionId).n;
  assert.equal(kyorugi.length, drawn, 'one row per drawn athlete');
  const byDivision = Object.groupBy(kyorugi, (r) => r.division);
  Object.values(byDivision).filter((rows) => rows.length >= 4).forEach((rows) => {
    assert.deepEqual(rows.slice(0, 4).map((r) => r.place), [1, 2, 3, 3]);
  });
  assert.ok(kyorugi.every((r) => r.birthYear > 1900 && r.club && ['M', 'F'].includes(r.gender)));

  const app = createApp({ db, sessionSecret: 'test-secret', mailer: { configured: true, send: async () => {} } });
  const admin = request.agent(app);
  const csrf = (await admin.get('/login')).text.match(/name="_csrf" value="([^"]+)"/)[1];
  await admin.post('/login').type('form').send({ _csrf: csrf, email: 'admin@test.test', password: PASSWORD });
  const file = await admin.get(`/admin/competitions/${competitionId}/placings.xlsx`).buffer(true).parse((res, done) => { const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => done(null, Buffer.concat(c))); });
  assert.equal(file.status, 200);
  assert.equal(file.body.subarray(0, 2).toString(), 'PK', 'an Excel file');
  assert.match((await admin.get(`/admin/competitions/${competitionId}/downloads`)).text, /Every placing for federations/);
  assert.notEqual((await request(app).get(`/admin/competitions/${competitionId}/placings.xlsx`)).status, 200, 'not for visitors');
});

test('backups go to S3-compatible storage, signed, and a failure is recorded and told to the main admin', async () => {
  // AWS's published Signature V4 example (S3 GET Object) gives this exact signature.
  const signed = signRequest({
    method: 'GET', path: '/test.txt', region: 'us-east-1', accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', now: new Date('2013-05-24T00:00:00Z'),
    headers: { host: 'examplebucket.s3.amazonaws.com', range: 'bytes=0-9', 'x-amz-content-sha256': 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' },
  });
  assert.match(signed.Authorization, /Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/);

  assert.equal(offsiteConfig({ OFFSITE_S3_BUCKET: 'b' }), null, 'needs every setting');
  const config = offsiteConfig({ OFFSITE_S3_ENDPOINT: 'https://acct.r2.cloudflarestorage.com/', OFFSITE_S3_BUCKET: 'gms', OFFSITE_S3_ACCESS_KEY_ID: 'key', OFFSITE_S3_SECRET_ACCESS_KEY: 'secret' });
  assert.equal(config.region, 'auto');
  const calls = [];
  const ok = await uploadBackup(config, 'gms-1.sqlite', Buffer.from('data'), { fetchImpl: async (url, options) => { calls.push({ url, options }); return { ok: true }; } });
  assert.deepEqual(ok, { ok: true, key: 'gms-backups/gms-1.sqlite' });
  assert.equal(calls[0].url, 'https://acct.r2.cloudflarestorage.com/gms/gms-backups/gms-1.sqlite');
  assert.equal(calls[0].options.method, 'PUT');
  assert.match(calls[0].options.headers.Authorization, /^AWS4-HMAC-SHA256 Credential=key\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);

  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', PASSWORD);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gms-offsite-'));
  fs.writeFileSync(path.join(dir, 'gms-1.sqlite'), 'backup');
  const backup = { name: 'gms-1.sqlite', size: 6 };
  const ctx = { db, mailer: { configured: true, send: async () => {} }, publicUrl: 'http://localhost' };
  const refused = async () => ({ ok: false, status: 403, text: async () => '<Error><Code>AccessDenied</Code></Error>' });
  const failed = await sendOffsite(ctx, dir, backup, { config, fetchImpl: refused });
  assert.deepEqual([failed.ok, failed.via], [false, 'storage']);
  assert.match(failed.error, /403 \(AccessDenied\)/);
  assert.ok(db.prepare("SELECT 1 FROM notifications WHERE text LIKE '%didn''t reach off-site storage%'").get(), 'the main admin is told');
  const worked = await sendOffsite(ctx, dir, backup, { config, fetchImpl: async () => ({ ok: true }) });
  assert.equal(offsiteStatus(db).ok, true);
  assert.equal(offsiteStatus(db).lastOk, worked.at);

  // With nothing set up, the status says so (and no notice is sent for it).
  const none = await sendOffsite(ctx, dir, backup, { config: null });
  assert.equal(none.via, null);
  assert.match(none.error, /No off-site copy is set up/);
  saveSettings(db, { offsite_backup_email: 'off@site.test' });
  assert.equal((await sendOffsite(ctx, dir, backup, { config: null })).via, 'email');

  // The Backups page says how the last copy went, and offers to send one now.
  const { DEFAULT_KEEP } = require('../src/backups');
  const app = createApp({ db, sessionSecret: 'test-secret', mailer: ctx.mailer, backups: { dir, keep: DEFAULT_KEEP } });
  const admin = request.agent(app);
  const csrf = (await admin.get('/login')).text.match(/name="_csrf" value="([^"]+)"/)[1];
  await admin.post('/login').type('form').send({ _csrf: csrf, email: 'admin@test.test', password: PASSWORD });
  const page = (await admin.get('/admin/backups')).text;
  assert.match(page, /Off-site copy[\s\S]*emailed to <strong>off@site\.test[\s\S]*Sent<\/span> gms-1\.sqlite/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('scheduled backups follow the frequency, and off-site storage keeps only the newest few', async () => {
  const { runDailyBackup } = require('../src/backups');
  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', PASSWORD);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gms-freq-'));
  const at = (iso) => new Date(`${iso}T12:00:00`);
  const run = (iso, frequency) => runDailyBackup(db, dir, { now: at(iso), frequency });
  assert.ok(await run('2027-03-01', 'monthly'));
  assert.equal(await run('2027-03-20', 'monthly'), null, 'same month');
  assert.ok(await run('2027-04-02', 'monthly'), 'a new month');
  assert.equal(await run('2027-04-08', 'weekly'), null, 'within seven days of the last');
  assert.ok(await run('2027-04-09', 'weekly'), 'seven days on');
  assert.equal(await run('2027-04-09', 'daily'), null);
  assert.ok(await run('2027-04-10', 'daily'));
  fs.rmSync(dir, { recursive: true, force: true });

  // The storage holds five backups and a file of someone else's; keeping 3 deletes the two oldest backups only.
  const config = offsiteConfig({ OFFSITE_S3_ENDPOINT: 'https://acct.r2.cloudflarestorage.com', OFFSITE_S3_BUCKET: 'gms', OFFSITE_S3_ACCESS_KEY_ID: 'key', OFFSITE_S3_SECRET_ACCESS_KEY: 'secret' });
  const names = ['gms-20270101-060000-daily.sqlite', 'gms-20270201-060000-daily.sqlite', 'gms-20270215-090000-manual.sqlite', 'gms-20270301-060000-daily.sqlite', 'gms-20270401-060000-daily.sqlite'];
  const xml = `<ListBucketResult>${[...names.map((n) => `gms-backups/${n}`), 'gms-backups/notes.txt'].map((k) => `<Contents><Key>${k}</Key></Contents>`).join('')}</ListBucketResult>`;
  const calls = [];
  const fakeFetch = async (url, options) => {
    calls.push(`${options.method} ${url}`);
    return { ok: true, status: 200, text: async () => xml };
  };
  const { pruneOffsite } = require('../src/offsite');
  const pruned = await pruneOffsite(config, 3, { fetchImpl: fakeFetch });
  assert.deepEqual(pruned.deleted, ['gms-backups/gms-20270201-060000-daily.sqlite', 'gms-backups/gms-20270101-060000-daily.sqlite']);
  assert.equal(calls[0], 'GET https://acct.r2.cloudflarestorage.com/gms?list-type=2&prefix=gms-backups%2F');
  assert.deepEqual(calls.slice(1), [
    'DELETE https://acct.r2.cloudflarestorage.com/gms/gms-backups/gms-20270201-060000-daily.sqlite',
    'DELETE https://acct.r2.cloudflarestorage.com/gms/gms-backups/gms-20270101-060000-daily.sqlite',
  ]);
  assert.ok(!calls.some((c) => c.includes('notes.txt')), 'other files are left alone');

  // sendOffsite prunes after each upload, keeping the Settings page's number.
  saveSettings(db, { offsite_keep: '4' });
  const sendDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gms-send-'));
  fs.writeFileSync(path.join(sendDir, names[4]), 'backup');
  calls.length = 0;
  const sent = await sendOffsite({ db, mailer: { configured: true, send: async () => {} }, publicUrl: 'http://localhost' }, sendDir, { name: names[4], size: 6 }, { config, fetchImpl: fakeFetch });
  assert.deepEqual([sent.ok, sent.removed], [true, 1]);
  assert.equal(calls.filter((c) => c.startsWith('DELETE')).length, 1);
  fs.rmSync(sendDir, { recursive: true, force: true });
});

test('with BACKUP_ENCRYPTION_KEY, off-site copies are encrypted, pruned like the rest, and decrypt with the key only', async () => {
  const { encryptBackup, decryptBackup, pruneOffsite } = require('../src/offsite');
  const plain = Buffer.from('SQLite format 3\0 every athlete');
  const sealed = encryptBackup(plain, 'a long enough passphrase');
  assert.ok(!sealed.includes(plain), 'the database bytes are not readable');
  assert.deepEqual(decryptBackup(sealed, 'a long enough passphrase'), plain);
  assert.throws(() => decryptBackup(sealed, 'the wrong passphrase here'), /passphrase is wrong/);
  assert.throws(() => decryptBackup(plain, 'a long enough passphrase'), /not an encrypted backup/);

  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', PASSWORD);
  const config = offsiteConfig({ OFFSITE_S3_ENDPOINT: 'https://acct.r2.cloudflarestorage.com', OFFSITE_S3_BUCKET: 'gms', OFFSITE_S3_ACCESS_KEY_ID: 'key', OFFSITE_S3_SECRET_ACCESS_KEY: 'secret' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gms-enc-'));
  const name = 'gms-20270401-060000-daily.sqlite';
  fs.writeFileSync(path.join(dir, name), plain);
  const puts = [];
  const fakeFetch = async (url, options) => {
    if (options.method === 'PUT') puts.push({ url, body: Buffer.from(options.body) });
    return { ok: true, status: 200, text: async () => '<ListBucketResult></ListBucketResult>' };
  };
  process.env.BACKUP_ENCRYPTION_KEY = 'a long enough passphrase';
  try {
    const sent = await sendOffsite({ db, mailer: { configured: true, send: async () => {} }, publicUrl: 'http://localhost' }, dir, { name, size: plain.length }, { config, fetchImpl: fakeFetch });
    assert.deepEqual([sent.ok, sent.encrypted], [true, true]);
  } finally {
    delete process.env.BACKUP_ENCRYPTION_KEY;
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.ok(puts[0].url.endsWith(`/gms-backups/${name}.enc`));
  assert.deepEqual(decryptBackup(puts[0].body, 'a long enough passphrase'), plain);

  // Encrypted copies count towards the newest few kept.
  const keys = ['gms-20270101-060000-daily.sqlite.enc', 'gms-20270201-060000-daily.sqlite.enc', 'gms-20270301-060000-daily.sqlite'];
  const listed = async (url, options) => ({ ok: true, status: 200, text: async () => (options.method === 'GET' ? `<ListBucketResult>${keys.map((k) => `<Contents><Key>gms-backups/${k}</Key></Contents>`).join('')}</ListBucketResult>` : '') });
  assert.deepEqual((await pruneOffsite(config, 2, { fetchImpl: listed })).deleted, ['gms-backups/gms-20270101-060000-daily.sqlite.enc']);
});
