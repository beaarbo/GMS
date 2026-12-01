const express = require('express');
const { BELTS, GENDERS, isValidDate, competitionAge, divisionOptions, formatEventDates } = require('../divisions');
const {
  today,
  isRegistrationOpen,
  enterFighter,
  hasActiveRegistration,
  loadDivisionSetup,
  loadBoutList,
  getEventDates,
  saveFighterDocument,
  reopenCardRejections,
  uncheckedCards,
  hasBoutList,
  getPoomsaeEntry,
  clearCardCheck,
  addNotifications,
  adminIds,
  getFighterDocument,
  getFighterPhoto,
  saveFighterPhoto,
  deleteFighterPhoto,
  hasApprovedRegistration,
  saveClubIcon,
  approveApplication,
  rejectApplication,
  removeCoach,
  deleteClubIcon,
  hasEntryHistory,
  listPoomsaeEntries,
  enterPoomsae,
  withdrawPoomsae,
  poomsaeDivisions,
  loadPoomsaeBrackets,
  loadPoomsaeSettings,
  poomsaeBoutList,
  REGISTRATION_SELECT,
} = require('../services');
const { POOMSAE_EVENTS, hasKyorugi, hasPoomsae, placeEntry, entryResult } = require('../poomsae');
const { notifyRegistrationDecisions, notifyPoomsaeDecisions, notifyApplicationApproved, notifyApplicationRejected, notifyCoachRemoved, notifyAccountChange } = require('../notifications');
const { documentLabel, documentTypeFor, acceptedDocument, acceptedDocumentText, cardPictureProblem, detectIconType, detectPhotoType, sendDocument, sendPhoto, MAX_ICON_BYTES, BATCH_UPLOAD_FILES, BATCH_UPLOAD_BYTES } = require('../documents');
const { sheet, sendXlsx } = require('../exports');
const { writeBoutListPdf } = require('../boutlistPdf');
const bcrypt = require('bcryptjs');
const { clean, toArray, requireRole, notFound, wrap, readWhatsapp } = require('./helpers');
const { COLUMNS, MAX_IMPORT_ROWS, ImportError, readRows, previewImport, templateXlsx, templateCsv } = require('../athleteImport');

const router = express.Router();
router.use(requireRole('coach'));

// Only coaches approved for a club can manage fighters and registrations.
router.use((req, res, next) => {
  if (req.user.club_id) return next();
  req.flash('error', 'The club or an admin must approve you before you can enter athletes.');
  return res.redirect('/coach');
});

function readFighter(body) {
  const values = {
    first_name: clean(body.first_name, 80),
    last_name: clean(body.last_name, 80),
    gender: clean(body.gender, 1),
    date_of_birth: clean(body.date_of_birth, 10),
    belt_rank: Number(body.belt_rank),
  };
  const errors = [];
  if (!values.first_name) errors.push('Enter a first name.');
  if (!values.last_name) errors.push('Enter a last name.');
  if (!GENDERS[values.gender]) errors.push('Select a gender.');
  if (!isValidDate(values.date_of_birth) || values.date_of_birth >= today()) errors.push('Enter a valid date of birth.');
  if (!BELTS.some((b) => b.rank === values.belt_rank)) errors.push('Select a belt.');
  return { values, errors };
}

function ownFighter(req, id) {
  return req.app.locals.db.prepare('SELECT * FROM fighters WHERE id = ? AND club_id = ?').get(id, req.user.club_id);
}

router.get('/', (req, res) => {
  const { db } = req.app.locals;
  const clubId = req.user.club_id;
  res.render('club/dashboard', {
    title: 'Athletes',
    fighters: db
      .prepare(
        `SELECT f.*, (SELECT d.doc_type FROM fighter_documents d WHERE d.fighter_id = f.id) AS document_type,
           (SELECT d.checked_at FROM fighter_documents d WHERE d.fighter_id = f.id) AS card_checked_at,
           (SELECT note FROM (
              SELECT r.review_note AS note, r.reviewed_at AS at FROM registrations r WHERE r.fighter_id = f.id AND r.status = 'rejected' AND r.card_problem = 1
              UNION ALL
              SELECT e.review_note, e.reviewed_at FROM poomsae_entries e JOIN poomsae_members m ON m.entry_id = e.id WHERE m.fighter_id = f.id AND e.status = 'rejected' AND e.card_problem = 1
            ) WHERE at >= (SELECT d.uploaded_at FROM fighter_documents d WHERE d.fighter_id = f.id) ORDER BY at DESC LIMIT 1) AS card_refused,
           (SELECT p.uploaded_at FROM fighter_photos p WHERE p.fighter_id = f.id) AS photo_at
         FROM fighters f WHERE f.club_id = ? ORDER BY f.last_name, f.first_name`
      )
      .all(clubId)
      // Edit is refused while an athlete has an active entry, and Remove once they have any
      // entry history, so neither is offered then.
      .map((f) => ({ ...f, entered: hasActiveRegistration(db, f.id), kept: hasEntryHistory(db, f.id) })),
  });
});

// From an entry page (?back=), the new athlete's card upload returns there.
router.get('/fighters/new', (req, res) => {
  res.render('club/fighter_form', { title: 'Add athlete', fighter: {}, errors: [], action: '/club/fighters', back: entryPageBack(req.query.back) });
});

