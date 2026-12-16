// Every logged-in user's own account: details, email, password and, for
// coaches, their club.
const express = require('express');
const bcrypt = require('bcryptjs');
const rateLimit = require('express-rate-limit');
const { applyToClub, deleteCoachAccount, PASSWORD_COST } = require('../services');
const { notifyAdminsOfApplication, notifyAccountChange, sendEmailConfirmation, notifyAccountDeleted, personByEmail, EMAIL_KINDS } = require('../notifications');
const { newSecret, verifyCode, otpauthUrl, groupSecret, newRecoveryCodes, hashRecoveryCode } = require('../totp');
const { clean, passwordError, wrap, homeFor, mustConfirmEmail } = require('./helpers');
const { listSessions, endSessions, deviceText, createEmailConfirmation } = require('../logins');

const router = express.Router();

router.use((req, res, next) => {
  if (req.user) return next();
  req.flash('error', 'Please log in to continue.');
  return res.redirect('/login');
});

// Wrong current passwords count against this, so it can't be used to guess one.
const passwordCheckLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  handler: (req, res) => {
    res.status(429).render('error', {
      title: 'Too many attempts',
      message: 'Too many attempts. Please wait 15 minutes and try again.',
    });
  },
});

// The email kinds this person's role receives.
const kindsFor = (role) => Object.entries(EMAIL_KINDS).filter(([, kind]) => kind.roles.includes(role));

function render(req, res, status = 200, errors = {}, values = {}, extra = {}) {
  const { db } = req.app.locals;
  const user = db.prepare('SELECT id, email, account_name, full_name, phone, role, club_id, theme, email_opt_out, must_change_password, totp_secret IS NOT NULL AS two_step, totp_recovery FROM users WHERE id = ?').get(req.user.id);
  const setupSecret = !user.two_step && req.session.totpSetup;
  const pending =
    db
      .prepare(
        `SELECT a.id, c.name AS club FROM club_applications a JOIN clubs c ON c.id = a.club_id
         WHERE a.user_id = ? AND a.status = 'pending'`
      )
      .get(user.id) || null;
  return res.status(status).render('account', {
    title: 'My account',
    account: user,
    clubName: user.club_id ? db.prepare('SELECT name FROM clubs WHERE id = ?').get(user.club_id).name : null,
    pending,
    clubs: db.prepare('SELECT id, name, country FROM clubs ORDER BY name').all(),
    errors,
    values,
    emailChoices: kindsFor(user.role),
    optedOut: JSON.parse(user.email_opt_out),
    recoveryLeft: JSON.parse(user.totp_recovery).length,
    twoStepSetup: setupSecret
      ? { key: groupSecret(setupSecret), link: otpauthUrl(setupSecret, user.email, req.site.siteName) }
      : null,
    recoveryCodes: null,
    // A shared station's logins are the admins' to end (a new password does).
    sessions: user.email ? listSessions(db, user.id, user.role, req.sessionID).map((s) => ({ ...s, name: deviceText(s.device, req.t) })) : [],
    when: (ms) => new Date(ms).toLocaleString(res.locals.locale, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }),
    confirmFirst: mustConfirmEmail(req),
    ...extra,
  });
}

// Fails when the current password is wrong. Resolves to true when it's right.
async function checkCurrentPassword(req, password) {
  const { password_hash: hash } = req.app.locals.db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
  return bcrypt.compare(typeof password === 'string' ? password : '', hash);
}

router.get('/', (req, res) => render(req, res));

// A shared station account (an official with no email) is set up by the admins: its
// details, password and two-step login can't be changed from the station.
router.post(/^\/(details|email|password|two-step|devices|confirm-email)/, (req, res, next) => {
  if (req.user.email) return next();
  return res.status(403).render('error', { title: 'Not allowed', message: 'This station account is managed by the organisers. Ask an admin to change it.' });
});

