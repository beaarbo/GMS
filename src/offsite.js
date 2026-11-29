// Off-site backups to S3-compatible storage (Cloudflare R2, Backblaze B2, Amazon S3...),
// set by environment variables, so a lost Railway volume doesn't take the backups with
// it. Requests are signed with AWS Signature Version 4 using Node's crypto and sent with
// fetch: no SDK. Secrets stay in the environment, never in the database or the log.
const crypto = require('crypto');

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
// RFC 3986 encoding, as Signature V4 wants (encodeURIComponent leaves !'()* alone).
const uriEncode = (text) => encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

// The storage settings from the environment, or null when they aren't all set.
// OFFSITE_S3_ENDPOINT is the service's https address (for R2,
// https://<account id>.r2.cloudflarestorage.com); OFFSITE_S3_REGION defaults to "auto" (R2).
function offsiteConfig(env = process.env) {
  const config = {
    endpoint: String(env.OFFSITE_S3_ENDPOINT || '').trim().replace(/\/+$/, ''),
    bucket: String(env.OFFSITE_S3_BUCKET || '').trim(),
    accessKeyId: String(env.OFFSITE_S3_ACCESS_KEY_ID || '').trim(),
    secretAccessKey: String(env.OFFSITE_S3_SECRET_ACCESS_KEY || '').trim(),
    region: String(env.OFFSITE_S3_REGION || 'auto').trim(),
    prefix: String(env.OFFSITE_S3_PREFIX || 'gms-backups/').trim(),
  };
  if (!config.endpoint || !config.bucket || !config.accessKeyId || !config.secretAccessKey) return null;
  if (!/^https:\/\//.test(config.endpoint)) return null;
  return config;
}

// The headers that sign one request (Signature V4, header form). headers must hold
// host and x-amz-content-sha256; every header given is signed.
function signRequest({ method, path, query = '', headers, region, service = 's3', accessKeyId, secretAccessKey, now = new Date() }) {
  const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const day = amzDate.slice(0, 8);
  const all = { ...headers, 'x-amz-date': amzDate };
  const names = Object.keys(all).map((n) => n.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(all).map(([k, v]) => [k.toLowerCase(), String(v).trim()]));
  const canonical = [
    method,
    path,
    query,
    names.map((n) => `${n}:${lower[n]}\n`).join(''),
    names.join(';'),
    lower['x-amz-content-sha256'],
  ].join('\n');
  const scope = `${day}/${region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, day), region), service), 'aws4_request');
  const signature = crypto.createHmac('sha256', key).update(toSign).digest('hex');
  return {
    ...all,
    Authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`,
  };
}

// Uploads one backup file's bytes. Returns { ok: true, key } or { ok: false, error }, never throws.
async function uploadBackup(config, name, data, { fetchImpl = fetch } = {}) {
  try {
    const key = `${config.prefix}${name}`;
    const url = new URL(config.endpoint);
    const path = `/${uriEncode(config.bucket)}/${key.split('/').map(uriEncode).join('/')}`;
    const headers = signRequest({
      method: 'PUT',
      path,
      headers: { host: url.host, 'x-amz-content-sha256': sha256(data), 'content-type': 'application/octet-stream' },
      region: config.region,
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    });
    delete headers.host; // fetch sets it
    const response = await fetchImpl(`${config.endpoint}${path}`, { method: 'PUT', headers, body: data });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      const code = (text.match(/<Code>([^<]+)<\/Code>/) || [])[1];
      return { ok: false, error: `The storage service answered ${response.status}${code ? ` (${code})` : ''}.` };
    }
    return { ok: true, key };
  } catch (error) {
    return { ok: false, error: `Couldn't reach the storage service: ${error.message}` };
  }
}

// One signed request to the bucket (path is under it, query already canonical). Returns the fetch response.
function bucketRequest(config, method, key, { query = '', fetchImpl = fetch } = {}) {
  const url = new URL(config.endpoint);
  const path = `/${uriEncode(config.bucket)}${key ? `/${key.split('/').map(uriEncode).join('/')}` : ''}`;
  const headers = signRequest({
    method, path, query,
    headers: { host: url.host, 'x-amz-content-sha256': sha256('') },
    region: config.region, accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey,
  });
  delete headers.host;
  return fetchImpl(`${config.endpoint}${path}${query ? `?${query}` : ''}`, { method, headers });
}

// Keeps the newest `keep` backups in the bucket's folder and deletes the rest. Only files
// named like this site's backups (isBackupName) directly in that folder are counted or
// deleted, so nothing else in the bucket is touched. Returns { ok, deleted } or { ok: false, error }.
async function pruneOffsite(config, keep, { fetchImpl = fetch } = {}) {
  const { isBackupName } = require('./backups');
  try {
    const listed = await bucketRequest(config, 'GET', '', { query: `list-type=2&prefix=${uriEncode(config.prefix)}`, fetchImpl });
    if (!listed.ok) return { ok: false, error: `Listing the storage failed (${listed.status}).` };
    const xml = await listed.text();
    const keys = [...xml.matchAll(/<Key>([^<]+)<\/Key>/g)]
      .map((m) => m[1].replace(/&amp;/g, '&'))
      .filter((key) => key.startsWith(config.prefix) && isBackupName(key.slice(config.prefix.length).replace(/\.enc$/, '')))
      .sort()
      .reverse(); // names start with their date and time, so newest first
    const deleted = [];
    for (const key of keys.slice(keep)) {
      const gone = await bucketRequest(config, 'DELETE', key, { fetchImpl });
      if (!gone.ok && gone.status !== 404) return { ok: false, error: `Deleting ${key} from the storage failed (${gone.status}).`, deleted };
      deleted.push(key);
    }
    return { ok: true, deleted };
  } catch (error) {
    return { ok: false, error: `Couldn't reach the storage service: ${error.message}` };
  }
}