router.post('/fighters', (req, res) => {
  const { values, errors } = readFighter(req.body);
  if (errors.length > 0) {
    return res.status(400).render('club/fighter_form', { title: 'Add athlete', fighter: values, errors, action: '/club/fighters', back: entryPageBack(req.body.back) });
  }
  const { lastInsertRowid: fighterId } = req.app.locals.db
    .prepare(
      `INSERT INTO fighters (club_id, first_name, last_name, gender, date_of_birth, belt_rank)
       VALUES (@club_id, @first_name, @last_name, @gender, @date_of_birth, @belt_rank)`
    )
    .run({ ...values, club_id: req.user.club_id });
  req.logActivity('athlete.added', `Added ${values.first_name} ${values.last_name} to ${req.user.club_name}`);
  const label = documentLabel(documentTypeFor(values.belt_rank));
  req.flash('success', req.t('{name} added. Now upload their {document}, which they need to enter competitions.', { name: `${values.first_name} ${values.last_name}`, document: req.t(label) }));
  const back = entryPageBack(req.body.back);
  return res.redirect(`/club/fighters/${fighterId}/document${back ? `?back=${encodeURIComponent(back)}` : ''}`);
});

function iconPage(req, res, status = 200, error = null) {
  return res.status(status).render('club/icon', {
    title: 'Club icon',
    hasIcon: Boolean(res.locals.clubIconUrl(req.user.club_id)),
    error,
  });
}

router.get('/icon', (req, res) => iconPage(req, res));

router.post('/icon', (req, res) => {
  if (req.uploadError) return iconPage(req, res, 400, req.uploadError);
  if (!req.file) return iconPage(req, res, 400, 'Choose a picture to upload.');
  const type = detectIconType(req.file.buffer);
  if (!type) return iconPage(req, res, 400, 'That file type is not accepted. Upload a JPG, PNG or WebP picture.');
  saveClubIcon(req.app.locals.db, req.user.club_id, { data: req.file.buffer, contentType: type.contentType, userId: req.user.id });
  req.logActivity('club.icon_updated', `Updated the icon for ${req.user.club_name}`);
  req.flash('success', 'Club icon saved.');
  return res.redirect('/club');
});

router.post('/icon/delete', (req, res) => {
  if (deleteClubIcon(req.app.locals.db, req.user.club_id)) {
    req.logActivity('club.icon_removed', `Removed the icon for ${req.user.club_name}`);
    req.flash('success', 'Club icon removed.');
  }
  return res.redirect('/club');
});

// The club's own account manages its coaches: approves or rejects those who apply to
// join, and removes those who leave. Only for its own club; admins can do the same on
// Clubs and coaches. Another coach of the club gets a 404 here.
const clubAdminOnly = (req, res, next) => (req.user.club_admin ? next() : notFound(res));

router.get('/coaches', clubAdminOnly, (req, res) => {
  const { db } = req.app.locals;
  res.render('club/coaches', {
    title: 'Coaches',
    applications: db.prepare(
      `SELECT a.id, a.created_at, u.full_name, u.email, u.phone, (SELECT c.name FROM clubs c WHERE c.id = u.club_id) AS current_club
       FROM club_applications a JOIN users u ON u.id = a.user_id
       WHERE a.status = 'pending' AND a.club_id = ? ORDER BY a.id`
    ).all(req.user.club_id),
    coaches: db.prepare("SELECT id, full_name, email, phone, club_admin FROM users WHERE role = 'coach' AND club_id = ? ORDER BY club_admin DESC, full_name").all(req.user.club_id),
    club: db.prepare('SELECT affiliate_email, whatsapp FROM clubs WHERE id = ?').get(req.user.club_id),
  });
});

// The club's contact details. A new affiliate email moves the club's main account's login
// with it, so it needs this account's password, and the old address is told.
router.post('/details', clubAdminOnly, wrap(async (req, res) => {
  const { db, notify } = req.app.locals;
  const back = '/club/coaches#club-details';
  const club = db.prepare('SELECT * FROM clubs WHERE id = ?').get(req.user.club_id);
  const email = clean(req.body.affiliate_email, 254).toLowerCase();
  const whatsapp = readWhatsapp(req.body.whatsapp);
  const fail = (message) => { req.flash('error', message); return res.redirect(back); };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail('Enter a valid affiliate email.');
  if (!whatsapp) return fail('Enter the WhatsApp number with its country code, for example +65 9123 4567.');
  const emailChanged = email !== club.affiliate_email;
  if (emailChanged) {
    const me = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
    if (!(await bcrypt.compare(String(req.body.current_password || ''), me.password_hash))) return fail('Enter your current password to change the affiliate email.');
    const main = db.prepare('SELECT id FROM users WHERE club_admin = 1 AND club_id = ? AND email = ?').get(club.id, club.affiliate_email);
    if (db.prepare('SELECT 1 FROM users WHERE email = ? AND id != ?').get(email, main ? main.id : 0)) return fail('That affiliate email already has an account on the site. Use another email for the club account.');
    db.transaction(() => {
      db.prepare('UPDATE clubs SET affiliate_email = ?, whatsapp = ? WHERE id = ?').run(email, whatsapp, club.id);
      if (main) db.prepare('UPDATE users SET email = ? WHERE id = ?').run(email, main.id);
    })();
    if (club.affiliate_email) notifyAccountChange(notify, club.affiliate_email, (t) => t('The affiliate email of {club} was changed to {email}, and its club account now logs in with it.', { club: club.name, email }));
  } else {
    db.prepare('UPDATE clubs SET whatsapp = ? WHERE id = ?').run(whatsapp, club.id);
  }
  const changed = [emailChanged ? `affiliate email to ${email}` : '', whatsapp !== club.whatsapp ? 'WhatsApp number' : ''].filter(Boolean);
  if (changed.length > 0) req.logActivity('club.updated', `Changed ${club.name}: ${changed.join(', ')}`);
  req.flash('success', emailChanged ? 'Club details saved. The club account now logs in with the new affiliate email.' : 'Club details saved.');
  return res.redirect(back);
}));

// A pending application to this club, or null.
const ownApplication = (req) => req.app.locals.db.prepare(
  `SELECT a.id, u.full_name, u.email FROM club_applications a JOIN users u ON u.id = a.user_id
   WHERE a.id = ? AND a.club_id = ? AND a.status = 'pending'`
).get(Number(req.params.id), req.user.club_id);

