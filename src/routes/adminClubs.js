// Admin management of clubs and of coach applications to join them.
const express = require('express');
const { createClub, createClubAdmin, resetClubAdminPassword, saveClubIcon, approveApplication, rejectApplication, removeCoach, setUserEmail, hasActiveRegistration, hasEntryHistory, updateFighter, removeFighter } = require('../services');
const { notifyApplicationApproved, notifyApplicationRejected, notifyCoachRemoved, sendClubAccountInvite } = require('../notifications');
const { clean, emailError, requireRole, notFound, wrap, readWhatsapp, readFighter, CONSENT_ERROR, consentGiven } = require('./helpers');
const { COUNTRY_OPTIONS, readCountry } = require('../countries');
const { readSchoolLevels, schoolLevelsText } = require('../entryRule');
const { detectIconType } = require('../documents');
const { MAX_CLUB_ROWS, ImportError, readRows, previewClubImport, clubTemplateXlsx, clubTemplateCsv, CLUB_COLUMNS } = require('../clubImport');

const router = express.Router();
router.use(requireRole('admin'));

// The club form. A new club needs its affiliate email and WhatsApp number; a club made
// before them (requireContact false) may leave them blank until an admin fills them in.
function readClub(body, { requireContact = true } = {}) {
  const email = clean(body.affiliate_email, 254).toLowerCase();
  const whatsappText = clean(body.whatsapp, 40);
  const values = { name: clean(body.name), country: readCountry(body.country), affiliate_email: email, whatsapp: readWhatsapp(whatsappText) || '', school_levels: readSchoolLevels(body.school_levels) };
  const errors = [];
  if (!values.name) errors.push('Enter a club name.');
  if (!email && requireContact) errors.push("Enter the club's affiliate email. The club's own account logs in with it.");
  if (whatsappText && !values.whatsapp) errors.push('Enter the WhatsApp number with its country code, for example +65 9123 4567.');
  else if (!whatsappText && requireContact) errors.push("Enter the club's WhatsApp number.");
  return { values, errors };
}

// An email that already logs in to the site can't also be a club account's.
function emailTaken(db, email, exceptUserId = 0) {
  return Boolean(email && db.prepare('SELECT 1 FROM users WHERE email = ? AND id != ?').get(email, exceptUserId));
}

// Makes the club's own account and emails its one-time password to the affiliate email.
// Without email set up, the admin is shown the password once instead, so it isn't lost.
// email: for another account beyond the first, which uses the affiliate email.
async function openClubAccount(req, clubId, email = null) {
  const { db } = req.app.locals;
  const account = await createClubAdmin(db, clubId, email);
  if (!account) return;
  const club = db.prepare('SELECT name, affiliate_email FROM clubs WHERE id = ?').get(clubId);
  const login = email || club.affiliate_email;
  req.logActivity('club.account_created', `Created ${account.name}, a club account for ${club.name} (${login})`);
  await deliverPassword(req, { email: login, name: account.name, club: club.name, password: account.password });
}

// The accounts exist, so what's left is sending each a password again.
const loginsNotSent = (req, clubs) => req.t('The club account was made, but its login email didn\'t send for: {names}. Check the address and the Email page, then use Send a new password.', { names: clubs.join(', ') });

async function deliverPassword(req, { email, name, club, password }) {
  const { notify } = req.app.locals;
  if (notify.mailer.configured) {
    const sent = await sendClubAccountInvite(notify, { email, name, club, password });
    if (sent === false) req.flash('error', loginsNotSent(req, [club]));
    else req.flash('success', req.t('{name} logs in with {email}. Its one-time password was emailed there; it must choose its own when it first logs in.', { name: (name), email: (email) }));
  } else {
    req.flash('success', req.t('{name} logs in with {email} and the one-time password {password}. Email isn\'t set up, so pass it on yourself; it isn\'t shown again. It must choose its own password when it first logs in.', { name: (name), email: (email), password: (password) }));
  }
}

