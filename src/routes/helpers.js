const { DEFAULT_BELT_GROUPS, WT_KYORUGI_GROUPS, BELTS, GENDERS, readBirthYear } = require('../divisions');
const { passwordError } = require('../passwords');
const rateLimit = require('express-rate-limit');
const { isBackground } = require('../logins');
const { EMAIL_SHAPE, domainOf, meantEmail } = require('../emailCheck');

function clean(value, maxLength = 200) {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

// What's wrong with a new email address, in the reader's language, or null. Use it wherever
// an account gets an email; invalid is the message for one that isn't an address at all.
async function emailError(req, email, invalid = 'Enter a valid email address.') {
  if (!EMAIL_SHAPE.test(email)) return invalid;
  const meant = meantEmail(email);
  if (meant) return req.t('{email} looks misspelt. Did you mean {meant}?', { email, meant });
  const domain = domainOf(email);
  if (await req.app.locals.domainTakesMail(domain)) return null;
  return req.t('{domain} can\'t receive email. Check the spelling of {email}.', { domain, email });
}

function toArray(value) {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

// Takes one role or a list, for example requireRole(['admin', 'official']).
function requireRole(role) {
  const allowed = Array.isArray(role) ? role : [role];
  return (req, res, next) => {
    if (!req.user) {
      // After logging in they come back here, for example from a scanned athlete card.
      if (req.method === 'GET' && !isBackground(req)) req.session.returnTo = req.originalUrl;
      // When their login just ended, the login page says why instead.
      if (!req.session.ended) req.flash('error', 'Please log in to continue.');
      return res.redirect('/login');
    }
    if (!allowed.includes(req.user.role)) {
      return res.status(403).render('error', {
        title: 'Not allowed',
        message: 'Your account does not have access to this page.',
      });
    }
    return next();
  };
}

// Everything under /admin an organiser may open: their list, their competitions, the cards of
// athletes entered there (the route checks) and their station logins (the routes check). An
// allow list, so a new admin page stays closed to them until it's added here; inside a
// competition, routes that are only for admins say requireRole('admin').
function organiserGate(req, res, next) {
  if (!req.user || req.user.role !== 'organiser') return next();
  const inside = req.path.match(/^\/competitions\/(\d+)(\/|$)/);
  const allowed = inside
    ? req.user.manages(inside[1])
    : (req.path === '/competitions' && ['GET', 'HEAD'].includes(req.method)) || /^\/fighters\/\d+\/document$/.test(req.path) || /^\/accounts\/officials(\/|$)/.test(req.path);
  if (allowed) return next();
  return res.status(403).render('error', {
    title: 'Not allowed',
    message: inside ? 'You aren\'t an organiser of this competition, or your access to it has ended. Ask the site\'s admin.' : 'Your account does not have access to this page.',
  });
}

// Only the site's owner (the main admin): adding and removing admins, backup
// downloads and the security settings.
function requireOwner(req, res, next) {
  if (req.user && req.user.role === 'admin' && req.user.owner) return next();
  return res.status(403).render('error', { title: 'Not allowed', message: 'Only the main admin can do this.' });
}

function homeFor(user) {
  if (user.role === 'admin') return '/admin';
  if (user.role === 'organiser') return '/admin/competitions';
  if (user.role === 'official') return '/official';
  return user.club_id ? '/home' : '/coach';
}

// Whether this account's role opens a saved page, so logging in never lands on "Not allowed"
// (a coach who had opened an athlete card's QR link, say). Admins reach everything.
function reachable(user, path) {
  if (user.role === 'admin') return true;
  if (user.role === 'organiser') return /^\/admin\/(competitions|fighters|accounts\/officials)/.test(path) || !/^\/(admin|official|club\/|club$|coach|home)/.test(path);
  if (path.startsWith('/club')) return user.role === 'coach';
  if (user.role === 'official') return !path.startsWith('/admin') || path.startsWith('/admin/competitions/');
  return !path.startsWith('/admin') && !path.startsWith('/official');
}

// Where to go after logging in: the page that asked for it, if it's on this
// site, else the account's home. Read once.
// An official station account goes to its station at today's competition (stationPath).
function afterLogin(req, user) {
  const target = req.session.returnTo;
  delete req.session.returnTo;
  if (typeof target === 'string' && /^\/(?![/\\])/.test(target) && reachable(user, target)) return target;
  // Required here, not at the top: services.js is loaded after this file.
  if (user.role === 'official') return require('../services').stationPath(req.app.locals.db, user);
  return homeFor(user);
}

// A coach who signed up themselves confirms their email before applying to a club, so the
// club knows who it's letting in. Not asked while the site can't send email.
const mustConfirmEmail = (req) => Boolean(req.user.email_unconfirmed && req.app.locals.notify.mailer.configured);

function notFound(res) {
  return res.status(404).render('error', { title: 'Page not found', message: 'That page does not exist.' });
}

// The setup form's belt table: each belt's ticks for the events the competition holds
// (belt_kyorugi and belt_poomsae hold the ticked belts' ranks). An event it doesn't hold keeps what it had.
function readBeltEvents(body, groups, { kyorugi, poomsae }) {
  if (!body.belt_events) return groups;
  const barred = (field, g) => (toArray(body[field]).map(Number).includes(g.min_rank) ? 0 : 1);
  return groups.map((g) => ({ ...g, no_kyorugi: kyorugi ? barred('belt_kyorugi', g) : g.no_kyorugi, no_poomsae: poomsae ? barred('belt_poomsae', g) : g.no_poomsae }));
}

function wrap(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

// The age group rows of a division setup form (kyorugi with weight limits, and
// poomsae), used by a competition's setup and the Settings page's defaults.
function readSetup(body) {
  const names = toArray(body.age_name);
  const presets = toArray(body.age_preset);
  const ageGroups = names
    .map((_, i) => {
      // A row set to a World Taekwondo category is that category, whatever was typed.
      const wt = WT_KYORUGI_GROUPS.find((g) => g.key === presets[i]);
      if (wt) return { name: wt.name, min_age: wt.min_age, max_age: wt.max_age, minRaw: String(wt.min_age), maxRaw: String(wt.max_age), male: wt.male, female: wt.female };
      return {
        name: clean(names[i], 60),
        min_age: Number(toArray(body.age_min)[i]),
        max_age: Number(toArray(body.age_max)[i]),
        minRaw: clean(toArray(body.age_min)[i]),
        maxRaw: clean(toArray(body.age_max)[i]),
        male: clean(toArray(body.age_male)[i], 500),
        female: clean(toArray(body.age_female)[i], 500),
      };
    })
    .filter((g) => g.name || g.minRaw || g.maxRaw || g.male || g.female);

  // Belt groups are fixed: Blue, Red and Black.
  return { ageGroups, beltGroups: DEFAULT_BELT_GROUPS };
}

// Poomsae age group rows from the form. Rows left blank are dropped.
function readPoomsaeAges(body) {
  const names = toArray(body.poomsae_name);
  return names
    .map((_, i) => ({
      name: clean(names[i], 60),
      minRaw: clean(toArray(body.poomsae_min)[i]),
      maxRaw: clean(toArray(body.poomsae_max)[i]),
      family: ['individual', 'team', 'freestyle'].includes(toArray(body.poomsae_family)[i]) ? toArray(body.poomsae_family)[i] : 'individual',
    }))
    .filter((g) => g.name || g.minRaw || g.maxRaw)
    .map((g) => ({ ...g, min_age: g.minRaw === '' ? NaN : Number(g.minRaw), max_age: g.maxRaw === '' ? NaN : Number(g.maxRaw) }));
}

// A WhatsApp number with its country code, kept as "+6591234567". Spaces, dashes,
// dots and brackets are dropped; a leading 00 counts as +. null when it isn't one.
function readWhatsapp(value) {
  const digits = clean(value, 40).replace(/[\s().-]/g, '').replace(/^00/, '+');
  return /^\+?\d{8,15}$/.test(digits) ? `+${digits.replace(/^\+/, '')}` : null;
}

// The athlete form, shared by the club's and the admins' athlete pages. It asks for the
// year of birth (birth_year); a whole date_of_birth is still read, for its year.
function readFighter(body) {
  const year = clean(body.birth_year, 4) || clean(body.date_of_birth, 10);
  const values = {
    first_name: clean(body.first_name, 80),
    last_name: clean(body.last_name, 80),
    gender: clean(body.gender, 1),
    date_of_birth: readBirthYear(year),
    birth_year: year.slice(0, 4),
    belt_rank: Number(body.belt_rank),
  };
  const errors = [];
  if (!values.first_name) errors.push('Enter a first name.');
  if (!values.last_name) errors.push('Enter a last name.');
  if (!GENDERS[values.gender]) errors.push('Select a gender.');
  if (!values.date_of_birth) errors.push('Enter a valid year of birth, for example 2012.');
  if (!BELTS.some((b) => b.rank === values.belt_rank)) errors.push('Select a belt.');
  return { values, errors };
}

// PDPA: a new athlete needs the coach's word that the athlete, or a parent for a child, agreed.
const CONSENT_ERROR = 'Tick the box to confirm you have consent to add this athlete.';
const consentGiven = (body) => body.consent === '1';

// Wrong current passwords count against this, so it can't be used to guess one. A route that
// answers a wrong one with a redirect sets req.wrongPassword so it still counts.
const passwordCheckLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  requestWasSuccessful: (req, res) => res.statusCode < 400 && !req.wrongPassword,
  handler: (req, res) => {
    res.status(429).render('error', {
      title: 'Too many attempts',
      message: 'Too many attempts. Please wait 15 minutes and try again.',
    });
  },
});

module.exports = { emailError, passwordCheckLimiter, CONSENT_ERROR, consentGiven, readFighter, readWhatsapp, clean, toArray, requireRole, organiserGate, requireOwner, homeFor, afterLogin, passwordError, mustConfirmEmail, notFound, wrap, readSetup, readBeltEvents, readPoomsaeAges };