router.post('/coaches/applications/:id(\\d+)/approve', clubAdminOnly, (req, res) => {
  const application = ownApplication(req);
  if (!application || !approveApplication(req.app.locals.db, application.id)) {
    req.flash('error', 'That application is no longer waiting for approval.');
  } else {
    req.logActivity('coach.approved', `Approved ${application.full_name} (${application.email}) for ${req.user.club_name}`);
    req.flash('success', 'Coach approved. They can now enter athletes for this club.');
    notifyApplicationApproved(req.app.locals.notify, application.id);
  }
  return res.redirect('/club/coaches');
});

router.post('/coaches/applications/:id(\\d+)/reject', clubAdminOnly, (req, res) => {
  const application = ownApplication(req);
  const note = clean(req.body.note, 300);
  if (!application) req.flash('error', 'That application is no longer waiting for approval.');
  else if (!note) req.flash('error', 'Add a reason when rejecting, so the coach knows what to do next.');
  else if (rejectApplication(req.app.locals.db, application.id, note)) {
    req.logActivity('coach.rejected', `Rejected ${application.full_name} (${application.email}) for ${req.user.club_name}: ${note}`);
    req.flash('success', 'Application rejected.');
    notifyApplicationRejected(req.app.locals.notify, application.id, note);
  }
  return res.redirect('/club/coaches');
});

// Never the club's own account: it stays with the club.
router.post('/coaches/:id(\\d+)/remove', clubAdminOnly, (req, res) => {
  const { db, notify } = req.app.locals;
  const coach = db.prepare("SELECT id, full_name, email FROM users WHERE id = ? AND role = 'coach' AND club_id = ? AND club_admin = 0").get(Number(req.params.id), req.user.club_id);
  if (!coach) return notFound(res);
  if (removeCoach(db, coach.id)) {
    req.logActivity('coach.removed', `Removed ${coach.email} from ${req.user.club_name}`);
    req.flash('success', "Coach removed. The club's athletes and registrations stay with the club.");
    notifyCoachRemoved(notify, coach.email, req.user.club_name);
  }
  return res.redirect('/club/coaches');
});

function clubAthletes(req) {
  return req.app.locals.db.prepare('SELECT first_name, last_name, date_of_birth FROM fighters WHERE club_id = ?').all(req.user.club_id);
}

function importPage(res, status = 200, error = null) {
  return res.status(status).render('club/import', { title: 'Import athletes', error, maxRows: MAX_IMPORT_ROWS });
}

router.get('/fighters/import', (req, res) => importPage(res));

router.get('/fighters/import/template.xlsx', wrap(async (req, res) => {
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="athlete-import-template.xlsx"');
  res.send(await templateXlsx());
}));

router.get('/fighters/import/template.csv', (req, res) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="athlete-import-template.csv"');
  res.send(templateCsv());
});

// Step 1: read the sheet and show what would be imported. Nothing is saved yet.
router.post('/fighters/import', wrap(async (req, res) => {
  if (req.uploadError) return importPage(res, 400, req.uploadError);
  if (!req.file) return importPage(res, 400, 'Choose an .xlsx or .csv file to upload.');
  let preview;
  try {
    preview = previewImport(await readRows(req.file.buffer), { existing: clubAthletes(req), todayIso: today() });
  } catch (error) {
    if (error instanceof ImportError) return importPage(res, 400, error.message);
    throw error;
  }
  return res.render('club/import_preview', {
    title: 'Check the import',
    entries: preview.entries,
    readyCount: preview.ready.length,
    readyJson: JSON.stringify(preview.ready),
  });
}));

// Step 2: save the rows the coach confirmed. They come back from the browser,
// so they go through the same checks again, against the club's current list.
router.post('/fighters/import/confirm', (req, res) => {
  const { db } = req.app.locals;
  let submitted;
  try {
    submitted = JSON.parse(req.body.rows || '[]');
  } catch {
    submitted = null;
  }
  if (!Array.isArray(submitted) || submitted.length === 0 || submitted.length > MAX_IMPORT_ROWS) {
    req.flash('error', 'Nothing was imported. Upload the sheet again.');
    return res.redirect('/club/fighters/import');
  }
  const rows = [
    COLUMNS.map((c) => c.title),
    ...submitted.map((a) => [a && a.first_name, a && a.last_name, a && a.gender, a && a.date_of_birth, a && String(a.belt_rank)].map((v) => (typeof v === 'string' ? v : ''))),
  ];
  let ready;
  try {
    ({ ready } = previewImport(rows, { existing: clubAthletes(req), todayIso: today() }));
  } catch {
    ready = [];
  }
  const insert = db.prepare(
    `INSERT INTO fighters (club_id, first_name, last_name, gender, date_of_birth, belt_rank)
     VALUES (@club_id, @first_name, @last_name, @gender, @date_of_birth, @belt_rank)`
  );
  db.transaction(() => ready.forEach((athlete) => insert.run({ ...athlete, club_id: req.user.club_id })))();

  const skipped = submitted.length - ready.length;
  if (ready.length === 0) {
    req.flash('error', 'No athletes were imported. They are already in your club, or the rows were not valid.');
    return res.redirect('/club');
  }
  const plural = (n) => `${n} athlete${n === 1 ? '' : 's'}`;
  req.logActivity('athlete.imported', `Imported ${plural(ready.length)} into ${req.user.club_name} from a spreadsheet`);
  req.flash(
    'success',
    `${plural(ready.length)} imported${skipped > 0 ? `, ${skipped} skipped because they were already added or not valid` : ''}. Upload each athlete's grading card or black belt certificate before entering them in a competition.`
  );
  return res.redirect('/club');
});

