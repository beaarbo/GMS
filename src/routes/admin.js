const express = require('express');
const { WT_PSS_REFERENCE, wtPssReference, readPssSize, readHitLevel,
  beltName,
  GENDERS,
  isValidDate,
  formatEventDates,
  formatDay,
  formatWeightLimits,
  validateSetup,
} = require('../divisions');
const { OPEN_TO, readSchoolLevels, openToText } = require('../entryRule');
const {
  loadDivisionSetup,
  countRegistrations,
  competitionStats,
  competitionOverview,
  competitionStage,
  saveDivisionSetup,
  saveBeltEvents,
  savePoomsaeAgeGroups,
  getEventDates,
  saveEventDates,
  createCompetition,
  DESCRIPTION_TEMPLATE,
  describedCompetition,
  deadlinePassed,
  hasBoutList,
  deleteBoutList,
  generateBoutList,
  applyAllSchedules,
  loadDivisionDays,
  loadDivisionCourts,
  saveDivisionCourts,
  saveDivisionDays,
  savePoomsaeSchedule,
  eventDayChoice,
  readEventDay,
  saveEventDay,
  loadBoutList,
  listBouts,
  poomsaeCourtItems,
  competitionProgramme,
  hasResults,
  setCourtMode,
  uncheckedCards,
  markCardChecked,
  cardQueue,
  sameCards,
  reviewPoomsae,
  pendingEntriesOf,
  CARD_REASONS,
  clearAllResults,
  getFighterDocument,
  weighInCounts,
  saveCompetitionLogo,
  hasCompetitionLogo,
  listCompetitionPhotos,
  addCompetitionPhoto,
  deleteCompetitionPhoto,
  listCompetitionFiles,
  getCompetitionFile,
  addCompetitionFile,
  deleteCompetitionFile,
  createOfficialAccount,
  updateOfficialAccount,
  readOfficialForm,
  officialAccess,
  OFFICIAL_PERMISSIONS,
  stationLabel,
  readStation,
  makeLoginQr,
  cancelLoginQr,
  createCoachAccount,
  createSubAdmin,
  listOrganisers,
  listInvites,
  saveInvites,
  assignOrganiser,
  unassignOrganiser,
  extendOrganiser,
  removeOrganiser,
  organiserStations,
  copyCompetitionSetup,
  savePssSettings,
  officialExpired,
  removeSubAdmin,
  removeOfficial,
  today,
  listNews,
  deleteCoachAccount,
  competitionFootprint,
  deleteCompetition,
  swapAthletes,
  withdrawAthlete,
  reinstateAthlete,
  redrawDivision,
  listWithdrawn,
  mergeDivision,
  unmergeRegistration,
  hasPoomsaeResults,
  listPoomsaeEntries,
  REGISTRATION_SELECT,
  DIVISION_ORDER,
  listDesignatedPoomsae,
  getClubIcon,
} = require('../services');
const QRCode = require('qrcode');
const { sendDocument, detectIconType, detectAttachmentType, safeFilename, MAX_ICON_BYTES, MAX_COMPETITION_PHOTOS, MAX_COMPETITION_PHOTO_BYTES } = require('../documents');
const { ACTIVITY_CATEGORIES, listActivity, countActivity, formatActivityTime } = require('../activity');
const { notifyRegistrationDecisions, notifyPoomsaeDecisions, notifyBoutListPublished, notifyInvitedClubs, notifyDivisionMerged, notifyAccountChange, sendAdminInvite, sendOrganiserInvite } = require('../notifications');
const { layoutBracket } = require('../bracket');
const { writeBoutListPdf } = require('../boutlistPdf');
const { writePaperPack, runningOrders, athletesByClub } = require('../paperPack');
const { entriesSheets, placingsSheets, sendXlsx } = require('../exports');
const { cardAthletes, cardClubs, writeAthleteCards } = require('../athleteCards');
const { clean, emailError, toArray, requireRole, requireOwner, notFound, wrap, passwordError, readSetup, readBeltEvents, readPoomsaeAges } = require('./helpers');
const { createDemoCompetition, removeDemoData, loadDemo } = require('../demo');
const { resultsPath, poomsaeDrawSummary, readPoomsaeSchedule, drawReadyPoomsae, addUnitQr } = require('./competitionDay');
const { createBackup, pruneBackups, listBackups } = require('../backups');
const { readMapLocation } = require('../maps');
const { EVENT_TYPES, POOMSAE_FORMATS, MAX_CUT, AGE_FAMILIES, hasKyorugi, hasPoomsae, validatePoomsaeAgeGroups } = require('../poomsae');

const router = express.Router();
// Organisers only get this far in their own competitions and station logins (organiserGate);
// a route inside a competition that's only for admins says admin itself.
router.use(requireRole(['admin', 'organiser']));
const admin = requireRole('admin');

const FILTER_KEYS = ['status', 'club', 'gender', 'age', 'belt', 'weight'];

const MAX_EVENT_DAYS = 14;

// lockedFirstDay is set once registrations exist, because ages are calculated
// from the first day. Later days can still be added or removed.
function readCompetition(body, lockedFirstDay = null) {
  const entered = toArray(body.event_dates).map((value) => clean(value, 10)).filter(Boolean);
  const eventDates = [...new Set([...(lockedFirstDay ? [lockedFirstDay] : []), ...entered])].sort();
  const values = {
    name: clean(body.name),
    event_dates: eventDates,
    event_date: eventDates[0] || '',
    registration_deadline: clean(body.registration_deadline, 10),
    registration_deadline_time: clean(body.registration_deadline_time, 5) || '23:59',
    venue: clean(body.venue),
    entry_fee: clean(body.entry_fee, 200),
    map_query: '',
    description: typeof body.description === 'string' ? body.description.replace(/\r\n?/g, '\n').trim().slice(0, 5000) : '',
    age_basis: 'year',
    events: EVENT_TYPES[body.events] ? body.events : 'kyorugi',
    poomsae_format: POOMSAE_FORMATS[body.poomsae_format] ? body.poomsae_format : 'score',
    poomsae_cut: clean(body.poomsae_cut, 3) === '' ? 16 : Number(clean(body.poomsae_cut, 3)),
    // Blank means no limit.
    open_to: OPEN_TO[body.open_to] ? body.open_to : 'international',
    school_levels: readSchoolLevels(body.school_levels),
    max_per_club_division: clean(body.max_per_club_division, 3) === '' ? null : Number(clean(body.max_per_club_division, 3)),
  };
  const errors = [];
  if (values.max_per_club_division !== null && (!Number.isInteger(values.max_per_club_division) || values.max_per_club_division < 1 || values.max_per_club_division > 50)) {
    errors.push('Enter a club limit per division between 1 and 50, or leave it blank for no limit.');
  }
  if (!Number.isInteger(values.poomsae_cut) || values.poomsae_cut < 2 || values.poomsae_cut > MAX_CUT) {
    errors.push(`Enter how many go from the poomsae score round into the bracket, from 2 to ${MAX_CUT}.`);
  }
  if (values.open_to === 'schools' && !values.school_levels) errors.push('Tick at least one level of school that can enter.');
  if (!values.name) errors.push('Enter a competition name.');
  if (!values.venue) errors.push('Enter a venue.');
  const map = readMapLocation(body.map_query);
  if (map.ok) values.map_query = map.query;
  else errors.push(map.error);
  if (!values.description) errors.push('Enter a description for clubs.');
  if (eventDates.length === 0) errors.push('Enter at least one event date.');
  if (!eventDates.every(isValidDate)) errors.push('Enter valid event dates.');
  if (eventDates.length > MAX_EVENT_DAYS) errors.push(`A competition can have at most ${MAX_EVENT_DAYS} days.`);
  if (lockedFirstDay && values.event_date !== lockedFirstDay) {
    errors.push('Clubs have registered, so no event date can be earlier than the first day.');
  }
  if (!isValidDate(values.registration_deadline)) errors.push('Enter a valid registration deadline.');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(values.registration_deadline_time)) errors.push('Enter a valid deadline time.');
  if (errors.length === 0 && values.registration_deadline > values.event_date) {
    errors.push('The registration deadline must be on or before the first event date.');
  }
  return { values, errors };
}

function loadCompetition(req, res, next) {
  const competition = req.app.locals.db.prepare('SELECT * FROM competitions WHERE id = ?').get(req.params.id);
  if (!competition) return notFound(res);
  req.competition = competition;
  return next();
}

function competitionsWithCounts(db) {
  return db
    .prepare(
      `SELECT comp.*,
         SUM(r.status = 'pending') AS pending,
         SUM(r.status = 'approved') AS approved,
         SUM(r.status = 'rejected') AS rejected,
         (SELECT COUNT(*) FROM bouts b WHERE b.competition_id = comp.id) AS bout_count,
         (SELECT COUNT(*) FROM poomsae_entries p WHERE p.competition_id = comp.id AND p.status = 'pending') AS poomsae_pending,
         (SELECT COUNT(*) FROM poomsae_entries p WHERE p.competition_id = comp.id AND p.status = 'approved') AS poomsae_approved,
         (SELECT COUNT(*) FROM poomsae_entries p WHERE p.competition_id = comp.id) AS poomsae_count,
         (SELECT MAX(d.event_date) FROM competition_dates d WHERE d.competition_id = comp.id) AS last_day
       FROM competitions comp LEFT JOIN registrations r ON r.competition_id = comp.id
       GROUP BY comp.id ORDER BY comp.status = 'closed', comp.event_date`
    )
    .all();
}

// Things the admin should act on, most urgent first, each with where to do it.
function attentionItems(db, competitions, { emailConfigured, backupsDir, t }) {
  const items = [];
  if (!emailConfigured) {
    items.push({ level: 'error', text: 'Email is not set up, so password resets, approvals and reminders aren\'t sent.', href: '/admin/email', link: 'Check email settings' });
  }
  const applications = db.prepare("SELECT COUNT(*) AS n FROM club_applications WHERE status = 'pending'").get().n;
  if (applications > 0) {
    items.push({ level: 'info', text: `${applications} coach application${applications === 1 ? ' is' : 's are'} waiting for approval.`, href: '/admin/clubs', link: 'Review' });
  }
  const upcomingOrRunning = (c) => !c.last_day || c.last_day >= today();
  competitions.forEach((c) => {
    if (c.pending > 0) {
      items.push({ level: 'info', text: t(c.pending === 1 ? '{count} registration waiting for review in {name}.' : '{count} registrations waiting for review in {name}.', { count: c.pending, name: c.name }), href: `/admin/competitions/${c.id}/registrations?status=pending`, link: 'Review' });
      // Cards to check come before approving: point there, as the competition's next step does.
      const next = competitionStage(db, c).next;
      if (next && next.href.endsWith('/cards')) Object.assign(items[items.length - 1], { href: next.href, link: 'Check cards' });
    }
    if (c.poomsae_pending > 0) {
      items.push({ level: 'info', text: t(c.poomsae_pending === 1 ? '{count} poomsae entry waiting for review in {name}.' : '{count} poomsae entries waiting for review in {name}.', { count: c.poomsae_pending, name: c.name }), href: `/admin/competitions/${c.id}/registrations#poomsae`, link: 'Review' });
    }
    // Between registration and the event, the same next step its pages show (weigh-in,
    // draw, publish, kyorugi and poomsae alike). Entry reviews are listed above; a draft
    // only when it's missing what it needs to open.
    if (c.status !== 'open' && (c.status === 'draft' || upcomingOrRunning(c))) {
      const stage = competitionStage(db, c);
      const wanted = { draft: stage.next && stage.next.href.endsWith('/files'), closed: true, drawn: true }[stage.stage];
      if (wanted && stage.next && !stage.next.href.includes('/registrations')) {
        items.push({ level: 'info', text: `${c.name}: ${stage.note}`, href: stage.next.href, link: stage.next.label });
      }
    }
  });
  if (backupsDir) {
    const [latest] = listBackups(backupsDir);
    const ageDays = latest ? (Date.now() - new Date(latest.createdAt.replace(' ', 'T')).getTime()) / 86400000 : Infinity;
    if (ageDays > 2) {
      items.push({ level: 'error', text: latest ? `The newest backup is ${Math.floor(ageDays)} days old.` : 'There are no backups yet.', href: '/admin/backups', link: 'Backups' });
    }
  }
  return items;
}

// An overview of the whole site: what needs doing, totals, what's coming up, and recent changes.
router.get('/', (req, res) => {
  const { db, notify, backups } = req.app.locals;
  const competitions = competitionsWithCounts(db);
  const count = (sql) => db.prepare(sql).get().n;
  const emailConfigured = Boolean(notify.mailer.configured);
  // Until a first competition has opened registration: the steps to get there, instead of totals of nothing.
  const starting = competitions.every((c) => c.status === 'draft');
  const [draft] = competitions;
  res.render('admin/dashboard', {
    title: 'Admin dashboard',
    attention: attentionItems(db, competitions, { emailConfigured, backupsDir: backups && backups.dir, t: req.t })
      .filter((item) => !starting || item.href !== '/admin/email'),
    steps: starting ? [
      { done: emailConfigured, label: 'Set up email', detail: 'So coaches get their passwords, approvals and reminders.', href: '/admin/email' },
      { done: count('SELECT COUNT(*) AS n FROM clubs') > 0, label: 'Add your clubs', detail: 'Each club gets its own login, and its coaches enter its athletes.', href: '/admin/clubs' },
      { done: Boolean(draft), label: 'Create a competition', detail: 'Just its name, venue and dates. Only you see it until you open it.', href: '/admin/competitions/new' },
      { done: false, label: 'Open registration', detail: 'Add a logo and description, then let clubs enter.', href: draft ? `/admin/competitions/${draft.id}/edit#open-registration` : null },
    ] : null,
    totals: {
      open: competitions.filter((c) => c.status === 'open').length,
      closed: competitions.filter((c) => c.status === 'closed').length,
      draft: competitions.filter((c) => c.status === 'draft').length,
      clubs: count('SELECT COUNT(*) AS n FROM clubs'),
      coaches: count("SELECT COUNT(*) AS n FROM users WHERE role = 'coach' AND club_id IS NOT NULL"),
      officials: count("SELECT COUNT(*) AS n FROM users WHERE role = 'official'"),
      athletes: count('SELECT COUNT(*) AS n FROM fighters WHERE archived_at IS NULL'),
      news: count('SELECT COUNT(*) AS n FROM news_posts WHERE draft = 0'),
    },
    upcoming: competitions.filter((c) => c.status !== 'draft' && c.last_day && c.last_day >= today()).sort((a, b) => a.event_date.localeCompare(b.event_date)).slice(0, 4)
      .map((c) => ({ ...c, stage: competitionStage(db, c) })),
    activity: listActivity(db, { hideLogins: true }, { limit: 8, offset: 0 }),
    news: listNews(db, { signedIn: true, limit: 3 }),
    formatActivityTime,
  });
});

