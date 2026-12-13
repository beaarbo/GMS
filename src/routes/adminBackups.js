// Admins make, list and download database backups.
const express = require('express');
const bcrypt = require('bcryptjs');
const { listBackups, backupPath, createBackup, pruneBackups, backupProblem, keepUploadedBackup, scheduleRestore } = require('../backups');
const { backupKeep } = require('../settings');
const { offsiteConfig, offsiteStatus, sendOffsite, encryptionKey } = require('../offsite');
const { requireRole, requireOwner, notFound, wrap } = require('./helpers');

const router = express.Router();
router.use(requireRole('admin'));

router.get('/', (req, res) => {
  const { db, backups: { dir, keep: startKeep } } = req.app.locals;
  const keep = backupKeep(db, startKeep);
  const backups = listBackups(dir);
  res.render('admin/backups', {
    title: 'Backups',
    configured: Boolean(dir),
    backups,
    totalSize: backups.reduce((sum, b) => sum + b.size, 0),
    keep,
    // Where backups go off-site, and how the last copy went.
    storage: offsiteConfig(),
    offsite: offsiteStatus(db),
    encrypted: Boolean(encryptionKey()),
  });
});

// Sends the newest backup off-site now (main admin only, as the file holds every password hash).
router.post('/offsite', requireOwner, wrap(async (req, res) => {
  const { notify, backups: { dir } } = req.app.locals;
  const [newest] = listBackups(dir);
  if (!newest) {
    req.flash('error', 'There is no backup to send yet. Make one first.');
    return res.redirect('/admin/backups');
  }
  const sent = await sendOffsite(notify, dir, newest);
  if (sent.ok) {
    req.logActivity('backup.offsite', `Sent the backup ${newest.name} off-site (${sent.via})`);
    req.flash('success', req.t('{name} was sent off-site.', { name: (newest.name) }));
  } else {
    req.flash('error', req.t('Not sent off-site: {error}', { error: (sent.error) }));
  }
  return res.redirect('/admin/backups');
}));

router.post('/', wrap(async (req, res) => {
  const { db, backups: { dir, keep: startKeep } } = req.app.locals;
  const keep = backupKeep(db, startKeep);
  if (!dir) {
    req.flash('error', 'Backups are not set up on this server.');
    return res.redirect('/admin/backups');
  }
  try {
    const backup = await createBackup(db, dir, { kind: 'manual' });
    pruneBackups(dir, keep);
    req.logActivity('backup.created', `Made a backup of the database (${backup.name})`);
    req.flash('success', req.t('Backup made: {name}. Download it to keep a copy off the server.', { name: (backup.name) }));
  } catch (error) {
    console.error('Backup failed:', error);
    req.flash('error', req.t('The backup failed: {message}', { message: (error.message) }));
  }
  return res.redirect('/admin/backups');
}));

// Upload and restore replace every account and password, so both are the main admin's,
// with their password typed again.
async function passwordMatches(req) {
  const { password_hash: hash } = req.app.locals.db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
  return bcrypt.compare(String(req.body.password || ''), hash);
}

// A backup file from this site or another copy of it (Railway, a home server), checked
// before it's kept. app.js writes it to a temporary file and deletes whatever is left.
router.post('/upload', requireOwner, wrap(async (req, res) => {
  const { db, backups: { dir, keep: startKeep } } = req.app.locals;
  const fail = (message) => {
    req.flash('error', message);
    return res.redirect('/admin/backups#restore');
  };
  if (!dir) return fail('Backups are not set up on this server.');
  if (req.uploadError) return fail(req.uploadError);
  if (!req.file) return fail('Choose a backup file (.sqlite) to upload.');
  if (!(await passwordMatches(req))) return fail('Enter your password to upload a backup.');
  const problem = backupProblem(req.file.path, db.pragma('user_version', { simple: true }));
  if (problem) return fail(`That file can't be used: ${problem}`);
  const backup = keepUploadedBackup(dir, req.file.path);
  pruneBackups(dir, backupKeep(db, startKeep));
  req.logActivity('backup.uploaded', `Uploaded a backup (${backup.name})`);
  req.flash('success', req.t('Uploaded as {name}. Press Restore beside it to replace the site\'s data with it.', { name: (backup.name) }));
  return res.redirect('/admin/backups#restore');
}));

// Restoring swaps the database file, which only works while it's closed: the backup is
// named for the next start (server.js) and the server restarts. Everyone logs in again.
router.post('/restore', requireOwner, wrap(async (req, res) => {
  const { dir } = req.app.locals.backups;
  const name = String(req.body.name || '');
  const file = backupPath(dir, name);
  if (!file) {
    req.flash('error', 'Choose a backup to restore.');
    return res.redirect('/admin/backups#restore');
  }
  if (!(await passwordMatches(req))) {
    req.flash('error', 'Enter your password to restore a backup.');
    return res.redirect('/admin/backups#restore');
  }
  const problem = backupProblem(file, req.app.locals.db.pragma('user_version', { simple: true }));
  if (problem) {
    req.flash('error', req.t('{name} can\'t be restored: {problem}', { name: (name), problem: (problem) }));
    return res.redirect('/admin/backups#restore');
  }
  scheduleRestore(dir, name);
  // Logged in the database being replaced, which is kept as a backup first.
  req.logActivity('backup.restore', `Restored the backup ${name}; the data from before is kept as a backup`);
  const { restart } = req.app.locals;
  res.render('admin/restoring', { title: 'Restoring a backup', name, automatic: Boolean(restart) });
  if (restart) restart();
  return undefined;
}));

// A backup holds everyone's personal data and password hashes, so each download is logged.
// Only the main admin downloads: a backup holds every password hash.
router.get('/:name', requireOwner, (req, res) => {
  const file = backupPath(req.app.locals.backups.dir, req.params.name);
  if (!file) return notFound(res);
  req.logActivity('backup.downloaded', `Downloaded the backup ${req.params.name}`);
  res.setHeader('Cache-Control', 'no-store');
  return res.download(file, req.params.name);
});

module.exports = router;