// Approval was based on the stored document, so it can't be swapped afterwards.
// Athletes approved before they had one can still add it.
function documentLocked(db, fighterId) {
  return hasApprovedRegistration(db, fighterId) && Boolean(db.prepare('SELECT 1 FROM fighter_documents WHERE fighter_id = ?').get(fighterId));
}

// Where a document upload returns: the entry page it was opened from (?back=), so the
// coach can enter the athlete straight away, else the athlete list. Only club entry
// pages are accepted, so the value can't send anyone elsewhere.
const entryPageBack = (value) => (/^\/club\/competitions\/\d+(\/poomsae)?$/.test(String(value || '')) ? value : null);

function documentPage(req, res, fighter, status = 200, error = null) {
  const document = getFighterDocument(req.app.locals.db, fighter.id);
  return res.status(status).render('club/document', {
    title: 'Athlete document',
    back: entryPageBack(req.query.back),
    fighter,
    label: documentLabel(documentTypeFor(fighter.belt_rank)),
    document,
    locked: documentLocked(req.app.locals.db, fighter.id),
    error,
  });
}

// Upload documents and photos: every athlete on one page, each with a file box for
// their document and photo, saved together with one press. public/app.js can match
// many picked files to the rows by name first; without it the rows work alone.
// Nothing is kept until Save all, and each file gets the single upload's checks.
const fileNameOf = (f) => `${f.last_name} ${f.first_name}`;

function batchAthletes(req) {
  const { db } = req.app.locals;
  return db
    .prepare(
      `SELECT f.*, (SELECT d.doc_type FROM fighter_documents d WHERE d.fighter_id = f.id) AS document_type,
         (SELECT p.uploaded_at FROM fighter_photos p WHERE p.fighter_id = f.id) AS photo_at
       FROM fighters f WHERE f.club_id = ? ORDER BY document_type IS NOT NULL, f.last_name, f.first_name`
    )
    .all(req.user.club_id)
    .map((f) => ({ ...f, label: documentLabel(documentTypeFor(f.belt_rank)), locked: documentLocked(db, f.id) }));
}

router.get('/fighters/upload', (req, res) => {
  res.render('club/batch_upload', {
    title: 'Upload documents and photos',
    fighters: batchAthletes(req),
    maxFiles: BATCH_UPLOAD_FILES,
    maxBytes: BATCH_UPLOAD_BYTES,
    documentsText: acceptedDocumentText(req.site.documentTypes),
  });
});

router.post('/fighters/upload', (req, res) => {
  const { db } = req.app.locals;
  const back = '/club/fighters/upload';
  if (req.uploadError) {
    req.flash('error', req.uploadError);
    return res.redirect(back);
  }
  const saved = { document: 0, photo: 0 };
  const refused = [];
  (req.files || []).forEach((file) => {
    const field = /^(document|photo)_(\d+)$/.exec(file.fieldname);
    // Only the club's own athletes; anything else is ignored.
    const fighter = field && ownFighter(req, field[2]);
    if (!fighter || file.size === 0) return;
    const name = `${fighter.first_name} ${fighter.last_name}`;
    if (field[1] === 'document') {
      if (documentLocked(db, fighter.id)) return refused.push(`${name}: ${req.t('the document is locked by an approved entry')}`);
      const type = acceptedDocument(file.buffer, req.site.documentTypes);
      if (!type) return refused.push(`${name}: ${req.t("{file} isn't accepted, upload {types}", { file: file.originalname, types: req.t(acceptedDocumentText(req.site.documentTypes)) })}`);
      const small = cardPictureProblem(file.buffer);
      if (small) return refused.push(`${name}: ${req.t(small)}`);
      saveFighterDocument(db, fighter, { data: file.buffer, contentType: type.contentType, userId: req.user.id });
      req.logActivity('document.uploaded', `Uploaded the ${documentLabel(documentTypeFor(fighter.belt_rank))} for ${name} (${req.user.club_name})`);
      afterNewCard(req, fighter);
      saved.document += 1;
      return undefined;
    }
    const type = detectPhotoType(file.buffer);
    if (!type) return refused.push(`${name}: ${req.t('the photo must be a JPG or PNG')}`);
    if (file.size > MAX_ICON_BYTES) return refused.push(`${name}: ${req.t('the photo is over the 1 MB limit')}`);
    saveFighterPhoto(db, fighter.id, { data: file.buffer, contentType: type.contentType, userId: req.user.id });
    req.logActivity('athlete.photo', `Uploaded a photo of ${name} (${req.user.club_name})`);
    saved.photo += 1;
    return undefined;
  });
  const count = (n, one, many) => (n === 1 ? req.t(one) : req.t(many, { n }));
  if (saved.document + saved.photo > 0) {
    const parts = [[saved.document, '1 document', '{n} documents'], [saved.photo, '1 photo', '{n} photos']].filter(([n]) => n > 0).map(([n, one, many]) => count(n, one, many));
    req.flash('success', req.t('Saved {list}.', { list: parts.join(req.t(' and ')) }));
  }
  if (refused.length > 0) req.flash('error', req.t('Not saved: {list}.', { list: refused.join('; ') }));
  if (saved.document + saved.photo + refused.length === 0) req.flash('error', 'Choose some files first.');
  return res.redirect(back);
});

// The file names that match every athlete exactly, for clubs preparing their files on a computer.
router.get('/fighters/file-names.xlsx', wrap(async (req, res) => {
  const rows = batchAthletes(req)
    .sort((a, b) => fileNameOf(a).localeCompare(fileNameOf(b)))
    .map((f) => [f.last_name, f.first_name, `${fileNameOf(f)} - ${f.label}`, `${fileNameOf(f)} - photo`]);
  return sendXlsx(res, 'athlete-file-names.xlsx', [
    sheet('File names', ['Last name', 'First name', 'Document file name (then .pdf, .jpg or .png)', 'Photo file name (then .jpg or .png)'], rows, [18, 18, 44, 36]),
  ]);
}));

