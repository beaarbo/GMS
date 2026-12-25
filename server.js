require('dotenv').config();

const { openDb } = require('./src/db');
const { createApp } = require('./src/app');
const { createMailer } = require('./src/mailer');
const { createPush } = require('./src/push');
const { domainTakesMail } = require('./src/emailCheck');
const { ensureAdmin, cleanUpDocuments, cleanUpOldAthletes, cleanUpActivityLog } = require('./src/services');
const { sendDeadlineReminders, sendClubAccountReminders } = require('./src/notifications');
const { sendOffsite, offsiteConfig, encryptionKey } = require('./src/offsite');
const { defaultBackupDir, runDailyBackup, restoreBackup, takeScheduledRestore, DEFAULT_KEEP } = require('./src/backups');
const { loadSettings, applyTimeZone, backupKeep } = require('./src/settings');
const { passwordError } = require('./src/passwords');
const { cleanUpLogins } = require('./src/logins');

const PLACEHOLDER = /^replace-with/;
const REMINDER_CHECK_MS = 3600000;
const BACKUP_CHECK_MS = 3600000;

function required(name) {
  const value = process.env[name];
  if (!value || PLACEHOLDER.test(value)) {
    console.error(`Missing environment variable ${name}. See .env.example.`);
    process.exit(1);
  }
  return value;
}

// "Production", " production" and the like all count, so a stray capital or space
// can't quietly switch off secure cookies and the start-up checks.
function isProduction(value) {
  return String(value || '').trim().toLowerCase() === 'production';
}

// Behind a host's proxy (Railway, Render, Fly), req.ip must come from the
// proxy's X-Forwarded-For header, or every visitor shares one rate limit.
// TRUST_PROXY overrides: a hop count, or "false" to turn it off.
function trustProxySetting(production) {
  const value = String(process.env.TRUST_PROXY || '').trim().toLowerCase();
  if (value === 'false' || value === '0') return false;
  if (/^\d+$/.test(value)) return Number(value);
  if (value === 'true') return 1;
  if (process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_ENVIRONMENT_NAME) return 1;
  // Elsewhere the proxy (a Cloudflare Tunnel) runs on this machine: only its own connections may
  // say who the visitor is, so one that reaches the port from the network can't fake its address.
  return production ? 'loopback' : false;
}

