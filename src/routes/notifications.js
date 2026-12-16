// Coaches' and admins' in-app notices: the newest first. Opening the page marks them read.
const express = require('express');
const { requireRole } = require('./helpers');
const { formatActivityTime } = require('../activity');
const { signalUsers, onUserNotice, eventStream } = require('../live');
const { readSubscription } = require('../push');

const router = express.Router();
const staffAndCoaches = requireRole(['admin', 'organiser', 'coach']);

const unreadCount = (db, userId) =>
  db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL').get(userId).n;

router.get('/', staffAndCoaches, (req, res) => {
  const { db } = req.app.locals;
  const notices = db
    .prepare('SELECT id, at, text, link, read_at IS NULL AS unread FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 50')
    .all(req.user.id);
  const marked = db.prepare("UPDATE notifications SET read_at = datetime('now') WHERE user_id = ? AND read_at IS NULL").run(req.user.id);
  // Their other open tabs drop the badge too.
  if (marked.changes > 0) signalUsers(db, [req.user.id]);
  req.user.unread = 0;
  const { push } = req.app.locals.notify;
  res.render('notifications', { title: 'Notifications', notices, formatActivityTime, pushKey: req.user.role === 'coach' && push.configured ? push.publicKey : null });
});

// A server-sent event stream of the user's unread count: one "unread" event when
// it opens (so a reconnect catches up) and another whenever it changes, so the
// nav badge updates without a reload.
router.get('/events', staffAndCoaches, (req, res) => {
  const { db } = req.app.locals;
  const userId = req.user.id;
  const send = () => res.write(`event: unread\ndata: ${unreadCount(db, userId)}\n\n`);
  eventStream(req, res, (onChange) => onUserNotice(db, userId, onChange), send);
  send();
});

// Phone notifications for this device (public/app.js pushToggle sends the browser's
// subscription). A device belongs to whoever turned it on last. Answers in JSON.
const MAX_DEVICES = 10;
router.post('/push', requireRole('coach'), (req, res) => {
  const { db, notify } = req.app.locals;
  const subscription = readSubscription(req.body);
  if (!notify.push.configured || !subscription) return res.status(400).json({ ok: false });
  db.transaction(() => {
    db.prepare(`INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES (?, ?, ?, ?)
      ON CONFLICT (endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth`)
      .run(req.user.id, subscription.endpoint, subscription.p256dh, subscription.auth);
    // The oldest devices go past the limit.
    db.prepare('DELETE FROM push_subscriptions WHERE user_id = ? AND id NOT IN (SELECT id FROM push_subscriptions WHERE user_id = ? ORDER BY id DESC LIMIT ?)')
      .run(req.user.id, req.user.id, MAX_DEVICES);
  })();
  return res.json({ ok: true });
});

router.post('/push/off', requireRole('coach'), (req, res) => {
  req.app.locals.db.prepare('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?').run(req.user.id, String(req.body.endpoint || ''));
  return res.json({ ok: true });
});

module.exports = router;