router.get('/fighters/:id(\\d+)/document', (req, res) => {
  const fighter = ownFighter(req, req.params.id);
  if (!fighter) return notFound(res);
  return documentPage(req, res, fighter);
});

// An athlete's photo: for the club's list, the officials' athlete page and the card.
function photoPage(req, res, fighter, status = 200, error = null) {
  const photo = getFighterPhoto(req.app.locals.db, fighter.id);
  return res.status(status).render('club/photo', { title: 'Athlete photo', fighter, photoAt: photo && photo.uploaded_at, error });
}

router.get('/fighters/:id(\\d+)/photo', (req, res) => {
  const fighter = ownFighter(req, req.params.id);
  if (!fighter) return notFound(res);
  return photoPage(req, res, fighter);
});

router.post('/fighters/:id(\\d+)/photo', (req, res) => {
  const fighter = ownFighter(req, req.params.id);
  if (!fighter) return notFound(res);
  if (req.uploadError) return photoPage(req, res, fighter, 400, req.uploadError);
  if (!req.file) return photoPage(req, res, fighter, 400, 'Choose a photo to upload.');
  const type = detectPhotoType(req.file.buffer);
  if (!type) return photoPage(req, res, fighter, 400, 'That file type is not accepted. Upload a JPG or PNG photo.');
  saveFighterPhoto(req.app.locals.db, fighter.id, { data: req.file.buffer, contentType: type.contentType, userId: req.user.id });
  req.logActivity('athlete.photo', `Uploaded a photo of ${fighter.first_name} ${fighter.last_name} (${req.user.club_name})`);
  req.flash('success', req.t('Photo saved for {name}.', { name: `${fighter.first_name} ${fighter.last_name}` }));
  return res.redirect('/club');
});

router.post('/fighters/:id(\\d+)/photo/delete', (req, res) => {
  const fighter = ownFighter(req, req.params.id);
  if (!fighter) return notFound(res);
  if (deleteFighterPhoto(req.app.locals.db, fighter.id)) {
    req.logActivity('athlete.photo_removed', `Removed the photo of ${fighter.first_name} ${fighter.last_name} (${req.user.club_name})`);
    req.flash('success', req.t('Photo removed for {name}.', { name: `${fighter.first_name} ${fighter.last_name}` }));
  }
  return res.redirect('/club');
});

router.get('/fighters/:id(\\d+)/photo/file', (req, res) => {
  const fighter = ownFighter(req, req.params.id);
  const photo = fighter && getFighterPhoto(req.app.locals.db, fighter.id);
  if (!photo) return notFound(res);
  return sendPhoto(res, photo);
});

router.get('/fighters/:id(\\d+)/document/file', (req, res) => {
  const fighter = ownFighter(req, req.params.id);
  const document = fighter && getFighterDocument(req.app.locals.db, fighter.id);
  if (!document) return notFound(res);
  return sendDocument(res, document);
});

router.post('/fighters/:id(\\d+)/document', (req, res) => {
  const { db } = req.app.locals;
  const fighter = ownFighter(req, req.params.id);
  if (!fighter) return notFound(res);
  if (documentLocked(db, fighter.id)) {
    return documentPage(req, res, fighter, 400, 'This athlete has an approved registration, so their document is locked. Ask the organiser if it needs changing.');
  }
  if (req.uploadError) return documentPage(req, res, fighter, 400, req.uploadError);
  if (!req.file) return documentPage(req, res, fighter, 400, 'Choose a file to upload.');
  const type = acceptedDocument(req.file.buffer, req.site.documentTypes);
  if (!type) return documentPage(req, res, fighter, 400, `That file type is not accepted. Upload ${acceptedDocumentText(req.site.documentTypes)}.`);
  const small = cardPictureProblem(req.file.buffer);
  if (small) return documentPage(req, res, fighter, 400, small);

  saveFighterDocument(db, fighter, { data: req.file.buffer, contentType: type.contentType, userId: req.user.id });
  const label = documentLabel(documentTypeFor(fighter.belt_rank));
  req.logActivity('document.uploaded', `Uploaded the ${label} for ${fighter.first_name} ${fighter.last_name} (${req.user.club_name})`);
  const saved = req.t('{document} saved for {name}.', { document: req.t(label), name: `${fighter.first_name} ${fighter.last_name}` });
  req.flash('success', `${saved[0].toUpperCase()}${saved.slice(1)}`);
  afterNewCard(req, fighter);
  return res.redirect(entryPageBack(req.query.back) || '/club');
});

// Whether a new entry of these athletes is approved straight away: the Settings switch is on,
// cards are required, every athlete's card is checked, and the draw hasn't happened.
function approvesOnEntry(req, competition, fighterIds) {
  const { db } = req.app.locals;
  return req.site.requireDocument && req.site.autoApproveChecked
    && uncheckedCards(db, fighterIds).size === 0 && !hasBoutList(db, competition.id);
}

// After a new card: entries refused over the old one go back for review, and admins hear about it.
function afterNewCard(req, fighter) {
  const { db } = req.app.locals;
  const name = `${fighter.first_name} ${fighter.last_name}`;
  const { reopened, locked } = reopenCardRejections(db, fighter.id);
  reopened.forEach((c) => {
    req.logActivity('card.reopened', `${name} (${req.user.club_name}) has a new card: ${c.count} entr${c.count === 1 ? 'y' : 'ies'} back for review`, c.id);
    addNotifications(db, adminIds(db), `${name} (${req.user.club_name}) has a new card for ${c.name}: check it.`, `/admin/competitions/${c.id}/cards?fighter=${fighter.id}`);
  });
  if (reopened.length > 0) req.flash('success', req.t("{name}'s entries for {competitions} are back for review with the new card.", { name, competitions: reopened.map((c) => c.name).join(', ') }));
  if (locked.length > 0) req.flash('error', req.t("The bout list for {competitions} is already drawn, so {name}'s refused entry stays refused. Contact the organiser.", { name, competitions: locked.join(', ') }));
}

