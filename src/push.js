// Phone and browser notifications by Web Push, with Node's crypto and fetch (no SDK):
// payloads are encrypted as RFC 8291 says (aes128gcm) and each request is signed with
// the site's VAPID key (RFC 8292). The keys come from VAPID_PUBLIC_KEY and
// VAPID_PRIVATE_KEY (scripts/vapid-keys.js makes a pair); without them push is off.
const crypto = require('crypto');

const b64 = (buffer) => Buffer.from(buffer).toString('base64url');
const unb64 = (text) => Buffer.from(String(text || ''), 'base64url');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();

// Push services the browsers use. Subscriptions anywhere else are refused, so the
// server never posts to an address a visitor made up.
const PUSH_HOSTS = ['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com'];
const PUSH_HOST_ENDINGS = ['.notify.windows.com', '.push.apple.com'];

// A subscription from the browser ({ endpoint, p256dh, auth }) checked, or null.
function readSubscription(body = {}) {
  let url;
  try {
    url = new URL(String(body.endpoint || ''));
  } catch (error) {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || String(body.endpoint).length > 1000) return null;
  if (!PUSH_HOSTS.includes(host) && !PUSH_HOST_ENDINGS.some((end) => host.endsWith(end))) return null;
  const p256dh = unb64(body.p256dh);
  const auth = unb64(body.auth);
  if (p256dh.length !== 65 || p256dh[0] !== 4 || auth.length !== 16) return null;
  return { endpoint: url.href, p256dh: b64(p256dh), auth: b64(auth) };
}

// The P-256 private key as a KeyObject, from the base64url public point and secret.
function privateKey(publicKey, secret) {
  const point = unb64(publicKey);
  return crypto.createPrivateKey({
    key: { kty: 'EC', crv: 'P-256', d: b64(unb64(secret)), x: b64(point.subarray(1, 33)), y: b64(point.subarray(33, 65)) },
    format: 'jwk',
  });
}

// RFC 8292: "vapid t=<signed JWT for the push service's origin>, k=<public key>".
function vapidHeader(endpoint, { publicKey, privateKey: key, subject }, now = Date.now()) {
  const header = b64(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const claims = b64(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject }));
  const signature = crypto.sign('sha256', Buffer.from(`${header}.${claims}`), { key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${header}.${claims}.${b64(signature)}, k=${publicKey}`;
}

// RFC 8291: the payload encrypted for one subscription, as one aes128gcm record.
// salt and sender ({ privateKey, publicKey }, base64url) are for the RFC's worked example.
function encrypt(payload, { p256dh, auth }, { salt = crypto.randomBytes(16), sender = null } = {}) {
  const ecdh = crypto.createECDH('prime256v1');
  if (sender) ecdh.setPrivateKey(unb64(sender.privateKey));
  else ecdh.generateKeys();
  const senderPublic = ecdh.getPublicKey();
  const receiverPublic = unb64(p256dh);
  const secret = ecdh.computeSecret(receiverPublic);
  const ikm = hmac(hmac(unb64(auth), secret), Buffer.concat([Buffer.from('WebPush: info\0'), receiverPublic, senderPublic, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  // 0x02 marks the last (and only) record.
  const body = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(senderPublic.length, 20);
  return Buffer.concat([header, senderPublic, body]);
}

// { configured, publicKey, send(subscription, message) }. send resolves to
// { ok } or { gone } (the subscription has ended: delete it) and never throws.
function createPush({ publicKey, privateKey: secret, subject, fetchImpl = (...args) => fetch(...args) } = {}) {
  if (!publicKey || !secret) return { configured: false, publicKey: null, send: async () => ({ ok: false }) };
  const keys = { publicKey, privateKey: privateKey(publicKey, secret), subject: subject || 'mailto:admin@example.com' };
  return {
    configured: true,
    publicKey,
    async send(subscription, message, { ttl = 3600 } = {}) {
      try {
        const response = await fetchImpl(subscription.endpoint, {
          method: 'POST',
          headers: {
            Authorization: vapidHeader(subscription.endpoint, keys),
            'Content-Encoding': 'aes128gcm',
            'Content-Type': 'application/octet-stream',
            TTL: String(ttl),
            Urgency: 'high',
          },
          body: encrypt(JSON.stringify(message), subscription),
          signal: AbortSignal.timeout(10000),
        });
        if (response.status === 404 || response.status === 410) return { gone: true };
        return { ok: response.ok, status: response.status };
      } catch (error) {
        return { ok: false, error: error.message };
      }
    },
  };
}

// Sends compose(t) = { title, body, url } to every device these people turned
// notifications on for, each in the person's language; ended subscriptions are deleted.
async function pushToUsers(db, push, userIds, compose) {
  if (!push || !push.configured || userIds.length === 0) return 0;
  const { translator } = require('./i18n');
  const rows = db.prepare(`SELECT s.id, s.endpoint, s.p256dh, s.auth, u.language FROM push_subscriptions s JOIN users u ON u.id = s.user_id
    WHERE s.user_id IN (${userIds.map(() => '?').join(',')})`).all(...userIds);
  const results = await Promise.all(rows.map((row) => push.send(row, compose(translator(row.language)))));
  const gone = rows.filter((row, i) => results[i].gone);
  gone.forEach((row) => db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(row.id));
  return results.filter((r) => r.ok).length;
}

module.exports = { createPush, pushToUsers, readSubscription, encrypt, vapidHeader, privateKey };