router.post('/details', (req, res) => {
  const fullName = clean(req.body.full_name);
  const phone = clean(req.body.phone, 40);
  const errors = {};
  if (!fullName) errors.details = 'Enter your name.';
  else if (req.user.role === 'coach' && !phone) errors.details = 'Enter a contact number.';
  if (errors.details) return render(req, res, 400, errors, { full_name: fullName, phone });

  req.app.locals.db.prepare('UPDATE users SET full_name = ?, phone = ? WHERE id = ?').run(fullName, phone, req.user.id);
  req.logActivity('account.updated', 'Updated their name or contact number');
  req.flash('success', 'Details saved.');
  return res.redirect('/account');
});

router.post(
  '/email',
  passwordCheckLimiter,
  wrap(async (req, res) => {
    const { db, notify } = req.app.locals;
    const email = clean(req.body.email).toLowerCase();
    const values = { email };
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return render(req, res, 400, { email: 'Enter a valid email address.' }, values);
    if (email === req.user.email.toLowerCase()) return render(req, res, 400, { email: 'That is already your email.' }, values);
    if (db.prepare('SELECT 1 FROM users WHERE email = ? AND id != ?').get(email, req.user.id)) {
      return render(req, res, 400, { email: 'An account with this email already exists.' }, values);
    }
    if (!(await checkCurrentPassword(req, req.body.current_password))) {
      return render(req, res, 401, { email: 'Your current password is incorrect.' }, values);
    }

    const oldEmail = req.user.email;
    // A coach's new address needs confirming too, or signing up with one's own and then
    // changing it would get round that.
    const unconfirmed = req.user.role === 'coach' && !req.user.club_admin && Boolean(notify.mailer.configured);
    db.prepare('UPDATE users SET email = ?, email_unconfirmed = ? WHERE id = ?').run(email, unconfirmed ? 1 : 0, req.user.id);
    if (unconfirmed) sendEmailConfirmation(notify, email, createEmailConfirmation(db, req.user.id, { force: true }));
    req.logActivity('account.email_changed', `Changed their email from ${oldEmail} to ${email}`);
    // Tells the old address, so someone who took over the account can't hide it.
    notifyAccountChange(notify, oldEmail, (t) => t('The email address for your account was changed to {email}.', { email }));
    req.flash('success', req.t('Email changed. Use {email} to log in from now on.', { email }));
    return res.redirect('/account');
  })
);

router.post(
  '/password',
  passwordCheckLimiter,
  wrap(async (req, res) => {
    const { db, notify } = req.app.locals;
    const password = typeof req.body.new_password === 'string' ? req.body.new_password : '';
    const problem =
      passwordError(password, [req.user.full_name, req.user.email]) || (password !== req.body.confirm_password ? 'The new passwords do not match.' : null)
      || (password === req.body.current_password ? 'Choose a new password, different from your current one.' : null);
    if (problem) return render(req, res, 400, { password: problem });
    if (!(await checkCurrentPassword(req, req.body.current_password))) {
      return render(req, res, 401, { password: 'Your current password is incorrect.' });
    }

    const hash = await bcrypt.hash(password, PASSWORD_COST);
    db.transaction(() => {
      db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0, temp_password_expires_at = NULL WHERE id = ?').run(hash, req.user.id);
      // Logs out every other device, in case the old password was known to someone.
      db.prepare("DELETE FROM sessions WHERE json_extract(sess, '$.userId') = ? AND sid != ?").run(req.user.id, req.sessionID);
      db.prepare('DELETE FROM password_resets WHERE user_id = ?').run(req.user.id);
    })();
    req.logActivity('account.password_changed', 'Changed their password');
    notifyAccountChange(notify, req.user.email, 'The password for your account was changed.');
    req.flash('success', 'Password changed. Any other devices have been logged out.');
    // A first password (after a one-time one) goes straight on to the account's own start page.
    return res.redirect(req.user.must_change_password ? homeFor(req.user) : '/account');
  })
);