router.get('/fighters/:id(\\d+)/edit', (req, res) => {
  const fighter = ownFighter(req, req.params.id);
  if (!fighter) return notFound(res);
  if (hasActiveRegistration(req.app.locals.db, fighter.id)) {
    req.flash('error', 'This athlete has an active registration. Withdraw it before editing, so their division stays correct.');
    return res.redirect('/club');
  }
  return res.render('club/fighter_form', {
    title: 'Edit athlete',
    fighter,
    errors: [],
    action: `/club/fighters/${fighter.id}`,
  });
});

router.post('/fighters/:id(\\d+)', (req, res) => {
  const { db } = req.app.locals;
  const fighter = ownFighter(req, req.params.id);
  if (!fighter) return notFound(res);
  if (hasActiveRegistration(db, fighter.id)) {
    req.flash('error', 'This athlete has an active registration. Withdraw it before editing, so their division stays correct.');
    return res.redirect('/club');
  }
  const { values, errors } = readFighter(req.body);
  if (errors.length > 0) {
    return res.status(400).render('club/fighter_form', {
      title: 'Edit athlete',
      fighter: values,
      errors,
      action: `/club/fighters/${fighter.id}`,
    });
  }
  db.prepare(
    `UPDATE fighters SET first_name = @first_name, last_name = @last_name, gender = @gender,
       date_of_birth = @date_of_birth, belt_rank = @belt_rank WHERE id = @id`
  ).run({ ...values, id: fighter.id });
  req.logActivity('athlete.updated', `Updated ${values.first_name} ${values.last_name} (${req.user.club_name})`);
  // The card was checked against the old name, birth date and belt.
  if (['first_name', 'last_name', 'date_of_birth', 'belt_rank'].some((k) => String(values[k]) !== String(fighter[k]))) clearCardCheck(db, fighter.id);
  // A grading card can't prove a black belt, or the other way round.
  if (documentTypeFor(values.belt_rank) !== documentTypeFor(fighter.belt_rank)) {
    db.prepare('DELETE FROM fighter_documents WHERE fighter_id = ?').run(fighter.id);
    req.flash('success', req.t('Athlete updated. Their new belt needs a {document}, so please upload one.', { document: req.t(documentLabel(documentTypeFor(values.belt_rank))) }));
    return res.redirect(`/club/fighters/${fighter.id}/document`);
  }
  req.flash('success', 'Athlete updated.');
  return res.redirect('/club');
});

router.post('/fighters/:id(\\d+)/delete', (req, res) => {
  const { db } = req.app.locals;
  const fighter = ownFighter(req, req.params.id);
  if (!fighter) return notFound(res);
  if (hasEntryHistory(db, fighter.id)) {
    req.flash('error', 'This athlete has registration history and cannot be removed.');
  } else {
    db.prepare('DELETE FROM fighters WHERE id = ?').run(fighter.id);
    req.logActivity('athlete.removed', `Removed ${fighter.first_name} ${fighter.last_name} from ${req.user.club_name}`);
    req.flash('success', 'Athlete removed.');
  }
  return res.redirect('/club');
});

function competitionForClub(req) {
  const competition = req.app.locals.db.prepare('SELECT * FROM competitions WHERE id = ?').get(req.params.id);
  return competition && competition.status !== 'draft' ? competition : null;
}

router.get('/competitions/:id(\\d+)', (req, res) => {
  const { db } = req.app.locals;
  const competition = competitionForClub(req);
  if (!competition) return notFound(res);
  if (!hasKyorugi(competition)) return res.redirect(`/club/competitions/${competition.id}/poomsae`);

  const registrations = db
    .prepare(`${REGISTRATION_SELECT} WHERE r.competition_id = ? AND r.club_id = ? ORDER BY f.last_name, f.first_name`)
    .all(competition.id, req.user.club_id);
  const setup = loadDivisionSetup(db, competition.id);
  const active = new Set(registrations.filter((r) => r.status !== 'rejected').map((r) => r.fighter_id));
  const available = db
    .prepare('SELECT * FROM fighters WHERE club_id = ? ORDER BY last_name, first_name')
    .all(req.user.club_id)
    .filter((f) => !active.has(f.id))
    .map((f) => ({
      ...f,
      age: competitionAge(f.date_of_birth, competition.event_date, competition.age_basis),
      options: divisionOptions({ fighter: f, competition, ...setup }),
      lastClassId: (registrations.find((r) => r.fighter_id === f.id) || {}).weight_class_id,
      hasDocument: Boolean(db.prepare('SELECT 1 FROM fighter_documents WHERE fighter_id = ?').get(f.id)),
    }));

  return res.render('club/enter', {
    title: competition.name,
    competition,
    registrations,
    available,
    open: isRegistrationOpen(competition),
  });
});