// Case-blind "contains" for the Competitions filter. The search's SQL uses instr, not LIKE,
// for the same reason: % and _ typed are plain text.
const contains = (text, q) => String(text || '').toLowerCase().includes(q.toLowerCase());

// One search over competitions, clubs and athletes (by name, either order); ?in=clubs, from
// Clubs and coaches, leaves competitions out.
router.get('/search', (req, res) => {
  const { db } = req.app.locals;
  const q = clean(req.query.q, 100);
  const scope = req.query.in === 'clubs' ? 'clubs' : 'all';
  const has = (...cols) => cols.map((c) => `instr(lower(${c}), lower(@q)) > 0`).join(' OR ');
  const limit = 50;
  const results = q ? {
    competitions: scope === 'clubs' ? [] : db.prepare(`SELECT * FROM competitions WHERE ${has('name', 'venue')} ORDER BY event_date DESC LIMIT ${limit}`).all({ q }),
    clubs: db.prepare(
      `SELECT c.id, c.name, c.country, (SELECT COUNT(*) FROM fighters f WHERE f.club_id = c.id AND f.archived_at IS NULL) AS athletes
       FROM clubs c WHERE ${has('c.name', 'c.affiliate_email', 'c.country')} ORDER BY c.name LIMIT ${limit}`
    ).all({ q }),
    athletes: db.prepare(
      `SELECT f.id, f.first_name, f.last_name, f.date_of_birth, f.belt_rank, f.club_id, c.name AS club_name
       FROM fighters f JOIN clubs c ON c.id = f.club_id
       WHERE f.archived_at IS NULL AND (${has("f.first_name || ' ' || f.last_name", "f.last_name || ' ' || f.first_name")})
       ORDER BY f.last_name, f.first_name LIMIT ${limit}`
    ).all({ q }),
  } : null;
  res.render('admin/search', { title: q ? `Search: ${q}` : 'Search', q, scope, results, limit });
});

// ?q= narrows the list to competitions whose name or venue contains it.
router.get('/competitions', (req, res) => {
  const q = clean(req.query.q, 100);
  const competitions = competitionsWithCounts(req.app.locals.db).filter((c) => req.user.manages(c.id)).filter((c) => !q || contains(c.name, q) || contains(c.venue, q));
  res.render('admin/competitions', { title: 'Competitions', competitions, q, demo: loadDemo(req.app.locals.db) });
});

// The demo competition, for showing the site off: the main admin makes it in one
// click and removes it the same way. The coaches' password is shown once, here.
router.post('/demo', requireOwner, wrap(async (req, res) => {
  const result = await createDemoCompetition(req.app.locals.db);
  if (!result.ok) {
    req.flash('error', result.error);
    return res.redirect('/admin/competitions');
  }
  req.logActivity('demo.created', 'Created the demo competition with its clubs, coaches and athletes', result.competitionId);
  req.flash('success', req.t('Demo competition created and published. Its {length} coaches log in with their club\'s email ({value}, {value2} and so on, listed under Accounts) and the password {password}. Note it now: it isn\'t shown again.', { length: (result.coaches.length), value: (result.coaches[0].email), value2: (result.coaches[1].email), password: (result.password) }));
  return res.redirect('/admin/competitions');
}));

router.post('/demo/remove', requireOwner, (req, res) => {
  const result = removeDemoData(req.app.locals.db);
  if (!result.ok) req.flash('error', result.error);
  else {
    req.logActivity('demo.removed', 'Removed the demo competition with its clubs, coaches and athletes');
    req.flash('success', 'Demo competition removed, with its clubs, coaches and athletes.');
    if (result.kept) req.flash('info', req.t('Demo clubs entered in another competition were kept: {count}.', { count: result.kept }));
  }
  return res.redirect('/admin/competitions');
});

// The form's own fields a new draft takes from the competition it starts from (?from=).
const STARTING_FIELDS = ['venue', 'description', 'age_basis', 'max_per_club_division', 'events', 'poomsae_format', 'poomsae_cut', 'map_query', 'registration_deadline_time', 'entry_fee', 'open_to', 'school_levels'];

// What a new draft gets for the details the short New competition form doesn't ask
// (they're set on Setup › Details): the starting competition's, else the Settings
// defaults, a description to fill in, and a deadline two weeks before the first day
// (not before today). Anything the form does send wins.
function newCompetitionDefaults(site, from, body) {
  const base = from
    ? Object.fromEntries(STARTING_FIELDS.map((f) => [f, from[f] === null || from[f] === undefined ? '' : String(from[f])]))
    : { ...Object.fromEntries(Object.entries(site.defaults.competition).map(([k, v]) => [k, v === null || v === undefined ? '' : String(v)])), description: DESCRIPTION_TEMPLATE };
  const firstDay = toArray(body.event_dates).map((d) => clean(d, 10)).filter(isValidDate).sort()[0];
  if (firstDay) {
    const twoWeeks = new Date(`${firstDay}T00:00:00Z`);
    twoWeeks.setUTCDate(twoWeeks.getUTCDate() - 14);
    const notBeforeToday = [twoWeeks.toISOString().slice(0, 10), today()].sort()[1];
    base.registration_deadline = notBeforeToday > firstDay ? firstDay : notBeforeToday;
  }
  return { ...base, ...body };
}
const startingPoint = (db, id) => (/^\d+$/.test(String(id || '')) ? db.prepare('SELECT * FROM competitions WHERE id = ?').get(Number(id)) || null : null);
const pastCompetitions = (db) => db.prepare('SELECT id, name, event_date FROM competitions ORDER BY event_date DESC, id DESC').all();

router.get('/competitions/new', admin, (req, res) => {
  const { age_basis, max_per_club_division, poomsae_format, poomsae_cut } = req.site.defaults.competition;
  // Starting from a past competition: its details, never its name or dates.
  const from = startingPoint(req.app.locals.db, req.query.from);
  res.render('admin/comp_form', {
    title: 'New competition',
    // The Settings page's defaults; courts, times and age groups follow on creation.
    competition: from ? Object.fromEntries(STARTING_FIELDS.map((f) => [f, from[f]])) : { age_basis, max_per_club_division, poomsae_format, poomsae_cut },
    errors: [],
    action: '/admin/competitions',
    locked: false,
    from,
    pastCompetitions: pastCompetitions(req.app.locals.db),
  });
});

// The new-competition form's optional logo and attachments, checked before
// anything is saved. Browsers send an empty part when no file is chosen.
function readNewCompetitionFiles(req) {
  const chosen = (name) => ((req.files && req.files[name]) || []).filter((f) => f.size > 0 && f.originalname);
  const errors = req.uploadError ? [req.uploadError] : [];
  let logo = null;
  const [logoFile] = chosen('logo');
  if (logoFile) {
    const type = detectIconType(logoFile.buffer);
    if (logoFile.size > MAX_ICON_BYTES) errors.push('The logo is over the 1 MB limit.');
    else if (!type) errors.push('The logo must be a JPG, PNG or WebP picture.');
    else logo = { data: logoFile.buffer, contentType: type.contentType };
  }
  const attachments = [];
  chosen('files').forEach((file) => {
    const type = detectAttachmentType(file.buffer, file.originalname);
    if (!type) {
      errors.push(`${file.originalname} is not an accepted file type. Attach PDF, Word (.docx), Excel (.xlsx), JPG, PNG or WebP files.`);
      return;
    }
    const filename = safeFilename(file.originalname, type.extension);
    attachments.push({ title: filename.replace(/\.[^.]*$/, ''), filename, contentType: type.contentType, data: file.buffer });
  });
  const photos = readPhotos(chosen('photos'), errors, MAX_COMPETITION_PHOTOS);
  return { logo, attachments, photos, errors, anyChosen: Boolean(logoFile) || chosen('files').length > 0 || chosen('photos').length > 0 };
}

// Checks chosen photos (JPG, PNG or WebP, up to 5 MB each), adding a message to
// errors for each problem. room = how many more the competition can take.
function readPhotos(files, errors, room) {
  if (files.length > room) {
    errors.push(room === 0 ? `A competition can have ${MAX_COMPETITION_PHOTOS} photos. Remove one to add another.` : `Only ${room} more photo${room === 1 ? '' : 's'} can be added (a competition can have ${MAX_COMPETITION_PHOTOS}).`);
    return [];
  }
  return files.flatMap((file) => {
    const type = detectIconType(file.buffer);
    if (file.size > MAX_COMPETITION_PHOTO_BYTES) errors.push(`${file.originalname} is over the 5 MB limit.`);
    else if (!type) errors.push(`${file.originalname} is not a JPG, PNG or WebP picture.`);
    else return [{ data: file.buffer, contentType: type.contentType }];
    return [];
  });
}

router.post('/competitions', admin, (req, res) => {
  const { db } = req.app.locals;
  const from = startingPoint(db, req.body.copy_from);
  const { values, errors } = readCompetition(newCompetitionDefaults(req.site, from, req.body || {}));
  const uploads = readNewCompetitionFiles(req);
  const allErrors = [...errors, ...uploads.errors];
  if (allErrors.length > 0) {
    // Browsers can't refill file fields, so the admin has to choose them again.
    if (uploads.anyChosen) allErrors.push('Nothing was saved, so choose the logo and files again.');
    return res.status(400).render('admin/comp_form', {
      title: 'New competition',
      competition: values,
      errors: allErrors,
      action: '/admin/competitions',
      locked: false,
      from,
      pastCompetitions: pastCompetitions(db),
    });
  }
  const id = db.transaction(() => {
    const newId = createCompetition(db, values);
    if (uploads.logo) saveCompetitionLogo(db, newId, uploads.logo);
    if (from) copyCompetitionSetup(db, from.id, newId);
    // No logo of its own: the organiser's from Settings, so it doesn't hold up opening.
    const siteLogo = !hasCompetitionLogo(db, newId) && db.prepare('SELECT content_type, data FROM site_logo WHERE id = 1').get();
    if (siteLogo) saveCompetitionLogo(db, newId, { data: siteLogo.data, contentType: siteLogo.content_type });
    uploads.attachments.forEach((file) => addCompetitionFile(db, newId, { ...file, userId: req.user.id }));
    uploads.photos.forEach((photo) => addCompetitionPhoto(db, newId, { ...photo, userId: req.user.id }));
    return newId;
  })();
  req.logActivity('competition.created', `Created competition ${values.name}${from ? ` from the setup of ${from.name}` : ''}`, id);
  if (uploads.logo) req.logActivity('competition.logo', `Updated the logo for ${values.name}`, id);
  uploads.attachments.forEach((file) => req.logActivity('competition.file_added', `Attached ${file.title} to ${values.name}`, id));
  if (uploads.photos.length > 0) req.logActivity('competition.photos', `Added ${uploads.photos.length} photo${uploads.photos.length === 1 ? '' : 's'} to ${values.name}`, id);

  const added = [uploads.logo && 'the logo', uploads.attachments.length > 0 && `${uploads.attachments.length} file${uploads.attachments.length === 1 ? '' : 's'}`, uploads.photos.length > 0 && `${uploads.photos.length} photo${uploads.photos.length === 1 ? '' : 's'}`].filter(Boolean);
  req.flash(
    'success',
    `Competition created as a draft${from ? ` from the setup of ${from.name}` : ''}${added.length > 0 ? ` with ${added.join(' and ')}` : ''}. Fill in the rest of its details below, then work through the Registration list to open it.`
  );
  return res.redirect(`/admin/competitions/${id}/edit`);
});

router.use('/competitions/:id(\\d+)', loadCompetition);

// The competition's front page: how far everything has got, live.
router.get('/competitions/:id(\\d+)', (req, res) => {
  const { db } = req.app.locals;
  const competition = req.competition;
  const dates = getEventDates(db, competition.id);
  const daysTo = (date) => Math.round((Date.parse(date) - Date.parse(today())) / 86400000);
  res.render('admin/overview', {
    title: 'Overview',
    competition,
    ...competitionOverview(db, competition),
    daysToGo: daysTo(dates[0] || competition.event_date),
    over: daysTo(dates[dates.length - 1] || competition.event_date) < 0,
    activity: listActivity(db, { competitionId: competition.id }, { limit: 6, offset: 0 }),
    formatActivityTime,
    liveEvents: `/admin/competitions/${competition.id}/weigh-in/events`,
  });
});

// Every file for the competition in one place, grouped by when it's needed.
router.get('/competitions/:id(\\d+)/downloads', (req, res) => {
  const { db } = req.app.locals;
  const { competition } = req;
  const { kyorugi, poomsae } = competitionStats(db, competition.id);
  res.render('admin/downloads', {
    title: 'Downloads',
    competition,
    kyorugiApproved: kyorugi.approved,
    entries: kyorugi.total + poomsae.total,
    cardClubs: cardClubs(db, competition.id),
    drawn: competitionProgramme(db, competition).length > 0,
  });
});

router.get('/competitions/:id(\\d+)/edit', (req, res) => {
  res.render('admin/comp_form', {
    title: 'Details',
    // An empty description starts as the headings to fill in.
    competition: { ...req.competition, event_dates: getEventDates(req.app.locals.db, req.competition.id), description: req.competition.description || DESCRIPTION_TEMPLATE },
    errors: [],
    action: `/admin/competitions/${req.competition.id}`,
    locked: countRegistrations(req.app.locals.db, req.competition.id) > 0,
    formatLocked: hasPoomsaeResults(req.app.locals.db, req.competition.id),
    registration: registrationReadiness(req.app.locals.db, req.competition),
    ...eventDayFields(req.app.locals.db, req.competition),
    ageRanges: bornGroups(req.app.locals.db, req.competition),
    invites: listInvites(req.app.locals.db, req.competition.id),
    organisers: req.user.role === 'admin' ? listOrganisers(req.app.locals.db, req.competition.id) : null,
  });
});

// Who organises this competition: any admin gives it to people, extends or ends their access.
const organisersPath = (competition) => `/admin/competitions/${competition.id}/edit#organisers`;