async function main() {
  const production = isProduction(process.env.NODE_ENV);
  const trustProxy = trustProxySetting(production);
  console.log(`Starting in ${production ? 'production' : 'development'} mode${trustProxy ? ', behind a proxy' : ''}.`);
  if (!production && process.env.RAILWAY_ENVIRONMENT) {
    console.warn(`NODE_ENV is "${process.env.NODE_ENV || ''}", not "production". Set NODE_ENV=production on Railway, or login cookies aren't marked secure.`);
  }
  const sessionSecret = production ? required('SESSION_SECRET') : process.env.SESSION_SECRET || 'local-development-only';
  if (production && sessionSecret.length < 32) {
    console.error('SESSION_SECRET must be at least 32 characters.');
    process.exit(1);
  }

  const port = Number(process.env.PORT) || 3000;
  const publicUrl = production ? required('PUBLIC_URL') : process.env.PUBLIC_URL || `http://localhost:${port}`;

  const databasePath = process.env.DATABASE_PATH || './data/gms.sqlite';

  // A snapshot each day beside the database. How many to keep is on the Settings
  // page; BACKUP_KEEP_DAYS is only the starting value until that is saved.
  const keepDays = Number(process.env.BACKUP_KEEP_DAYS);
  const backups = {
    dir: process.env.BACKUP_DIR || defaultBackupDir(databasePath),
    keep: { ...DEFAULT_KEEP, daily: Number.isInteger(keepDays) && keepDays > 0 ? keepDays : DEFAULT_KEEP.daily },
  };

  // RESTORE_BACKUP=<backup file name> swaps that backup in before the database opens.
  if (process.env.RESTORE_BACKUP) {
    const result = await restoreBackup(databasePath, backups.dir, process.env.RESTORE_BACKUP.trim());
    if (result.restored) {
      console.log(`Restored ${process.env.RESTORE_BACKUP}. The database from before is saved as ${result.safety || '(there was none)'}. Remove RESTORE_BACKUP now.`);
    } else {
      console.warn(`RESTORE_BACKUP ignored: ${result.reason}`);
    }
  }

  // A restore chosen on the Backups page: the page restarts the server, and it happens here.
  const scheduled = takeScheduledRestore(backups.dir);
  if (scheduled) {
    const result = await restoreBackup(databasePath, backups.dir, scheduled, { once: false });
    if (result.restored) console.log(`Restored ${scheduled} from the Backups page. The database from before is saved as ${result.safety || '(there was none)'}.`);
    else console.warn(`The restore chosen on the Backups page didn't happen: ${result.reason}`);
  }

  const db = openDb(databasePath);
  // The Settings page's time zone, if one is saved, replaces the server's TZ.
  applyTimeZone(loadSettings(db).timeZone);

  const adminExists = db.prepare("SELECT 1 FROM users WHERE role = 'admin' LIMIT 1").get();
  if (!adminExists) {
    const email = required('ADMIN_EMAIL').toLowerCase();
    const password = required('ADMIN_PASSWORD');
    const problem = passwordError(password, [email]);
    if (problem) {
      console.error(`ADMIN_PASSWORD: ${problem}`);
      process.exit(1);
    }
    await ensureAdmin(db, email, password);
    console.log(`Created admin account ${email}.`);
  }

  const mailer = createMailer({
    host: process.env.SMTP_HOST,
    port: process.env.SMTP_PORT,
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
    from: process.env.MAIL_FROM,
    brevoApiKey: process.env.BREVO_API_KEY,
    resendApiKey: process.env.RESEND_API_KEY,
    production,
    senderName: () => loadSettings(db).senderName,
  });
  if (!mailer.configured) {
    console.warn('Email is not set up (no BREVO_API_KEY, RESEND_API_KEY or SMTP_HOST), so no emails will be sent. Password reset will not work without it.');
  } else {
    const { provider, host } = mailer.details();
    console.log(`Email is sent through ${provider || `SMTP (${host})`}.`);
  }
  // Phone notifications need a VAPID key pair: node scripts/vapid-keys.js makes one.
  const push = createPush({ publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY, subject: process.env.VAPID_SUBJECT || publicUrl });
  console.log(push.configured ? 'Phone notifications are on (VAPID keys set).' : 'Phone notifications are off: set VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY to turn them on.');
  const storage = offsiteConfig();
  console.log(storage ? `Scheduled backups are copied to ${storage.endpoint}, bucket ${storage.bucket}.` : 'Off-site backup storage is not set up (OFFSITE_S3_*), so scheduled backups only go off-site by email, if set.');
  console.log(encryptionKey() ? 'Off-site backup copies are encrypted (BACKUP_ENCRYPTION_KEY).' : 'Off-site backup copies are not encrypted: set BACKUP_ENCRYPTION_KEY to encrypt them.');

  const checkBackups = () => {
    runDailyBackup(db, backups.dir, { keep: backupKeep(db, backups.keep), frequency: loadSettings(db).backupFrequency })
      .then(async (made) => {
        if (!made) return;
        console.log(`Scheduled backup saved: ${made.name}`);
        const sent = await sendOffsite({ db, mailer, publicUrl }, backups.dir, made);
        if (sent.ok) console.log(`Backup sent off-site (${sent.via}): ${made.name}`);
        else console.warn(`Backup not sent off-site: ${sent.error}`);
      })
      .catch((error) => console.error('Daily backup failed:', error.message));
  };
  checkBackups();
  setInterval(checkBackups, BACKUP_CHECK_MS).unref();

  const checkReminders = () => {
    sendDeadlineReminders({ db, mailer, publicUrl }).catch((error) => console.error('Deadline reminders failed:', error.message));
    sendClubAccountReminders({ db, mailer, publicUrl }).catch((error) => console.error('Club account reminders failed:', error.message));
    // Old athlete documents go once the Settings page sets how long to keep them.
    const site = loadSettings(db);
    const days = site.documentRetentionDays;
    const removed = days ? cleanUpDocuments(db, days) : 0;
    if (removed > 0) console.log(`Deleted ${removed} athlete document(s) older than ${days} days.`);
    // PDPA time limits from Settings: athletes nobody has entered for years, and old log entries.
    const gone = site.athleteRetentionYears ? cleanUpOldAthletes(db, site.athleteRetentionYears) : 0;
    if (gone > 0) console.log(`Archived or deleted ${gone} athlete(s) not entered for ${site.athleteRetentionYears} years.`);
    const logs = site.logRetentionMonths ? cleanUpActivityLog(db, site.logRetentionMonths) : 0;
    if (logs > 0) console.log(`Deleted ${logs} activity log entries older than ${site.logRetentionMonths} months.`);
    // Housekeeping: expired logins, old devices and wrong-password counts, and SQLite's own query planning statistics.
    cleanUpLogins(db);
    db.pragma('optimize');
  };
  checkReminders();
  setInterval(checkReminders, REMINDER_CHECK_MS).unref();

  // The Backups page's Restore ends the process so the backup is swapped in at the next start.
  // Exit code 1 so hosts that restart only on failure (Railway's default) start it again.
  const restart = () => setTimeout(() => {
    console.log('Restarting to restore a backup.');
    db.close();
    process.exit(1);
  }, 500);

  createApp({
    db, sessionSecret, production, mailer, push, publicUrl, backups, trustProxy, restart,
    domainTakesMail: production ? (domain) => domainTakesMail(domain) : undefined,
  }).listen(port, () => {
    console.log(`Game Management System running on http://localhost:${port}`);
  });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
