const express = require('express');
const bcrypt = require('bcryptjs');
const rateLimit = require('express-rate-limit');
const { officialExpired, createCoachAccount, createPasswordReset, findPasswordReset, completePasswordReset, PASSWORD_COST, loginQrUser, stationPath } = require('../services');
const { sendPasswordReset, sendEmailConfirmation, notifyNewDevice, notifyAccountExists } = require('../notifications');
const { logActivity } = require('../activity');
const { clean, wrap, emailError, homeFor, afterLogin, passwordError } = require('./helpers');
const { codeStep, hashRecoveryCode } = require('../totp');
const {
  attemptKey, takeAttempt, forgiveAttempt, clearAttempts, isBackground,
  DEVICE_COOKIE, DEVICE_DAYS, readDevice, deviceText, knowsDevice, rememberDevice, otherLogins, endOtherLogins,
  createEmailConfirmation, findEmailConfirmation, confirmEmail,
} = require('../logins');
const { readCookie } = require('../i18n');
const crypto = require('crypto');

// How long the code page waits after the password was right.
const TWO_STEP_WINDOW_MS = 5 * 60 * 1000;

const router = express.Router();

// Compared against when an email is unknown, so response time doesn't reveal which emails exist.
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', PASSWORD_COST);

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  // Roomy, since a whole hall can share one connection: each account has its own, stricter
  // waits after wrong passwords (takeAttempt in src/logins.js).
  limit: 100,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  // Only failures count, so coaches sharing venue Wi-Fi don't lock each other out.
  skipSuccessfulRequests: true,
  skip: (req) => req.method !== 'POST',
  handler: (req, res) => {
    res.status(429).render('error', {
      title: 'Too many attempts',
      message: 'Too many attempts from this connection. Please wait 15 minutes and try again.',
    });
  },
});

const EXPIRED = 'This account has expired: the competitions it was made for have ended. Ask the organiser to renew it.';

// A fresh session, never one the browser already had. Adding an account (Add another account)
// keeps the ones logged in here, the code page included; any other login replaces them.
function freshSession(req, callback) {
  const { db } = req.app.locals;
  const adding = Boolean((req.user && req.body && req.body.add) || req.session.twoStep);
  if (!adding) {
    endOtherLogins(db, req.session, req.sessionID);
    return req.session.regenerate(callback);
  }
  const accounts = [...(req.user ? [req.sessionID] : []), ...otherLogins(db, req.session, req.sessionID).map((o) => o.sid)];
  const start = (error) => {
    if (error) return callback(error);
    req.sessionStore.generate(req);
    if (accounts.length > 0) req.session.accounts = accounts;
    return callback();
  };
  return req.user ? start() : req.session.destroy(start);
}

// Logs the person in: a fresh session with when it began (src/logins.js ends it when idle
// or a day old), the login on record, and an email to an admin whose device is new.
function startSession(req, res, user, callback, { record = true } = {}) {
  const { returnTo } = req.session;
  freshSession(req, (error) => {
    if (error) return callback(error);
    const { db, notify, production } = req.app.locals;
    const device = readDevice(req.get('user-agent'));
    const now = Date.now();
    Object.assign(req.session, { userId: user.id, loginAt: now, seenAt: now, device });
    if (returnTo) req.session.returnTo = returnTo;
    // Adding an account that's already here replaces its older login.
    otherLogins(db, req.session, req.sessionID).filter((o) => o.user.id === user.id).forEach((o) => db.prepare('DELETE FROM sessions WHERE sid = ?').run(o.sid));

    db.prepare("UPDATE users SET last_login_at = datetime('now') WHERE id = ?").run(user.id);
    clearAttempts(db, attemptKey(user));
    const token = deviceToken(req) || crypto.randomBytes(32).toString('hex');
    res.cookie(DEVICE_COOKIE, token, { httpOnly: true, sameSite: 'lax', secure: Boolean(production), maxAge: DEVICE_DAYS * 24 * 3600 * 1000 });
    const isNew = rememberDevice(db, user.id, token);
    if (record) logActivity(db, { user, action: 'login.ok', summary: `Logged in (${deviceText(device)})` });
    if (isNew && user.role === 'admin' && user.email) notifyNewDevice(notify, user.email, device);
    return req.session.save(callback);
  });
}