function nameTaken(db, name, exceptId = 0) {
  return Boolean(db.prepare('SELECT 1 FROM clubs WHERE name = ? AND id != ?').get(name, exceptId));
}

router.get('/', (req, res) => {
  const { db } = req.app.locals;
  const coaches = db
    .prepare("SELECT id, full_name, email, phone, club_id, club_admin, must_change_password FROM users WHERE role = 'coach' AND club_id IS NOT NULL ORDER BY club_admin DESC, full_name")
    .all();
  res.render('admin/clubs', {
    title: 'Clubs and coaches',
    waitingForLogin: clubsWaitingForLogin(db),
    mailReady: req.app.locals.notify.mailer.configured,
    countries: COUNTRY_OPTIONS,
    applications: db
      .prepare(
        `SELECT a.id, a.created_at, u.full_name, u.email, u.phone, c.name AS club_name,
           (SELECT cur.name FROM clubs cur WHERE cur.id = u.club_id) AS current_club
         FROM club_applications a JOIN users u ON u.id = a.user_id JOIN clubs c ON c.id = a.club_id
         WHERE a.status = 'pending' ORDER BY a.id`
      )
      .all(),
    clubs: db
      .prepare(
        `SELECT c.*, (SELECT COUNT(*) FROM fighters f WHERE f.club_id = c.id AND f.archived_at IS NULL) AS fighter_count
         FROM clubs c ORDER BY c.name`
      )
      .all()
      .map((club) => ({ ...club, coaches: coaches.filter((coach) => coach.club_id === club.id) })),
  });
});

router.post('/', wrap(async (req, res) => {
  const { db } = req.app.locals;
  const { values, errors } = readClub(req.body);
  const badEmail = values.affiliate_email && await emailError(req, values.affiliate_email, 'Enter a valid affiliate email.');
  if (badEmail) errors.push(badEmail);
  if (nameTaken(db, values.name)) errors.push('A club with this name already exists.');
  if (emailTaken(db, values.affiliate_email)) errors.push('That affiliate email already has an account on the site. Use another email for the club account.');
  if (req.uploadError) errors.push(req.uploadError);
  const logo = req.file ? detectIconType(req.file.buffer) : null;
  if (req.file && !logo) errors.push('That logo file type is not accepted. Upload a JPG, PNG or WebP picture.');
  if (errors.length > 0) {
    errors.forEach((error) => req.flash('error', error));
    return res.redirect('/admin/clubs');
  }
  const clubId = createClub(db, values);
  if (logo) saveClubIcon(db, clubId, { data: req.file.buffer, contentType: logo.contentType, userId: req.user.id });
  req.logActivity('club.created', `Created club ${values.name}${values.country ? ` (${values.country})` : ''}`);
  req.flash('success', req.t('{name} created. Coaches can now apply to join it.', { name: (values.name) }));
  await openClubAccount(req, clubId);
  return res.redirect('/admin/clubs');
}));

// ---- Importing many clubs from a spreadsheet (src/clubImport.js) ----

// Club names and emails already in use, so the import can skip or refuse them.
function clubsInUse(db) {
  return {
    names: db.prepare('SELECT name FROM clubs').all().map((c) => c.name),
    emails: [
      ...db.prepare('SELECT email FROM users WHERE email IS NOT NULL').all().map((u) => u.email),
      ...db.prepare("SELECT affiliate_email FROM clubs WHERE affiliate_email != ''").all().map((c) => c.affiliate_email),
    ],
  };
}

// Clubs with an affiliate email but no club account yet: imported without sending logins,
// or made before club accounts. Each gets its account and login from Send logins.
function clubsWaitingForLogin(db) {
  return db.prepare(
    `SELECT c.id, c.name, c.affiliate_email FROM clubs c
     WHERE c.affiliate_email != '' AND NOT EXISTS (SELECT 1 FROM users u WHERE u.club_admin = 1 AND u.club_id = c.id)
     ORDER BY c.name`
  ).all();
}

