const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { encrypt, vapidHeader, privateKey, readSubscription, createPush } = require('../src/push');

// RFC 8291, Appendix A: the worked example, byte for byte.
test('push payloads are encrypted exactly as RFC 8291 shows', () => {
  const body = encrypt(Buffer.from('V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24', 'base64url'), {
    p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
    auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  }, {
    salt: Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url'),
    sender: { privateKey: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw' },
  });
  assert.equal(body.toString('base64url'), 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
});

test('the VAPID header is a JWT for the push service, signed with the site key', () => {
  const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = pair.privateKey.export({ format: 'jwk' });
  const publicKey = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64url');
  const header = vapidHeader('https://fcm.googleapis.com/fcm/send/abc', { publicKey, privateKey: privateKey(publicKey, jwk.d), subject: 'mailto:a@example.com' });
  const [, token, k] = header.match(/^vapid t=([^,]+), k=(.+)$/);
  assert.equal(k, publicKey);
  const [head, claims, signature] = token.split('.');
  assert.equal(JSON.parse(Buffer.from(claims, 'base64url')).aud, 'https://fcm.googleapis.com');
  assert.ok(crypto.verify('sha256', Buffer.from(`${head}.${claims}`), { key: pair.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')));
});

test('only browsers\' push services are accepted as subscriptions', () => {
  const keys = { p256dh: Buffer.concat([Buffer.from([4]), crypto.randomBytes(64)]).toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') };
  assert.ok(readSubscription({ endpoint: 'https://fcm.googleapis.com/fcm/send/x', ...keys }));
  assert.ok(readSubscription({ endpoint: 'https://wns2-par02p.notify.windows.com/w/?token=x', ...keys }));
  assert.equal(readSubscription({ endpoint: 'https://example.com/x', ...keys }), null, 'any other host');
  assert.equal(readSubscription({ endpoint: 'http://fcm.googleapis.com/x', ...keys }), null, 'plain http');
  assert.equal(readSubscription({ endpoint: 'https://fcm.googleapis.com.evil.test/x', ...keys }), null);
  assert.equal(readSubscription({ endpoint: 'https://fcm.googleapis.com/x', ...keys, auth: 'short' }), null);
});

test('send reports an ended subscription as gone', async () => {
  const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = pair.privateKey.export({ format: 'jwk' });
  const publicKey = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64url');
  const sent = [];
  const push = createPush({ publicKey, privateKey: jwk.d, fetchImpl: async (url, options) => { sent.push({ url, options }); return { status: 410, ok: false }; } });
  const receiver = crypto.createECDH('prime256v1');
  receiver.generateKeys();
  const result = await push.send({ endpoint: 'https://fcm.googleapis.com/fcm/send/x', p256dh: receiver.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') }, { title: 'Hi' });
  assert.deepEqual(result, { gone: true });
  assert.equal(sent[0].options.headers['Content-Encoding'], 'aes128gcm');
  assert.equal(createPush({}).configured, false);
});