router.post('/competitions/:id(\\d+)/organisers', admin, wrap(async (req, res) => {
  const { db, notify } = req.app.locals;
  const values = { full_name: clean(req.body.full_name, 100), email: clean(req.body.email).toLowerCase() };
  const back = organisersPath(req.competition);
  const badEmail = await emailError(req, values.email);
  if (badEmail) {
    req.flash('error', badEmail);
    return res.redirect(back);
  }
  if (!notify.mailer.configured && req.app.locals.production) {
    req.flash('error', 'Email isn\'t set up, so the one-time password can\'t be sent. Set it up first (see the Email page).');
    return res.redirect(back);
  }
  const result = await assignOrganiser(db, req.competition.id, values);
  if (!result.ok) {
    req.flash('error', result.error);
    return res.redirect(back);
  }
  const sent = await sendOrganiserInvite(notify, { email: values.email, name: result.name, competition: req.competition, password: result.password, invitedBy: req.user.full_name || req.user.email });
  req.logActivity('account.organiser_added', `Made ${result.name} (${values.email}) an organiser of ${req.competition.name}`, req.competition.id);
  if (sent === false) {
    req.flash('error', result.password
      ? req.t('The account for {name} was made, but the email to {email} didn\'t send. Check the address and the Email page. Once email works, they can choose a password with Forgot password on the login page.', { name: result.name, email: values.email })
      : req.t('{name} now organises this competition too, but the email to {email} didn\'t send. Tell them yourself, and check the Email page.', { name: result.name, email: values.email }));
    return res.redirect(back);
  }
  req.flash('success', req.t(result.password
    ? '{name} now organises this competition. Their one-time password was emailed to {email}; they\'ll choose their own when they first log in.'
    : '{name} now organises this competition too, and was told at {email}.', { name: result.name, email: values.email }));
  return res.redirect(back);
}));

router.post('/competitions/:id(\\d+)/organisers/:userId(\\d+)/extend', admin, (req, res) => {
  const { db } = req.app.locals;
  const until = clean(req.body.until, 10);
  const organiser = listOrganisers(db, req.competition.id).find((o) => o.id === Number(req.params.userId));
  if (!isValidDate(until) || until < today()) req.flash('error', 'Choose a date from today on.');
  else if (organiser && extendOrganiser(db, req.competition.id, organiser.id, until)) {
    const now = listOrganisers(db, req.competition.id).find((o) => o.id === organiser.id);
    req.logActivity('account.organiser_extended', `${organiser.full_name} organises ${req.competition.name} until ${now.until}`, req.competition.id);
    req.flash('success', req.t('{name} has access until {date}.', { name: organiser.full_name, date: res.locals.formatDate(now.until) }));
  }
  return res.redirect(organisersPath(req.competition));
});

router.post('/competitions/:id(\\d+)/organisers/:userId(\\d+)/remove', admin, (req, res) => {
  const { db } = req.app.locals;
  const organiser = listOrganisers(db, req.competition.id).find((o) => o.id === Number(req.params.userId));
  if (organiser && unassignOrganiser(db, req.competition.id, organiser.id)) {
    req.logActivity('account.organiser_removed', `${organiser.full_name} no longer organises ${req.competition.name}`, req.competition.id);
    req.flash('success', req.t('{name} no longer organises this competition. Their account stays, under Accounts.', { name: organiser.full_name }));
  }
  return res.redirect(organisersPath(req.competition));
});

// Each event's day for the Details form, beside the event dates (the same choice as
// Bout list › Draw and schedule): the saved days as options, and each event's choice.
function eventDayFields(db, competition) {
  const dates = getEventDates(db, competition.id);
  return {
    dayOptions: dates.map((date, i) => ({ value: i + 1, label: `Day ${i + 1} (${formatDay(date)})` })),
    wholeDays: { kyorugi: eventDayChoice(db, competition, 'kyorugi'), poomsae: eventDayChoice(db, competition, 'poomsae') },
  };
}

// The age groups Details and Setup list with the birth dates each takes (partials/born_ranges).
function bornGroups(db, competition) {
  const setup = loadDivisionSetup(db, competition.id);
  const groups = hasKyorugi(competition) ? [{ title: 'Kyorugi', rows: setup.ageGroups }] : [];
  if (hasPoomsae(competition)) {
    Object.entries(AGE_FAMILIES).forEach(([family, label]) => {
      const rows = setup.poomsaeAgeGroups.filter((g) => (g.family || 'individual') === family);
      if (rows.length > 0) groups.push({ title: `Poomsae: ${label.toLowerCase()}`, rows });
    });
  }
  return groups.filter((g) => g.rows.length > 0);
}

// What the Registration card on Setup shows: what's ready before registration can open.
function registrationReadiness(db, competition) {
  const hasLogo = hasCompetitionLogo(db, competition.id);
  const hasDescription = describedCompetition(competition.description);
  const passed = deadlinePassed(competition);
  return { hasLogo, hasDescription, classesChecked: Boolean(competition.classes_checked_at), deadlinePassed: passed, ready: hasLogo && hasDescription && !passed, drawn: hasBoutList(db, competition.id) };
}

router.post('/competitions/:id(\\d+)', (req, res) => {
  const { db } = req.app.locals;
  const locked = countRegistrations(db, req.competition.id) > 0;
  // The poomsae format decides how scores and brackets are read, so it stays once either exists.
  const formatLocked = hasPoomsaeResults(db, req.competition.id);
  const { values, errors } = readCompetition(
    // Age placement depends on the first day and age rule, so they can't change after
    // entries exist, and neither can the events clubs entered.
    {
      // A form without the choice leaves it alone, rather than opening the competition to everyone.
      ...(req.body.open_to ? {} : { open_to: req.competition.open_to, school_levels: req.competition.school_levels }),
      ...req.body,
      ...(locked ? { age_basis: req.competition.age_basis, events: req.competition.events } : {}),
      ...(formatLocked ? { poomsae_format: req.competition.poomsae_format, poomsae_cut: String(req.competition.poomsae_cut) } : {}),
    },
    locked ? req.competition.event_date : null
  );
  // Each event's day (kyorugi_day / poomsae_day), checked against the dates being saved:
  // blank spreads the event across the days, Custom (or no field) leaves it as it is.
  const invited = toArray(req.body.invited).map(Number);
  const wholeDays = {};
  ['kyorugi', 'poomsae'].forEach((event) => {
    const value = req.body[`${event}_day`];
    if (value === undefined || value === 'custom') return;
    const day = value === '' ? null : Number(value);
    if (day !== null && !(Number.isInteger(day) && day >= 1 && day <= (values.event_dates || []).length)) errors.push('Choose one of the competition days for each event.');
    else wholeDays[event] = day;
  });
  if (errors.length > 0) {
    return res.status(400).render('admin/comp_form', {
      title: 'Details',
      competition: { ...req.competition, ...values },
      errors,
      action: `/admin/competitions/${req.competition.id}`,
      locked,
      formatLocked,
      ...eventDayFields(db, req.competition),
      ageRanges: bornGroups(db, req.competition),
      invites: listInvites(db, req.competition.id).map((club) => ({ ...club, invited: invited.includes(club.id) })),
    });
  }
  const { event_dates: eventDates, ...fields } = values;
  const invitedIds = () => listInvites(db, req.competition.id).filter((c) => c.invited).map((c) => c.id).join();
  const invitedBefore = invitedIds();
  const getEventDatesBefore = getEventDates(db, req.competition.id);
  const deadlineMoved =
    values.registration_deadline !== req.competition.registration_deadline ||
    values.registration_deadline_time !== req.competition.registration_deadline_time;
  db.transaction(() => {
    // A new deadline earns coaches a new reminder.
    if (deadlineMoved) db.prepare('UPDATE competitions SET reminder_sent_at = NULL WHERE id = ?').run(req.competition.id);
    db.prepare(
      `UPDATE competitions SET name = @name, registration_deadline = @registration_deadline,
         registration_deadline_time = @registration_deadline_time, venue = @venue, description = @description, age_basis = @age_basis,
         max_per_club_division = @max_per_club_division, events = @events,
         poomsae_format = @poomsae_format, poomsae_cut = @poomsae_cut, map_query = @map_query, entry_fee = @entry_fee,
         open_to = @open_to, school_levels = @school_levels WHERE id = @id`
    ).run({ ...fields, id: req.competition.id });
    if (values.open_to === 'invite' && req.body.open_to) saveInvites(db, req.competition.id, invited);
    saveEventDates(db, req.competition.id, eventDates);
    const current = eventDayFields(db, req.competition).wholeDays;
    const dayChanges = Object.entries(wholeDays).filter(([event, day]) => (current[event] || null) !== day);
    dayChanges.forEach(([event, day]) => saveEventDay(db, req.competition.id, event, day));
    // Keeps the draw, but moves bouts onto the new list of days (and each event's day).
    if (hasBoutList(db, req.competition.id) || dayChanges.length > 0) applyAllSchedules(db, req.competition.id);
  })();
  const changes = [];
  if (values.name !== req.competition.name) changes.push(`name to ${values.name}`);
  if (values.venue !== req.competition.venue) changes.push(`venue to ${values.venue}`);
  if (values.map_query !== req.competition.map_query) changes.push(values.map_query ? `map location to ${values.map_query}` : 'map location removed');
  if (values.events !== req.competition.events) changes.push(`events to ${EVENT_TYPES[values.events].toLowerCase()}`);
  if (values.poomsae_format !== req.competition.poomsae_format || values.poomsae_cut !== req.competition.poomsae_cut) {
    changes.push(`poomsae format to ${POOMSAE_FORMATS[values.poomsae_format].toLowerCase()}${values.poomsae_format === 'cut' ? ` (top ${values.poomsae_cut})` : ''}`);
  }
  const oldRule = openToText(req.competition);
  if (openToText(values) !== oldRule) changes.push(`who can enter from ${oldRule} to ${openToText(values)}`);
  if (invitedIds() !== invitedBefore) changes.push(`invited clubs (now ${listInvites(db, req.competition.id).filter((c) => c.invited).length})`);
  const oldDates = getEventDatesBefore.join(', ');
  if (eventDates.join(', ') !== oldDates) changes.push(`dates from ${oldDates} to ${eventDates.join(', ')}`);
  if (deadlineMoved) {
    changes.push(`deadline from ${req.competition.registration_deadline} ${req.competition.registration_deadline_time} to ${values.registration_deadline} ${values.registration_deadline_time}`);
  }
  req.logActivity(
    'competition.updated',
    `Updated ${req.competition.name}${changes.length > 0 ? `: ${changes.join('; ')}` : ''}`,
    req.competition.id
  );
  req.flash('success', 'Competition updated.');
  tellInvited(req);
  return res.redirect('/admin/competitions');
});

// After anything that may let invited clubs in: opening registration, or saving Details.
function tellInvited(req) {
  const count = notifyInvitedClubs(req.app.locals.notify, req.competition.id);
  if (count > 0) req.flash('success', req.t('Invited clubs told they can enter: {count}.', { count }));
}

router.post('/competitions/:id(\\d+)/status', (req, res) => {
  const status = req.body.status;
  if (!['draft', 'open', 'closed'].includes(status)) return notFound(res);
  const { db } = req.app.locals;
  const base = `/admin/competitions/${req.competition.id}`;
  // Refusals go back where the button was: Setup's Registration card, or the list.
  const back = req.body.back === 'edit' ? `${base}/edit#open-registration` : '/admin/competitions';
  if (status === 'draft' && countRegistrations(db, req.competition.id) > 0) {
    req.flash('error', 'A competition with registrations cannot go back to draft. Close it instead.');
    return res.redirect(back);
  }
  if (status !== 'closed' && hasBoutList(db, req.competition.id)) {
    req.flash('error', 'Delete the bout list before reopening registration.');
    return res.redirect(back);
  }
  if (status !== 'closed' && hasPoomsaeResults(db, req.competition.id)) {
    req.flash('error', 'Clear the poomsae scores and brackets before reopening registration.');
    return res.redirect(back);
  }
  if (status === 'open' && (!hasCompetitionLogo(db, req.competition.id) || !describedCompetition(req.competition.description))) {
    req.flash('error', req.t('{name} needs a logo and a description before clubs can register. Add them first.', { name: (req.competition.name) }));
    return res.redirect(hasCompetitionLogo(db, req.competition.id) ? `/admin/competitions/${req.competition.id}/edit` : filesPath(req.competition));
  }
  if (status === 'open' && deadlinePassed(req.competition)) {
    req.flash('error', 'The registration deadline has passed. Set a later deadline first.');
    return res.redirect(`${base}/edit`);
  }
  // Back to draft hides it again; announcing is a separate step (below).
  db.prepare(`UPDATE competitions SET status = ?${status === 'draft' ? ', announced_at = NULL' : ''} WHERE id = ?`).run(status, req.competition.id);
  const actions = { open: 'Opened registration for', closed: 'Closed registration for', draft: 'Moved to draft:' };
  req.logActivity('competition.status', `${actions[status]} ${req.competition.name}`, req.competition.id);
  // Then straight on to the next job: entries to review, the weigh-in or the draw.
  const weighIn = hasKyorugi(req.competition) && db.prepare("SELECT 1 FROM registrations WHERE competition_id = ? AND status = 'approved' LIMIT 1").get(req.competition.id);
  const next = {
    open: [`${base}/registrations`, 'Registration is open. Clubs can now enter athletes, and their entries show up here.'],
    closed: weighIn
      ? [`${base}/weigh-in`, 'Registration closed. Run the weigh-in next, then draw the bout list.']
      : [`${base}/bouts`, 'Registration closed. Draw the bout list next.'],
    draft: [`${base}/edit`, 'Competition moved back to draft.'],
  }[status];
  req.flash('success', next[1]);
  tellInvited(req);
  return res.redirect(next[0]);
});

// Announce a draft: everyone sees its page (and it's listed) before registration
// opens; it stays a draft, so nobody can enter. Needs what its public page shows: a logo
// and a description. announce=0 hides it again.
router.post('/competitions/:id(\\d+)/announce', (req, res) => {
  const { db } = req.app.locals;
  const base = `/admin/competitions/${req.competition.id}`;
  if (req.competition.status !== 'draft') return res.redirect(`${base}/edit`);
  const announce = req.body.announce === '1';
  if (announce && (!hasCompetitionLogo(db, req.competition.id) || !describedCompetition(req.competition.description))) {
    req.flash('error', req.t('{name} needs a logo and a description before it can be announced. Add them first.', { name: (req.competition.name) }));
    return res.redirect(`${base}/edit#open-registration`);
  }
  db.prepare(`UPDATE competitions SET announced_at = ${announce ? "datetime('now')" : 'NULL'} WHERE id = ?`).run(req.competition.id);
  req.logActivity('competition.announced', `${announce ? 'Announced' : 'Hid again'} ${req.competition.name}`, req.competition.id);
  req.flash('success', announce ? 'Announced. Everyone can see the competition page now; clubs can enter once you open registration.' : 'Hidden again. Only admins can see the competition now.');
  return res.redirect(`${base}/edit#open-registration`);
});

function filesPage(req, res, status = 200, error = null) {
  const { db } = req.app.locals;
  return res.status(status).render('admin/comp_files', {
    title: 'Logo and files',
    competition: req.competition,
    hasLogo: hasCompetitionLogo(db, req.competition.id),
    files: listCompetitionFiles(db, req.competition.id),
    photos: listCompetitionPhotos(db, req.competition.id),
    error,
  });
}

const filesPath = (competition) => `/admin/competitions/${competition.id}/files`;

router.get('/competitions/:id(\\d+)/files', (req, res) => filesPage(req, res));