// Makes each club's account and emails its one-time password. Only with email set up: a
// password nobody receives is no use. Returns { sent, failed, unsent } club names; unsent
// ones have their account, but the email didn't go.
async function sendClubLogins(req, clubs) {
  const { db, notify } = req.app.locals;
  const sent = [];
  const failed = [];
  const unsent = [];
  for (const club of clubs) {
    if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(club.affiliate_email)) {
      failed.push(club.name);
      continue;
    }
    const account = await createClubAdmin(db, club.id);
    if (!account) { failed.push(club.name); continue; }
    const emailed = await sendClubAccountInvite(notify, { email: club.affiliate_email, name: account.name, club: club.name, password: account.password });
    (emailed === false ? unsent : sent).push(club.name);
  }
  if (sent.length > 0) req.logActivity('club.account_created', `Sent club account logins to ${sent.length} club${sent.length === 1 ? '' : 's'}: ${sent.join(', ')}`);
  if (unsent.length > 0) req.logActivity('club.account_created', `Created club accounts whose login email didn't send: ${unsent.join(', ')}`);
  return { sent, failed, unsent };
}

function loginsSent(req, n) {
  return n === 1
    ? req.t('Login emailed to 1 club. It must choose its own password when it first logs in.')
    : req.t('Logins emailed to {n} clubs. Each must choose its own password when it first logs in.', { n });
}

// The emails among these that can't work, each with what's wrong.
async function badEmails(req, emails) {
  const checked = await Promise.all(emails.map(async (email) => [email, await emailError(req, email)]));
  return new Map(checked.filter(([, problem]) => problem));
}

function clubImportPage(req, res, status = 200, error = null) {
  return res.status(status).render('admin/clubs_import', { title: 'Import clubs', error, maxRows: MAX_CLUB_ROWS, columns: CLUB_COLUMNS });
}

router.get('/import', (req, res) => clubImportPage(req, res));

router.get('/import/template.xlsx', wrap(async (req, res) => {
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="club-import-template.xlsx"');
  res.send(await clubTemplateXlsx());
}));

router.get('/import/template.csv', (req, res) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="club-import-template.csv"');
  res.send(clubTemplateCsv());
});

// Step 1: read the sheet and show what would be imported. Nothing is saved yet.
router.post('/import', wrap(async (req, res) => {
  if (req.uploadError) return clubImportPage(req, res, 400, req.uploadError);
  if (!req.file) return clubImportPage(req, res, 400, 'Choose an .xlsx or .csv file to upload.');
  let preview;
  try {
    preview = previewClubImport(await readRows(req.file.buffer), { existing: clubsInUse(req.app.locals.db) });
  } catch (error) {
    if (error instanceof ImportError) return clubImportPage(req, res, 400, error.message);
    throw error;
  }
  const bad = await badEmails(req, preview.ready.map((c) => c.affiliate_email));
  preview.entries.filter((e) => !e.duplicate && bad.has(e.club.affiliate_email)).forEach((e) => e.errors.push(bad.get(e.club.affiliate_email)));
  preview.ready = preview.ready.filter((c) => !bad.has(c.affiliate_email));
  return res.render('admin/clubs_import_preview', {
    title: 'Check the import',
    entries: preview.entries,
    readyCount: preview.ready.length,
    readyJson: JSON.stringify(preview.ready),
    mailReady: req.app.locals.notify.mailer.configured,
    schoolLevelsText,
  });
}));