router.post('/competitions/:id(\\d+)/enter', (req, res) => {
  const { db } = req.app.locals;
  const competition = competitionForClub(req);
  if (!competition) return notFound(res);
  const back = `/club/competitions/${competition.id}`;

  if (!isRegistrationOpen(competition)) {
    req.flash('error', 'Registration for this competition is closed.');
    return res.redirect(back);
  }

  const fighterIds = toArray(req.body.fighter_ids);
  if (fighterIds.length === 0) {
    req.flash('error', 'Select at least one athlete.');
    return res.redirect(back);
  }

  let entered = 0;
  const approved = [];
  fighterIds.forEach((id) => {
    const fighter = ownFighter(req, id);
    if (!fighter) return;
    const result = enterFighter(db, competition, fighter, req.body[`weight_class_${fighter.id}`]);
    if (result.ok) {
      entered += 1;
      req.logActivity(
        'registration.entered',
        `Entered ${fighter.first_name} ${fighter.last_name} (${req.user.club_name}) in ${result.placement.weightClass.label}: ${competition.name}`,
        competition.id
      );
      if (approvesOnEntry(req, competition, [fighter.id])) {
        const reg = db.prepare("SELECT id FROM registrations WHERE competition_id = ? AND fighter_id = ? AND status = 'pending'").get(competition.id, fighter.id);
        db.prepare("UPDATE registrations SET status = 'approved', review_note = '', reviewed_at = datetime('now'), card_problem = 0 WHERE id = ?").run(reg.id);
        req.logActivity('registration.auto_approved', `Approved ${fighter.first_name} ${fighter.last_name} (${req.user.club_name}) on entry, as their card is checked: ${competition.name}`, competition.id);
        approved.push(reg.id);
      }
    } else {
      req.flash('error', `${fighter.first_name} ${fighter.last_name}: ${req.t(result.error)}`);
    }
  });
  notifyRegistrationDecisions(req.app.locals.notify, competition, approved, 'approved');
  const waiting = entered - approved.length;
  if (approved.length > 0) req.flash('success', approved.length === 1 ? req.t('1 athlete approved straight away: card already checked.') : req.t('{n} athletes approved straight away: card already checked.', { n: approved.length }));
  if (waiting > 0) req.flash('success', waiting === 1 ? req.t('1 athlete submitted for approval.') : req.t('{n} athletes submitted for approval.', { n: waiting }));
  return res.redirect(back);
});

router.post('/competitions/:id(\\d+)/withdraw/:regId(\\d+)', (req, res) => {
  const { db } = req.app.locals;
  const entry = db
    .prepare(
      `SELECT f.first_name, f.last_name, c.name AS competition FROM registrations r
       JOIN fighters f ON f.id = r.fighter_id JOIN competitions c ON c.id = r.competition_id WHERE r.id = ?`
    )
    .get(req.params.regId);
  const result = db
    .prepare("DELETE FROM registrations WHERE id = ? AND competition_id = ? AND club_id = ? AND status != 'approved'")
    .run(req.params.regId, req.params.id, req.user.club_id);
  if (result.changes > 0) {
    req.logActivity(
      'registration.withdrawn',
      `Withdrew ${entry.first_name} ${entry.last_name} (${req.user.club_name}) from ${entry.competition}`,
      Number(req.params.id)
    );
    req.flash('success', 'Registration withdrawn.');
  } else {
    req.flash('error', 'That registration cannot be withdrawn. Approved athletes must be released by the organiser.');
  }
  return res.redirect(`/club/competitions/${req.params.id}`);
});

const poomsaePath = (competition) => `/club/competitions/${competition.id}/poomsae`;

function poomsaeCompetition(req) {
  const competition = competitionForClub(req);
  return competition && hasPoomsae(competition) ? competition : null;
}

router.get('/competitions/:id(\\d+)/poomsae', (req, res) => {
  const { db } = req.app.locals;
  const competition = poomsaeCompetition(req);
  if (!competition) return notFound(res);
  const setup = loadDivisionSetup(db, competition.id);
  const athletes = db
    .prepare(
      `SELECT f.*, EXISTS (SELECT 1 FROM fighter_documents d WHERE d.fighter_id = f.id) AS has_document
       FROM fighters f WHERE f.club_id = ? ORDER BY f.last_name, f.first_name`
    )
    .all(req.user.club_id)
    .map((f) => ({
      ...f,
      age: competitionAge(f.date_of_birth, competition.event_date, competition.age_basis),
      fits: placeEntry({ event: 'individual', members: [f], competition, ageGroups: setup.poomsaeAgeGroups, beltGroups: setup.beltGroups }),
      fitsFor: Object.fromEntries(Object.keys(POOMSAE_EVENTS).map((event) => [event, placeEntry({ event, members: [f], competition, ageGroups: setup.poomsaeAgeGroups, beltGroups: setup.beltGroups, checkSize: false })])),
    }));
  const entries = listPoomsaeEntries(db, competition.id, { clubId: req.user.club_id });
  // Places need every club's scores, but only this club's entries are listed. Like
  // the kyorugi bout list, the orders and brackets of the club's divisions show
  // once the admin publishes them.
  const everyone = listPoomsaeEntries(db, competition.id);
  const divisions = poomsaeDivisions(everyone, competition, loadPoomsaeBrackets(db, competition.id, everyone), loadPoomsaeSettings(db, competition.id));
  const divisionOf = new Map(divisions.flatMap((d) => d.entries.map((e) => [e.id, d])));
  const ranked = new Map(divisions.flatMap((d) => d.entries).map((e) => [e.id, e]));
  const inEvent = (event) => new Set(entries.filter((e) => e.event === event && e.status !== 'rejected').flatMap((e) => e.athletes.map((a) => a.id)));
  return res.render('club/poomsae', {
    title: `${competition.name}: poomsae`,
    competition,
    athletes,
    free: Object.fromEntries(Object.keys(POOMSAE_EVENTS).map((event) => {
      const taken = inEvent(event);
      return [event, athletes.filter((a) => a.has_document && a.fitsFor[event].ok && !taken.has(a.id))];
    })),
    entries: entries.map((e) => {
      const division = divisionOf.get(e.id);
      return { ...e, result: division ? entryResult(ranked.get(e.id), division) : '' };
    }),
    pages: poomsaeBoutList(db, competition, { clubId: req.user.club_id, published: true }),
    open: isRegistrationOpen(competition),
  });
});