function deviceToken(req) {
  const token = readCookie(req.headers.cookie, DEVICE_COOKIE);
  return /^[a-f0-9]{64}$/.test(token || '') ? token : null;
}

// Counts this try against the account, and returns what to tell them if it must wait. A
// device that has logged in to the account before skips the wait, so someone else's wrong
// guesses can't keep the owner out; the connection's own limit still holds.
// The two-step code page passes knownSkips false: whoever reaches it has the password, and a
// known device must not let them guess codes without waiting.
function mustWait(req, user, typed, { knownSkips = true } = {}) {
  const { db } = req.app.locals;
  const wait = takeAttempt(db, attemptKey(user, typed));
  if (wait === 0 || (knownSkips && user && knowsDevice(db, user.id, deviceToken(req)))) return null;
  const minutes = Math.ceil(wait / 60000);
  return minutes === 1
    ? req.t('Too many wrong tries for this account. Wait 1 minute, then try again.')
    : req.t('Too many wrong tries for this account. Wait {n} minutes, then try again.', { n: minutes });
}

// Only for real accounts, and never what was typed: it might be a password.
function logFailedLogin(req, user, what) {
  if (user) logActivity(req.app.locals.db, { action: 'login.failed', summary: `${what} for ${user.full_name || user.email || user.account_name} (${deviceText(readDevice(req.get('user-agent')))})` });
}

const ENDED = {
  idle: 'You were logged out because the site hadn\'t been used for a while. Log in to carry on.',
  day: 'You were logged out because you\'d been logged in for a day. Log in to carry on.',
};

router.get('/login', (req, res) => {
  if (req.user && !req.query.add) return res.redirect(homeFor(req.user));
  const notice = ENDED[req.session.ended] || null;
  if (notice && !isBackground(req)) delete req.session.ended;
  return res.render('login', { title: 'Log in', email: '', error: null, notice });
});

// Another account already logged in here, without its password. Only ones this browser logged
// in to itself are in its session, and each still ends at its own limits.
router.post('/login/switch', (req, res, next) => {
  const { db } = req.app.locals;
  const others = otherLogins(db, req.session, req.sessionID);
  const target = others.find((o) => o.user.id === Number(req.body.account));
  if (!target) {
    req.flash('error', 'That account is no longer logged in here. Log in to it again.');
    return res.redirect(req.user ? '/login?add=1' : '/login');
  }
  const accounts = [...(req.user ? [req.sessionID] : []), ...others.map((o) => o.sid)];
  return req.sessionStore.get(target.sid, (error, saved) => {
    if (error || !saved) return next(error || new Error('The login to switch to has ended.'));
    req.sessionID = target.sid;
    req.sessionStore.createSession(req, saved);
    Object.assign(req.session, { accounts, seenAt: Date.now() });
    return req.session.save((saveError) => (saveError ? next(saveError) : res.redirect(afterLogin(req, target.user))));
  });
});

router.post(
  '/login',
  authLimiter,
  wrap(async (req, res, next) => {
    const email = clean(req.body.email).toLowerCase();
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    // Coaches and admins log in by email; official station accounts by their account name.
    const user = req.app.locals.db
      .prepare("SELECT * FROM users WHERE email = ? OR (role = 'official' AND account_name = ? COLLATE NOCASE)")
      .get(email, clean(req.body.email, 60));
    const wait = mustWait(req, user, email);
    if (wait) return res.status(429).render('login', { title: 'Log in', email: clean(req.body.email, 200), error: wait });
    const valid = await bcrypt.compare(password, user ? user.password_hash : DUMMY_HASH);

    if (!user || !valid) {
      logFailedLogin(req, user, 'Wrong password');
      return res.status(401).render('login', { title: 'Log in', email: clean(req.body.email, 200), error: 'Incorrect email, account name or password.' });
    }
    if (officialExpired(req.app.locals.db, user)) {
      return res.status(403).render('login', { title: 'Log in', email: clean(req.body.email, 200), error: EXPIRED });
    }
    if (user.must_change_password && user.temp_password_expires_at && user.temp_password_expires_at < Date.now()) {
      return res.status(403).render('login', { title: 'Log in', email: clean(req.body.email, 200), error: 'That one-time password has expired. Use "Forgot your password?" below to choose your own.' });
    }
    if (user.totp_secret) {
      forgiveAttempt(req.app.locals.db, attemptKey(user));
      // Not logged in yet: the code page finishes it.
      const { returnTo } = req.session;
      return freshSession(req, (error) => {
        if (error) return next(error);
        req.session.twoStep = { userId: user.id, at: Date.now() };
        if (returnTo) req.session.returnTo = returnTo;
        return req.session.save((saveError) => (saveError ? next(saveError) : res.redirect('/login/code')));
      });
    }
    return startSession(req, res, user, (error) => (error ? next(error) : res.redirect(afterLogin(req, user))));
  })
);

