const test = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { openDb } = require('../src/db');
const { createApp } = require('../src/app');
const { ensureAdmin } = require('../src/services');

// Behind Cloudflare, an address ending in .pdf, .csv or .xlsx is cached at the edge unless
// the answer says not to, so every page and download built per request must say "private".
test('pages and downloads are private to shared caches; versioned assets are not', async () => {
  const db = openDb(':memory:');
  await ensureAdmin(db, 'admin@test.test', 'test-password-123');
  const app = createApp({ db, sessionSecret: 'test-secret' });
  for (const path of ['/', '/login', '/admin/competitions/1/cards.pdf', '/admin/activity.csv', '/competitions/1/bouts/my-club.pdf']) {
    const res = await request(app).get(path);
    assert.match(res.headers['cache-control'] || '', /private/, `${path} (${res.status})`);
  }
  const page = await request(app).get('/login');
  const asset = page.text.match(/href="(\/styles\.css\?v=[^"]+)"/)[1];
  assert.match((await request(app).get(asset)).headers['cache-control'], /immutable/);
});
