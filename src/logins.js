// How logins are kept safe: how long one lasts, waits after wrong passwords, the devices
// each account has used, and confirming a new coach's email.
const crypto = require('crypto');

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

// A login ends after this long without use, by role. Officials work mats and judges'
// seats with long gaps between bouts, so theirs is the longest.
const IDLE_MS = { admin: HOUR_MS, organiser: HOUR_MS, coach: 4 * HOUR_MS, official: 12 * HOUR_MS };
// However much it's used, a login ends a day after it was made.
const MAX_LOGIN_MS = DAY_MS;

// Requests the page makes by itself (live updates, auto-print) don't count as use, or a
// screen nobody is at would stay logged in. public/app.js marks them; event streams say so.
const isBackground = (req) => req.get('x-gms-background') === '1' || /text\/event-stream/.test(req.get('accept') || '');

// How much longer a session lasts: { left, fixed }, fixed when it's the one-day limit,
// which using the site doesn't move.
function sessionLeft(session, role, now = Date.now()) {
  const idle = session.seenAt + (IDLE_MS[role] || HOUR_MS) - now;
  const whole = session.loginAt + MAX_LOGIN_MS - now;
  return { left: Math.max(0, Math.min(idle, whole)), fixed: whole <= idle };
}

// --- Waits after wrong passwords -------------------------------------------------------

const FREE_ATTEMPTS = 5;
const MAX_WAIT_MS = 15 * MINUTE_MS;

const attemptKey = (user, typed) => (user ? `user:${user.id}` : `none:${hash(String(typed).toLowerCase())}`);

// Counts an attempt before the password is checked, so several at once can't slip past.
// Returns how long to wait in ms, or 0 to go ahead. From the fifth wrong one in a row the
// wait is 1 minute, then 2, 4, 8 and 15. Names nobody has are counted the same way, so a
// wait never says which accounts exist.
function takeAttempt(db, key, now = Date.now()) {
  const row = db.prepare('SELECT fails, wait_until, updated_at FROM login_attempts WHERE key = ?').get(key);
  if (row && row.wait_until > now) return row.wait_until - now;
  const fails = (row && now - row.updated_at < DAY_MS ? row.fails : 0) + 1;
  const wait = fails < FREE_ATTEMPTS ? 0 : Math.min(MAX_WAIT_MS, MINUTE_MS * 2 ** (fails - FREE_ATTEMPTS));
  db.prepare(
    `INSERT INTO login_attempts (key, fails, wait_until, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET fails = excluded.fails, wait_until = excluded.wait_until, updated_at = excluded.updated_at`
  ).run(key, fails, now + wait, now);
  return 0;
}

// The password was right but a code is still needed: that attempt wasn't wrong, though
// earlier ones stay counted, or knowing the password would allow endless codes.
const forgiveAttempt = (db, key) => db.prepare('UPDATE login_attempts SET fails = MAX(0, fails - 1), wait_until = 0 WHERE key = ?').run(key);
const clearAttempts = (db, key) => db.prepare('DELETE FROM login_attempts WHERE key = ?').run(key);

// --- Devices ---------------------------------------------------------------------------

const DEVICE_COOKIE = 'gms.device';
const DEVICE_DAYS = 365;
const hash = (text) => crypto.createHash('sha256').update(String(text)).digest('hex');