// An official station's login QR: logs straight in and opens the station. Only the QR's
// hash is stored, so a cancelled or replaced QR finds no account.
router.get('/login/qr/:token', (req, res, next) => {
  const { db } = req.app.locals;
  const user = loginQrUser(db, req.params.token);
  if (user && officialExpired(db, user)) return res.status(403).render('login', { title: 'Log in', email: '', error: EXPIRED });
  if (!user) {
    return res.status(401).render('login', {
      title: 'Log in',
      email: '',
      error: 'This login QR doesn\'t work any more: it was cancelled or replaced. Ask the organiser for the new one, or log in with the account name and password.',
    });
  }
  return startSession(req, res, user, (error) => {
    if (error) return next(error);
    logActivity(db, { user, action: 'account.qr_login', summary: `${user.account_name || user.full_name} logged in with its login QR` });
    return req.session.save((saveError) => (saveError ? next(saveError) : res.redirect(stationPath(db, user))));
  }, { record: false });
});

function pendingTwoStep(req) {
  const pending = req.session.twoStep;
  return pending && Date.now() - pending.at < TWO_STEP_WINDOW_MS ? pending : null;
}

router.get('/login/code', (req, res) => {
  if (!pendingTwoStep(req)) return res.redirect('/login');
  return res.render('login_code', { title: 'Two-step login', error: null });
});

// Takes the authenticator's six digits or one of the recovery codes, which then stops working.
router.post('/login/code', authLimiter, (req, res, next) => {
  const pending = pendingTwoStep(req);
  if (!pending) {
    req.flash('error', 'That took too long. Please log in again.');
    return res.redirect('/login');
  }
  const { db } = req.app.locals;
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(pending.userId);
  const wait = mustWait(req, user, '', { knownSkips: false });
  if (wait) return res.status(429).render('login_code', { title: 'Two-step login', error: wait });
  const code = clean(req.body.code, 20);
  // Each code works once: a step at or before the last one used is refused.
  const step = user && user.totp_secret ? codeStep(user.totp_secret, code) : null;
  let ok = step !== null && step > (user.totp_last_step ?? -1);
  if (ok) db.prepare('UPDATE users SET totp_last_step = ? WHERE id = ?').run(step, user.id);
  if (user && !ok && /[a-f0-9]{5}-?[a-f0-9]{5}/i.test(code)) {
    const hashes = JSON.parse(user.totp_recovery);
    const left = hashes.filter((hash) => hash !== hashRecoveryCode(code));
    if (left.length < hashes.length) {
      db.prepare('UPDATE users SET totp_recovery = ? WHERE id = ?').run(JSON.stringify(left), user.id);
      logActivity(db, { user, action: 'account.recovery_code', summary: `Logged in with a recovery code (${left.length} left)` });
      req.flash('info', req.t('You used a recovery code. {n} left. If you lost your phone, turn two-step login off and on again on My account for new ones.', { n: left.length }));
      ok = true;
    }
  }
  if (!ok) {
    logFailedLogin(req, user, 'Wrong two-step code');
    return res.status(401).render('login_code', { title: 'Two-step login', error: 'That code is not right. Use the newest code from your authenticator app.' });
  }
  return startSession(req, res, user, (error) => (error ? next(error) : res.redirect(afterLogin(req, user))));
});

