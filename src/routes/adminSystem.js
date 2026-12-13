// The System page: how the server the site runs on is doing, so problems on a
// self-hosted PC (a full disk, backups that stopped, email not set up) show here
// before clubs notice. Reads only; every admin may see it.
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { listBackups } = require('../backups');
const { offsiteConfig, offsiteStatus, encryptionKey } = require('../offsite');
const { requireRole } = require('./helpers');

const router = express.Router();
router.use(requireRole('admin'));

const GB = 1024 ** 3;
// How old the newest scheduled backup may be, by the Settings page's frequency, before it's flagged.
const BACKUP_LATE_DAYS = { daily: 2, weekly: 9, monthly: 35 };

// The running version: Railway passes the commit; a clone asks git. Read once at start,
// so the page shows what is running, not what was pulled since.
function readVersion() {
  const root = path.join(__dirname, '..', '..');
  if (process.env.RAILWAY_GIT_COMMIT_SHA) return { commit: process.env.RAILWAY_GIT_COMMIT_SHA.slice(0, 7), date: null };
  try {
    const out = execFileSync('git', ['log', '-1', '--format=%h|%cI'], { cwd: root, timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    const [commit, date] = out.split('|');
    return { commit, date };
  } catch (error) {
    return { commit: null, date: null };
  }
}
const VERSION = readVersion();

function diskSpace(dir) {
  try {
    const s = fs.statfsSync(dir);
    return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
  } catch (error) {
    return null;
  }
}

const fileBytes = (file) => {
  try {
    return fs.statSync(file).size;
  } catch (error) {
    return 0;
  }
};

// Each check is { state: 'ok' | 'warn' | 'bad', label, detail }, worst first on the page.
function systemChecks({ disk, backups, frequency, offsite, storage, offsiteEmail, encrypted, emailConfigured, memory, now }) {
  const checks = [];
  if (disk) {
    const share = disk.free / disk.total;
    const state = disk.free < 2 * GB || share < 0.05 ? 'bad' : disk.free < 10 * GB || share < 0.15 ? 'warn' : 'ok';
    checks.push({ state, label: 'Disk space', detail: `${(disk.free / GB).toFixed(1)} GB free of ${(disk.total / GB).toFixed(0)} GB${state === 'ok' ? '' : '. Delete old files or downloaded backups; the database and backups stop growing only when there is room.'}` });
  }
  const newest = backups.find((b) => b.kind === 'daily') || null;
  if (!newest) {
    checks.push({ state: 'bad', label: 'Scheduled backup', detail: 'None yet. One is made shortly after the server starts; if this stays, read the server log.' });
  } else {
    const [y, m, d] = newest.createdAt.slice(0, 10).split('-').map(Number);
    const days = Math.floor((now - new Date(y, m - 1, d)) / 86400000);
    const late = days > (BACKUP_LATE_DAYS[frequency] || 2);
    checks.push({ state: late ? 'bad' : 'ok', label: 'Scheduled backup', detail: `Newest ${newest.createdAt}${days > 0 ? `, ${days} day${days === 1 ? '' : 's'} ago` : ', today'}${late ? '. Backups seem to have stopped: read the server log.' : ''}` });
  }
  if (!storage && !offsiteEmail) {
    checks.push({ state: 'warn', label: 'Off-site copy', detail: 'Not set up: if this computer\'s disk fails, the backups go with it. See Backups.' });
  } else if (offsite && !offsite.ok) {
    checks.push({ state: 'bad', label: 'Off-site copy', detail: `The last copy failed: ${offsite.error}` });
  } else {
    checks.push({ state: encrypted ? 'ok' : 'warn', label: 'Off-site copy', detail: `${storage ? `To ${storage.bucket}` : 'By email'}${offsite ? `, last sent ${new Date(offsite.at).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}` : ', none sent yet'}${encrypted ? ', encrypted' : '. Not encrypted: set BACKUP_ENCRYPTION_KEY.'}` });
  }
  checks.push(emailConfigured
    ? { state: 'ok', label: 'Email', detail: 'Set up. Send a test from the Email page.' }
    : { state: 'bad', label: 'Email', detail: 'Not set up: no password resets, approvals or reminders are sent. See the Email page.' });
  const memoryShare = memory.free / memory.total;
  checks.push({ state: memoryShare < 0.1 ? 'warn' : 'ok', label: 'Memory', detail: `${(memory.free / GB).toFixed(1)} GB free of ${(memory.total / GB).toFixed(1)} GB; the site uses ${Math.round(memory.site / 1024 ** 2)} MB` });
  const rank = { bad: 0, warn: 1, ok: 2 };
  return checks.sort((a, b) => rank[a.state] - rank[b.state]);
}

router.get('/', (req, res) => {
  const { db, backups: { dir }, notify } = req.app.locals;
  const now = new Date();
  const dbFile = db.name && db.name !== ':memory:' ? path.resolve(db.name) : null;
  const disk = dbFile ? diskSpace(path.dirname(dbFile)) : null;
  const backups = listBackups(dir);
  const memory = { free: os.freemem(), total: os.totalmem(), site: process.memoryUsage().rss };
  const count = (sql) => db.prepare(sql).get().n;
  const storage = offsiteConfig();
  const checks = systemChecks({
    disk,
    backups,
    frequency: req.site.backupFrequency,
    offsite: offsiteStatus(db),
    storage,
    offsiteEmail: req.site.offsiteBackupEmail,
    encrypted: Boolean(encryptionKey()),
    emailConfigured: Boolean(notify.mailer && notify.mailer.configured),
    memory,
    now,
  });
  res.render('admin/system', {
    title: 'System',
    checks,
    version: VERSION,
    startedAt: new Date(now.getTime() - process.uptime() * 1000),
    uptimeHours: process.uptime() / 3600,
    server: {
      os: `${os.type()} ${os.release()}`,
      node: process.version,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      now: now.toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }),
      pushConfigured: Boolean(notify.push && notify.push.configured),
    },
    database: dbFile ? { file: dbFile, size: fileBytes(dbFile) + fileBytes(`${dbFile}-wal`) } : null,
    backupTotal: backups.reduce((sum, b) => sum + b.size, 0),
    backupCount: backups.length,
    counts: {
      competitions: count('SELECT COUNT(*) AS n FROM competitions'),
      clubs: count('SELECT COUNT(*) AS n FROM clubs'),
      athletes: count('SELECT COUNT(*) AS n FROM fighters WHERE archived_at IS NULL'),
      accounts: count('SELECT COUNT(*) AS n FROM users'),
      sessions: db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE expires_at > ?').get(Date.now()).n,
    },
  });
});

module.exports = router;
module.exports.systemChecks = systemChecks;