router.post('/competitions/:id(\\d+)/logo', (req, res) => {
  if (req.uploadError) return filesPage(req, res, 400, req.uploadError);
  if (!req.file) return filesPage(req, res, 400, 'Choose a logo to upload.');
  const type = detectIconType(req.file.buffer);
  if (!type) return filesPage(req, res, 400, 'The logo must be a JPG, PNG or WebP picture.');
  saveCompetitionLogo(req.app.locals.db, req.competition.id, { data: req.file.buffer, contentType: type.contentType });
  req.logActivity('competition.logo', `Updated the logo for ${req.competition.name}`, req.competition.id);
  req.flash('success', 'Logo saved.');
  return res.redirect(filesPath(req.competition));
});

router.post('/competitions/:id(\\d+)/files', (req, res) => {
  if (req.uploadError) return filesPage(req, res, 400, req.uploadError);
  if (!req.file) return filesPage(req, res, 400, 'Choose a file to attach.');
  const type = detectAttachmentType(req.file.buffer, req.file.originalname);
  if (!type) return filesPage(req, res, 400, 'That file type is not accepted. Attach a PDF, Word (.docx), Excel (.xlsx), JPG, PNG or WebP file.');
  const filename = safeFilename(req.file.originalname, type.extension);
  const title = clean(req.body.title, 120) || filename.replace(/\.[^.]*$/, '');
  addCompetitionFile(req.app.locals.db, req.competition.id, { title, filename, contentType: type.contentType, data: req.file.buffer, userId: req.user.id });
  req.logActivity('competition.file_added', `Attached ${title} to ${req.competition.name}`, req.competition.id);
  req.flash('success', req.t('{title} attached.', { title: (title) }));
  return res.redirect(filesPath(req.competition));
});

router.post('/competitions/:id(\\d+)/photos', (req, res) => {
  const { db } = req.app.locals;
  if (req.uploadError) return filesPage(req, res, 400, req.uploadError);
  const chosen = (req.files || []).filter((f) => f.size > 0);
  if (chosen.length === 0) return filesPage(req, res, 400, 'Choose one or more photos to add.');
  const errors = [];
  const photos = readPhotos(chosen, errors, MAX_COMPETITION_PHOTOS - listCompetitionPhotos(db, req.competition.id).length);
  if (errors.length > 0) return filesPage(req, res, 400, `${errors.join(' ')} Nothing was added.`);
  db.transaction(() => photos.forEach((photo) => addCompetitionPhoto(db, req.competition.id, { ...photo, userId: req.user.id })))();
  req.logActivity('competition.photos', `Added ${photos.length} photo${photos.length === 1 ? '' : 's'} to ${req.competition.name}`, req.competition.id);
  req.flash('success', photos.length === 1 ? req.t('{length} photo added.', { length: (photos.length) }) : req.t('{length} photos added.', { length: (photos.length) }));
  return res.redirect(`${filesPath(req.competition)}#photos`);
});

router.post('/competitions/:id(\\d+)/photos/:photoId(\\d+)/delete', (req, res) => {
  if (deleteCompetitionPhoto(req.app.locals.db, req.competition.id, Number(req.params.photoId))) {
    req.logActivity('competition.photo_removed', `Removed a photo from ${req.competition.name}`, req.competition.id);
    req.flash('success', 'Photo removed.');
  }
  return res.redirect(`${filesPath(req.competition)}#photos`);
});

router.post('/competitions/:id(\\d+)/files/:fileId(\\d+)/delete', (req, res) => {
  const { db } = req.app.locals;
  const file = getCompetitionFile(db, req.competition.id, req.params.fileId);
  if (file && deleteCompetitionFile(db, req.competition.id, file.id)) {
    req.logActivity('competition.file_removed', `Removed ${file.title} from ${req.competition.name}`, req.competition.id);
    req.flash('success', req.t('{title} removed.', { title: (file.title) }));
  }
  return res.redirect(filesPath(req.competition));
});

// A competition with entries goes only after registration closes, with its name
// typed to confirm, and after a backup. An empty draft goes with one click.
const emptyDraft = (db, competition) => competition.status === 'draft' && countRegistrations(db, competition.id) === 0;
const isDemo = (db, competition) => loadDemo(db)?.competitionId === competition.id;

router.get('/competitions/:id(\\d+)/delete', admin, (req, res) => {
  const { db, backups } = req.app.locals;
  if (req.competition.status === 'open') {
    req.flash('error', 'Close registration before deleting this competition.');
    return res.redirect('/admin/competitions');
  }
  return res.render('admin/comp_delete', {
    title: 'Delete competition',
    competition: req.competition,
    footprint: competitionFootprint(db, req.competition.id),
    demo: isDemo(db, req.competition),
    backupsOn: Boolean(backups && backups.dir),
    error: null,
  });
});

router.post('/competitions/:id(\\d+)/delete', admin, wrap(async (req, res) => {
  const { db, backups } = req.app.locals;
  const competition = req.competition;
  if (competition.status === 'open') {
    req.flash('error', 'Close registration before deleting this competition.');
    return res.redirect('/admin/competitions');
  }
  if (emptyDraft(db, competition)) {
    deleteCompetition(db, competition.id);
    req.logActivity('competition.deleted', `Deleted draft competition ${competition.name}`, competition.id);
    req.flash('success', 'Draft competition deleted.');
    return res.redirect('/admin/competitions');
  }

  const typed = clean(req.body.confirm_name, 300);
  if (typed.toLowerCase() !== competition.name.trim().toLowerCase()) {
    return res.status(400).render('admin/comp_delete', {
      title: 'Delete competition',
      competition,
      footprint: competitionFootprint(db, competition.id),
      demo: isDemo(db, competition),
      backupsOn: Boolean(backups && backups.dir),
      error: 'The name you typed doesn\'t match, so nothing was deleted.',
    });
  }
  // A copy first, so a mistake can be undone with RESTORE_BACKUP.
  let backupName = null;
  if (backups && backups.dir) {
    try {
      backupName = (await createBackup(db, backups.dir, { kind: 'manual' })).name;
      pruneBackups(backups.dir, backups.keep);
    } catch (error) {
      req.flash('error', req.t('The backup before deleting failed, so nothing was deleted: {message}', { message: (error.message) }));
      return res.redirect(`/admin/competitions/${competition.id}/delete`);
    }
  }
  const footprint = competitionFootprint(db, competition.id);
  const demo = isDemo(db, competition);
  const kept = demo ? removeDemoData(db).kept : 0;
  if (!demo) deleteCompetition(db, competition.id);
  req.logActivity(
    'competition.deleted',
    `Deleted ${competition.name} with ${footprint.registrations} registrations and ${footprint.results} results${demo ? ', and its demo clubs, coaches and athletes' : ''}${backupName ? `, after backup ${backupName}` : ''}`,
    competition.id
  );
  req.flash('success', `${competition.name} was deleted.${backupName ? ` A backup was made first: ${backupName}.` : ''}`);
  if (kept) req.flash('info', req.t('Demo clubs entered in another competition were kept: {count}.', { count: kept }));
  return res.redirect('/admin/competitions');
}));

function setupRowsForForm(setup) {
  return setup.ageGroups.map((group) => {
    const classesFor = (gender) => setup.weightClasses.filter((c) => c.age_group_id === group.id && c.gender === gender);
    return {
      name: group.name,
      min_age: group.min_age,
      max_age: group.max_age,
      male: formatWeightLimits(classesFor('M')),
      female: formatWeightLimits(classesFor('F')),
    };
  });
}

// Every weight class with its hit level, PSS size and the WT reference, for the TA sheet card.
function pssRows(db, competitionId) {
  const setup = loadDivisionSetup(db, competitionId);
  return setup.ageGroups.flatMap((group) => ['M', 'F'].map((gender) => ({
    title: `${group.name} · ${gender === 'M' ? 'Male' : 'Female'}`,
    classes: setup.weightClasses.filter((c) => c.age_group_id === group.id && c.gender === gender)
      .map((c) => ({ ...c, reference: wtPssReference(group, gender, c.label) })),
  }))).filter((g) => g.classes.length > 0);
}

function setupPage(res, competition, { status = 200, ageRows, poomsaeRows, beltRows, errors = [], locked = false }) {
  const { db } = res.app.locals;
  return res.status(status).render('admin/setup', {
    title: hasKyorugi(competition) ? 'Age and weight classes' : 'Age groups', competition, ageRows, poomsaeRows, beltRows, errors, locked, ageRanges: bornGroups(db, competition),
    pss: hasKyorugi(competition) ? pssRows(db, competition.id) : [], pssSource: WT_PSS_REFERENCE.source,
  });
}

// Each weight class's PSS hit level and protector size, printed on its TA sheets. Editable
// at any time. "Fill from WT reference" puts the reference into the blank ones first.
router.post('/competitions/:id(\\d+)/pss', (req, res) => {
  const { db } = req.app.locals;
  const back = `/admin/competitions/${req.competition.id}/setup#pss`;
  const fillFromWt = req.body.action === 'wt';
  const values = {};
  const errors = [];
  pssRows(db, req.competition.id).forEach((group) => group.classes.forEach((c) => {
    let hitLevel = readHitLevel(req.body[`hit_${c.id}`]);
    let size = readPssSize(req.body[`size_${c.id}`]);
    if (hitLevel === null) errors.push(`${group.title} ${c.label}: the hit level must be a whole number from 1 to 99.`);
    if (size === null) errors.push(`${group.title} ${c.label}: write the PSS size as a number, or two like 4/5.`);
    if (fillFromWt && c.reference) {
      if (!hitLevel) hitLevel = c.reference.hitLevel;
      if (!size) size = c.reference.size;
    }
    values[c.id] = { hitLevel: hitLevel || '', size: size || '' };
  }));
  if (errors.length > 0) {
    errors.slice(0, 5).forEach((error) => req.flash('error', error));
    return res.redirect(back);
  }
  savePssSettings(db, req.competition.id, values);
  req.logActivity('competition.pss', `Set the hit levels and PSS sizes for ${req.competition.name}${fillFromWt ? ', filling blanks from the WT reference' : ''}`, req.competition.id);
  req.flash('success', fillFromWt ? 'Saved. Blank classes with a WT reference were filled from it.' : 'Hit levels and PSS sizes saved. TA sheets print them from now on.');
  return res.redirect(back);
});

// Entry numbers for planning and reports: totals, clubs, and each event by gender, age and belt.
router.get('/competitions/:id(\\d+)/stats', (req, res) => {
  const stats = competitionStats(req.app.locals.db, req.competition.id);
  res.render('admin/stats', { title: 'Stats', competition: req.competition, stats });
});

router.get('/competitions/:id(\\d+)/setup', (req, res) => {
  const { db } = req.app.locals;
  const setup = loadDivisionSetup(db, req.competition.id);
  return setupPage(res, req.competition, {
    ageRows: setupRowsForForm(setup),
    poomsaeRows: setup.poomsaeAgeGroups,
    beltRows: setup.beltGroups,
    locked: countRegistrations(db, req.competition.id) > 0,
  });
});

// Ticks "Age and weight classes checked" on the Registration card: by Looks right, or by saving changes.
const markClassesChecked = (db, id) => db.prepare("UPDATE competitions SET classes_checked_at = datetime('now') WHERE id = ?").run(id);

router.post('/competitions/:id(\\d+)/setup/checked', (req, res) => {
  markClassesChecked(req.app.locals.db, req.competition.id);
  req.logActivity('competition.divisions', `Checked the age and weight classes for ${req.competition.name}`, req.competition.id);
  req.flash('success', 'Age and weight classes checked.');
  return res.redirect(`/admin/competitions/${req.competition.id}/edit#open-registration`);
});

// Each event's part is read and saved only when the competition holds that event.
router.post('/competitions/:id(\\d+)/setup', (req, res) => {
  const { db } = req.app.locals;
  const competition = req.competition;
  if (countRegistrations(db, competition.id) > 0) {
    req.flash('error', 'Divisions are locked because clubs have already entered athletes.');
    return res.redirect(`/admin/competitions/${competition.id}/setup`);
  }
  const current = loadDivisionSetup(db, competition.id);
  const setup = hasKyorugi(competition) ? readSetup(req.body) : null;
  const poomsaeAges = hasPoomsae(competition) ? readPoomsaeAges(req.body) : null;
  const belts = readBeltEvents(req.body, current.beltGroups, { kyorugi: hasKyorugi(competition), poomsae: hasPoomsae(competition) });
  const errors = [
    ...(setup ? validateSetup(setup) : []),
    ...(poomsaeAges ? validatePoomsaeAgeGroups(poomsaeAges) : []),
    ...(setup && belts.every((g) => g.no_kyorugi) ? ['Tick at least one belt for kyorugi.'] : []),
    ...(poomsaeAges && belts.every((g) => g.no_poomsae) ? ['Tick at least one belt for poomsae.'] : []),
  ];
  if (errors.length > 0) {
    return setupPage(res, competition, {
      status: 400,
      ageRows: setup ? setup.ageGroups.map((g) => ({ ...g, min_age: g.minRaw, max_age: g.maxRaw })) : setupRowsForForm(current),
      poomsaeRows: poomsaeAges ? poomsaeAges.map((g) => ({ ...g, min_age: g.minRaw, max_age: g.maxRaw })) : current.poomsaeAgeGroups,
      beltRows: belts,
      errors,
    });
  }
  db.transaction(() => {
    if (setup) saveDivisionSetup(db, competition.id, setup);
    saveBeltEvents(db, competition.id, belts);
    if (poomsaeAges) savePoomsaeAgeGroups(db, competition.id, poomsaeAges);
    markClassesChecked(db, competition.id);
  })();
  req.logActivity('competition.divisions', `Changed the division setup for ${competition.name}`, competition.id);
  req.flash('success', 'Divisions saved.');
  return res.redirect(`/admin/competitions/${competition.id}/setup`);
});

function pickFilters(source) {
  const filters = {};
  FILTER_KEYS.forEach((key) => {
    const value = clean(source[key], 20);
    if (value) filters[key] = value;
  });
  return filters;
}