// "Chrome" on "Windows", from the browser's User-Agent. A rough guide for people, not a check.
function readDevice(userAgent = '') {
  const first = (pairs) => (pairs.find(([, pattern]) => pattern.test(userAgent)) || [''])[0];
  return {
    browser: first([['Edge', /Edg/], ['Opera', /OPR\//], ['Samsung Internet', /SamsungBrowser/], ['Firefox', /Firefox|FxiOS/], ['Chrome', /Chrome|CriOS/], ['Safari', /Safari/]]),
    system: first([['iPhone', /iPhone/], ['iPad', /iPad/], ['Android', /Android/], ['Windows', /Windows/], ['Mac', /Macintosh|Mac OS/], ['ChromeOS', /CrOS/], ['Linux', /Linux/]]),
  };
}
const deviceText = ({ browser, system }, t = (text, values) => text.replace(/\{(\w+)\}/g, (all, key) => values[key])) =>
  (browser && system ? t('{browser} on {system}', { browser, system }) : browser || system || t('Unknown device'));

const knowsDevice = (db, userId, token) => Boolean(token) && Boolean(db.prepare('SELECT 1 FROM known_devices WHERE user_id = ? AND token_hash = ?').get(userId, hash(token)));

// Remembers the device for this account. Returns true when it's new to an account that has
// used others (its first ever has nothing to compare with).
function rememberDevice(db, userId, token, now = Date.now()) {
  const isNew = !knowsDevice(db, userId, token) && Boolean(db.prepare('SELECT 1 FROM known_devices WHERE user_id = ?').get(userId));
  db.prepare('INSERT INTO known_devices (user_id, token_hash, used_at) VALUES (?, ?, ?) ON CONFLICT(user_id, token_hash) DO UPDATE SET used_at = excluded.used_at')
    .run(userId, hash(token), now);
  return isNew;
}

// Where an account is logged in now, the most recently used first. The session id itself
// never leaves the server: `key` is its hash.
function listSessions(db, userId, role, currentSid, now = Date.now()) {
  return db.prepare("SELECT sid, sess FROM sessions WHERE json_extract(sess, '$.userId') = ? AND expires_at > ?").all(userId, now)
    .map((row) => ({ sid: row.sid, ...JSON.parse(row.sess) }))
    .filter((s) => !s.loginAt || sessionLeft(s, role, now).left > 0)
    .map((s) => ({ key: hash(s.sid), current: s.sid === currentSid, device: s.device || {}, loginAt: s.loginAt || null, seenAt: s.seenAt || null }))
    .sort((a, b) => Number(b.current) - Number(a.current) || (b.seenAt || 0) - (a.seenAt || 0));
}

// Logs out one of the account's other devices (by key), or all of them. Returns how many.
function endSessions(db, userId, currentSid, key = null) {
  const rows = db.prepare("SELECT sid FROM sessions WHERE json_extract(sess, '$.userId') = ? AND sid != ?").all(userId, currentSid)
    .filter((row) => !key || hash(row.sid) === key);
  rows.forEach((row) => db.prepare('DELETE FROM sessions WHERE sid = ?').run(row.sid));
  return rows.length;
}

// --- Several accounts in one browser -----------------------------------------------------

// Each account keeps its own session row, so its own limits, password changes and device list
// work as ever. session.accounts lists the group's session ids; the cookie names the one in
// use. Returns the others still logged in, as [{ sid, user }].
function otherLogins(db, session, currentSid, now = Date.now()) {
  return (session.accounts || []).filter((sid) => sid !== currentSid).flatMap((sid) => {
    const row = db.prepare('SELECT sess FROM sessions WHERE sid = ? AND expires_at > ?').get(sid, now);
    const login = row && JSON.parse(row.sess);
    const user = login && login.userId && db.prepare(
      `SELECT u.id, u.full_name, u.email, u.account_name, u.role, u.official_station, u.official_permissions, u.official_competitions, u.club_id, c.name AS club_name
       FROM users u LEFT JOIN clubs c ON c.id = u.club_id WHERE u.id = ?`
    ).get(login.userId);
    return user && sessionLeft(login, user.role, now).left > 0 ? [{ sid, user }] : [];
  });
}

// Ends the others too, when the one in use is logged out or times out.
function endOtherLogins(db, session, currentSid) {
  (session.accounts || []).filter((sid) => sid !== currentSid).forEach((sid) => db.prepare('DELETE FROM sessions WHERE sid = ?').run(sid));
  delete session.accounts;
}

// --- Confirming an email ---------------------------------------------------------------

const CONFIRM_DAYS = 3;

// A token to email, or null if one was sent moments ago (unless the address just changed).
function createEmailConfirmation(db, userId, { force = false, now = Date.now() } = {}) {
  const sent = db.prepare('SELECT created_at FROM email_confirmations WHERE user_id = ?').get(userId);
  if (sent && !force && now - sent.created_at < MINUTE_MS) return null;
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare(
    `INSERT INTO email_confirmations (user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET token_hash = excluded.token_hash, expires_at = excluded.expires_at, created_at = excluded.created_at`
  ).run(userId, hash(token), now + CONFIRM_DAYS * DAY_MS, now);
  return token;
}

const findEmailConfirmation = (db, token, now = Date.now()) =>
  db.prepare('SELECT u.id, u.email, u.full_name FROM email_confirmations e JOIN users u ON u.id = e.user_id WHERE e.token_hash = ? AND e.expires_at > ?').get(hash(token), now) || null;

function confirmEmail(db, userId) {
  db.transaction(() => {
    db.prepare('UPDATE users SET email_unconfirmed = 0 WHERE id = ?').run(userId);
    db.prepare('DELETE FROM email_confirmations WHERE user_id = ?').run(userId);
  })();
}

// Hourly housekeeping (server.js).
function cleanUpLogins(db, now = Date.now()) {
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now);
  db.prepare('DELETE FROM login_attempts WHERE updated_at < ?').run(now - DAY_MS);
  db.prepare('DELETE FROM known_devices WHERE used_at < ?').run(now - DEVICE_DAYS * DAY_MS);
  db.prepare('DELETE FROM email_confirmations WHERE expires_at < ?').run(now);
}

module.exports = {
  IDLE_MS, MAX_LOGIN_MS, isBackground, sessionLeft,
  attemptKey, takeAttempt, forgiveAttempt, clearAttempts,
  DEVICE_COOKIE, DEVICE_DAYS, readDevice, deviceText, knowsDevice, rememberDevice, listSessions, endSessions, otherLogins, endOtherLogins,
  CONFIRM_DAYS, createEmailConfirmation, findEmailConfirmation, confirmEmail, cleanUpLogins,
};