// Step 2: save the clubs the admin confirmed. They come back from the browser, so they go
// through the same checks again, against the clubs on the site now.
router.post('/import/confirm', wrap(async (req, res) => {
  const { db } = req.app.locals;
  let submitted;
  try {
    submitted = JSON.parse(req.body.rows || '[]');
  } catch {
    submitted = null;
  }
  if (!Array.isArray(submitted) || submitted.length === 0 || submitted.length > MAX_CLUB_ROWS) {
    req.flash('error', 'Nothing was imported. Upload the sheet again.');
    return res.redirect('/admin/clubs/import');
  }
  const text = (v) => (typeof v === 'string' ? v : '');
  const rows = [
    CLUB_COLUMNS.map((c) => c.title),
    ...submitted.map((c) => (c && typeof c === 'object' ? [text(c.name), text(c.country), text(c.affiliate_email), text(c.whatsapp), text(c.school_levels)] : [])),
  ];
  // Looked up first, so nothing waits between checking for clubs already here and saving.
  const bad = await badEmails(req, rows.slice(1).map((row) => clean(row[2], 254).toLowerCase()));
  let ready;
  try {
    ({ ready } = previewClubImport(rows, { existing: clubsInUse(db) }));
    ready = ready.filter((c) => !bad.has(c.affiliate_email));
  } catch {
    ready = [];
  }
  if (ready.length === 0) {
    req.flash('error', 'No clubs were imported. They are already on the site, or the rows were not valid.');
    return res.redirect('/admin/clubs');
  }
  const made = [];
  db.transaction(() => ready.forEach((club) => made.push({ id: createClub(db, club), name: club.name, affiliate_email: club.affiliate_email })))();
  const plural = (n) => `${n} club${n === 1 ? '' : 's'}`;
  req.logActivity('club.imported', `Imported ${plural(made.length)} from a spreadsheet: ${made.map((c) => c.name).join(', ')}`);
  const skipped = submitted.length - made.length;
  req.flash('success', (made.length === 1 ? req.t('1 club imported.') : req.t('{n} clubs imported.', { n: made.length }))
    + (skipped > 0 ? ` ${req.t('{n} skipped because they were already on the site or not valid.', { n: skipped })}` : ''));

  const sendNow = req.body.send_logins === '1' && req.app.locals.notify.mailer.configured;
  if (sendNow) {
    const { sent, failed, unsent } = await sendClubLogins(req, made);
    if (sent.length > 0) req.flash('success', loginsSent(req, sent.length));
    if (failed.length > 0) req.flash('error', req.t('No login could be made for: {names}.', { names: failed.join(', ') }));
    if (unsent.length > 0) req.flash('error', loginsNotSent(req, unsent));
  } else {
    req.flash('info', 'Their club accounts are made when you send their logins: use Send logins below when you are ready.');
  }
  return res.redirect('/admin/clubs');
}));

// Every club still waiting for its login gets its account and an email.
router.post('/send-logins', wrap(async (req, res) => {
  if (!req.app.locals.notify.mailer.configured) {
    req.flash('error', 'Set up email first: logins are sent by email.');
    return res.redirect('/admin/clubs');
  }
  const { sent, failed, unsent } = await sendClubLogins(req, clubsWaitingForLogin(req.app.locals.db));
  if (sent.length > 0) req.flash('success', loginsSent(req, sent.length));
  if (failed.length > 0) req.flash('error', req.t('No login could be made for: {names}.', { names: failed.join(', ') }));
  if (unsent.length > 0) req.flash('error', loginsNotSent(req, unsent));
  if (sent.length === 0 && failed.length === 0 && unsent.length === 0) req.flash('info', 'No clubs are waiting for their login.');
  return res.redirect('/admin/clubs');
}));