router.get('/competitions/:id(\\d+)/poomsae.pdf', (req, res) => {
  const { db } = req.app.locals;
  const competition = poomsaeCompetition(req);
  if (!competition) return notFound(res);
  const pages = poomsaeBoutList(db, competition, { clubId: req.user.club_id, published: true });
  if (pages.length === 0) return notFound(res);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="poomsae-list-competition-${competition.id}.pdf"`);
  return writeBoutListPdf(res, { competition, divisions: pages, dateLabel: formatEventDates(getEventDates(db, competition.id)) });
});

router.post('/competitions/:id(\\d+)/poomsae/enter', (req, res) => {
  const { db } = req.app.locals;
  const competition = poomsaeCompetition(req);
  if (!competition) return notFound(res);
  if (!isRegistrationOpen(competition)) {
    req.flash('error', 'Registration for this competition is closed.');
    return res.redirect(poomsaePath(competition));
  }
  const event = POOMSAE_EVENTS[req.body.event] ? req.body.event : null;
  if (!event) return notFound(res);
  // Individuals are ticked in a list, each its own entry. A pair or team is one entry.
  const groups = POOMSAE_EVENTS[event].size === 1
    ? toArray(req.body.fighter_ids).map((id) => [id])
    : [toArray(req.body.member).filter(Boolean)];
  if (groups.length === 0 || groups[0].length === 0) {
    req.flash('error', POOMSAE_EVENTS[event].size === 1 ? 'Select at least one athlete.' : `Choose the athletes for the ${POOMSAE_EVENTS[event].label.toLowerCase()}.`);
    return res.redirect(poomsaePath(competition));
  }
  let entered = 0;
  const approved = [];
  groups.forEach((ids) => {
    const fighters = ids.map((id) => ownFighter(req, id));
    if (fighters.some((f) => !f)) return;
    const result = enterPoomsae(db, competition, req.user.club_id, event, fighters);
    const names = fighters.map((f) => `${f.first_name} ${f.last_name}`).join(', ');
    if (result.ok) {
      entered += 1;
      req.logActivity('poomsae.entered', `Entered ${names} (${req.user.club_name}) in poomsae ${event}: ${competition.name}`, competition.id);
      // A pair or team only when every athlete in it has a checked card.
      if (approvesOnEntry(req, competition, fighters.map((f) => f.id))) {
        db.prepare("UPDATE poomsae_entries SET status = 'approved', review_note = '', reviewed_at = datetime('now'), card_problem = 0 WHERE id = ?").run(result.id);
        req.logActivity('poomsae.auto_approved', `Approved the poomsae ${event} entry of ${names} (${req.user.club_name}) on entry, as their cards are checked: ${competition.name}`, competition.id);
        approved.push(getPoomsaeEntry(db, competition.id, result.id));
      }
    } else {
      req.flash('error', `${names || req.t(POOMSAE_EVENTS[event].label)}: ${req.t(result.error)}`);
    }
  });
  notifyPoomsaeDecisions(req.app.locals.notify, competition, approved, 'approved');
  const label = req.t(POOMSAE_EVENTS[event].label).toLowerCase();
  const waiting = entered - approved.length;
  const n = (count, one, many) => (count === 1 ? req.t(one, { event: label }) : req.t(many, { event: label, n: count }));
  if (approved.length > 0) req.flash('success', n(approved.length, '1 {event} entry approved straight away: cards already checked.', '{n} {event} entries approved straight away: cards already checked.'));
  if (waiting > 0) req.flash('success', n(waiting, '1 {event} entry submitted for approval.', '{n} {event} entries submitted for approval.'));
  return res.redirect(poomsaePath(competition));
});

router.post('/competitions/:id(\\d+)/poomsae/:entryId(\\d+)/withdraw', (req, res) => {
  const { db } = req.app.locals;
  const competition = poomsaeCompetition(req);
  if (!competition) return notFound(res);
  const entry = listPoomsaeEntries(db, competition.id, { clubId: req.user.club_id }).find((e) => e.id === Number(req.params.entryId));
  if (entry && withdrawPoomsae(db, competition.id, req.user.club_id, entry.id)) {
    req.logActivity('poomsae.withdrawn', `Withdrew the poomsae ${entry.event} entry of ${entry.names} (${req.user.club_name}) from ${competition.name}`, competition.id);
    req.flash('success', 'Entry withdrawn.');
  } else {
    req.flash('error', 'That entry cannot be withdrawn. Approved entries must be released by the organiser.');
  }
  return res.redirect(poomsaePath(competition));
});

function publishedCompetition(req) {
  const competition = competitionForClub(req);
  return competition && competition.bouts_published_at ? competition : null;
}

// Coaches see the divisions their club has athletes in, plus overall medals.
function clubDivisions(req, competition) {
  const all = loadBoutList(req.app.locals.db, competition.id);
  const mine = all.filter((division) =>
    division.bouts.some((b) => [b.blue, b.red].some((s) => s && s.clubId === req.user.club_id))
  );
  return { all, mine };
}

// The club's bouts live on the shared bout list, filtered to the club (both events,
// with each athlete's next bout). This address stays for links already sent.
router.get('/competitions/:id(\\d+)/bouts', (req, res) => {
  const competition = publishedCompetition(req);
  if (!competition) return notFound(res);
  return res.redirect(`/competitions/${competition.id}/bouts?club=mine`);
});

router.get('/competitions/:id(\\d+)/bouts.pdf', (req, res) => {
  const competition = publishedCompetition(req);
  if (!competition) return notFound(res);
  const { mine } = clubDivisions(req, competition);
  if (mine.length === 0) return notFound(res);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="bout-list-competition-${competition.id}.pdf"`);
  return writeBoutListPdf(res, {
    competition,
    divisions: mine,
    dateLabel: formatEventDates(getEventDates(req.app.locals.db, competition.id)),
  });
});

module.exports = router;