// Sign-up can be closed on the Settings page; admins then add coaches themselves.
function signupOpen(req, res, next) {
  if (req.site.coachSignup) return next();
  return res.status(403).render('error', {
    title: 'Sign-up is closed',
    message: `Coach accounts are made by the organiser.${req.site.contactEmail ? ` Ask them at ${req.site.contactEmail}.` : ' Ask them for one.'}`,
  });
}

// One "you already have an account" email per address an hour, however often it's typed.
const EXISTS_NOTICE_MS = 60 * 60 * 1000;
const existsNoticeSent = new Map();

router.get('/register', signupOpen, (req, res) => {
  if (req.user) return res.redirect(homeFor(req.user));
  return res.render('register', { title: 'Create a coach account', values: {}, errors: [] });
});

router.post(
  '/register',
  signupOpen,
  authLimiter,
  wrap(async (req, res, next) => {
    const { db, notify } = req.app.locals;
    const values = {
      full_name: clean(req.body.full_name),
      phone: clean(req.body.phone, 40),
      email: clean(req.body.email).toLowerCase(),
    };
    const password = typeof req.body.password === 'string' ? req.body.password : '';

    const errors = [];
    if (!values.full_name) errors.push('Enter your full name.');
    if (!values.phone) errors.push('Enter a contact number.');
    const badEmail = await emailError(req, values.email);
    if (badEmail) errors.push(badEmail);
    const weak = passwordError(password, [values.full_name, values.email]);
    if (weak) errors.push(weak);
    const taken = Boolean(db.prepare('SELECT 1 FROM users WHERE email = ?').get(values.email));
    // With email set up, a taken address gets the same answer as a new one (check your email),
    // so sign-up can't tell anyone who has an account. Without it the new account logs straight
    // in, so the difference can't be hidden.
    const emailUnconfirmed = Boolean(notify.mailer.configured);
    if (taken && !emailUnconfirmed) errors.push('An account with this email already exists.');

    if (errors.length > 0) {
      return res.status(400).render('register', { title: 'Create a coach account', values, errors });
    }
    const checkEmail = () => res.render('register', { title: 'Create a coach account', values: {}, errors: [], sent: values.email });
    if (taken) {
      await bcrypt.hash(password, PASSWORD_COST); // as long as making an account takes
      const last = existsNoticeSent.get(values.email) || 0;
      if (Date.now() - last > EXISTS_NOTICE_MS) {
        existsNoticeSent.set(values.email, Date.now());
        notifyAccountExists(notify, values.email);
      }
      return checkEmail();
    }

    const userId = await createCoachAccount(db, { ...values, password, emailUnconfirmed });
    logActivity(db, {
      user: { id: userId, email: values.email, full_name: values.full_name },
      action: 'account.created',
      summary: `Created a coach account`,
    });
    // The link in the email logs them in (the confirm route), as a reset link could.
    if (emailUnconfirmed) {
      sendEmailConfirmation(notify, values.email, createEmailConfirmation(db, userId));
      return checkEmail();
    }
    return startSession(req, res, { id: userId, ...values, role: 'coach' }, (error) => {
      if (error) return next(error);
      req.flash('success', emailUnconfirmed
        ? req.t('Welcome, {name}. Confirm your email, then apply to your club.', { name: values.full_name })
        : req.t('Welcome, {name}. Apply to your club to get started.', { name: values.full_name }));
      return res.redirect('/coach');
    }, { record: false });
  })
);

// The link in the confirmation email. Opening it only shows a button, because mail
// scanners open links too and must not confirm an address for someone.
router.get('/confirm-email/:token([0-9a-f]{64})', (req, res) => {
  const person = findEmailConfirmation(req.app.locals.db, req.params.token);
  if (!person) return renderConfirmProblem(res);
  return res.render('confirm_email', { title: 'Confirm your email', token: req.params.token, email: person.email });
});