router.get('/competitions/:id(\\d+)/registrations', (req, res) => {
  const { db } = req.app.locals;
  const competition = req.competition;
  const filters = pickFilters(req.query);

  const where = ['r.competition_id = @competition'];
  const params = { competition: competition.id };
  const columns = {
    status: 'r.status',
    club: 'r.club_id',
    gender: 'f.gender',
    age: 'r.age_group_id',
    belt: 'r.belt_group_id',
    weight: 'r.weight_class_id',
  };
  Object.entries(filters).forEach(([key, value]) => {
    where.push(`${columns[key]} = @${key}`);
    params[key] = value;
  });

  const registrations = db
    .prepare(`${REGISTRATION_SELECT} WHERE ${where.join(' AND ')} ORDER BY r.status = 'pending' DESC, ${DIVISION_ORDER}`)
    .all(params);
  res.render('admin/registrations', {
    title: 'Registrations',
    // Cards that are the very same file as another athlete's, flagged beside the athlete.
    sameCards: sameCardsFor(req, registrations.map((r) => r.fighter_id)),
    competition,
    poomsaeEntries: hasPoomsae(competition) ? listPoomsaeEntries(db, competition.id) : null,
    cardsWaiting: cardQueue(db, competition.id).waiting.length,
    filters,
    query: new URLSearchParams(filters).toString(),
    registrations,
    setup: loadDivisionSetup(db, competition.id),
    clubs: db
      .prepare(
        `SELECT DISTINCT c.id, c.name FROM clubs c JOIN registrations r ON r.club_id = c.id
         WHERE r.competition_id = ? ORDER BY c.name`
      )
      .all(competition.id),
    counts: db
      .prepare('SELECT status, COUNT(*) AS n FROM registrations WHERE competition_id = ? GROUP BY status')
      .all(competition.id)
      .reduce((all, row) => ({ ...all, [row.status]: row.n }), { pending: 0, approved: 0, rejected: 0 }),
  });
});

router.post('/competitions/:id(\\d+)/registrations/review', (req, res) => {
  const { db } = req.app.locals;
  const competitionId = req.competition.id;
  const returnFilters = pickFilters(Object.fromEntries(new URLSearchParams(clean(req.body.qs, 300))));
  const query = new URLSearchParams(returnFilters).toString();
  const back = `/admin/competitions/${competitionId}/registrations${query ? `?${query}` : ''}`;

  if (hasBoutList(db, competitionId)) {
    req.flash('error', 'Delete the bout list before changing approvals, so the draw stays correct.');
    return res.redirect(back);
  }

  // Either one row's button ("approved:12") or a bulk action on the ticked rows.
  let decision;
  let ids;
  const single = clean(req.body.single, 40).match(/^(approved|rejected|pending):(\d+)$/);
  if (single) {
    [, decision] = single;
    ids = [single[2]];
  } else if (req.body.bulk === 'approved') {
    decision = 'approved';
    ids = toArray(req.body.ids);
  } else if (req.body.bulk === 'approved-checked') {
    // Every pending entry whose athlete's card has been checked.
    decision = 'approved';
    ids = db.prepare(
      `SELECT r.id FROM registrations r JOIN fighter_documents d ON d.fighter_id = r.fighter_id
       WHERE r.competition_id = ? AND r.status = 'pending' AND d.checked_at IS NOT NULL`
    ).all(competitionId).map((r) => String(r.id));
  } else {
    req.flash('error', 'Choose an action.');
    return res.redirect(back);
  }
  if (ids.length === 0) {
    req.flash('error', req.body.bulk === 'approved-checked' ? 'No pending entry has a checked card.' : 'Tick at least one registration first.');
    return res.redirect(back);
  }
  // With cards required, only athletes whose card has been checked can be approved.
  if (decision === 'approved' && req.site.requireDocument) {
    const fighterOf = new Map(db.prepare(`SELECT id, fighter_id FROM registrations WHERE competition_id = ? AND id IN (${ids.map(() => '?').join(',')})`).all(competitionId, ...ids.map(Number)).map((r) => [String(r.id), r.fighter_id]));
    const unchecked = uncheckedCards(db, [...fighterOf.values()]);
    const blocked = ids.filter((id) => unchecked.has(fighterOf.get(String(id))));
    if (blocked.length > 0) {
      req.flash('error', blocked.length === 1 ? req.t("1 athlete's card hasn't been checked yet, so that entry wasn't approved. Use Check cards.") : req.t("{length} athletes' cards haven't been checked yet, so those entries weren't approved. Use Check cards.", { length: blocked.length }));
      ids = ids.filter((id) => !blocked.includes(id));
    }
  }

  // Skips rows already in this state, so nobody is emailed about a non-change.
  // A decision made here isn't about the card, so any card flag goes.
  const update = db.prepare(
    `UPDATE registrations SET status = @decision, review_note = @note, reviewed_at = datetime('now'), card_problem = 0
     WHERE id = @id AND competition_id = @competitionId AND status != @decision`
  );
  const changedIds = [];
  db.transaction(() => {
    ids.forEach((id) => {
      const note = clean(req.body[`note_${id}`], 300);
      if (decision === 'rejected' && !note) {
        req.flash('error', 'Add a reason when rejecting, so the club knows what to fix.');
        return;
      }
      const result = update.run({ decision, note: decision === 'approved' ? '' : note, id: Number(id), competitionId });
      if (result.changes > 0) changedIds.push(Number(id));
    });
  })();
  const changed = changedIds.length;
  changedIds.forEach((id) => {
    const row = db
      .prepare(
        `SELECT r.review_note, f.first_name, f.last_name, c.name AS club FROM registrations r
         JOIN fighters f ON f.id = r.fighter_id JOIN clubs c ON c.id = r.club_id WHERE r.id = ?`
      )
      .get(id);
    const verb = { approved: 'Approved', rejected: 'Rejected', pending: 'Moved back to pending' }[decision];
    const reason = decision === 'rejected' ? `. Reason: ${row.review_note}` : '';
    req.logActivity(
      `registration.${decision}`,
      `${verb} ${row.first_name} ${row.last_name} (${row.club}) for ${req.competition.name}${reason}`,
      competitionId
    );
  });
  notifyRegistrationDecisions(req.app.locals.notify, req.competition, changedIds, decision);

  if (changed > 0) {
    const verb = req.t({ approved: 'approved', rejected: 'rejected', pending: 'moved back to pending' }[decision]);
    req.flash('success', changed === 1 ? req.t('{changed} registration {verb}.', { changed: (changed), verb: (verb) }) : req.t('{changed} registrations {verb}.', { changed: (changed), verb: (verb) }));
  }
  return res.redirect(back);
});

// Check cards: one athlete at a time, their grading card or black belt certificate
// beside the details to match, for every athlete with a pending entry (kyorugi or
// poomsae) whose uploaded card isn't checked yet. ?fighter= opens one; ?after= is the
// one just done or skipped, so the next comes after it in club and name order.
// Whose card is the same file. An organiser isn't told who an athlete outside their competition is.
function sameCardsFor(req, fighterIds) {
  const { db } = req.app.locals;
  const same = sameCards(db, fighterIds);
  if (req.user.role === 'admin') return same;
  const hidden = { name: req.t('another athlete'), club: req.t('not in this competition') };
  return Object.fromEntries(Object.entries(same).map(([id, others]) => [id, others.map((o) => (enteredIn(db, o.id, [req.competition.id]) ? o : hidden))]));
}

// Whether an athlete has an entry, kyorugi or poomsae, in any of these competitions.
const enteredIn = (db, fighterId, competitionIds) => db.prepare(
  `SELECT competition_id AS id FROM registrations WHERE fighter_id = @id
   UNION SELECT e.competition_id FROM poomsae_members m JOIN poomsae_entries e ON e.id = m.entry_id WHERE m.fighter_id = @id`
).all({ id: Number(fighterId) }).some((r) => competitionIds.includes(r.id));

router.get('/competitions/:id(\\d+)/cards', (req, res) => {
  const { db } = req.app.locals;
  const competition = req.competition;
  const queue = cardQueue(db, competition.id);
  const order = queue.all.map((f) => f.id);
  const wanted = Number(req.query.fighter) || null;
  const after = order.indexOf(Number(req.query.after));
  const current = (wanted && queue.all.find((f) => f.id === wanted && f.doc_type))
    || queue.waiting.find((f) => after < 0 || order.indexOf(f.id) > after)
    || queue.waiting[0] || null;
  let athlete = null;
  if (current) {
    const fighter = db.prepare('SELECT f.*, c.name AS club_name FROM fighters f JOIN clubs c ON c.id = f.club_id WHERE f.id = ?').get(current.id);
    const document = db.prepare('SELECT d.doc_type, d.content_type, d.uploaded_at, d.checked_at, u.full_name AS checked_by FROM fighter_documents d LEFT JOIN users u ON u.id = d.checked_by WHERE d.fighter_id = ?').get(current.id);
    const photo = db.prepare('SELECT uploaded_at FROM fighter_photos WHERE fighter_id = ?').get(current.id);
    athlete = { fighter, document, photoAt: photo ? photo.uploaded_at : null, sameAs: sameCardsFor(req, [current.id])[current.id] || [], ...pendingEntriesOf(db, competition.id, current.id) };
  }
  res.render('admin/cards', {
    title: 'Check cards',
    competition,
    athlete,
    left: queue.waiting.length,
    place: current ? queue.waiting.findIndex((f) => f.id === current.id) + 1 : 0,
    missing: queue.missing,
    nextAfter: current ? current.id : null,
    drawn: hasBoutList(db, competition.id),
    reasons: CARD_REASONS,
  });
});

// Approve: the card is checked, and the athlete's pending entries are approved (a
// poomsae pair or team once every athlete in it is checked). Reject: their pending
// entries are refused over the card, so a new upload puts them back for review.
router.post('/competitions/:id(\\d+)/cards/:fighterId(\\d+)', (req, res) => {
  const { db, notify } = req.app.locals;
  const competition = req.competition;
  const fighterId = Number(req.params.fighterId);
  const next = `/admin/competitions/${competition.id}/cards?after=${fighterId}`;
  const fighter = db.prepare('SELECT f.id, f.first_name, f.last_name, c.name AS club_name FROM fighters f JOIN clubs c ON c.id = f.club_id WHERE f.id = ?').get(fighterId);
  const { registration, poomsae } = pendingEntriesOf(db, competition.id, fighterId);
  if (!fighter || (!registration && poomsae.length === 0)) {
    req.flash('error', 'That athlete has nothing waiting for review here.');
    return res.redirect(next);
  }
  const name = `${fighter.first_name} ${fighter.last_name}`;
  const drawn = hasBoutList(db, competition.id);
  const approve = req.body.action === 'approve';
  let note = '';
  if (approve) {
    if (!markCardChecked(db, fighterId, req.user.id)) {
      req.flash('error', req.t('{name} has no card to check yet.', { name: (name) }));
      return res.redirect(next);
    }
    req.logActivity('card.checked', `Checked the card of ${name} (${fighter.club_name})`, competition.id);
  } else if (req.body.action === 'reject') {
    const reason = CARD_REASONS[req.body.reason];
    if (!reason) {
      req.flash('error', 'Choose what\'s wrong with the card.');
      return res.redirect(`/admin/competitions/${competition.id}/cards?fighter=${fighterId}`);
    }
    const extra = clean(req.body.note, 200);
    note = extra ? `${reason}: ${extra}` : `${reason}.`;
  } else {
    return res.redirect(next);
  }

  const decision = approve ? 'approved' : 'rejected';
  const done = [];
  if (registration && !drawn) {
    db.prepare("UPDATE registrations SET status = ?, review_note = ?, reviewed_at = datetime('now'), card_problem = ? WHERE id = ?")
      .run(decision, note, approve ? 0 : 1, registration.id);
    notifyRegistrationDecisions(notify, competition, [registration.id], decision);
    done.push('kyorugi');
  } else if (registration) {
    req.flash('error', 'The bout list is drawn, so the kyorugi entry can\'t change. Delete the bout list first.');
  }
  const unchecked = uncheckedCards(db, poomsae.flatMap((e) => e.athletes.map((a) => a.id)));
  const changed = [];
  poomsae.forEach((entry) => {
    // A pair or team waits until every athlete's card is checked.
    if (approve && entry.athletes.some((a) => unchecked.has(a.id))) return;
    const result = reviewPoomsae(db, competition.id, entry.id, decision, note);
    if (!result.ok) req.flash('error', req.t('Poomsae {names}: {error}', { names: (entry.names), error: (result.error) }));
    else if (result.changed) {
      if (!approve) db.prepare('UPDATE poomsae_entries SET card_problem = 1 WHERE id = ?').run(entry.id);
      changed.push({ ...entry, review_note: note });
    }
  });
  notifyPoomsaeDecisions(notify, competition, changed, decision);
  if (changed.length > 0) done.push(`${changed.length} poomsae`);
  if (done.length > 0) {
    req.logActivity(`card.${approve ? 'approved' : 'rejected'}`, `${approve ? 'Approved' : 'Rejected over the card'}: ${name} (${fighter.club_name}), ${done.join(' and ')} for ${competition.name}${approve ? '' : `. Reason: ${note}`}`, competition.id);
  }
  const waiting = approve && poomsae.some((e) => e.athletes.some((a) => unchecked.has(a.id)));
  req.flash('success', approve
    ? `${name}'s card is checked${done.length ? `, and ${done.join(' and ')} approved` : ''}.${waiting ? ' A poomsae pair or team waits for the rest of its cards.' : ''}`
    : `${name}'s entries were rejected: ${note}`);
  return res.redirect(next);
});

function approvedOrPending(db, competitionId) {
  return db
    .prepare(`${REGISTRATION_SELECT} WHERE r.competition_id = ? AND r.status != 'rejected' ORDER BY ${DIVISION_ORDER}`)
    .all(competitionId);
}

// "Male · Junior · Black Belt · -59 kg" for any division key of the competition.
function divisionTitler(db, competitionId) {
  const setup = loadDivisionSetup(db, competitionId);
  const byId = (list) => new Map(list.map((x) => [x.id, x]));
  const ages = byId(setup.ageGroups);
  const belts = byId(setup.beltGroups);
  const weights = byId(setup.weightClasses);
  return (key) => {
    const [gender, age, belt, weight] = String(key).split('-');
    const parts = [GENDERS[gender], (ages.get(Number(age)) || {}).name, (belts.get(Number(belt)) || {}).name, (weights.get(Number(weight)) || {}).label];
    return parts.every(Boolean) ? parts.join(' · ') : 'another division';
  };
}

// Closest fits first for moving a lone athlete: same age and belt groups, next
// heavier class, then lighter; then the nearest age group, then belt group.
function mergeTargets(division, divisions) {
  const weightOf = (d) => (d.maxKg === null ? Infinity : d.maxKg);
  const score = (t) => {
    const weightGap = weightOf(t) === weightOf(division) ? 0 : weightOf(t) > weightOf(division) ? 1 : 2;
    return Math.abs(t.minAge - division.minAge) * 1000 + Math.abs(t.minRank - division.minRank) * 100 + weightGap * 10
      + Math.min(9, Math.abs((Number.isFinite(weightOf(t)) ? weightOf(t) : 999) - (Number.isFinite(weightOf(division)) ? weightOf(division) : 999)) / 10);
  };
  return divisions.filter((t) => t.key !== division.key && t.gender === division.gender).sort((a, b) => score(a) - score(b));
}