router.post('/:id(\\d+)', wrap(async (req, res) => {
  const { db } = req.app.locals;
  const id = Number(req.params.id);
  const club = db.prepare('SELECT * FROM clubs WHERE id = ?').get(id);
  if (!club) return notFound(res);
  // A club made before affiliate emails may stay without them; once it has them, they stay.
  const { values, errors } = readClub(req.body, { requireContact: Boolean(club.affiliate_email) });
  const badEmail = values.affiliate_email && values.affiliate_email !== club.affiliate_email
    && await emailError(req, values.affiliate_email, 'Enter a valid affiliate email.');
  if (badEmail) errors.push(badEmail);
  // The club's main account logs in with the affiliate email; any others keep their own.
  const main = club.affiliate_email ? db.prepare('SELECT id FROM users WHERE club_admin = 1 AND club_id = ? AND email = ?').get(id, club.affiliate_email) : null;
  const hasAccount = Boolean(db.prepare('SELECT 1 FROM users WHERE club_admin = 1 AND club_id = ?').get(id));
  if (nameTaken(db, values.name, id)) errors.push('A club with this name already exists.');
  if (values.affiliate_email !== club.affiliate_email && emailTaken(db, values.affiliate_email, main ? main.id : 0)) {
    errors.push('That affiliate email already has an account on the site. Use another email for the club account.');
  }
  if (errors.length > 0) {
    errors.forEach((error) => req.flash('error', error));
    return res.redirect('/admin/clubs');
  }
  db.transaction(() => {
    db.prepare('UPDATE clubs SET name = ?, country = ?, affiliate_email = ?, whatsapp = ?, school_levels = ? WHERE id = ?')
      .run(values.name, values.country, values.affiliate_email, values.whatsapp, values.school_levels, id);
    // The main club account logs in with the club's affiliate email, so it follows a change.
    if (main && values.affiliate_email !== club.affiliate_email) setUserEmail(db, main.id, values.affiliate_email);
  })();
  const changes = [
    values.name !== club.name || values.country !== club.country ? `${club.name}${club.country ? ` (${club.country})` : ''} to ${values.name}${values.country ? ` (${values.country})` : ''}` : '',
    values.affiliate_email !== club.affiliate_email ? `affiliate email to ${values.affiliate_email || 'none'}` : '',
    values.whatsapp !== club.whatsapp ? 'WhatsApp number' : '',
    values.school_levels !== club.school_levels ? `school levels to ${schoolLevelsText(values.school_levels) || 'none'}` : '',
  ].filter(Boolean);
  if (changes.length > 0) req.logActivity('club.updated', `Changed club ${club.name}: ${changes.join(', ')}`);
  req.flash('success', 'Club updated.');
  if (!hasAccount && values.affiliate_email) await openClubAccount(req, id);
  return res.redirect('/admin/clubs');
}));

// Another club account for a club that needs more than one, with its own email.
router.post('/:id(\\d+)/accounts', wrap(async (req, res) => {
  const { db } = req.app.locals;
  const club = db.prepare('SELECT * FROM clubs WHERE id = ?').get(Number(req.params.id));
  if (!club) return notFound(res);
  const email = clean(req.body.email, 254).toLowerCase();
  const badEmail = await emailError(req, email, 'Enter a valid email for the new club account.');
  if (badEmail) req.flash('error', badEmail);
  else if (emailTaken(db, email)) req.flash('error', 'That email already has an account on the site. Use another email for the club account.');
  else await openClubAccount(req, club.id, email);
  return res.redirect('/admin/clubs');
}));

// A new one-time password for one club account, emailed to its own address.
router.post('/:id(\\d+)/accounts/:userId(\\d+)/password', wrap(async (req, res) => {
  const { db } = req.app.locals;
  const club = db.prepare('SELECT * FROM clubs WHERE id = ?').get(Number(req.params.id));
  if (!club) return notFound(res);
  const account = db.prepare('SELECT id FROM users WHERE id = ? AND club_admin = 1 AND club_id = ?').get(Number(req.params.userId), club.id);
  const reset = account && await resetClubAdminPassword(db, account.id);
  if (!reset) return notFound(res);
  req.logActivity('club.account_password', `Sent ${reset.name} a new one-time password`);
  await deliverPassword(req, { email: reset.email, name: reset.name, club: club.name, password: reset.password });
  return res.redirect('/admin/clubs');
}));

router.post('/:id(\\d+)/delete', (req, res) => {
  const { db } = req.app.locals;
  const id = Number(req.params.id);
  const inUse =
    db.prepare('SELECT 1 FROM fighters WHERE club_id = ? LIMIT 1').get(id) ||
    db.prepare('SELECT 1 FROM users WHERE club_id = ? LIMIT 1').get(id);
  if (inUse) {
    req.flash('error', 'Only clubs with no coaches or athletes can be deleted.');
  } else {
    const club = db.prepare('SELECT name FROM clubs WHERE id = ?').get(id);
    if (db.prepare('DELETE FROM clubs WHERE id = ?').run(id).changes > 0) {
      req.logActivity('club.deleted', `Deleted club ${club.name}`);
      req.flash('success', 'Club deleted.');
    }
  }
  return res.redirect('/admin/clubs');
});