// The theme follows the account onto every device. The top bar's theme button
// posts here in the background (ajax=1), and the Appearance form without JavaScript.
router.post('/theme', (req, res) => {
  const theme = ['auto', 'dark', 'light'].includes(req.body.theme) ? req.body.theme : 'auto';
  req.app.locals.db.prepare('UPDATE users SET theme = ? WHERE id = ?').run(theme, req.user.id);
  if (req.body.ajax === '1') return res.status(204).end();
  req.flash('success', 'Theme saved.');
  return res.redirect('/account#appearance');
});

router.post('/emails', (req, res) => {
  const chosen = new Set([].concat(req.body.kind || []));
  const optOut = kindsFor(req.user.role).map(([key]) => key).filter((key) => !chosen.has(key));
  req.app.locals.db.prepare('UPDATE users SET email_opt_out = ? WHERE id = ?').run(JSON.stringify(optOut), req.user.id);
  req.logActivity('account.emails', 'Changed which emails they get');
  req.flash('success', 'Notifications saved.');
  return res.redirect('/account#emails');
});

// Sends the confirmation link again.
router.post('/confirm-email', (req, res) => {
  const { db, notify } = req.app.locals;
  if (mustConfirmEmail(req)) {
    const token = createEmailConfirmation(db, req.user.id);
    if (token) sendEmailConfirmation(notify, req.user.email, token);
    req.flash(token ? 'success' : 'info', token
      ? req.t('Sent to {email}. Open the link in it to confirm your email.', { email: req.user.email })
      : 'An email was sent less than a minute ago. Check your inbox and spam folder first.');
  }
  return res.redirect(req.user.club_id ? '/account#email' : '/coach');
});

// Logs out one other device (its key), or all of them.
router.post('/devices/logout', (req, res) => {
  const key = clean(req.body.key, 64);
  const ended = endSessions(req.app.locals.db, req.user.id, req.sessionID, key || null);
  if (ended > 0) req.logActivity('account.devices_logged_out', key ? 'Logged out another device' : 'Logged out all their other devices');
  req.flash('success', key ? 'That device has been logged out.' : 'All your other devices have been logged out.');
  return res.redirect('/account#devices');
});

// Two-step login: a new key is kept in the session until a code from it is
// entered, so a mistyped key never locks anyone out.
// Asks for the password, or someone at an unlocked computer could turn it on with their own
// phone and lock the person out.
router.post('/two-step/start', passwordCheckLimiter, wrap(async (req, res) => {
  if (req.user.two_step) return res.redirect('/account#two-step');
  if (!(await checkCurrentPassword(req, req.body.current_password))) {
    return render(req, res, 401, { twoStep: 'Your current password is incorrect.' });
  }
  req.session.totpSetup = newSecret();
  return res.redirect('/account#two-step');
}));

router.post('/two-step/confirm', (req, res) => {
  const { db, notify } = req.app.locals;
  const secret = req.session.totpSetup;
  if (req.user.two_step || !secret) return res.redirect('/account#two-step');
  if (!verifyCode(secret, req.body.code)) {
    return render(req, res, 400, { twoStep: 'That code didn\'t match. Check the key was typed correctly and the phone\'s clock is right, then try the newest code.' });
  }
  const codes = newRecoveryCodes();
  db.prepare('UPDATE users SET totp_secret = ?, totp_recovery = ? WHERE id = ?').run(secret, JSON.stringify(codes.map(hashRecoveryCode)), req.user.id);
  delete req.session.totpSetup;
  req.user.two_step = 1;
  res.locals.user = req.user;
  req.logActivity('account.two_step_on', 'Turned on two-step login');
  notifyAccountChange(notify, req.user.email, 'Two-step login was turned on for your account.');
  // Shown this once only; just their hashes are kept.
  return render(req, res, 200, {}, {}, { recoveryCodes: codes });
});