router.get('/competitions/:id(\\d+)/divisions', (req, res) => {
  const { db } = req.app.locals;
  const titleOf = divisionTitler(db, req.competition.id);
  const divisions = new Map();
  approvedOrPending(db, req.competition.id).forEach((r) => {
    const key = [r.gender, r.age_group_id, r.belt_group_id, r.weight_class_id].join('-');
    if (!divisions.has(key)) {
      divisions.set(key, {
        key,
        gender: r.gender,
        minAge: r.min_age,
        minRank: r.min_rank,
        maxKg: r.max_kg,
        title: `${GENDERS[r.gender]} · ${r.age_group} · ${r.belt_group} · ${r.weight_class}`,
        approved: [],
        pending: 0,
      });
    }
    const division = divisions.get(key);
    if (r.status === 'approved') division.approved.push({ ...r, mergedFromTitle: r.merged_from ? titleOf(r.merged_from) : null });
    else division.pending += 1;
  });
  const list = [...divisions.values()];
  list.forEach((d) => {
    d.lone = d.approved.length + d.pending < 2;
    d.targets = d.lone ? mergeTargets(d, list) : [];
  });
  res.render('admin/divisions', {
    title: 'Divisions',
    competition: req.competition,
    event: hasKyorugi(req.competition) && hasPoomsae(req.competition) && eventQuery(req.query.event) ? req.query.event : null,
    bothEvents: hasKyorugi(req.competition) && hasPoomsae(req.competition),
    divisions: list,
    locked: hasBoutList(db, req.competition.id),
    // Poomsae divisions on the same page, each with its own format, cut and day.
    poomsae: hasPoomsae(req.competition) ? poomsaeDrawSummary(db, req.competition) : null,
    designated: hasPoomsae(req.competition) ? listDesignatedPoomsae(db, req.competition.id) : [],
    dayOptions: getEventDates(db, req.competition.id).map((date, i) => ({ value: i + 1, label: `Day ${i + 1} (${formatDay(date)})` })),
  });
});

router.post('/competitions/:id(\\d+)/divisions/merge', (req, res) => {
  const { db, notify } = req.app.locals;
  const titleOf = divisionTitler(db, req.competition.id);
  const from = clean(req.body.from, 40);
  const to = clean(req.body.to, 40);
  const result = mergeDivision(db, req.competition, from, to);
  const back = `/admin/competitions/${req.competition.id}/divisions${eventQuery(req.body.event)}`;
  if (!result.ok) {
    req.flash('error', result.error);
    return res.redirect(back);
  }
  const moves = result.moved.map((m) => ({ ...m, from: titleOf(from), to: titleOf(to) }));
  notifyDivisionMerged(notify, req.competition, moves);
  req.logActivity('registration.merged', `Moved ${moves.map((m) => m.name).join(', ')} from ${titleOf(from)} to ${titleOf(to)}`, req.competition.id);
  req.flash('success', moves.length === 1 ? req.t('{names} moved to {division}. Their coach was emailed.', { names: moves.map((m) => m.name).join(', '), division: titleOf(to) }) : req.t('{names} moved to {division}. Their coaches were emailed.', { names: moves.map((m) => m.name).join(', '), division: titleOf(to) }));
  return res.redirect(back);
});

router.post('/competitions/:id(\\d+)/divisions/unmerge', (req, res) => {
  const { db } = req.app.locals;
  const titleOf = divisionTitler(db, req.competition.id);
  const name = athleteName(db, req.body.registration);
  const result = unmergeRegistration(db, req.competition, req.body.registration);
  if (!result.ok) req.flash('error', result.error);
  else {
    req.logActivity('registration.unmerged', `Moved ${name} back to ${titleOf(result.key)}`, req.competition.id);
    req.flash('success', req.t('{name} is back in {value}.', { name: (name), value: (titleOf(result.key)) }));
  }
  return res.redirect(`/admin/competitions/${req.competition.id}/divisions${eventQuery(req.body.event)}`);
});

// ?event=kyorugi or poomsae shows one event on the Divisions, Bout list and
// Results pages; forms send it back so saving stays on the same tab.
const eventQuery = (event) => (['kyorugi', 'poomsae'].includes(event) ? `?event=${event}` : '');

function boutListPath(competition, event) {
  return `/admin/competitions/${competition.id}/bouts${eventQuery(event)}`;
}

// Missing fields keep the competition's saved values. The forms no longer ask for times:
// start, minutes and rest stay as saved, only decide the running order on each court,
// and are never shown.
function readSchedule(body, competition) {
  const values = {
    bout_courts: Number(body.courts ?? competition.bout_courts),
    bout_start: competition.bout_start,
    bout_minutes: competition.bout_minutes,
    bout_rest_minutes: competition.bout_rest_minutes,
  };
  const errors = [];
  if (!Number.isInteger(values.bout_courts) || values.bout_courts < 1 || values.bout_courts > 20) {
    errors.push('Enter between 1 and 20 courts.');
  }
  return { values, errors };
}

function saveSchedule(req, res) {
  const { values, errors } = readSchedule(req.body, req.competition);
  const wholeDay = readEventDay(req.app.locals.db, req.competition, req.body.kyorugi_day);
  if (wholeDay.error) errors.push(wholeDay.error);
  const modeError = errors.length === 0 && setCourtMode(req.app.locals.db, req.competition, req.body.court_mode);
  if (modeError) errors.push(modeError);
  if (errors.length > 0) {
    errors.forEach((error) => req.flash('error', error));
    return false;
  }
  req.app.locals.db
    .prepare(
      `UPDATE competitions SET bout_courts = @bout_courts, bout_start = @bout_start,
         bout_minutes = @bout_minutes, bout_rest_minutes = @bout_rest_minutes WHERE id = @id`
    )
    .run({ ...values, id: req.competition.id });
  if (!wholeDay.keep) saveEventDay(req.app.locals.db, req.competition.id, 'kyorugi', wholeDay.day);
  return true;
}

router.get('/competitions/:id(\\d+)/bouts', (req, res) => {
  const { db } = req.app.locals;
  const divisions = loadBoutList(db, req.competition.id).map((division) => ({
    ...division,
    layout: layoutBracket(division.bouts, { slotHeight: 30, top: 4 }),
  }));
  const eventDates = getEventDates(db, req.competition.id);
  res.render('admin/bouts', {
    title: 'Bout list',
    competition: req.competition,
    event: hasKyorugi(req.competition) && hasPoomsae(req.competition) && eventQuery(req.query.event) ? req.query.event : null,
    bothEvents: hasKyorugi(req.competition) && hasPoomsae(req.competition),
    poomsae: hasPoomsae(req.competition) ? poomsaeDrawSummary(db, req.competition) : null,
    designated: hasPoomsae(req.competition) ? listDesignatedPoomsae(db, req.competition.id) : [],
    divisions,
    dayCount: eventDates.length,
    dayOptions: eventDates.map((date, i) => ({ value: i + 1, label: `Day ${i + 1} (${formatDay(date)})` })),
    pinnedDays: loadDivisionDays(db, req.competition.id),
    // Draw and schedule's day for each whole event: '', a day number, or 'custom'.
    wholeDays: { kyorugi: eventDayChoice(db, req.competition, 'kyorugi'), poomsae: eventDayChoice(db, req.competition, 'poomsae') },
    pinnedCourts: loadDivisionCourts(db, req.competition.id),
    resultsRecorded: hasResults(db, req.competition.id),
    weighIn: weighInCounts(db, req.competition.id),
    withdrawn: listWithdrawn(db, req.competition.id),
    totalBouts: divisions.reduce((sum, d) => sum + d.matches, 0),
    counts: db
      .prepare('SELECT status, COUNT(*) AS n FROM registrations WHERE competition_id = ? GROUP BY status')
      .all(req.competition.id)
      .reduce((all, row) => ({ ...all, [row.status]: row.n }), { pending: 0, approved: 0, rejected: 0 }),
  });
});

router.post('/competitions/:id(\\d+)/bouts/generate', (req, res) => {
  const { db } = req.app.locals;
  if (req.competition.status !== 'closed') {
    req.flash('error', 'Close registration before generating the bout list.');
    return res.redirect(boutListPath(req.competition, req.body.event));
  }
  if (hasResults(db, req.competition.id)) {
    req.flash('error', 'Clear the recorded results before redrawing.');
    return res.redirect(boutListPath(req.competition, req.body.event));
  }
  if (!saveSchedule(req, res)) return res.redirect(boutListPath(req.competition, req.body.event));
  const redraw = hasBoutList(db, req.competition.id);
  const fighters = generateBoutList(db, req.competition.id);
  // A new draw needs a fresh look before coaches see it.
  db.prepare('UPDATE competitions SET bouts_published_at = NULL WHERE id = ?').run(req.competition.id);
  if (fighters > 0) {
    req.logActivity(
      redraw ? 'bouts.redrawn' : 'bouts.generated',
      `${redraw ? 'Redrew' : 'Generated'} the bout list for ${req.competition.name} (${fighters} athletes)`,
      req.competition.id
    );
  }
  if (fighters === 0) req.flash('error', 'There are no approved athletes to draw.');
  else req.flash('success', fighters === 1 ? req.t('Bout list generated for {fighters} approved athlete. Publish it when you\'re ready for coaches to see it.', { fighters: (fighters) }) : req.t('Bout list generated for {fighters} approved athletes. Publish it when you\'re ready for coaches to see it.', { fighters: (fighters) }));
  return res.redirect(boutListPath(req.competition, req.body.event));
});

router.post('/competitions/:id(\\d+)/bouts/publish', (req, res) => {
  const { db, notify } = req.app.locals;
  if (!hasBoutList(db, req.competition.id)) {
    req.flash('error', 'Generate the bout list first.');
    return res.redirect(boutListPath(req.competition, req.body.event));
  }
  db.prepare("UPDATE competitions SET bouts_published_at = datetime('now') WHERE id = ?").run(req.competition.id);
  notifyBoutListPublished(notify, req.competition);
  req.logActivity('bouts.published', `Published the bout list for ${req.competition.name}`, req.competition.id);
  req.flash('success', 'Kyorugi bout list published for everyone to see. Coaches with athletes in it have been emailed.');
  return res.redirect(boutListPath(req.competition, req.body.event));
});

router.post('/competitions/:id(\\d+)/bouts/unpublish', (req, res) => {
  req.app.locals.db.prepare('UPDATE competitions SET bouts_published_at = NULL WHERE id = ?').run(req.competition.id);
  req.logActivity('bouts.unpublished', `Hid the bout list for ${req.competition.name} from coaches`, req.competition.id);
  req.flash('success', 'Kyorugi bout list hidden.');
  return res.redirect(boutListPath(req.competition, req.body.event));
});

router.post('/competitions/:id(\\d+)/results/clear-all', (req, res) => {
  clearAllResults(req.app.locals.db, req.competition.id);
  req.logActivity('result.cleared_all', `Cleared all results for ${req.competition.name}`, req.competition.id);
  req.flash('success', 'All results cleared.');
  return res.redirect(resultsPath(req.competition, null, null, req.body.event));
});

// Manual changes to one division of a drawn bout list.
function athleteName(db, registrationId) {
  const row = db
    .prepare('SELECT f.first_name, f.last_name, c.name AS club FROM registrations r JOIN fighters f ON f.id = r.fighter_id JOIN clubs c ON c.id = r.club_id WHERE r.id = ?')
    .get(Number(registrationId));
  return row ? `${row.first_name} ${row.last_name} (${row.club})` : 'an athlete';
}

function divisionTitle(db, competitionId, key) {
  const division = loadBoutList(db, competitionId).find((d) => d.key === key);
  return division ? division.title : 'a division';
}

const divisionAnchor = (competition, key, event) => `${boutListPath(competition, event)}#division-${key}`;

router.post('/competitions/:id(\\d+)/bouts/swap', (req, res) => {
  const { db } = req.app.locals;
  const key = clean(req.body.division, 40);
  const title = divisionTitle(db, req.competition.id, key);
  const result = swapAthletes(db, req.competition, key, req.body.first, req.body.second);
  if (!result.ok) req.flash('error', result.error);
  else {
    req.logActivity('bouts.swapped', `Swapped ${athleteName(db, req.body.first)} and ${athleteName(db, req.body.second)} in ${title}`, req.competition.id);
    req.flash('success', 'Athletes swapped. Bout times were updated.');
  }
  return res.redirect(divisionAnchor(req.competition, key, req.body.event));
});

router.post('/competitions/:id(\\d+)/bouts/withdraw', (req, res) => {
  const { db } = req.app.locals;
  const key = clean(req.body.division, 40);
  const title = divisionTitle(db, req.competition.id, key);
  const name = athleteName(db, req.body.registration);
  const note = clean(req.body.note, 200);
  const result = withdrawAthlete(db, req.competition, key, req.body.registration, note);
  if (!result.ok) req.flash('error', result.error);
  else {
    req.logActivity('bouts.withdrawn', `Withdrew ${name} from ${title}${note ? `: ${note}` : ''}`, req.competition.id);
    req.flash('success', result.reseeded
      ? `${name} withdrawn. They had a bye, so the division was laid out again in seed order.`
      : `${name} withdrawn. Their first opponent now has a bye.`);
  }
  return res.redirect(divisionAnchor(req.competition, key, req.body.event));
});

router.post('/competitions/:id(\\d+)/bouts/reinstate', (req, res) => {
  const { db } = req.app.locals;
  const name = athleteName(db, req.body.registration);
  const result = reinstateAthlete(db, req.competition, req.body.registration);
  if (!result.ok) {
    req.flash('error', result.error);
    return res.redirect(boutListPath(req.competition, req.body.event));
  }
  const title = divisionTitle(db, req.competition.id, result.key);
  req.logActivity('bouts.reinstated', `Reinstated ${name} and redrew ${title} (${result.athletes} athletes)`, req.competition.id);
  req.flash('success', req.t('{name} reinstated, and {title} was redrawn to include them.', { name: (name), title: (title) }));
  return res.redirect(divisionAnchor(req.competition, result.key, req.body.event));
});

router.post('/competitions/:id(\\d+)/bouts/redraw-division', (req, res) => {
  const { db } = req.app.locals;
  const key = clean(req.body.division, 40);
  const title = divisionTitle(db, req.competition.id, key) || 'a division';
  const result = redrawDivision(db, req.competition, key);
  if (!result.ok) req.flash('error', result.error);
  else {
    req.logActivity('bouts.division_redrawn', `Redrew ${title} (${result.athletes} athletes)`, req.competition.id);
    req.flash('success', result.athletes === 1 ? req.t('Division redrawn with {athletes} athlete.', { athletes: (result.athletes) }) : req.t('Division redrawn with {athletes} athletes.', { athletes: (result.athletes) }));
  }
  return res.redirect(divisionAnchor(req.competition, key, req.body.event));
});