// A club's athletes, for admins: list, add, edit and remove, as the club itself can.
// While an athlete has an active entry only their name can change, so their division holds.
const clubOf = (req) => req.app.locals.db.prepare('SELECT id, name FROM clubs WHERE id = ?').get(req.params.id);
const clubFighter = (req) => req.app.locals.db
  .prepare('SELECT * FROM fighters WHERE id = ? AND club_id = ? AND archived_at IS NULL').get(req.params.fighterId, req.params.id);
const athletesPath = (club) => `/admin/clubs/${club.id}/athletes`;

function athleteForm(res, club, fighter, { errors = [], status = 200, locked = false } = {}) {
  return res.status(status).render('club/fighter_form', {
    title: fighter.id ? 'Edit athlete' : 'Add athlete',
    fighter,
    errors,
    locked,
    home: athletesPath(club),
    homeLabel: res.req.t('{name} athletes', { name: club.name }),
    action: fighter.id ? `${athletesPath(club)}/${fighter.id}` : athletesPath(club),
  });
}

router.get('/:id(\\d+)/athletes', (req, res) => {
  const { db } = req.app.locals;
  const club = clubOf(req);
  if (!club) return notFound(res);
  const athletes = db.prepare(
    `SELECT f.*, d.doc_type AS document_type, d.checked_at AS card_checked_at,
       (SELECT 1 FROM fighter_photos p WHERE p.fighter_id = f.id) AS has_photo
     FROM fighters f LEFT JOIN fighter_documents d ON d.fighter_id = f.id
     WHERE f.club_id = ? AND f.archived_at IS NULL ORDER BY f.last_name, f.first_name`
  ).all(club.id).map((f) => ({ ...f, entered: hasActiveRegistration(db, f.id), kept: hasEntryHistory(db, f.id) }));
  return res.render('admin/club_athletes', { title: req.t('{name} athletes', { name: club.name }), club, athletes });
});

router.get('/:id(\\d+)/athletes/new', (req, res) => {
  const club = clubOf(req);
  return club ? athleteForm(res, club, {}) : notFound(res);
});

router.post('/:id(\\d+)/athletes', (req, res) => {
  const club = clubOf(req);
  if (!club) return notFound(res);
  const { values, errors } = readFighter(req.body);
  if (!consentGiven(req.body)) errors.push(CONSENT_ERROR);
  if (errors.length > 0) return athleteForm(res, club, { ...values, consent: req.body.consent }, { errors, status: 400 });
  req.app.locals.db.prepare(
    `INSERT INTO fighters (club_id, first_name, last_name, gender, date_of_birth, belt_rank, consent_at, consent_by)
     VALUES (@club_id, @first_name, @last_name, @gender, @date_of_birth, @belt_rank, datetime('now'), @consent_by)`
  ).run({ ...values, club_id: club.id, consent_by: req.user.id });
  req.logActivity('athlete.added', `Added ${values.first_name} ${values.last_name} to ${club.name}`);
  req.flash('success', req.t('{first_name} {last_name} added. The club uploads their card from its Athletes page.', { first_name: (values.first_name), last_name: (values.last_name) }));
  return res.redirect(athletesPath(club));
});

router.get('/:id(\\d+)/athletes/:fighterId(\\d+)/edit', (req, res) => {
  const club = clubOf(req);
  const fighter = club && clubFighter(req);
  if (!fighter) return notFound(res);
  return athleteForm(res, club, fighter, { locked: hasActiveRegistration(req.app.locals.db, fighter.id) });
});