router.post('/two-step/off', passwordCheckLimiter, wrap(async (req, res) => {
  const { db, notify } = req.app.locals;
  if (!req.user.two_step) return res.redirect('/account#two-step');
  if (!(await checkCurrentPassword(req, req.body.current_password))) {
    return render(req, res, 401, { twoStep: 'Your current password is incorrect.' });
  }
  db.prepare("UPDATE users SET totp_secret = NULL, totp_recovery = '[]' WHERE id = ?").run(req.user.id);
  req.logActivity('account.two_step_off', 'Turned off two-step login');
  notifyAccountChange(notify, req.user.email, 'Two-step login was turned off for your account.');
  req.flash('success', 'Two-step login is off. You log in with your password alone.');
  return res.redirect('/account#two-step');
}));

function requireCoach(req, res, next) {
  if (req.user.role === 'coach') return next();
  return res.status(403).render('error', { title: 'Not allowed', message: 'Only coaches belong to a club.' });
}

router.post('/club', requireCoach, (req, res) => {
  const { db, notify } = req.app.locals;
  if (mustConfirmEmail(req)) return render(req, res, 400, { club: 'Confirm your email first.' });
  const clubId = Number(req.body.club_id);
  const result = applyToClub(db, req.user.id, clubId);
  if (!result.ok) return render(req, res, 400, { club: result.error });
  const club = db.prepare('SELECT name FROM clubs WHERE id = ?').get(clubId);
  req.logActivity(
    'coach.applied',
    req.user.club_id ? `Asked to move from ${req.user.club_name} to ${club.name}` : `Applied to join ${club.name}`
  );
  notifyAdminsOfApplication(notify, req.user.id, clubId);
  req.flash('success', `${req.t('Request sent. The club or an admin will review it.')}${req.user.club_id ? ` ${req.t('You stay in {club} until then.', { club: req.user.club_name })}` : ''}`);
  return res.redirect('/account');
});

router.post('/club/withdraw', requireCoach, (req, res) => {
  const { changes } = req.app.locals.db
    .prepare("DELETE FROM club_applications WHERE user_id = ? AND status = 'pending'")
    .run(req.user.id);
  if (changes > 0) {
    req.logActivity('coach.withdrew', 'Withdrew their club request');
    req.flash('success', 'Request withdrawn.');
  }
  return res.redirect('/account');
});

// The club keeps its athletes and registrations.
router.post('/club/leave', requireCoach, (req, res) => {
  const { db } = req.app.locals;
  if (!req.user.club_id || req.user.club_admin) return res.redirect('/account');
  db.transaction(() => {
    db.prepare('UPDATE users SET club_id = NULL WHERE id = ?').run(req.user.id);
    db.prepare(
      "UPDATE club_applications SET status = 'removed', reviewed_at = datetime('now') WHERE user_id = ? AND status = 'approved'"
    ).run(req.user.id);
  })();
  req.logActivity('coach.left', `Left ${req.user.club_name}`);
  req.flash('success', req.t('You left {club}. Its athletes stay with the club.', { club: req.user.club_name }));
  return res.redirect('/account');
});

// A coach deletes their own account (PDPA). The club keeps its athletes and entries,
// as when an admin deletes it; a club's own account stays with the club.
router.post(
  '/delete',
  requireCoach,
  passwordCheckLimiter,
  wrap(async (req, res) => {
    const { db, notify } = req.app.locals;
    if (req.user.club_admin) return res.redirect('/account');
    if (!(await checkCurrentPassword(req, req.body.current_password))) {
      return render(req, res, 401, { delete: 'Your current password is incorrect.' });
    }
    const person = personByEmail(db, req.user.email);
    req.logActivity('account.deleted', `Deleted their own coach account${req.user.club_name ? `, coach of ${req.user.club_name}` : ''}`);
    db.transaction(() => {
      deleteCoachAccount(db, req.user.id);
      db.prepare("DELETE FROM sessions WHERE json_extract(sess, '$.userId') = ? AND sid != ?").run(req.user.id, req.sessionID);
    })();
    notifyAccountDeleted(notify, person);
    delete req.session.userId;
    req.flash('success', 'Your account was deleted.');
    return res.redirect('/');
  })
);

module.exports = router;
