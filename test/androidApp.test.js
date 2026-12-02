const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const { openDb } = require('../src/db');
const { createApp } = require('../src/app');
const { ensureAdmin } = require('../src/services');

const PASSWORD = 'test-password-123';
const ANDROID = path.join(__dirname, '..', 'android');

async function login(app, email) {
  const agent = request.agent(app);
  const csrf = (await agent.get('/login')).text.match(/name="_csrf" value="([^"]+)"/)[1];
  await agent.post('/login').type('form').send({ _csrf: csrf, email, password: PASSWORD });
  return agent;
}

test('the site installs as the GMS app, and staff get the Android app from the footer', async () => {
  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', PASSWORD);
  db.prepare("INSERT INTO users (email, password_hash, role, full_name) VALUES ('ref@test.test', ?, 'official', 'Ref')").run(await bcrypt.hash(PASSWORD, 4));
  const app = createApp({ db, sessionSecret: 'test-secret', mailer: { configured: true, send: async () => {} } });

  // Installable: every page links the manifest, which opens the officials' start page.
  const home = (await request(app).get('/')).text;
  assert.match(home, /<link rel="manifest" href="\/manifest.webmanifest">/);
  const manifest = await request(app).get('/manifest.webmanifest');
  assert.equal(manifest.status, 200);
  const values = JSON.parse(manifest.text);
  assert.deepEqual([values.name, values.start_url, values.display], ['GMS', '/official', 'standalone']);
  for (const icon of values.icons) assert.equal((await request(app).get(icon.src)).headers['content-type'], 'image/png');
  assert.match((await request(app).get('/sw.js')).text, /offline\.html/);
  assert.equal((await request(app).get('/offline.html')).status, 200);

  // The login page offers to scan a station's login QR card (shown only with a camera), in the page's language.
  const loginPage = (await request(app).get('/login')).text;
  assert.match(loginPage, /data-scan-kind="login" hidden[^>]*>Scan login card<\/button>/);
  assert.match((await request(app).get('/login').set('Cookie', 'gms.lang=zh')).text, /data-text-wrong="这个二维码不是登录卡。"/);

  // The app page and file are for admins and officials; visitors don't see the link.
  assert.doesNotMatch(home, /\/official\/app/);
  assert.equal((await request(app).get('/official/app')).status, 302);
  assert.equal((await request(app).get('/official/app/gms.apk')).status, 302);
  const admin = await login(app, 'admin@test.test');
  assert.match((await admin.get('/admin/competitions')).text, /href="\/official\/app">Android app</);
  const official = await login(app, 'ref@test.test');
  const page = (await official.get('/official/app')).text;
  const apk = await official.get('/official/app/gms.apk');
  if (fs.existsSync(path.join(ANDROID, 'gms.apk'))) {
    assert.match(page, />Download the app</);
    assert.equal(apk.headers['content-type'], 'application/vnd.android.package-archive');
  } else {
    assert.match(page, /isn't on the site yet/);
    assert.equal(apk.status, 404);
  }

  // The weigh-in desk's print helper: offered on the same page, staff only.
  assert.match(page, /href="\/official\/app\/gms-print-helper\.ps1" download>Download the print helper</);
  const helper = await official.get('/official/app/gms-print-helper.ps1');
  assert.equal(helper.status, 200);
  assert.match(helper.headers['content-disposition'], /attachment; filename="gms-print-helper\.ps1"/);
  assert.match(helper.text, /GMS print helper/);
  assert.equal((await request(app).get('/official/app/gms-print-helper.ps1')).status, 302);

  // The app-to-site link file, once the app is built.
  const links = await request(app).get('/.well-known/assetlinks.json');
  if (fs.existsSync(path.join(ANDROID, 'assetlinks.json'))) {
    assert.equal(links.status, 200);
    assert.equal(JSON.parse(links.text)[0].target.package_name, JSON.parse(fs.readFileSync(path.join(ANDROID, 'twa-manifest.json'), 'utf8')).packageId);
  } else assert.equal(links.status, 404);
});