// Changes courts (and the court mode and day) only. The draw stays the same.
router.post('/competitions/:id(\\d+)/bouts/schedule', (req, res) => {
  if (saveSchedule(req, res)) {
    applyAllSchedules(req.app.locals.db, req.competition.id);
    const { bout_courts: courts } = req.app.locals.db.prepare('SELECT bout_courts FROM competitions WHERE id = ?').get(req.competition.id);
    req.logActivity('bouts.scheduled', `Updated the schedule for ${req.competition.name}: ${courts} courts`, req.competition.id);
    req.flash('success', 'Schedule updated. The draw has not changed.');
  }
  return res.redirect(boutListPath(req.competition, req.body.event));
});

// The Both events tab's Draw and schedule card: both events' settings and which goes first
// on each court, saved together; "draw" then draws whatever isn't drawn yet: the kyorugi bout
// list and every ready poomsae performance list and bracket.
router.post('/competitions/:id(\\d+)/bouts/both', (req, res) => {
  const { db } = req.app.locals;
  const back = `/admin/competitions/${req.competition.id}/bouts#draw-both`;
  const kyorugi = readSchedule(req.body, req.competition);
  const poomsae = readPoomsaeSchedule(db, req.competition, req.body, 'p_');
  const poomsaeDay = readEventDay(db, req.competition, req.body.poomsae_day);
  const errors = [...kyorugi.errors, ...poomsae.errors, ...(poomsaeDay.error ? [poomsaeDay.error] : [])];
  if (!['kyorugi', 'poomsae'].includes(req.body.court_order)) errors.push('Choose which event goes first.');
  const drawing = req.body.action === 'draw';
  if (drawing && req.competition.status !== 'closed') errors.push('Close registration before drawing.');
  if (errors.length > 0) {
    errors.forEach((error) => req.flash('error', error));
    return res.redirect(back);
  }
  // Kyorugi's values and the court mode (it flashes its own error, such as a mode that can't change now).
  if (!saveSchedule(req, res)) return res.redirect(back);
  if (!poomsaeDay.keep) saveEventDay(db, req.competition.id, 'poomsae', poomsaeDay.day);
  savePoomsaeSchedule(db, req.competition.id, { ...poomsae.values, courtOrder: req.body.court_order });
  req.logActivity('schedule.both', `Set the schedule for both events of ${req.competition.name}: ${req.body.court_order} first on each court`, req.competition.id);
  if (!drawing) {
    req.flash('success', 'Schedule saved for both events.');
    return res.redirect(back);
  }
  let fighters = 0;
  if (!hasBoutList(db, req.competition.id)) {
    fighters = generateBoutList(db, req.competition.id);
    if (fighters > 0) req.logActivity('bouts.generated', `Generated the bout list for ${req.competition.name} (${fighters} athletes)`, req.competition.id);
  }
  const made = drawReadyPoomsae(req);
  const done = [
    fighters > 0 && `a kyorugi bout list for ${fighters} athlete${fighters === 1 ? '' : 's'}`,
    made.lists > 0 && `${made.lists} poomsae performance list${made.lists === 1 ? '' : 's'}`,
    made.brackets > 0 && `${made.brackets} poomsae bracket${made.brackets === 1 ? '' : 's'}`,
  ].filter(Boolean);
  if (done.length === 0) req.flash('error', 'Nothing was ready to draw.');
  else req.flash('success', req.t('Drew {value}. Publish them when you\'re ready for coaches to see them.', { value: (done.join(', ')) }));
  return res.redirect(back);
});

// Pins divisions to event days, then reschedules. The draw stays the same.
router.post('/competitions/:id(\\d+)/bouts/days', (req, res) => {
  const { db } = req.app.locals;
  if (!hasBoutList(db, req.competition.id)) {
    req.flash('error', 'Generate the bout list first.');
    return res.redirect(boutListPath(req.competition, req.body.event));
  }
  const choices = Object.fromEntries(
    Object.entries(req.body)
      .filter(([name]) => /^day_[MF]-\d+-\d+-\d+$/.test(name))
      .map(([name, value]) => [name.slice(4), clean(value, 3)])
  );
  const pinned = saveDivisionDays(db, req.competition.id, choices);
  // Courts too, when the form has them (court_<key>: a court number, or blank for Auto).
  const courtChoices = Object.fromEntries(
    Object.entries(req.body)
      .filter(([name]) => /^court_[MF]-\d+-\d+-\d+$/.test(name))
      .map(([name, value]) => [name.slice(6), clean(value, 3)])
  );
  const onCourts = saveDivisionCourts(db, req.competition.id, courtChoices);
  applyAllSchedules(db, req.competition.id);
  req.logActivity(
    'bouts.days_set',
    `Set division days and courts for ${req.competition.name}: ${pinned} on a chosen day, ${onCourts} on a chosen court, the rest automatic`,
    req.competition.id
  );
  req.flash('success', 'Division days and courts saved and the schedule updated. The draw has not changed.');
  return res.redirect(boutListPath(req.competition, req.body.event));
});

router.post('/competitions/:id(\\d+)/bouts/delete', (req, res) => {
  const { db } = req.app.locals;
  if (hasResults(db, req.competition.id)) {
    req.flash('error', 'Clear the recorded results before deleting the bout list.');
    return res.redirect(boutListPath(req.competition, req.body.event));
  }
  deleteBoutList(db, req.competition.id);
  db.prepare('UPDATE competitions SET bouts_published_at = NULL WHERE id = ?').run(req.competition.id);
  req.logActivity('bouts.deleted', `Deleted the bout list for ${req.competition.name}`, req.competition.id);
  req.flash('success', 'Bout list deleted. You can change approvals or reopen registration.');
  return res.redirect(boutListPath(req.competition, req.body.event));
});

// Both events in running order, or one (?event=), published or not.
router.get('/competitions/:id(\\d+)/bouts.pdf', (req, res) => {
  const event = eventQuery(req.query.event) ? req.query.event : null;
  const divisions = competitionProgramme(req.app.locals.db, req.competition, { event });
  if (divisions.length === 0) {
    req.flash('error', 'Generate the bout list first.');
    return res.redirect(boutListPath(req.competition, event));
  }
  addUnitQr(divisions, req.competition, req.app.locals.notify.publicUrl);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="bout-list-competition-${req.competition.id}.pdf"`);
  return writeBoutListPdf(res, {
    competition: req.competition,
    divisions,
    dateLabel: formatEventDates(getEventDates(req.app.locals.db, req.competition.id)),
  });
});

// The competition-day paper pack: running orders with blank result columns, every
// bracket and performance order, and athletes by club, to carry on if the site goes down.
router.get('/competitions/:id(\\d+)/paper-pack.pdf', (req, res) => {
  const { db } = req.app.locals;
  const competition = req.competition;
  const eventDates = getEventDates(db, competition.id);
  const programme = competitionProgramme(db, competition);
  const orders = runningOrders({
    bouts: hasKyorugi(competition) ? listBouts(db, competition.id) : [],
    poomsaeItems: hasPoomsae(competition) ? poomsaeCourtItems(db, competition) : [],
    freeMode: competition.court_mode === 'free',
    poomsaeFirst: competition.court_order === 'poomsae',
    dayLabel: (day) => (eventDates[day - 1] ? `${day} (${formatDay(eventDates[day - 1])})` : String(day)),
  });
  req.logActivity('paper_pack.downloaded', `Downloaded the paper pack for ${competition.name}`);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="paper-pack-competition-${competition.id}.pdf"`);
  return writePaperPack(res, {
    competition,
    dateLabel: formatEventDates(eventDates),
    printedAt: new Date().toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }),
    orders,
    programme,
    clubs: athletesByClub(programme),
  });
});

// Leading =, +, - or @ would run as a formula when the file is opened in a spreadsheet. Every
// cell is guarded, since organisers type group and class names too; a plain "-54 kg" is left.
function csvCell(value) {
  let text = String(value ?? '');
  if (/^[=+@\t\r]/.test(text) || (/^-/.test(text) && !/^-[\d.]+\s*[a-z]*$/i.test(text))) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

router.get('/competitions/:id(\\d+)/export.csv', (req, res) => {
  const header = ['Gender', 'Age group', 'Belt group', 'Weight class', 'Last name', 'First name', 'Club', 'Year of birth', 'Age', 'Belt'];
  const rows = approvedOrPending(req.app.locals.db, req.competition.id)
    .filter((r) => r.status === 'approved')
    .map((r) =>
      [
        csvCell(GENDERS[r.gender]),
        csvCell(r.age_group),
        csvCell(r.belt_group),
        csvCell(r.weight_class),
        csvCell(r.last_name),
        csvCell(r.first_name),
        csvCell(r.club_name),
        csvCell(String(r.date_of_birth).slice(0, 4)),
        csvCell(r.age_at_event),
        csvCell(beltName(r.belt_rank)),
      ].join(',')
    );
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="competition-${req.competition.id}-approved.csv"`);
  res.send(`﻿${[header.map((h) => csvCell(h)).join(','), ...rows].join('\r\n')}`);
});

// Every entry, kyorugi and poomsae, with dates of birth for insurers and
// federations. It holds minors' personal data, so each download is logged.
router.get('/competitions/:id(\\d+)/entries.xlsx', wrap(async (req, res) => {
  req.logActivity('competition.exported', `Downloaded every entry for ${req.competition.name}`, req.competition.id);
  return sendXlsx(res, `entries-competition-${req.competition.id}.xlsx`, entriesSheets(req.app.locals.db, req.competition));
}));

// Every placing of every decided division, for a federation's ranking points. Birth years
// make it personal data, so it's admin-only and each download is logged.
router.get('/competitions/:id(\\d+)/placings.xlsx', wrap(async (req, res) => {
  req.logActivity('competition.exported', `Downloaded the placings for ${req.competition.name}`, req.competition.id);
  return sendXlsx(res, `placings-competition-${req.competition.id}.xlsx`, placingsSheets(req.app.locals.db, req.competition));
}));

// Cards to print for every approved athlete, or one club's (?club=id).
router.get('/competitions/:id(\\d+)/cards.pdf', (req, res) => {
  const { db, notify } = req.app.locals;
  const clubId = /^\d+$/.test(clean(req.query.club, 12)) ? Number(req.query.club) : null;
  const athletes = cardAthletes(db, req.competition, { clubId });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="athlete-cards-competition-${req.competition.id}${clubId ? `-club-${clubId}` : ''}.pdf"`);
  const photoFor = (fighterId) => {
    const photo = db.prepare('SELECT data FROM fighter_photos WHERE fighter_id = ?').get(fighterId);
    return photo ? photo.data : null;
  };
  // One read per club, kept for the whole PDF: a club's athletes share its icon.
  const icons = new Map();
  const clubIconFor = (id) => {
    if (!icons.has(id)) icons.set(id, (getClubIcon(db, id) || {}).data || null);
    return icons.get(id);
  };
  return writeAthleteCards(res, { competition: req.competition, athletes, publicUrl: notify.publicUrl, photoFor, clubIconFor });
});

router.get('/fighters/:id(\\d+)/document', (req, res) => {
  const { db } = req.app.locals;
  // An organiser sees the cards of athletes entered in their competitions, nobody else's.
  if (req.user.role !== 'admin' && !enteredIn(db, req.params.id, [...req.user.competitionIds])) return notFound(res);
  const document = getFighterDocument(db, req.params.id);
  if (!document) return notFound(res);
  return sendDocument(res, document);
});

// Each account type, and how to find it. A coach's type follows their club status.
const ACCOUNT_TYPES = {
  admin: { label: 'Admins', where: "u.role = 'admin'" },
  organiser: { label: 'Organisers', where: "u.role = 'organiser'" },
  official: { label: 'Officials', where: "u.role = 'official'" },
  coach: { label: 'Coaches in a club', where: "u.role = 'coach' AND u.club_id IS NOT NULL" },
  pending: {
    label: 'Coaches awaiting approval',
    where: "u.role = 'coach' AND u.club_id IS NULL AND EXISTS (SELECT 1 FROM club_applications a WHERE a.user_id = u.id AND a.status = 'pending')",
  },
  unattached: {
    label: 'Coaches without a club',
    where: "u.role = 'coach' AND u.club_id IS NULL AND NOT EXISTS (SELECT 1 FROM club_applications a WHERE a.user_id = u.id AND a.status = 'pending')",
  },
};

function accountType(row) {
  if (['admin', 'organiser'].includes(row.role)) return row.role;
  if (row.role === 'official') return 'official';
  if (row.club_id) return 'coach';
  return row.pending_club ? 'pending' : 'unattached';
}

// Officials get a starting password from the admin. They can change it on My account.
// Adds a coach directly, for sites where coaches can't sign up themselves. With
// a club chosen they are approved for it straight away.
router.post('/accounts/coaches', wrap(async (req, res) => {
  const { db } = req.app.locals;
  const values = { full_name: clean(req.body.full_name, 100), phone: clean(req.body.phone, 40), email: clean(req.body.email).toLowerCase() };
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  const club = /^\d+$/.test(clean(req.body.club_id, 12)) ? db.prepare('SELECT id, name FROM clubs WHERE id = ?').get(Number(req.body.club_id)) : null;
  const errors = [];
  if (!values.full_name) errors.push('Enter the coach\'s name.');
  if (!values.phone) errors.push('Enter the coach\'s contact number.');
  const badEmail = await emailError(req, values.email);
  if (badEmail) errors.push(badEmail);
  else if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(values.email)) errors.push('An account with this email already exists.');
  const weak = passwordError(password, [values.full_name, values.email]);
  if (weak) errors.push(weak);
  if (req.body.club_id && !club) errors.push('Choose a club from the list.');
  if (errors.length > 0) {
    errors.forEach((error) => req.flash('error', error));
    return res.redirect('/admin/accounts?type=coach');
  }
  const userId = await createCoachAccount(db, { ...values, password });
  if (club) {
    db.transaction(() => {
      db.prepare('UPDATE users SET club_id = ? WHERE id = ?').run(club.id, userId);
      db.prepare("INSERT INTO club_applications (user_id, club_id, status, reviewed_at) VALUES (?, ?, 'approved', datetime('now'))").run(userId, club.id);
    })();
  }
  req.logActivity('account.coach_added', `Added the coach ${values.full_name} (${values.email})${club ? ` for ${club.name}` : ''}`);
  req.flash('success', `${values.full_name} can now log in as a coach${club ? ` for ${club.name}` : ''}. Give them the starting password privately, and ask them to change it on My account.`);
  return res.redirect('/admin/accounts?type=coach');
}));