// How the last off-site copy went: { at, name, via, ok, error }, or null before the first.
function offsiteStatus(db) {
  const row = db.prepare("SELECT value FROM site_settings WHERE key = 'offsite_last'").get();
  try { return row ? JSON.parse(row.value) : null; } catch { return null; }
}

// Sends one backup off-site: to the storage service when it's set up, else to the off-site
// email (up to its 7 MB). Records how it went; when it fails, the main admin gets a notice,
// so a backup that stops leaving the server doesn't go unnoticed. ctx: { db, mailer, publicUrl }.
// Returns the recorded status.
// Off-site copies are encrypted when BACKUP_ENCRYPTION_KEY is set (a passphrase of
// at least 16 characters): AES-256-GCM with a key from scrypt, so a leaked bucket
// key or mailbox doesn't leak password hashes or athletes' birth dates. File layout:
// "GMSENC1", 16-byte salt, 12-byte IV, 16-byte tag, then the encrypted database.
// scripts/decrypt-backup.js turns one back into a .sqlite file for RESTORE_BACKUP.
const ENCRYPTED_MAGIC = Buffer.from('GMSENC1');
const encryptionKey = (env = process.env) => {
  const key = String(env.BACKUP_ENCRYPTION_KEY || '');
  return key.length >= 16 ? key : null;
};

function encryptBackup(data, passphrase) {
  const crypto = require('crypto');
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', crypto.scryptSync(passphrase, salt, 32), iv);
  const body = Buffer.concat([cipher.update(data), cipher.final()]);
  return Buffer.concat([ENCRYPTED_MAGIC, salt, iv, cipher.getAuthTag(), body]);
}

// Throws when the file isn't an encrypted backup or the passphrase is wrong.
function decryptBackup(data, passphrase) {
  const crypto = require('crypto');
  if (!data.subarray(0, ENCRYPTED_MAGIC.length).equals(ENCRYPTED_MAGIC)) throw new Error('This is not an encrypted backup.');
  let at = ENCRYPTED_MAGIC.length;
  const take = (n) => data.subarray(at, (at += n));
  const salt = take(16);
  const iv = take(12);
  const tag = take(16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', crypto.scryptSync(passphrase, salt, 32), iv);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(data.subarray(at)), decipher.final()]);
  } catch (error) {
    throw new Error('The passphrase is wrong, or the file is damaged.');
  }
}

// What goes off-site for a backup: its name and bytes, encrypted when a key is set.
function offsitePayload(dir, backup, env = process.env) {
  const data = require('fs').readFileSync(require('path').join(dir, backup.name));
  const key = encryptionKey(env);
  return key ? { name: `${backup.name}.enc`, data: encryptBackup(data, key), encrypted: true } : { name: backup.name, data, encrypted: false };
}

async function sendOffsite(ctx, dir, backup, { config = offsiteConfig(), fetchImpl = fetch } = {}) {
  const fs = require('fs');
  const path = require('path');
  const { emailBackup } = require('./notifications');
  const { addNotifications } = require('./services');
  const { loadSettings } = require('./settings');
  const { db } = ctx;
  let status;
  if (config) {
    const payload = offsitePayload(dir, backup);
    const result = await uploadBackup(config, payload.name, payload.data, { fetchImpl });
    status = { via: 'storage', ok: result.ok, error: result.ok ? null : result.error, encrypted: payload.encrypted };
    // Only the newest few stay in the storage (Settings, default 3), counting the one just sent.
    if (result.ok) {
      const pruned = await pruneOffsite(config, loadSettings(db).offsiteKeep, { fetchImpl });
      status.removed = pruned.deleted ? pruned.deleted.length : 0;
      status.pruneError = pruned.ok ? null : pruned.error;
    }
  } else if (loadSettings(db).offsiteBackupEmail) {
    const result = await emailBackup(ctx, dir, backup);
    status = { via: 'email', ok: Boolean(result.sent), error: result.sent ? null : result.reason, encrypted: Boolean(result.encrypted) };
  } else {
    status = { via: null, ok: false, error: 'No off-site copy is set up: add storage (see the README) or an email on the Settings page.' };
  }
  const last = offsiteStatus(db);
  const at = new Date().toISOString();
  status = { ...status, at, name: backup.name, lastOk: status.ok ? at : (last && last.lastOk) || null };
  db.prepare("INSERT INTO site_settings (key, value) VALUES ('offsite_last', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(status));
  if (!status.ok && status.via) {
    const owners = db.prepare('SELECT id FROM users WHERE owner = 1').all().map((u) => u.id);
    addNotifications(db, owners, `Today's backup didn't reach off-site storage: ${status.error} Download one from Backups until it's fixed.`, '/admin/backups');
  }
  return status;
}

module.exports = { offsiteConfig, signRequest, uploadBackup, pruneOffsite, offsiteStatus, sendOffsite, encryptBackup, decryptBackup, encryptionKey, offsitePayload };