router.post('/:id(\\d+)/athletes/:fighterId(\\d+)', (req, res) => {
  const { db } = req.app.locals;
  const club = clubOf(req);
  const fighter = club && clubFighter(req);
  if (!fighter) return notFound(res);
  const locked = hasActiveRegistration(db, fighter.id);
  // Entered: keep the stored gender, birth date and belt whatever was sent.
  const body = locked ? { ...req.body, gender: fighter.gender, date_of_birth: fighter.date_of_birth, birth_year: '', belt_rank: fighter.belt_rank } : req.body;
  const { values, errors } = readFighter(body);
  if (errors.length > 0) return athleteForm(res, club, { ...values, id: fighter.id }, { errors, status: 400, locked });
  const cardDropped = updateFighter(db, fighter, values);
  req.logActivity('athlete.updated', `Updated ${values.first_name} ${values.last_name} (${club.name})`);
  req.flash('success', cardDropped ? 'Athlete updated. Their new belt needs the other kind of document, so the club must upload one.' : 'Athlete updated.');
  return res.redirect(athletesPath(club));
});

router.post('/:id(\\d+)/athletes/:fighterId(\\d+)/delete', (req, res) => {
  const club = clubOf(req);
  const fighter = club && clubFighter(req);
  if (!fighter) return notFound(res);
  const outcome = removeFighter(req.app.locals.db, fighter.id);
  if (outcome === 'active') {
    req.flash('error', 'This athlete is entered in a competition. Withdraw or reject the entry first.');
  } else {
    req.logActivity('athlete.removed', `Removed ${fighter.first_name} ${fighter.last_name} from ${club.name}${outcome === 'archived' ? ' (kept in past results)' : ''}`);
    req.flash('success', outcome === 'archived' ? 'Athlete removed. Their past results stay.' : 'Athlete removed.');
  }
  return res.redirect(athletesPath(club));
});

function applicationText(db, id) {
  const row = db
    .prepare(
      `SELECT u.full_name, u.email, c.name AS club FROM club_applications a
       JOIN users u ON u.id = a.user_id JOIN clubs c ON c.id = a.club_id WHERE a.id = ?`
    )
    .get(id);
  return row ? `${row.full_name} (${row.email}) for ${row.club}` : 'a coach';
}

router.post('/applications/:id(\\d+)/approve', (req, res) => {
  if (approveApplication(req.app.locals.db, Number(req.params.id))) {
    req.logActivity('coach.approved', `Approved ${applicationText(req.app.locals.db, Number(req.params.id))}`);
    req.flash('success', 'Coach approved. They can now enter athletes for this club.');
    notifyApplicationApproved(req.app.locals.notify, Number(req.params.id));
  } else {
    req.flash('error', 'That application is no longer waiting for approval.');
  }
  return res.redirect('/admin/clubs');
});

router.post('/applications/:id(\\d+)/reject', (req, res) => {
  const note = clean(req.body.note, 300);
  if (!note) {
    req.flash('error', 'Add a reason when rejecting, so the coach knows what to do next.');
  } else if (rejectApplication(req.app.locals.db, Number(req.params.id), note)) {
    req.logActivity('coach.rejected', `Rejected ${applicationText(req.app.locals.db, Number(req.params.id))}: ${note}`);
    req.flash('success', 'Application rejected.');
    notifyApplicationRejected(req.app.locals.notify, Number(req.params.id), note);
  }
  return res.redirect('/admin/clubs');
});

router.post('/coaches/:id(\\d+)/remove', (req, res) => {
  const { db, notify } = req.app.locals;
  const coach = db
    .prepare('SELECT u.email, c.name AS club FROM users u JOIN clubs c ON c.id = u.club_id WHERE u.id = ?')
    .get(Number(req.params.id));
  if (!coach) return notFound(res);
  if (removeCoach(db, Number(req.params.id))) {
    req.logActivity('coach.removed', `Removed ${coach.email} from ${coach.club}`);
    req.flash('success', "Coach removed. The club's athletes and registrations stay with the club.");
    notifyCoachRemoved(notify, coach.email, coach.club);
  } else req.flash('error', "A club's own account stays with its club.");
  return res.redirect('/admin/clubs');
});

module.exports = router;