router.post('/confirm-email/:token([0-9a-f]{64})', (req, res, next) => {
  const { db } = req.app.locals;
  const person = findEmailConfirmation(db, req.params.token);
  if (!person) return renderConfirmProblem(res);
  // A coach who has just signed up and never logged in is logged in by their link.
  const newCoach = !req.user && db.prepare("SELECT * FROM users WHERE id = ? AND role = 'coach' AND last_login_at IS NULL").get(person.id);
  confirmEmail(db, person.id);
  logActivity(db, { user: person, action: 'account.email_confirmed', summary: 'Confirmed their email' });
  if (newCoach) {
    return startSession(req, res, newCoach, (error) => {
      if (error) return next(error);
      req.flash('success', req.t('Welcome, {name}. Apply to your club to get started.', { name: newCoach.full_name }));
      return res.redirect('/coach');
    });
  }
  req.flash('success', req.user ? 'Email confirmed.' : 'Email confirmed. Log in to carry on.');
  return res.redirect(req.user ? homeFor(req.user) : '/login');
});

function renderConfirmProblem(res) {
  return res.status(400).render('error', {
    title: 'Link not valid',
    message: 'This link has expired or was already used. Log in and send a new one from My account.',
  });
}

// Every request counts here, because these always "succeed" and each could send an email.
const forgotLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skip: (req) => req.method !== 'POST',
  handler: (req, res) => {
    res.status(429).render('error', {
      title: 'Too many attempts',
      message: 'Too many attempts from this connection. Please wait 15 minutes and try again.',
    });
  },
});

function renderResetProblem(res) {
  return res.status(400).render('error', {
    title: 'Link not valid',
    message: 'This reset link has expired or was already used. Please ask for a new one from the login page.',
  });
}

router.get('/forgot-password', (req, res) => {
  res.render('forgot', { title: 'Forgot password', sent: false });
});

// The reply is the same whether or not the email exists, so this page can't be
// used to find out who has an account. The email sends in the background for the
// same reason: a reply that waits for sending would be slower for real accounts.
router.post('/forgot-password', forgotLimiter, (req, res) => {
  const { notify } = req.app.locals;
  const email = clean(req.body.email).toLowerCase();
  const user = notify.db.prepare('SELECT id, email FROM users WHERE email = ?').get(email);
  if (user) {
    const token = createPasswordReset(notify.db, user.id);
    if (token) sendPasswordReset(notify, user.email, token);
  }
  res.render('forgot', { title: 'Forgot password', sent: true });
});

router.get('/reset-password/:token([0-9a-f]{64})', (req, res) => {
  if (!findPasswordReset(req.app.locals.db, req.params.token)) return renderResetProblem(res);
  return res.render('reset', { title: 'Choose a new password', token: req.params.token, error: null });
});

router.post(
  '/reset-password/:token([0-9a-f]{64})',
  forgotLimiter,
  wrap(async (req, res) => {
    const { db } = req.app.locals;
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    if (!findPasswordReset(db, req.params.token)) return renderResetProblem(res);
    const person = db.prepare('SELECT email, full_name FROM users WHERE id = ?').get(findPasswordReset(db, req.params.token).user_id);
    const error = passwordError(password, [person.full_name, person.email]);
    if (error) return res.status(400).render('reset', { title: 'Choose a new password', token: req.params.token, error });
    const account = db
      .prepare('SELECT u.id, u.email, u.full_name FROM users u JOIN password_resets p ON p.user_id = u.id WHERE p.id = ?')
      .get(findPasswordReset(db, req.params.token).id);
    if (!(await completePasswordReset(db, req.params.token, password))) return renderResetProblem(res);
    logActivity(db, { user: account, action: 'account.password_reset', summary: 'Reset their password using an emailed link' });
    req.flash('success', 'Password changed. Please log in with your new password.');
    return res.redirect('/login');
  })
);

// Logs out every account in this browser, so nobody is left logged in by mistake.
router.post('/logout', (req, res, next) => {
  endOtherLogins(req.app.locals.db, req.session, req.sessionID);
  req.session.destroy((error) => {
    if (error) return next(error);
    res.clearCookie('gms.sid');
    return res.redirect('/');
  });
});

module.exports = router;