// Sub-admins: only the owner adds them. Their one-time password goes to them
// by email and is never shown here, and they must replace it at first login.
router.post('/accounts/admins', requireOwner, wrap(async (req, res) => {
  const { db, notify } = req.app.locals;
  const values = { full_name: clean(req.body.full_name, 100), email: clean(req.body.email).toLowerCase() };
  const errors = [];
  if (!values.full_name) errors.push('Enter the new admin\'s name.');
  const badEmail = await emailError(req, values.email);
  if (badEmail) errors.push(badEmail);
  else if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(values.email)) errors.push('An account with this email already exists.');
  // In development an unset mailer prints the email to the console instead.
  if (!notify.mailer.configured && req.app.locals.production) errors.push('Email isn\'t set up, so the one-time password can\'t be sent. Set it up first (see the Email page).');
  if (errors.length > 0) {
    errors.forEach((error) => req.flash('error', error));
    return res.redirect('/admin/accounts?type=admin');
  }
  const { password } = await createSubAdmin(db, values);
  const sent = await sendAdminInvite(notify, { email: values.email, name: values.full_name, password, invitedBy: req.user.full_name || req.user.email });
  req.logActivity('account.admin_added', `Added the admin ${values.full_name} (${values.email})`);
  if (sent === false) {
    req.flash('error', req.t('The account for {name} was made, but the email to {email} didn\'t send. Check the address and the Email page. Once email works, they can choose a password with Forgot password on the login page.', { name: values.full_name, email: values.email }));
    return res.redirect('/admin/accounts?type=admin');
  }
  req.flash('success', req.t('{full_name} is now an admin. Their one-time password was emailed to {email}; they\'ll choose their own when they first log in.', { full_name: (values.full_name), email: (values.email) }));
  return res.redirect('/admin/accounts?type=admin');
}));

router.post('/accounts/admins/:userId(\\d+)/remove', requireOwner, (req, res) => {
  const admin = removeSubAdmin(req.app.locals.db, Number(req.params.userId));
  if (admin) {
    req.logActivity('account.admin_removed', `Removed the admin ${admin.full_name || admin.email} (${admin.email})`);
    req.flash('success', req.t('{value} is no longer an admin, and has been logged out.', { value: (admin.full_name || admin.email) }));
  }
  return res.redirect('/admin/accounts?type=admin');
});

router.post('/accounts/organisers/:userId(\\d+)/remove', (req, res) => {
  const organiser = removeOrganiser(req.app.locals.db, Number(req.params.userId));
  if (organiser) {
    req.logActivity('account.organiser_deleted', `Deleted the organiser account of ${organiser.full_name} (${organiser.email})`);
    req.flash('success', req.t('{name}\'s organiser account was deleted. Their competitions stay as they are.', { name: organiser.full_name }));
  }
  return res.redirect('/admin/accounts?type=organiser');
});

// For someone who lost their phone and their recovery codes. Only the owner does it for
// another admin, and the owner's own is never turned off by anyone else.
router.post('/accounts/:userId(\\d+)/two-step/off', (req, res) => {
  const { db } = req.app.locals;
  const account = db.prepare('SELECT id, email, full_name, role FROM users WHERE id = ? AND totp_secret IS NOT NULL AND owner = 0').get(Number(req.params.userId));
  if (account && account.role === 'admin' && !req.user.owner) {
    return res.status(403).render('error', { title: 'Not allowed', message: 'Only the main admin can do this.' });
  }
  if (account) {
    db.prepare("UPDATE users SET totp_secret = NULL, totp_recovery = '[]' WHERE id = ?").run(account.id);
    req.logActivity('account.two_step_reset', `Turned off two-step login for ${account.full_name || account.email}`);
    notifyAccountChange(req.app.locals.notify, account.email, 'An admin turned off two-step login for your account. Set it up again on My account.');
    req.flash('success', req.t('Two-step login is off for {value}. They log in with their password alone until they set it up again.', { value: (account.full_name || account.email) }));
  }
  return res.redirect(`/admin/accounts${req.body.type ? `?type=${encodeURIComponent(clean(req.body.type, 20))}` : ''}`);
});

// Official station accounts: shared logins ("Weigh-in station") with an account name and
// password, what they may do, which competitions, and where they land.
function officialFormLocals(req) {
  const { db } = req.app.locals;
  const competitions = db.prepare('SELECT * FROM competitions ORDER BY event_date DESC, id DESC').all().filter((c) => req.user.manages(c.id));
  const courts = db.prepare('SELECT MAX(MAX(bout_courts, poomsae_courts)) AS n FROM competitions').get().n;
  return { competitions, maxCourts: Math.min(20, Math.max(4, courts || 0)), permissionsList: OFFICIAL_PERMISSIONS };
}

function officialForForm(row) {
  const { permissions, competitions } = officialAccess(row);
  return { ...row, permissions: [...permissions], competitions: competitions ? [...competitions] : [], allCompetitions: !competitions };
}

const officialPath = (id) => `/admin/accounts/officials/${id}`;
// Where the stations are listed: with every account for admins, on their own page for organisers.
const officialsPath = (req) => (req.user.role === 'admin' ? '/admin/accounts?type=official' : '/admin/accounts/officials');
// The competitions an organiser may give a station; null (any) for admins.
const stationsWithin = (req) => (req.user.role === 'admin' ? null : req.user.competitionIds);

// One station account, or undefined. Organisers find only those made for competitions they run.
function findStation(req) {
  const { db } = req.app.locals;
  const id = Number(req.params.userId);
  const within = stationsWithin(req);
  return within
    ? organiserStations(db, within).find((row) => row.id === id)
    : db.prepare("SELECT * FROM users WHERE id = ? AND role = 'official'").get(id);
}

router.get('/accounts/officials', (req, res) => {
  if (req.user.role === 'admin') return res.redirect(officialsPath(req));
  const { db } = req.app.locals;
  const { competitions, maxCourts, permissionsList } = officialFormLocals(req);
  return res.render('admin/stations', {
    title: 'Station logins',
    stations: organiserStations(db, req.user.competitionIds).map((row) => ({
      ...row,
      names: competitions.filter((c) => officialAccess(row).competitions.has(c.id)).map((c) => c.name),
      expired: officialExpired(db, row),
    })),
    competitions, maxCourts, permissionsList, formatActivityTime,
  });
});

router.post('/accounts/officials', wrap(async (req, res) => {
  const { db } = req.app.locals;
  const { values, errors } = readOfficialForm(db, req.body, { creating: true, within: stationsWithin(req) });
  if (errors.length > 0) {
    errors.forEach((error) => req.flash('error', error));
    return res.redirect(`${officialsPath(req)}#add-official`);
  }
  const id = await createOfficialAccount(db, values);
  req.logActivity('account.official_added', `Added the official station ${values.account_name}: ${values.permissions.map((p) => OFFICIAL_PERMISSIONS[p]).join(', ')}; lands on ${stationLabel(values.station)}`);
  req.flash('success', req.t('{account_name} can log in now with its account name and password. Make it a login QR below if the station should scan in instead.', { account_name: (values.account_name) }));
  return res.redirect(`${officialPath(id)}#login-qr`);
}));

router.get('/accounts/officials/:userId(\\d+)', (req, res) => {
  const row = findStation(req);
  if (!row) return notFound(res);
  return res.render('admin/official_form', { title: row.account_name || row.full_name, official: officialForForm(row), ...officialFormLocals(req), formatActivityTime, listPath: officialsPath(req) });
});

router.post('/accounts/officials/:userId(\\d+)', wrap(async (req, res) => {
  const { db } = req.app.locals;
  const id = Number(req.params.userId);
  if (!findStation(req)) return notFound(res);
  const { values, errors } = readOfficialForm(db, req.body, { userId: id, within: stationsWithin(req) });
  if (errors.length > 0) {
    errors.forEach((error) => req.flash('error', error));
    return res.redirect(officialPath(id));
  }
  await updateOfficialAccount(db, id, values);
  req.logActivity('account.official_changed', `Changed the official station ${values.account_name}: ${values.permissions.map((p) => OFFICIAL_PERMISSIONS[p]).join(', ')}; lands on ${stationLabel(values.station)}${values.password ? '; new password' : ''}`);
  req.flash('success', req.t('{account_name} saved.{value}', { account_name: (values.account_name), value: (values.password ? req.t(' Its new password logged it out everywhere.') : '') }));
  return res.redirect(officialPath(id));
}));

// A new login QR (the old one stops working), shown once with its printable card.
router.post('/accounts/officials/:userId(\\d+)/qr', wrap(async (req, res) => {
  const { db, notify } = req.app.locals;
  const row = findStation(req);
  const token = row && makeLoginQr(db, row.id);
  if (!token) return notFound(res);
  const name = row.account_name || row.full_name;
  req.logActivity('account.qr_made', `Made a login QR for the official station ${name}`);
  const url = `${notify.publicUrl}/login/qr/${token}`;
  res.setHeader('Cache-Control', 'private, no-store');
  return res.render('admin/official_qr', {
    title: `Login QR: ${name}`,
    official: row,
    loginUrl: url,
    stationText: stationLabel(readStation(row.official_station) || 'home'),
    qrSvg: await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' }),
  });
}));

router.post('/accounts/officials/:userId(\\d+)/qr/cancel', (req, res) => {
  const { db } = req.app.locals;
  const id = Number(req.params.userId);
  const row = findStation(req);
  if (row && cancelLoginQr(db, id)) {
    req.logActivity('account.qr_cancelled', `Cancelled the login QR of the official station ${row.account_name || row.full_name}`);
    req.flash('success', 'Login QR cancelled. Scanning it won\'t log in any more.');
  }
  return res.redirect(`${officialPath(id)}#login-qr`);
});

router.post('/accounts/officials/:userId(\\d+)/remove', (req, res) => {
  const official = findStation(req) && removeOfficial(req.app.locals.db, Number(req.params.userId));
  if (official) {
    req.logActivity('account.official_removed', `Removed the official ${official.full_name} (${official.email})`);
    req.flash('success', req.t('{full_name}\'s official account was removed.', { full_name: (official.full_name) }));
  }
  return res.redirect(officialsPath(req));
});

// Deletes a coach's account. The club keeps its athletes and entries.
router.post('/accounts/coaches/:userId(\\d+)/delete', (req, res) => {
  const coach = deleteCoachAccount(req.app.locals.db, Number(req.params.userId));
  if (coach) {
    req.logActivity('account.coach_deleted', `Deleted the coach account of ${coach.full_name || coach.email} (${coach.email})${coach.club ? `, coach of ${coach.club}` : ''}`);
    req.flash('success', `${coach.full_name || coach.email}'s account was deleted.${coach.club ? ` ${coach.club} keeps its athletes and entries.` : ''}`);
  } else {
    req.flash('error', 'Only coach accounts can be deleted here.');
  }
  const back = ACCOUNT_TYPES[clean(req.body.type, 20)] ? `?type=${clean(req.body.type, 20)}` : '';
  return res.redirect(`/admin/accounts${back}`);
});

router.get('/accounts', (req, res) => {
  const { db } = req.app.locals;
  const type = ACCOUNT_TYPES[clean(req.query.type, 20)] ? clean(req.query.type, 20) : '';
  const search = clean(req.query.q, 100);
  const where = [];
  const params = {};
  if (type) where.push(ACCOUNT_TYPES[type].where);
  if (search) {
    // Escapes % and _ so a search for them matches the characters themselves.
    where.push("(u.full_name LIKE @search ESCAPE '\\' OR u.email LIKE @search ESCAPE '\\' OR u.account_name LIKE @search ESCAPE '\\')");
    params.search = `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  }
  const accounts = db
    .prepare(
      `SELECT u.id, u.email, u.account_name, u.official_permissions, u.official_competitions, u.official_station, u.full_name, u.phone, u.role, u.club_id, u.created_at, c.name AS club, u.totp_secret IS NOT NULL AS two_step, u.owner, u.must_change_password, u.last_login_at, u.email_unconfirmed,
         (SELECT group_concat(oc.name, ', ') FROM competition_organisers o JOIN competitions oc ON oc.id = o.competition_id WHERE o.user_id = u.id) AS organises,
         (SELECT pc.name FROM club_applications a JOIN clubs pc ON pc.id = a.club_id
          WHERE a.user_id = u.id AND a.status = 'pending') AS pending_club
       FROM users u LEFT JOIN clubs c ON c.id = u.club_id
       ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY u.created_at DESC, u.id DESC`
    )
    .all(params)
    .map((row) => ({ ...row, type: accountType(row), expired: officialExpired(db, row) }));
  const counts = Object.fromEntries(
    Object.entries(ACCOUNT_TYPES).map(([key, { where: clause }]) => [
      key,
      db.prepare(`SELECT COUNT(*) AS n FROM users u WHERE ${clause}`).get().n,
    ])
  );
  res.render('admin/accounts', {
    title: 'Accounts',
    accounts,
    types: ACCOUNT_TYPES,
    counts,
    total: db.prepare('SELECT COUNT(*) AS n FROM users').get().n,
    type,
    search,
    formatActivityTime,
    clubs: db.prepare('SELECT id, name FROM clubs ORDER BY name').all(),
    ...(() => { const o = officialFormLocals(req); return { officialCompetitions: o.competitions, officialCourts: o.maxCourts, officialPermissions: o.permissionsList }; })(),
  });
});

const ACTIVITY_PAGE_SIZE = 100;

function readActivityFilter(query) {
  const category = ACTIVITY_CATEGORIES[clean(query.category, 20)] ? clean(query.category, 20) : '';
  const competitionId = /^\d+$/.test(clean(query.competition, 12)) ? Number(query.competition) : null;
  return { category, competitionId };
}

router.get('/activity', (req, res) => {
  const { db } = req.app.locals;
  const filter = readActivityFilter(req.query);
  const total = countActivity(db, filter);
  const pages = Math.max(1, Math.ceil(total / ACTIVITY_PAGE_SIZE));
  const requested = Number(req.query.page);
  const page = Number.isInteger(requested) && requested > 0 ? Math.min(requested, pages) : 1;
  const query = new URLSearchParams();
  if (filter.category) query.set('category', filter.category);
  if (filter.competitionId) query.set('competition', String(filter.competitionId));
  res.render('admin/activity', {
    title: 'Activity log',
    entries: listActivity(db, filter, { limit: ACTIVITY_PAGE_SIZE, offset: (page - 1) * ACTIVITY_PAGE_SIZE }),
    categories: ACTIVITY_CATEGORIES,
    competitions: db.prepare('SELECT id, name FROM competitions ORDER BY event_date DESC').all(),
    category: filter.category,
    competitionId: filter.competitionId,
    query: query.toString(),
    total,
    page,
    pages,
    formatActivityTime,
  });
});

router.get('/activity.csv', (req, res) => {
  const { db } = req.app.locals;
  const filter = readActivityFilter(req.query);
  const entries = listActivity(db, filter, { limit: countActivity(db, filter), offset: 0 });
  const rows = entries.map((e) =>
    [csvCell(e.at), csvCell(e.actor), csvCell(e.action), csvCell(e.summary)].join(',')
  );
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="activity-log.csv"');
  res.send(`﻿${[['When (UTC)', 'Who', 'Action', 'What'].map((h) => csvCell(h)).join(','), ...rows].join('\r\n')}`);
});

module.exports = router;
