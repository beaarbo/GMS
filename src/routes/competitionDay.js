// Competition-day work shared by admins and officials: the weigh-in, recording
// results, and poomsae scores and bracket winners. Everything else about a
// competition stays admin-only, including poomsae approvals and draws.
const express = require('express');
const { formatEventDates, formatDay, GENDERS } = require('../divisions');
const {
  OFFICIAL_PERMISSIONS,
  courtList,
  taSheetBouts,
  markTaSheetsPrinted,
  recordInspection,
  hasBoutList,
  loadBoutList,
  recordResult,
  clearResult,
  listWeighIns,
  weighInBouts,
  weighInCounts,
  recordWeighIn,
  getEventDates, today,
  listBouts,
  applyWalkovers,
  listPoomsaeEntries,
  getPoomsaeEntry,
  poomsaeDivisions,
  loadPoomsaeBrackets,
  loadPoomsaeSettings,
  savePoomsaeSchedule,
  readEventDay,
  saveEventDay,
  savePoomsaeDivision,
  saveDesignatedPoomsae,
  savePoomsaeDays,
  callablePoomsae,
  calledDivision,
  numberedBouts,
  callTime,
  callText,
  listCallBatches,
  recordCalls,
  calledCategories,
  calledBouts,
  drawDivisionPoomsae,
  generatePoomsaeOrder,
  clearPoomsaeOrder,
  poomsaeBoutList,
  poomsaeCourtQueue,
  loadBout,
  unloadBout,
  poomsaeUnits,
  loadPoomsaeUnit,
  unloadPoomsaeUnit,
  poomsaeCourtCount,
  submitSheet,
  clearJudgeSheets,
  recordPerformanceCall,
  recordReperformance,
  performanceState,
  itemPerformances,
  drawPoomsaeBracket,
  deletePoomsaeBracket,
  recordPoomsaeBout,
  reviewPoomsae,
  recordPoomsaeScore,
  hasPoomsaeScores,
  setCourtMode,
  uncheckedCards,
  loadJudgeMarks,
} = require('../services');
const {
  parseDesignated, hasKyorugi, hasPoomsae, parseScore, formatScore, poomsaeDivisionTitle, poomsaeMedalTable, POOMSAE_FORMATS, MAX_CUT, JUDGE_COUNTS, judgesScore,
  readSheet, sheetParts, partStart, sheetFor, POOMSAE_PENALTIES, POOMSAE_WIN_TYPES, WARNINGS_TO_DISQUALIFY,
} = require('../poomsae');
const { notifyPoomsaeDecisions, notifyPoomsaePublished, notifyCalled } = require('../notifications');
const { writeBoutListPdf } = require('../boutlistPdf');
const { computeMedals, WIN_TYPES, readBoutScore } = require('../bracket');
const { clean, toArray, requireRole, notFound, wrap } = require('./helpers');
const { writeTaSheets } = require('../taSheet');
const { writeDivisionSheet } = require('../divisionSheet');
const { eventStream } = require('../live');
const { weighInSheets, resultsSheets, sendXlsx, weighLabel } = require('../exports');
const { REGISTRATION_SELECT, getFighterPhoto } = require('../services');
const { sendPhoto } = require('../documents');

const router = express.Router();
// Organisers only get this far in their own competitions (organiserGate).
const manager = requireRole(['admin', 'organiser']);
const staff = requireRole(['admin', 'organiser', 'official']);

// Officials only reach competitions that are past registration.
router.use('/competitions/:id(\\d+)/:page(weigh-in|results|mat|poomsae|athletes|calls|ta-sheets)', staff, (req, res, next) => {
  const competition = req.app.locals.db.prepare('SELECT * FROM competitions WHERE id = ?').get(req.params.id);
  if (!competition || (req.user.role === 'official' && competition.status !== 'closed')) return notFound(res);
  // An official account works only its own competitions, and only the pages its ticks allow.
  if (req.user.role === 'official') {
    const needs = officialPermissionFor(req.params.page, req.method, req.baseUrl + req.path);
    if (!req.user.works(competition.id) || !needs.some((permission) => req.user.can(permission))) {
      return res.status(403).render('error', {
        title: 'Not allowed',
        message: req.user.works(competition.id)
          ? 'This account can\'t do this. Ask the organiser if it should.'
          : 'This account doesn\'t work this competition. Ask the organiser if it should.',
      });
    }
  }
  req.competition = competition;
  return next();
});

// Which permissions open a competition-day page for an official (any one will do). The
// Results page shows poomsae too, so either results permission opens it to look; only
// Results can record a kyorugi bout. Athlete pages (scanned cards, photos) suit them all.
function officialPermissionFor(page, method, url) {
  if (page === 'weigh-in' || page === 'ta-sheets') return ['weigh_in'];
  if (page === 'mat') return ['results'];
  if (page === 'calls') return ['calls'];
  if (page === 'athletes') return Object.keys(OFFICIAL_PERMISSIONS);
  if (page === 'results') return method === 'GET' ? ['results', 'poomsae_scoring'] : ['results'];
  // url is the path alone: a query string must not choose the permission.
  if (page === 'poomsae') return /\/poomsae\/judge\//.test(url) ? ['poomsae_judge'] : ['poomsae_scoring'];
  return [];
}

// Weigh-in filters, kept across each step so the official stays on their list.
function weighInFilters(source) {
  const show = ['waiting', 'done', 'out', 'uninspected'].includes(source.show) ? source.show : '';
  const club = /^\d+$/.test(source.club || '') ? source.club : '';
  const weight = /^\d+$/.test(source.weight || '') ? source.weight : '';
  const q = clean(source.q, 60);
  // After the draw: the bouts still to report (default) or those whose TA sheet has printed.
  const list = source.list === 'reported' ? 'reported' : '';
  // After the draw: one court's bouts ("day-court"), or "all".
  const court = /^(\d+-\d+|all)$/.test(source.court || '') ? source.court : '';
  return { show, club, weight, q, list, court };
}

function weighInPath(competition, filters, registrationId = null) {
  const query = new URLSearchParams(Object.entries(filters).filter(([, value]) => value)).toString();
  return `/admin/competitions/${competition.id}/weigh-in${query ? `?${query}` : ''}${registrationId ? `#reg-${registrationId}` : ''}`;
}

router.get('/competitions/:id(\\d+)/weigh-in/list.xlsx', wrap(async (req, res) => sendXlsx(res, `weigh-in-competition-${req.competition.id}.xlsx`, weighInSheets(req.app.locals.db, req.competition))));

router.get('/competitions/:id(\\d+)/results/export.xlsx', wrap(async (req, res) => sendXlsx(res, `results-competition-${req.competition.id}.xlsx`, resultsSheets(req.app.locals.db, req.competition))));

// What an athlete card's QR code opens: their weigh-in, bouts and poomsae
// entries at this competition, with links to act on each.
router.get('/competitions/:id(\\d+)/athletes/:fighterId(\\d+)', (req, res) => {
  const { db } = req.app.locals;
  const competition = req.competition;
  const fighterId = Number(req.params.fighterId);
  const registration = db.prepare(`${REGISTRATION_SELECT} WHERE r.competition_id = ? AND r.fighter_id = ?`).get(competition.id, fighterId) || null;
  const entries = listPoomsaeEntries(db, competition.id).filter((e) => e.athletes.some((a) => a.id === fighterId));
  if (!registration && entries.length === 0) return notFound(res);
  const fighter = db.prepare('SELECT f.first_name, f.last_name, c.name AS club FROM fighters f JOIN clubs c ON c.id = f.club_id WHERE f.id = ?').get(fighterId);
  const eventDates = getEventDates(db, competition.id);
  const bouts = registration
    ? listBouts(db, competition.id)
      .filter((b) => [b.blue, b.red].some((side) => side && side.registrationId === registration.id))
      .map((b) => {
        const own = b.blue && b.blue.registrationId === registration.id ? 'blue' : 'red';
        return { ...b, own, opponent: b[own === 'blue' ? 'red' : 'blue'], dayLabel: eventDates[b.day - 1] ? formatDay(eventDates[b.day - 1]) : `Day ${b.day}` };
      })
    : [];
  const photo = db.prepare('SELECT uploaded_at FROM fighter_photos WHERE fighter_id = ?').get(fighterId);
  return res.render('admin/athlete', {
    title: `${fighter.last_name} ${fighter.first_name}`,
    competition,
    fighter,
    photoUrl: photo ? `/admin/competitions/${competition.id}/athletes/${fighterId}/photo?v=${encodeURIComponent(photo.uploaded_at)}` : null,
    registration,
    weighText: registration && registration.status === 'approved' ? weighLabel(registration) : null,
    weighInLink: registration ? weighInPath(competition, { q: `${fighter.first_name} ${fighter.last_name}` }, registration.id) : null,
    bouts,
    entries,
    poomsaeTitle: poomsaeDivisionTitle,
  });
});

// Where the weigh-in's Scan card goes: that athlete's row on the weigh-in.
router.get('/competitions/:id(\\d+)/weigh-in/athlete/:fighterId(\\d+)', (req, res) => {
  const { db } = req.app.locals;
  const row = db.prepare(
    `SELECT r.id, f.first_name, f.last_name FROM registrations r JOIN fighters f ON f.id = r.fighter_id
     WHERE r.competition_id = ? AND r.fighter_id = ? AND r.status = 'approved'`
  ).get(req.competition.id, Number(req.params.fighterId));
  if (!row) return notFound(res);
  return res.redirect(weighInPath(req.competition, { q: `${row.first_name} ${row.last_name}` }, row.id));
});

// The photo on that page, only for athletes entered in this competition.
router.get('/competitions/:id(\\d+)/athletes/:fighterId(\\d+)/photo', (req, res) => {
  const { db } = req.app.locals;
  const fighterId = Number(req.params.fighterId);
  const entered = db.prepare(
    `SELECT 1 FROM registrations WHERE competition_id = ? AND fighter_id = ?
     UNION SELECT 1 FROM poomsae_members m JOIN poomsae_entries e ON e.id = m.entry_id WHERE e.competition_id = ? AND m.fighter_id = ?`
  ).get(req.competition.id, fighterId, req.competition.id, fighterId);
  const photo = entered && getFighterPhoto(db, fighterId);
  if (!photo) return notFound(res);
  return sendPhoto(res, photo);
});

router.get('/competitions/:id(\\d+)/weigh-in', (req, res) => {
  const { db } = req.app.locals;
  const filters = weighInFilters(req.query);
  const all = listWeighIns(db, req.competition.id);
  const search = filters.q.toLowerCase();
  const rows = all.filter((r) => {
    if (filters.show === 'waiting' && r.weigh_status) return false;
    if (filters.show === 'done' && r.weigh_status !== 'passed') return false;
    if (filters.show === 'out' && !['no_show', 'disqualified'].includes(r.weigh_status)) return false;
    if (filters.show === 'uninspected' && r.inspected_at) return false;
    if (filters.club && String(r.club_id) !== filters.club) return false;
    if (filters.weight && String(r.weight_class_id) !== filters.weight) return false;
    return !search || `${r.first_name} ${r.last_name}`.toLowerCase().includes(search) || `${r.last_name} ${r.first_name}`.toLowerCase().includes(search);
  });
  // An out-of-class result waiting for the official's decision. The next weigh-in step clears it.
  const pending = req.session.weighDecision && req.session.weighDecision.competitionId === req.competition.id ? req.session.weighDecision : null;
  // After the draw: one row per first bout, shown when either athlete matches the
  // filters (with their opponent beside them). Anyone not drawn stays in the athlete list.
  const drawn = hasBoutList(db, req.competition.id);
  let bouts = null;
  let tabs = null;
  let courts = [];
  let listed = rows;
  if (drawn) {
    const byId = new Map(all.map((r) => [r.id, r]));
    const matching = new Set(rows.map((r) => r.id));
    const pairs = weighInBouts(db, req.competition.id);
    const inBouts = new Set(pairs.flatMap((p) => [p.blue, p.red]));
    // A bout whose TA sheet has printed has been reported: it moves to the Reported tab.
    const printed = new Set(db.prepare('SELECT id FROM bouts WHERE competition_id = ? AND ta_printed_at IS NOT NULL').all(req.competition.id).map((b) => b.id));
    const shown = pairs.filter((p) => matching.has(p.blue) || matching.has(p.red));
    // One court at a time, so the page stays short: the first of today's unless one is picked.
    // A name search looks on every court, and any other filter starts on all of them.
    const courtOf = (p) => `${p.day}-${p.court || 0}`;
    const inList = (p) => (filters.list === 'reported') === printed.has(p.id);
    courts = [...new Map(pairs.map((p) => [courtOf(p), p])).entries()].sort(([, a], [, b]) => a.day - b.day || (a.court || 0) - (b.court || 0))
      .map(([key, { day, court }]) => ({ key, day, court, n: shown.filter((p) => courtOf(p) === key && inList(p)).length }));
    if (filters.q || courts.length < 2) filters.court = '';
    else if (!courts.some((c) => c.key === filters.court) && filters.court !== 'all') {
      const day = getEventDates(db, req.competition.id).indexOf(today()) + 1;
      filters.court = filters.show || filters.club || filters.weight ? 'all' : (courts.find((c) => c.day === day) || courts[0]).key;
    }
    const onCourt = shown.filter((p) => !filters.court || filters.court === 'all' || courtOf(p) === filters.court);
    tabs = { todo: onCourt.filter((p) => !printed.has(p.id)).length, reported: onCourt.filter((p) => printed.has(p.id)).length, all: shown.filter(inList).length };
    bouts = onCourt
      .filter((p) => (filters.list === 'reported') === printed.has(p.id))
      .map((p) => ({ ...p, blue: byId.get(p.blue) || null, red: byId.get(p.red) || null }));
    listed = rows.filter((r) => !inBouts.has(r.id));
  }

  res.render('admin/weighin', {
    title: 'Weigh-in',
    competition: req.competition,
    rows: listed,
    bouts,
    tabs,
    courts,
    free: req.competition.court_mode === 'free',
    filters,
    query: new URLSearchParams(Object.entries(filters).filter(([, value]) => value)).toString(),
    counts: weighInCounts(db, req.competition.id),
    clubs: [...new Map(all.map((r) => [r.club_id, r.club_name])).entries()].sort((a, b) => a[1].localeCompare(b[1])),
    // Classes with approved athletes in them, in division order. A label like
    // "-45 kg" repeats across age groups, so each names its age group and gender.
    weightClasses: [...new Map(all.map((r) => [r.weight_class_id, `${r.age_group} · ${GENDERS[r.gender]} · ${r.weight_class}`])).entries()],
    // After the draw, nobody changes class and anyone out gives their opponent a walkover.
    drawn,
    pending,
    // Bouts whose TA sheet can be printed, kept current live as weigh-ins, ticks and results come in.
    taSheets: taSheetBouts(db, req.competition),
    liveEvents: `/admin/competitions/${req.competition.id}/weigh-in/events`,
  });
});

// When the step just taken made this athlete's next bout ready (both athletes weighed
// and inspected), say so, so the desk prints its TA sheet now.
function taSheetNotice(req, registrationId) {
  const bout = taSheetBouts(req.app.locals.db, req.competition)
    .find((b) => !b.ta_printed_at && [b.blue_registration_id, b.red_registration_id].includes(registrationId));
  if (bout) req.flash('success', req.t('Both athletes for Bout {bout_number} (Court {court}) are ready: print its TA sheet under TA sheets.', { bout_number: (bout.bout_number), court: (bout.court) }));
}

// The weigh-in page's live stream: a "change" whenever the competition changes, so its
// TA sheets list keeps up with weigh-ins, inspection ticks and results at other desks.
router.get('/competitions/:id(\\d+)/weigh-in/events', (req, res) => {
  const { live } = req.app.locals;
  eventStream(req, res, (onChange) => live.subscribe(req.competition.id, onChange), () => res.write(`event: change\ndata: ${Date.now()}\n\n`));
});

// Prints TA sheets as one PDF, a page per bout: bout=<id> (one or several), or pending=1
// for every ready one not printed yet. Only ready bouts print, each is marked printed
// (a reprint moves the time on), and the printing is logged. download=1 saves the PDF as
// a file instead, without marking it printed, so it still prints later.
router.post('/competitions/:id(\\d+)/ta-sheets', wrap(async (req, res) => {
  const { db } = req.app.locals;
  const ready = taSheetBouts(db, req.competition);
  const ids = toArray(req.body.bout).map(Number);
  const bouts = req.body.pending === '1' ? ready.filter((b) => !b.ta_printed_at) : ready.filter((b) => ids.includes(b.id));
  if (bouts.length === 0) {
    req.flash('error', req.body.pending === '1' ? 'Every ready TA sheet has been printed already.' : 'That bout\'s TA sheet isn\'t ready: both athletes need to have made weight and passed inspection.');
    return res.redirect(`/admin/competitions/${req.competition.id}/weigh-in#ta-sheets`);
  }
  const pdf = await writeTaSheets(req.competition, bouts, { publicUrl: req.app.locals.notify.publicUrl });
  const download = req.body.download === '1';
  const which = `TA sheet${bouts.length === 1 ? '' : 's'} for bout${bouts.length === 1 ? '' : 's'} ${bouts.map((b) => `${b.bout_number}${b.court ? ` (Court ${b.court})` : ''}`).join(', ')}: ${req.competition.name}`;
  if (download) req.logActivity('ta_sheet.downloaded', `Downloaded the ${which}`, req.competition.id);
  else {
    markTaSheetsPrinted(db, req.competition.id, bouts.map((b) => b.id));
    req.logActivity('ta_sheet.printed', `Printed the ${which}`, req.competition.id);
  }
  const name = bouts.length === 1 ? `ta-sheet-day-${bouts[0].day}${bouts[0].court ? `-court-${bouts[0].court}` : ''}-bout-${bouts[0].bout_number}.pdf` : `ta-sheets-competition-${req.competition.id}.pdf`;
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="${name}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  return res.send(Buffer.from(pdf));
}));

// The inspection tick: inspected=1 ticks, inspected=0 clears. Admins and officials only,
// like the rest of the weigh-in. Back to the athlete's row, keeping the filters.
router.post('/competitions/:id(\\d+)/weigh-in/:regId(\\d+)/inspection', (req, res) => {
  const { db } = req.app.locals;
  const filters = weighInFilters(req.body);
  const registrationId = Number(req.params.regId);
  const athlete = db
    .prepare('SELECT f.first_name, f.last_name, c.name AS club FROM registrations r JOIN fighters f ON f.id = r.fighter_id JOIN clubs c ON c.id = r.club_id WHERE r.id = ? AND r.competition_id = ?')
    .get(registrationId, req.competition.id);
  if (!athlete) return notFound(res);
  const inspected = req.body.inspected === '1';
  const result = recordInspection(db, req.competition, registrationId, inspected);
  const name = `${athlete.first_name} ${athlete.last_name}`;
  if (!result.ok) req.flash('error', req.t('{name}: {error}', { name: (name), error: (result.error) }));
  else {
    req.logActivity(inspected ? 'weighin.inspected' : 'weighin.inspection_cleared', `${inspected ? 'Ticked' : 'Cleared'} the inspection of ${name} (${athlete.club}): ${req.competition.name}`, req.competition.id);
    req.flash('success', inspected ? `${name} passed inspection.` : `Inspection cleared for ${name}.`);
    if (inspected) taSheetNotice(req, registrationId);
  }
  return res.redirect(weighInPath(req.competition, filters, registrationId));
});

router.post('/competitions/:id(\\d+)/weigh-in/:regId(\\d+)', (req, res) => {
  const { db } = req.app.locals;
  const filters = weighInFilters(req.body);
  const registrationId = Number(req.params.regId);
  const athlete = db
    .prepare(
      `SELECT f.first_name, f.last_name, c.name AS club FROM registrations r
       JOIN fighters f ON f.id = r.fighter_id JOIN clubs c ON c.id = r.club_id WHERE r.id = ? AND r.competition_id = ?`
    )
    .get(registrationId, req.competition.id);
  const back = weighInPath(req.competition, filters, registrationId);
  if (!athlete) return notFound(res);
  const decision = req.session.weighDecision;
  delete req.session.weighDecision;
  if (req.body.action === 'cancel') return res.redirect(back);
  // Keeping an off-weight athlete in their class is only allowed when this
  // athlete's last check found them lighter than it, never heavier.
  const mayKeep = decision && decision.competitionId === req.competition.id && decision.registrationId === registrationId && decision.lighter;
  if (req.body.action === 'keep' && !mayKeep) {
    req.flash('error', req.t('{first_name} {last_name}: weigh them again first.', { first_name: (athlete.first_name), last_name: (athlete.last_name) }));
    return res.redirect(back);
  }

  const result = recordWeighIn(db, req.competition, registrationId, {
    action: req.body.action,
    weightKg: req.body.weight_kg,
    weightClassId: req.body.weight_class_id,
  });
  const name = `${athlete.first_name} ${athlete.last_name}`;
  const who = `${name} (${athlete.club})`;
  if (!result.ok) {
    req.flash('error', req.t('{name}: {error}', { name: (name), error: (result.error) }));
    return res.redirect(back);
  }
  const log = (summary) => req.logActivity('weighin.recorded', summary, req.competition.id);
  switch (result.outcome) {
    case 'out_of_class':
      // Nothing is saved yet. The weight stays server-side for the decision only.
      req.session.weighDecision = {
        competitionId: req.competition.id, registrationId, fitsId: result.fits.id, fits: result.fits.label, entered: result.entered, lighter: result.lighter,
      };
      if (hasBoutList(db, req.competition.id)) {
        // After the draw nobody changes class, so the choice is to keep or disqualify.
        req.flash(
          'error',
          result.lighter
            ? `${name} is under ${result.entered}: their weight is in ${result.fits.label}. Keep them in ${result.entered}, or disqualify them to give their opponent a walkover.`
            : `${name} is over ${result.entered}: their weight is in ${result.fits.label}. Disqualify them to give their opponent a walkover, or weigh them again.`
        );
      } else {
        req.flash(
          'error',
          result.lighter
            ? `${name} is under ${result.entered}: their weight is in ${result.fits.label}. Keep them in ${result.entered}, or move them.`
            : `${name} is over ${result.entered}: their weight is in ${result.fits.label}. Move them or disqualify them.`
        );
      }
      break;
    case 'kept':
      log(`${who} weighed in under ${result.weightClass} and stays in it`);
      req.flash('success', req.t('{name} stays in {weightClass}.', { name: (name), weightClass: (result.weightClass) }));
      taSheetNotice(req, registrationId);
      break;
    case 'passed':
      log(`${who} made weight for ${result.weightClass}`);
      req.flash('success', req.t('{name} made weight for {weightClass}.', { name: (name), weightClass: (result.weightClass) }));
      taSheetNotice(req, registrationId);
      break;
    case 'moved':
      log(`Moved ${who} from ${result.from} to ${result.to} at weigh-in`);
      req.flash('success', req.t('{name} moved to {to}.', { name: (name), to: (result.to) }));
      taSheetNotice(req, registrationId);
      break;
    case 'no_show':
    case 'disqualify':
      log(`${result.outcome === 'no_show' ? 'Marked' : 'Disqualified'} ${who}${result.outcome === 'no_show' ? ' as a no-show' : ''} at weigh-in`);
      result.walkovers.forEach((item) => logWalkover(req, db, item));
      req.flash('success', req.t('{name} {value}. {value2}', { name: (name), value: (result.outcome === 'no_show' ? req.t('marked as a no-show') : req.t('disqualified')), value2: (!result.drawn ? req.t("They won't be drawn.")
          : result.walkovers.length > 0 ? req.t('Their opponent gets a walkover.')
            : req.t('Their opponent gets a walkover once they are known.')) }));
      break;
    default:
      log(`Undid the weigh-in for ${who}${result.backTo ? `, back to ${result.backTo}` : ''}`);
      req.flash('success', `Weigh-in undone for ${name}${result.backTo ? `. They're back in ${result.backTo}` : ''}${result.walkoversUndone ? `. Their opponent's walkover was taken back` : ''}.`);
  }
  return res.redirect(back);
});

function resultsPath(competition, day, court, event) {
  const query = new URLSearchParams();
  if (['kyorugi', 'poomsae'].includes(event)) query.set('event', event);
  if (/^\d+$/.test(day || '')) query.set('day', day);
  if (/^\d+$/.test(court || '')) query.set('court', court);
  const text = query.toString();
  return `/admin/competitions/${competition.id}/results${text ? `?${text}` : ''}`;
}

router.get('/competitions/:id(\\d+)/results', (req, res) => {
  const divisions = loadBoutList(req.app.locals.db, req.competition.id);
  const day = clean(req.query.day, 5);
  const court = clean(req.query.court, 5);
  const bouts = divisions
    .flatMap((division) =>
      division.bouts
        .filter((bout) => !bout.isBye)
        .map((bout) => ({ ...bout, title: division.title, day: division.day, dayLabel: division.dayLabel, court: division.court }))
    )
    .sort((a, b) => a.day - b.day || a.court - b.court || a.number - b.number);
  const uniqueBy = (key, label) => [...new Map(bouts.map((b) => [b[key], b[label]])).entries()].sort((a, b) => a[0] - b[0]);
  const bothEvents = hasKyorugi(req.competition) && hasPoomsae(req.competition);
  const medals = computeMedals(divisions);
  // Kyorugi divisions on the chosen day and court, in running order, each with its medallists, like poomsae's.
  const kyorugiDivisions = divisions
    .map((division, i) => ({ ...division, medalists: medals.divisions[i], bouts: division.bouts.filter((b) => !b.isBye) }))
    .filter((d) => d.bouts.length > 0 && (!day || String(d.day) === day) && (!court || String(d.court) === court))
    .sort((a, b) => a.day - b.day || a.court - b.court || a.bouts[0].number - b.bouts[0].number);
  const poomsaeDivisions = hasPoomsae(req.competition) ? poomsaeOverview(req.app.locals.db, req.competition).divisions : null;
  res.render('admin/results', {
    title: 'Results',
    competition: req.competition,
    // Bouts whose TA sheet is ready, by id (printed time or null).
    taReady: new Map(taSheetBouts(req.app.locals.db, req.competition).map((b) => [b.id, b])),
    // Every court's mat, each day, so recording at a court is one tap from here.
    mats: courtList(req.app.locals.db, req.competition),
    bothEvents,
    // One event at a time (?event=kyorugi or poomsae), or both.
    event: bothEvents && ['kyorugi', 'poomsae'].includes(req.query.event) ? req.query.event : null,
    kyorugiDivisions,
    // The bout just saved here, so its division opens again.
    openBout: /^\d+$/.test(req.query.bout || '') ? req.query.bout : null,
    day,
    court,
    days: uniqueBy('day', 'dayLabel'),
    courts: uniqueBy('court', 'court'),
    done: bouts.filter((b) => b.winner || b.noContest).length,
    total: bouts.length,
    medals,
    // Poomsae scores and bracket winners, on the same page.
    poomsaeDivisions,
    poomsaeMedals: poomsaeDivisions ? { table: poomsaeMedalTable(poomsaeDivisions.filter((d) => d.approved > 0)) } : null,
    marks: hasPoomsae(req.competition) ? loadJudgeMarks(req.app.locals.db, req.competition.id) : null,
  });
});

// Bout calling: staff call a range of bout numbers (on every court, or one;
// kyorugi and poomsae brackets share the numbering on a court) or one poomsae
// division's list or bracket, and the call screen shows them, live.
// The days that have a poomsae list or bracket placed on them.
const callableDays = (db, competition) => getEventDates(db, competition.id).map((_, i) => i + 1).filter((day) => callablePoomsae(db, competition, day).length > 0);
const callsPath = (competition, day) => `/admin/competitions/${competition.id}/calls${day ? `?day=${day}` : ''}`;

router.get('/competitions/:id(\\d+)/calls', (req, res) => {
  const { db } = req.app.locals;
  const bouts = numberedBouts(db, req.competition);
  const poomsaeDays = hasPoomsae(req.competition) ? [...new Set(callableDays(db, req.competition))] : [];
  const dayNumbers = [...new Set([...bouts.map((b) => b.day), ...poomsaeDays])].filter(Boolean).sort((a, b) => a - b);
  const dates = getEventDates(db, req.competition.id);
  const asked = Number(req.query.day);
  // The chosen day, else the first with a bout still to fight.
  const day = dayNumbers.includes(asked) ? asked : (bouts.find((b) => !b.winner && !b.noContest) || bouts[0] || {}).day || dayNumbers[0] || null;
  // Each press of Call next, newest first: a bout range and poomsae categories called together.
  const batches = (day ? listCallBatches(db, req.competition.id, day) : [])
    .map((batch) => batch.map((call) => ({ ...call, at: callTime(call), text: callText(call) })));
  const current = batches[0] || null;
  // After the last call, else from the day's first bout number (poomsae may come first on the courts).
  const lastBoutCall = batches.flat().find((call) => !call.division_key);
  const next = lastBoutCall ? lastBoutCall.to_number + 1 : Math.min(...bouts.filter((b) => b.day === day && b.number).map((b) => b.number), Infinity) || 1;
  // Poomsae categories to tick, split into those still to call and those called today.
  const options = day ? callablePoomsae(db, req.competition, day) : [];
  const called = day ? calledCategories(db, req.competition.id, day) : new Set();
  const isCalled = (o) => called.has(`${o.key}|${o.stage}`);
  res.render('admin/calls', {
    title: 'Bout calling',
    competition: req.competition,
    day,
    days: dayNumbers.map((n) => ({ value: n, label: dates[n - 1] ? `Day ${n} (${formatDay(dates[n - 1])})` : `Day ${n}` })),
    courts: [...new Set(bouts.filter((b) => b.day === day).map((b) => b.court))].sort((a, b) => a - b),
    current: current && {
      at: current[0].at,
      text: current.map((call) => call.text).join('; '),
      calls: current.map((call) => ({
        ...call,
        bouts: calledBouts(db, req.competition, call),
        division: call.division_key ? calledDivision(db, req.competition, call) : null,
      })),
    },
    poomsaeOptions: options,
    poomsaeTab: req.query.tab === 'called' ? 'called' : 'to-call',
    toCall: options.filter((o) => !isCalled(o)),
    calledOptions: options.filter(isCalled),
    earlier: batches.slice(1).map((batch) => ({ at: batch[0].at, text: batch.map((call) => call.text).join('; ') })),
    suggest: { from: next, to: next + 4, court: lastBoutCall ? lastBoutCall.court : 0 },
    lastNumber: Math.max(0, ...bouts.filter((b) => b.day === day).map((b) => b.number || 0)),
  });
});

// Coaches hear that their athletes were called (notifyCalled); the page doesn't wait for the pushes.
function tellCoaches(req, call) {
  notifyCalled(req.app.locals.notify, req.competition, call).catch((error) => console.error('Call notices failed:', error.message));
}

router.post('/competitions/:id(\\d+)/calls', (req, res) => {
  const { db } = req.app.locals;
  const number = (value) => (/^\d{1,4}$/.test(String(value || '').trim()) ? Number(String(value).trim()) : NaN);
  const day = number(req.body.day);
  // Poomsae categories ticked: poomsae = "<division key>|list" or "|bracket", one or many.
  const divisions = [].concat(req.body.poomsae || []).slice(0, 100).map((value) => {
    const [key, stage] = String(value).split('|');
    return { key: clean(key, 60), stage };
  });
  // Call next sends next=1 and calls the bout range only when its box is ticked;
  // the "Call these bouts" form (and older forms) call the range they send.
  const wantsRange = req.body.next ? req.body.bouts === '1' : req.body.from !== undefined;
  const range = wantsRange ? { court: number(req.body.court || 0), fromNumber: number(req.body.from), toNumber: number(req.body.to) } : null;
  const result = recordCalls(db, req.competition, { day, range, divisions, userId: req.user.id });
  if (!result.ok) req.flash('error', result.error);
  else {
    const text = result.calls.map(callText).join('; ');
    req.logActivity('bouts.called', `Called ${text}, day ${day}: ${req.competition.name}`, req.competition.id);
    tellCoaches(req, result.calls);
    req.flash('success', req.t('Called {value}.', { value: text }));
  }
  const back = req.body.tab === 'called' ? '&tab=called' : '';
  return res.redirect(`${callsPath(req.competition, Number.isInteger(day) ? day : null)}${Number.isInteger(day) ? back : ''}`);
});

// Names the bout by its place in the schedule, plus who's in it.
function boutText(db, boutId) {
  const row = db
    .prepare(
      `SELECT b.bout_number, b.day, b.court, fw.first_name, fw.last_name,
         fb.first_name AS blue_first, fb.last_name AS blue_last, fr.first_name AS red_first, fr.last_name AS red_last
       FROM bouts b
       LEFT JOIN registrations rw ON rw.id = b.winner_registration_id LEFT JOIN fighters fw ON fw.id = rw.fighter_id
       LEFT JOIN registrations rb ON rb.id = b.blue_registration_id LEFT JOIN fighters fb ON fb.id = rb.fighter_id
       LEFT JOIN registrations rr ON rr.id = b.red_registration_id LEFT JOIN fighters fr ON fr.id = rr.fighter_id
       WHERE b.id = ?`
    )
    .get(boutId);
  return {
    place: `Bout ${row.bout_number} (Day ${row.day}, Court ${row.court})`,
    fighters: `${row.blue_first ? `${row.blue_first} ${row.blue_last}` : 'no opponent'} vs ${row.red_first ? `${row.red_first} ${row.red_last}` : 'no opponent'}`,
    winner: row.first_name ? `${row.first_name} ${row.last_name}` : '',
  };
}

router.post('/competitions/:id(\\d+)/results/:boutId(\\d+)', (req, res) => {
  const { db } = req.app.locals;
  const boutId = Number(req.params.boutId);
  const clearing = req.body.action === 'clear';
  const bout = db.prepare('SELECT walkover FROM bouts WHERE id = ? AND competition_id = ?').get(boutId, req.competition.id);
  const before = bout ? boutText(db, boutId) : null;
  // A walkover follows the weigh-in, so it changes only by undoing that weigh-in.
  // How the bout was won, both optional: a World Taekwondo result code and a score.
  const winType = WIN_TYPES[req.body.win_type] ? req.body.win_type : null;
  const score = readBoutScore(req.body.score);
  // A walkover follows the weigh-in, so it changes only by undoing that weigh-in.
  const result = bout && bout.walkover
    ? { ok: false, error: `${before.place} was a walkover after the weigh-in. Undo that athlete's weigh-in to change it.` }
    : clearing
      ? clearResult(db, req.competition.id, boutId)
      : !score.ok
        ? score
        : recordResult(db, req.competition.id, boutId, req.body.winner, { winType, score: score.score });
  if (!result.ok) req.flash('error', result.error);
  else if (clearing) {
    req.logActivity('result.cleared', `Undid the result of ${before.place}, ${before.fighters}. The winner had been ${before.winner}`, req.competition.id);
  } else {
    const after = boutText(db, boutId);
    const changedFrom = before.winner && before.winner !== after.winner ? `, changed from ${before.winner}` : '';
    const how = [winType, score.score].filter(Boolean).join(' ');
    req.logActivity('result.recorded', `${after.winner} won ${after.place}${how ? ` (${how})` : ''}, ${after.fighters}${changedFrom}`, req.competition.id);
    // The winner may now meet someone who failed the weigh-in.
    applyWalkovers(db, req.competition.id).forEach((item) => logWalkover(req, db, item));
  }
  const fromMat = req.body.back === 'mat' && /^\d+$/.test(req.body.day || '') && /^\d+$/.test(req.body.court || '');
  if (fromMat) return res.redirect(matPath(req.competition, req.body.day, req.body.court));
  // Back to the bout, its division open.
  const back = resultsPath(req.competition, req.body.day, req.body.court, req.body.event);
  return res.redirect(`${back}${back.includes('?') ? '&' : '?'}bout=${boutId}#bout-${boutId}`);
});

const matPath = (competition, day, court) => `/admin/competitions/${competition.id}/mat/${day}/${court}`;

// item: { id, noContest } from applyWalkovers.
function logWalkover(req, db, item) {
  const text = boutText(db, item.id);
  if (item.noContest) {
    req.logActivity('result.no_contest', `${text.place} is a no contest: ${text.fighters} were both out at the weigh-in`, req.competition.id);
  } else {
    req.logActivity('result.walkover', `${text.winner} won ${text.place} by walkover, ${text.fighters}`, req.competition.id);
  }
}

// Results by mat: one court on one day, for an official's tablet. The bout on now
// with a big button per athlete, what's next, and the last result with undo.
// Results go through the same route as the results page, so the same rules apply.
router.get('/competitions/:id(\\d+)/mat/:day(\\d+)/:court(\\d+)', (req, res) => {
  const { db } = req.app.locals;
  const day = Number(req.params.day);
  const court = Number(req.params.court);
  // With courts as they free up, a court has only the bouts its mat loaded, and what's
  // next is the day's ready bouts waiting for any court.
  const free = req.competition.court_mode === 'free';
  const dayBouts = listBouts(db, req.competition.id).filter((b) => b.day === day);
  const bouts = dayBouts.filter((b) => b.court === court);
  if (free ? court < 1 || court > req.competition.bout_courts || day < 1 || day > getEventDates(db, req.competition.id).length : bouts.length === 0) return notFound(res);
  const ta = taSheetBouts(db, req.competition);
  const waiting = bouts.filter((b) => !b.winner && !b.noContest);
  const now = waiting.find((b) => b.blue && b.red) || null;
  const readyIds = new Set(ta.filter((b) => b.day === day && !b.loaded).map((b) => b.id));
  const queue = free ? dayBouts.filter((b) => readyIds.has(b.id)).sort((a, b) => a.number - b.number) : [];
  // An earlier bout still waiting for its athletes is why nothing is on yet.
  const blockedBy = !free && !now && waiting.length > 0 ? waiting[0] : null;
  const date = getEventDates(db, req.competition.id)[day - 1];
  return res.render('admin/mat', {
    title: `Court ${court} results`,
    competition: req.competition,
    taReady: new Map(ta.map((b) => [b.id, b])),
    free,
    day,
    court,
    dayLabel: date ? `Day ${day} · ${formatDay(date)}` : `Day ${day}`,
    now,
    blockedBy,
    next: free ? queue.slice(0, 3) : waiting.filter((b) => b !== now).slice(0, 3),
    waitingCount: queue.length,
    last: bouts.filter((b) => b.winner).slice(-1)[0] || null,
    done: bouts.length - waiting.length,
    total: free ? dayBouts.length : bouts.length,
  });
});

// Courts as they free up: the mat loads a bout onto its court, the one from a scanned
// TA sheet (bout) or the next ready one, and can put a loaded bout back to wait.
const loadMatPath = (req) => `/admin/competitions/${req.competition.id}/mat/${req.params.day}/${req.params.court}`;
router.post('/competitions/:id(\\d+)/mat/:day(\\d+)/:court(\\d+)/load', (req, res) => {
  const { db } = req.app.locals;
  const court = Number(req.params.court);
  const boutId = /^\d+$/.test(String(req.body.bout || '')) ? Number(req.body.bout) : null;
  const result = loadBout(db, req.competition, { day: Number(req.params.day), court, boutId });
  if (!result.ok) req.flash('error', result.error);
  else {
    req.logActivity('bout.loaded', `Loaded Bout ${result.bout.bout_number} (${result.bout.blue} vs ${result.bout.red}) onto Court ${court}${boutId ? ' from its TA sheet' : ''}`, req.competition.id);
    req.flash('success', req.t('Bout {bout_number} is on Court {court}.', { bout_number: (result.bout.bout_number), court: (court) }));
  }
  return res.redirect(loadMatPath(req));
});

router.post('/competitions/:id(\\d+)/mat/:day(\\d+)/:court(\\d+)/unload', (req, res) => {
  const { db } = req.app.locals;
  const result = unloadBout(db, req.competition, Number(req.body.bout));
  if (!result.ok) req.flash('error', result.error);
  else {
    req.logActivity('bout.unloaded', `Put Bout ${result.bout.bout_number} back to wait for a court (it was on Court ${result.bout.court})`, req.competition.id);
    req.flash('success', req.t('Bout {bout_number} is waiting for a court again.', { bout_number: (result.bout.bout_number) }));
  }
  return res.redirect(loadMatPath(req));
});

// A TA sheet's QR code opens this on a phone: the bout, and a button per court to load
// it there (courts as they free up), or the way to its court's mat (fixed courts).
router.get('/competitions/:id(\\d+)/mat/bout/:boutId(\\d+)', (req, res) => {
  const { db } = req.app.locals;
  const bout = listBouts(db, req.competition.id).find((b) => b.id === Number(req.params.boutId));
  if (!bout) return notFound(res);
  return res.render('admin/mat_bout', {
    title: `Bout ${bout.number}`,
    competition: req.competition,
    bout,
    free: req.competition.court_mode === 'free',
    ready: taSheetBouts(db, req.competition).some((b) => b.id === bout.id),
  });
});

// Poomsae: admins approve entries here while registration runs. Once it closes,
// admins and officials record scores and bracket winners; admins draw brackets.
// The poomsae mat page: one poomsae court on one day, for an official's tablet.
// A performer gets score boxes (one per judge), a bout gets two winner buttons.
// Both post to the usual score and bout routes with back=mat, so the same rules apply.
router.get('/competitions/:id(\\d+)/poomsae/mat/:day(\\d+)/:court(\\d+)', (req, res) => {
  const { db } = req.app.locals;
  if (!hasPoomsae(req.competition) || req.competition.status !== 'closed') return notFound(res);
  const day = Number(req.params.day);
  const court = Number(req.params.court);
  const queue = poomsaeCourtQueue(db, req.competition, day, court);
  const free = req.competition.court_mode === 'free';
  if (free ? court < 1 || court > poomsaeCourtCount(req.competition) || day < 1 || day > getEventDates(db, req.competition.id).length : queue.items.length === 0) return notFound(res);
  const date = getEventDates(db, req.competition.id)[day - 1];
  const last = queue.recent[0] || null;
  const withState = (item) => (item ? itemPerformances(item).map((p) => ({ ...p, state: performanceState(db, req.competition, p.entryId, p.boutId) })) : []);
  return res.render('admin/poomsae_mat', {
    free,
    waitingUnits: free ? poomsaeUnits(db, req.competition).filter((u) => !u.loaded && !u.done && (u.day === day || u.day === null)) : [],
    nowPerformances: withState(queue.now),
    lastPerformances: withState(last),
    POOMSAE_PENALTIES,
    POOMSAE_WIN_TYPES,
    WARNINGS_TO_DISQUALIFY,
    title: `Court ${court} poomsae results`,
    competition: req.competition,
    day,
    court,
    dayLabel: date ? `Day ${day} · ${formatDay(date)}` : `Day ${day}`,
    ...queue,
    last,
    total: queue.items.length,
    marks: loadJudgeMarks(db, req.competition.id),
  });
});

// Courts as they free up: the poomsae mat loads a whole division (its performance
// list or bracket) from a scanned division sheet (unit), an athlete card (fighter),
// or the next one waiting, and can put one back while nothing in it is scored.
const poomsaeMatPath = (req) => `/admin/competitions/${req.competition.id}/poomsae/mat/${req.params.day}/${req.params.court}`;
const unitName = (unit) => `${unit.title} (${unit.stage === 'list' ? 'performance list' : 'bracket'})`;
router.post('/competitions/:id(\\d+)/poomsae/mat/:day(\\d+)/:court(\\d+)/load', (req, res) => {
  const { db } = req.app.locals;
  const court = Number(req.params.court);
  const fighterId = /^\d+$/.test(String(req.body.fighter || '')) ? Number(req.body.fighter) : null;
  const result = loadPoomsaeUnit(db, req.competition, { day: Number(req.params.day), court, unitId: req.body.unit ? String(req.body.unit) : null, fighterId });
  if (!result.ok) req.flash('error', result.error);
  else {
    req.logActivity('poomsae.loaded', `Loaded ${unitName(result.unit)} onto Court ${court}${req.body.unit ? ' from its division sheet' : fighterId ? ' from an athlete card' : ''}`, req.competition.id);
    req.flash('success', req.t('{value} is on Court {court}.', { value: (unitName(result.unit)), court: (court) }));
  }
  return res.redirect(poomsaeMatPath(req));
});

router.post('/competitions/:id(\\d+)/poomsae/mat/:day(\\d+)/:court(\\d+)/unload', (req, res) => {
  const { db } = req.app.locals;
  const result = unloadPoomsaeUnit(db, req.competition, String(req.body.unit || ''));
  if (!result.ok) req.flash('error', result.error);
  else {
    req.logActivity('poomsae.unloaded', `Put ${unitName(result.unit)} back to wait for a court`, req.competition.id);
    req.flash('success', req.t('{value} is waiting for a court again.', { value: (unitName(result.unit)) }));
  }
  return res.redirect(poomsaeMatPath(req));
});

// A division sheet's QR code opens this on a phone: the division and a button per court.
router.get('/competitions/:id(\\d+)/poomsae/mat/unit/:unit', (req, res) => {
  const { db } = req.app.locals;
  const unit = poomsaeUnits(db, req.competition).find((u) => u.id === req.params.unit);
  if (!unit) return notFound(res);
  return res.render('admin/poomsae_unit', {
    title: unit.title,
    competition: req.competition,
    unit,
    unitName: unitName(unit),
    free: req.competition.court_mode === 'free',
    courts: poomsaeCourtCount(req.competition),
  });
});

// The division sheet to print for a court: the division, its poomsae, performers or bouts, and the QR.
router.get('/competitions/:id(\\d+)/poomsae/sheet/:unit', (req, res) => {
  const { db, notify } = req.app.locals;
  const unit = poomsaeUnits(db, req.competition).find((u) => u.id === req.params.unit);
  if (!unit) return notFound(res);
  const url = `${notify.publicUrl}/admin/competitions/${req.competition.id}/poomsae/mat/unit/${encodeURIComponent(unit.id)}`;
  req.logActivity('poomsae.sheet_printed', `Printed the division sheet for ${unitName(unit)}`, req.competition.id);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="division-sheet-${unit.id.replace(/[^a-z0-9]+/gi, '-')}.pdf"`);
  return writeDivisionSheet(res, { competition: req.competition, unit, url, dateLabel: formatEventDates(getEventDates(db, req.competition.id)) });
});

// A poomsae judge's page, for a phone: an official (or admin) logs in, opens
// their court and judge number, and scores each performer on now. The score is
// saved once every judge has sent theirs. Only admins and officials get here.
const judgePath = (competition, day, court, judge) => `/admin/competitions/${competition.id}/poomsae/judge/${day}/${court}/${judge}`;

function judgeSeat(req, res, next) {
  const seat = { day: Number(req.params.day), court: Number(req.params.court), judge: Number(req.params.judge) };
  if (!hasPoomsae(req.competition) || req.competition.status !== 'closed') return notFound(res);
  if (seat.judge < 1 || seat.judge > req.competition.poomsae_judges || seat.court < 1 || seat.court > req.competition.poomsae_courts) return notFound(res);
  req.seat = seat;
  return next();
}

router.get('/competitions/:id(\\d+)/poomsae/judge/:day(\\d+)/:court(\\d+)/:judge(\\d+)', judgeSeat, (req, res) => {
  const { db } = req.app.locals;
  const { day, court, judge } = req.seat;
  const queue = poomsaeCourtQueue(db, req.competition, day, court);
  const date = getEventDates(db, req.competition.id)[day - 1];
  // The sheets this judge sends for what's on now, in the order it's performed:
  // each poomsae in turn, blue before red in a bout. ?edit= reopens one already sent.
  const performances = queue.now ? itemPerformances(queue.now).map((p) => ({ ...p, state: performanceState(db, req.competition, p.entryId, p.boutId) })) : [];
  const forms = performances.length > 0 ? performances[0].state.sheet.forms : 0;
  const tasks = [];
  for (let form = 1; form <= forms; form += 1) {
    performances.forEach((p) => tasks.push({ ...p, form, key: `${p.entryId}-${p.boutId}-${form}`, mine: p.state.forms[form - 1][judge - 1] || null }));
  }
  const open = tasks.filter((t) => !t.state.complete && !t.state.disqualified);
  const task = open.find((t) => t.key === String(req.query.edit || '')) || open.find((t) => !t.mine) || null;
  return res.render('judge', {
    performances,
    tasks,
    open,
    task,
    forms,
    sheetParts,
    partStart,
    title: `Judge ${judge}`,
    competition: req.competition,
    judge,
    day,
    court,
    dayLabel: date ? `Day ${day} · ${formatDay(date)}` : `Day ${day}`,
    now: queue.now,
    next: queue.next,
    path: judgePath(req.competition, day, court, judge),
    events: `/screens/${req.competition.id}/poomsae/${day}/${court}/events`,
    matPath: `/admin/competitions/${req.competition.id}/poomsae/mat/${day}/${court}`,
  });
});

router.post('/competitions/:id(\\d+)/poomsae/judge/:day(\\d+)/:court(\\d+)/:judge(\\d+)', judgeSeat, (req, res) => {
  const { db } = req.app.locals;
  const { day, court, judge } = req.seat;
  const target = { entryId: Number(req.body.entry), boutId: Number(req.body.bout || 0), form: Number(req.body.form) };
  const entry = Number.isInteger(target.entryId) ? db.prepare('SELECT event FROM poomsae_entries WHERE id = ? AND competition_id = ?').get(target.entryId, req.competition.id) : null;
  const parsed = entry ? readSheet(sheetFor(entry.event), req.body) : { ok: false, error: 'That performance was not found.' };
  const result = parsed.ok ? submitSheet(db, req.competition, req.seat, target, parsed.marks) : parsed;
  if (!result.ok) req.flash('error', result.error);
  else {
    const where = `judge ${judge}, court ${court} poomsae, day ${day}`;
    req.logActivity('poomsae.judge_sheet', `Sheet for poomsae ${target.form} of ${result.name} from ${where}`, req.competition.id);
    if (result.state.result) {
      req.logActivity('poomsae.scored', `Poomsae score ${formatScore(result.state.result.score)} for ${result.name} from the judges' sheets`, req.competition.id);
    }
    req.flash('success', result.state.complete ? `Thank you. Every judge has scored ${result.name}.` : `Sent. You can change it until every judge has sent theirs.`);
  }
  return res.redirect(judgePath(req.competition, day, court, judge));
});

// The shared Review registrations, Bout list and Results pages post here too,
// with back=registrations, divisions, bouts or results, and go back there afterwards (to
// anchor, when given, else the poomsae section). Without one (every page's forms send
// it), admins go to Divisions and officials to Results, as the old poomsae page does.
function sharedPageReturn(req, anchor = 'poomsae') {
  if (req.body.back === 'results') return `${resultsPath(req.competition, null, null, req.body.event)}#${anchor}`;
  const tab = ['kyorugi', 'poomsae'].includes(req.body.event) ? `?event=${req.body.event}` : '';
  if (['registrations', 'bouts', 'divisions'].includes(req.body.back)) return `/admin/competitions/${req.competition.id}/${req.body.back}${tab}#${anchor}`;
  return req.user.role !== 'official'
    ? `/admin/competitions/${req.competition.id}/divisions#poomsae`
    : `${resultsPath(req.competition, null, null, 'poomsae')}#poomsae`;
}

// A division whose bracket can be drawn now.
const bracketReady = (d) => d.mode !== 'score' && !d.bouts && !d.drawProblem && d.pending === 0;

// What the shared Bout list page needs about poomsae: its divisions and what's ready.
function poomsaeDrawSummary(db, competition) {
  const { entries, divisions } = poomsaeOverview(db, competition);
  return {
    divisions,
    pending: entries.filter((e) => e.status === 'pending').length,
    drawable: divisions.filter(bracketReady).length,
    orderable: divisions.filter((d) => d.canOrder && d.order.length === 0).length,
  };
}

function poomsaeOverview(db, competition) {
  const entries = listPoomsaeEntries(db, competition.id);
  return {
    entries,
    divisions: poomsaeDivisions(entries, competition, loadPoomsaeBrackets(db, competition.id, entries), loadPoomsaeSettings(db, competition.id)),
  };
}

// The poomsae courts and judges from a form; prefix names the fields ("p_" on the Both events card).
// The forms no longer ask for times: start, minutes and rest keep the competition's saved
// values, which only decide the running order on each court and are never shown.
function readPoomsaeSchedule(db, competition, body, prefix = '') {
  const number = (value) => (/^\d{1,3}$/.test(clean(value, 3)) ? Number(clean(value, 3)) : NaN);
  const values = {
    courts: number(body[prefix + 'courts']),
    start: competition.poomsae_start,
    minutes: competition.poomsae_minutes,
    rest: competition.poomsae_rest_minutes,
    // Left out of the form: keep the current number of judges.
    judges: body.judges === undefined ? competition.poomsae_judges : number(body.judges),
  };
  const errors = [];
  if (!JUDGE_COUNTS.includes(values.judges)) errors.push('Choose 1, 3, 5 or 7 judges.');
  else if (values.judges !== competition.poomsae_judges && hasPoomsaeScores(db, competition.id)) {
    errors.push('Poomsae already has scores, so the number of judges stays as it is. Clear the scores to change it.');
  }
  if (!(values.courts >= 1 && values.courts <= 20)) errors.push('Enter from 1 to 20 courts for poomsae.');
  return { values, errors };
}

// Makes every performance list and draws every bracket that's ready, logging each.
// Returns how many of each, for the flash message.
function drawReadyPoomsae(req) {
  const { db } = req.app.locals;
  const competition = db.prepare('SELECT * FROM competitions WHERE id = ?').get(req.competition.id);
  const made = { lists: 0, brackets: 0 };
  const { divisions } = poomsaeOverview(db, competition);
  if (divisions.some((d) => d.canOrder && d.order.length === 0)) {
    const result = generatePoomsaeOrder(db, competition, 'all');
    if (result.ok) {
      made.lists = result.titles.length;
      result.titles.forEach((title) => req.logActivity('poomsae.order', `Drew the poomsae performance order for ${title}: ${competition.name}`, competition.id));
    }
  }
  divisions.filter(bracketReady).forEach((d) => {
    const result = drawPoomsaeBracket(db, competition, d.key);
    if (result.ok) {
      made.brackets += 1;
      req.logActivity('poomsae.bracket_drawn', `Drew the poomsae bracket for ${result.title} (${result.entrants} entries): ${competition.name}`, competition.id);
    } else req.flash('error', result.error);
  });
  return made;
}

// The poomsae courts and timings, then every bracket is timed again.
router.post('/competitions/:id(\\d+)/poomsae/schedule', manager, (req, res) => {
  const { db } = req.app.locals;
  const { values, errors } = readPoomsaeSchedule(db, req.competition, req.body);
  const wholeDay = readEventDay(db, req.competition, req.body.poomsae_day);
  if (wholeDay.error) errors.push(wholeDay.error);
  // The same court mode as the kyorugi schedule; saving below times everything again.
  if (errors.length === 0) {
    const modeError = setCourtMode(db, req.competition, req.body.court_mode);
    if (modeError) errors.push(modeError);
  }
  if (errors.length > 0) errors.forEach((error) => req.flash('error', error));
  else {
    if (!wholeDay.keep) saveEventDay(db, req.competition.id, 'poomsae', wholeDay.day);
    savePoomsaeSchedule(db, req.competition.id, values);
    req.logActivity(
      'poomsae.schedule',
      `Set the poomsae schedule for ${req.competition.name}: ${values.courts} court${values.courts === 1 ? '' : 's'}, ${values.judges} judge${values.judges === 1 ? '' : 's'}`,
      req.competition.id
    );
    req.flash('success', 'Poomsae schedule saved.');
  }
  return res.redirect(sharedPageReturn(req));
});

// One division's own format, cut and day. Blank keeps the competition's choice.
router.post('/competitions/:id(\\d+)/poomsae/division', manager, (req, res) => {
  const { db } = req.app.locals;
  const competition = req.competition;
  const key = clean(req.body.division, 60);
  const format = POOMSAE_FORMATS[req.body.format] ? req.body.format : null;
  const cutText = clean(req.body.cut, 3);
  const cut = cutText === '' ? null : Number(cutText);
  const dayText = clean(req.body.day, 2);
  const day = dayText === '' ? null : Number(dayText);
  const days = getEventDates(db, competition.id).length;
  if (cut !== null && !(Number.isInteger(cut) && cut >= 2 && cut <= MAX_CUT)) {
    req.flash('error', req.t('Enter a cut from 2 to {MAX_CUT}, or leave it blank for the competition\'s.', { MAX_CUT: (MAX_CUT) }));
  } else if (day !== null && !(Number.isInteger(day) && day >= 1 && day <= days)) {
    req.flash('error', 'Choose one of the competition days.');
  } else {
    const result = savePoomsaeDivision(db, competition, key, { format, cut, day });
    if (!result.ok) req.flash('error', result.error);
    else {
      const parts = [
        result.format ? POOMSAE_FORMATS[result.format].toLowerCase() : 'the competition format',
        result.cut ? `top ${result.cut}` : null,
        result.day ? `day ${result.day}` : 'any day',
      ].filter(Boolean);
      req.logActivity('poomsae.division', `Set ${result.title} to ${parts.join(', ')}: ${competition.name}`, competition.id);
      req.flash('success', req.t('{title} saved.{value}', { title: (result.title), value: (result.kept ? req.t(' Its format stays as it was, because it has a performance list, scores or a bracket.') : '') }));
    }
  }
  return res.redirect(sharedPageReturn(req, `division-${key}`));
});

// Each poomsae division's day, from the Bout list's Division days table:
// day_<division key> = a day number, or blank for any day.
router.post('/competitions/:id(\\d+)/poomsae/days', manager, (req, res) => {
  const { db } = req.app.locals;
  const days = new Map(Object.entries(req.body)
    .filter(([name]) => name.startsWith('day_'))
    .map(([name, value]) => [name.slice(4), /^\d{1,2}$/.test(String(value)) ? Number(value) : null]));
  const courts = new Map(Object.entries(req.body)
    .filter(([name]) => name.startsWith('court_'))
    .map(([name, value]) => [name.slice(6), /^\d{1,2}$/.test(String(value)) ? Number(value) : null]));
  const changed = savePoomsaeDays(db, req.competition, days, courts);
  if (changed > 0) req.logActivity('poomsae.days', `Set ${changed} poomsae division day${changed === 1 ? '' : 's'} and courts: ${req.competition.name}`, req.competition.id);
  req.flash('success', changed > 0 ? 'Poomsae division days and courts saved. Everything has been timed again.' : 'Nothing changed.');
  return res.redirect(sharedPageReturn(req, 'poomsae-days'));
});

// One age group's designated poomsae, from the Divisions page.
router.post('/competitions/:id(\\d+)/poomsae/designated', manager, (req, res) => {
  const { db } = req.app.locals;
  const names = parseDesignated(req.body.names);
  const group = db.prepare('SELECT id, name FROM poomsae_age_groups WHERE id = ? AND competition_id = ?').get(Number(req.body.age_group), req.competition.id);
  if (!group) return notFound(res);
  saveDesignatedPoomsae(db, req.competition.id, group.id, names);
  req.logActivity('poomsae.designated', `Set the designated poomsae for ${group.name} to ${names.join(', ') || 'none'}: ${req.competition.name}`, req.competition.id);
  req.flash('success', req.t('Designated poomsae for {name} saved.{value}', { name: (group.name), value: (names.length < 2 ? req.t(' Add at least two before drawing.') : '') }));
  return res.redirect(sharedPageReturn(req, 'designated-poomsae'));
});

// Draws (or clears) the two poomsae of one stage of a division: its performance
// list ('list') or its bracket. The Bout list's wheel posts here with
// Accept: application/json and spins to the names the server picked.
router.post('/competitions/:id(\\d+)/poomsae/draw-poomsae', manager, (req, res) => {
  const { db } = req.app.locals;
  const key = clean(req.body.division, 60);
  const stage = req.body.stage === 'bracket' ? 'bracket' : 'list';
  const result = drawDivisionPoomsae(db, req.competition, key, stage, { clear: req.body.action === 'clear' });
  const stageName = stage === 'bracket' ? 'bracket' : 'performance list';
  if (result.ok) {
    req.logActivity('poomsae.drawn', result.names
      ? `Drew ${result.names.join(' and ')} for the ${stageName} of ${result.title}: ${req.competition.name}`
      : `Cleared the poomsae drawn for the ${stageName} of ${result.title}: ${req.competition.name}`, req.competition.id);
  }
  const back = sharedPageReturn(req, `division-${key}`);
  if (req.get('Accept') === 'application/json') {
    return res.status(result.ok ? 200 : 400).json(result.ok ? { ok: true, names: result.names, list: result.list, back } : { ok: false, error: result.error });
  }
  if (!result.ok) req.flash('error', result.error);
  else req.flash('success', result.names ? `${result.title}, ${stageName}: ${result.names.join(' and ')}.` : `Poomsae cleared for the ${stageName} of ${result.title}.`);
  return res.redirect(back);
});

// The old poomsae page: its parts now live on the shared Divisions, Bout list
// and Results pages, so old links and bookmarks land there.
router.get('/competitions/:id(\\d+)/poomsae', (req, res) => {
  if (!hasPoomsae(req.competition)) return notFound(res);
  const id = req.competition.id;
  return res.redirect(req.user.role !== 'official' ? `/admin/competitions/${id}/divisions#poomsae` : `/admin/competitions/${id}/results?event=poomsae`);
});

// A random performance order for one ranked division or score round, or all that are ready.
router.post('/competitions/:id(\\d+)/poomsae/order', manager, (req, res) => {
  const { db } = req.app.locals;
  const key = clean(req.body.division, 60);
  const result = generatePoomsaeOrder(db, req.competition, key);
  if (!result.ok) req.flash('error', result.error);
  else {
    result.titles.forEach((title) => req.logActivity('poomsae.order', `Drew the poomsae performance order for ${title}: ${req.competition.name}`, req.competition.id));
    req.flash('success', result.titles.length === 1 ? req.t('{length} performance list made in a random order and timed.', { length: (result.titles.length) }) : req.t('{length} performance lists made in a random order and timed.', { length: (result.titles.length) }));
  }
  return res.redirect(sharedPageReturn(req));
});

router.post('/competitions/:id(\\d+)/poomsae/clear-order', manager, (req, res) => {
  const key = clean(req.body.division, 60);
  const result = clearPoomsaeOrder(req.app.locals.db, req.competition, key);
  if (!result.ok) req.flash('error', result.error);
  else {
    req.logActivity('poomsae.order_cleared', `Cleared the poomsae performance order for ${result.title}: ${req.competition.name}`, req.competition.id);
    req.flash('success', 'Performance list cleared.');
  }
  return res.redirect(sharedPageReturn(req));
});

// Two stages, published apart: the performance lists (the first draw), then the
// brackets that follow the score rounds. Published pages are public, like the
// kyorugi bout list. Brackets drawn after their stage is published show at once.
const STAGES = {
  // what: as the emails name it; label: as the buttons do ("Publish poomsae bout list").
  lists: { column: 'poomsae_published_at', kind: 'list', what: 'performance order', label: 'bout list' },
  brackets: { column: 'poomsae_brackets_published_at', kind: 'bracket', what: 'brackets', label: 'brackets' },
};

router.post('/competitions/:id(\\d+)/poomsae/publish', manager, (req, res) => {
  const { db, notify } = req.app.locals;
  const stage = STAGES[req.body.stage];
  if (!stage) return notFound(res);
  if (!poomsaeBoutList(db, req.competition).some((p) => p.kind === stage.kind)) {
    req.flash('error', stage.kind === 'list' ? 'Make a performance list first.' : 'Draw a bracket first.');
    return res.redirect(sharedPageReturn(req));
  }
  db.prepare(`UPDATE competitions SET ${stage.column} = datetime('now') WHERE id = ?`).run(req.competition.id);
  notifyPoomsaePublished(notify, req.competition, stage.what);
  req.logActivity('poomsae.published', `Published the poomsae ${stage.what} for ${req.competition.name}`, req.competition.id);
  req.flash('success', req.t('Poomsae {label} published for everyone to see. Coaches with entries have been emailed.', { label: (stage.label) }));
  return res.redirect(sharedPageReturn(req));
});

router.post('/competitions/:id(\\d+)/poomsae/unpublish', manager, (req, res) => {
  const stage = STAGES[req.body.stage];
  if (!stage) return notFound(res);
  req.app.locals.db.prepare(`UPDATE competitions SET ${stage.column} = NULL WHERE id = ?`).run(req.competition.id);
  req.logActivity('poomsae.unpublished', `Hid the poomsae ${stage.what} for ${req.competition.name}`, req.competition.id);
  req.flash('success', req.t('Poomsae {label} hidden.', { label: (stage.label) }));
  return res.redirect(sharedPageReturn(req));
});

// With courts as they free up, each poomsae page gets the QR code that loads that division at a mat.
function addUnitQr(pages, competition, publicUrl) {
  if (competition.court_mode !== 'free') return;
  pages.filter((p) => p.kind !== 'kyorugi').forEach((p) => {
    p.qr = `${publicUrl}/admin/competitions/${competition.id}/poomsae/mat/unit/${encodeURIComponent(`${p.kind}:${p.key}`)}`;
  });
}

// Every performance list and bracket, one page each, in running order.
router.get('/competitions/:id(\\d+)/poomsae.pdf', staff, (req, res) => {
  const { db, notify } = req.app.locals;
  const competition = db.prepare('SELECT * FROM competitions WHERE id = ?').get(req.params.id);
  if (!competition || !hasPoomsae(competition)) return notFound(res);
  if (req.user.role === 'official' && (competition.status !== 'closed' || !req.user.works(competition.id) || !req.user.can('poomsae_scoring'))) return notFound(res);
  const pages = poomsaeBoutList(db, competition);
  if (pages.length === 0) return notFound(res);
  addUnitQr(pages, competition, notify.publicUrl);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="poomsae-list-competition-${competition.id}.pdf"`);
  return writeBoutListPdf(res, { competition, divisions: pages, dateLabel: formatEventDates(getEventDates(db, competition.id)) });
});

// Draws one division's bracket, or every division that's ready ("all").
router.post('/competitions/:id(\\d+)/poomsae/draw', manager, (req, res) => {
  const { db } = req.app.locals;
  const competition = req.competition;
  if (competition.status !== 'closed') {
    req.flash('error', 'Close registration before drawing poomsae brackets.');
    return res.redirect(sharedPageReturn(req));
  }
  const key = clean(req.body.division, 60);
  const { divisions } = poomsaeOverview(db, competition);
  const targets = key === 'all'
    ? divisions.filter(bracketReady).map((d) => d.key)
    : [key];
  let drawn = 0;
  targets.forEach((target) => {
    const result = drawPoomsaeBracket(db, competition, target);
    if (result.ok) {
      drawn += 1;
      req.logActivity('poomsae.bracket_drawn', `Drew the poomsae bracket for ${result.title} (${result.entrants} entries): ${competition.name}`, competition.id);
    } else req.flash('error', result.error);
  });
  if (drawn > 0) req.flash('success', drawn === 1 ? req.t('{drawn} bracket drawn.', { drawn: (drawn) }) : req.t('{drawn} brackets drawn.', { drawn: (drawn) }));
  return res.redirect(sharedPageReturn(req));
});

router.post('/competitions/:id(\\d+)/poomsae/delete-bracket', manager, (req, res) => {
  const { db } = req.app.locals;
  const key = clean(req.body.division, 60);
  const division = poomsaeOverview(db, req.competition).divisions.find((d) => d.key === key);
  const result = deletePoomsaeBracket(db, req.competition.id, key);
  if (!result.ok) req.flash('error', result.error);
  else {
    req.logActivity('poomsae.bracket_deleted', `Deleted the poomsae bracket for ${division ? division.title : key}: ${req.competition.name}`, req.competition.id);
    req.flash('success', 'Bracket deleted. You can draw it again.');
  }
  return res.redirect(sharedPageReturn(req));
});

// A bracket winner, or "clear" to undo one. Admins and officials.
router.post('/competitions/:id(\\d+)/poomsae/bouts/:boutId(\\d+)', (req, res) => {
  const { db } = req.app.locals;
  const competition = req.competition;
  const bout = db.prepare('SELECT * FROM poomsae_bouts WHERE id = ? AND competition_id = ?').get(req.params.boutId, competition.id);
  if (!bout) return notFound(res);
  if (competition.status !== 'closed') return notFound(res);
  const clearing = req.body.action === 'clear';
  const { divisions } = poomsaeOverview(db, competition);
  const division = divisions.find((d) => d.key === bout.division_key);
  const before = division.bouts.find((b) => b.id === bout.id);
  const winType = POOMSAE_WIN_TYPES[req.body.win_type] ? req.body.win_type : null;
  const result = recordPoomsaeBout(db, competition.id, bout.id, clearing ? null : req.body.winner, winType);
  if (!result.ok) req.flash('error', result.error);
  else if (clearing) {
    req.logActivity('poomsae.bout_cleared', `Undid poomsae Bout ${bout.bout_number} in ${division.title}, ${before.blue.name} vs ${before.red.name}. The winner had been ${before.winner.name}`, competition.id);
  } else {
    const winner = req.body.winner === 'blue' ? before.blue : before.red;
    req.logActivity('poomsae.bout_won', `${winner.name} won poomsae Bout ${bout.bout_number} in ${division.title}, ${before.blue.name} vs ${before.red.name}${winType ? ` (${POOMSAE_WIN_TYPES[winType]})` : ''}`, competition.id);
  }
  return res.redirect(poomsaeMatReturn(req) || sharedPageReturn(req, `result-division-${bout.division_key}`));
});

router.post('/competitions/:id(\\d+)/poomsae/review', manager, (req, res) => {
  const { db, notify } = req.app.locals;
  const competition = req.competition;
  const all = listPoomsaeEntries(db, competition.id);
  // One row's button ("approved:12"), or approving every pending entry at once.
  const single = clean(req.body.single, 40).match(/^(approved|rejected|pending):(\d+)$/);
  const decision = single ? single[1] : req.body.bulk === 'approve-pending' ? 'approved' : null;
  if (!decision) return res.redirect(sharedPageReturn(req));
  let targets = single ? all.filter((e) => e.id === Number(single[2])) : all.filter((e) => e.status === 'pending');
  // With cards required, an entry is approved only once every athlete in it has a checked card.
  if (decision === 'approved' && req.site.requireDocument) {
    const unchecked = uncheckedCards(db, targets.flatMap((e) => e.athletes.map((a) => a.id)));
    const blocked = targets.filter((e) => e.status !== 'approved' && e.athletes.some((a) => unchecked.has(a.id)));
    if (blocked.length > 0) {
      req.flash('error', blocked.length === 1 ? req.t("1 poomsae entry has an athlete whose card hasn't been checked yet, so that entry wasn't approved. Use Check cards.") : req.t("{length} poomsae entries have athletes whose card hasn't been checked yet, so those entries weren't approved. Use Check cards.", { length: blocked.length }));
      targets = targets.filter((e) => !blocked.includes(e));
    }
  }

  const changed = [];
  targets.forEach((entry) => {
    const result = reviewPoomsae(db, competition.id, entry.id, decision, clean(req.body[`note_${entry.id}`], 300));
    if (!result.ok) req.flash('error', req.t('{names}: {error}', { names: (entry.names), error: (result.error) }));
    else if (result.changed) {
      const note = clean(req.body[`note_${entry.id}`], 300);
      changed.push({ ...entry, review_note: decision === 'rejected' ? note : '' });
      const verb = { approved: 'Approved', rejected: 'Rejected', pending: 'Moved back to pending' }[decision];
      req.logActivity(
        `poomsae.${decision}`,
        `${verb} the poomsae ${entry.event} entry of ${entry.names} (${entry.club_name}) for ${competition.name}${decision === 'rejected' ? `. Reason: ${note}` : ''}`,
        competition.id
      );
    }
  });
  notifyPoomsaeDecisions(notify, competition, changed, decision);
  if (changed.length > 0) {
    const verb = req.t({ approved: 'approved', rejected: 'rejected', pending: 'moved back to pending' }[decision]);
    req.flash('success', changed.length === 1 ? req.t('1 poomsae entry {verb}.', { verb }) : req.t('{length} poomsae entries {verb}.', { length: changed.length, verb }));
  }
  return res.redirect(sharedPageReturn(req));
});

router.post('/competitions/:id(\\d+)/poomsae/:entryId(\\d+)/score', (req, res) => {
  const { db } = req.app.locals;
  const entry = getPoomsaeEntry(db, req.competition.id, req.params.entryId);
  if (!entry) return notFound(res);
  // action=clear is the Results page's Undo: the same as clearing every box.
  const parsed = req.body.action === 'clear' ? { ok: true, score: null, marks: null } : readScore(req.body, req.competition.poomsae_judges);
  const result = parsed.ok ? recordPoomsaeScore(db, req.competition, entry.id, parsed.score, parsed.marks) : parsed;
  if (!result.ok) {
    req.flash('error', req.t('{names}: {error}', { names: (entry.names), error: (result.error) }));
  } else if (parsed.score !== entry.score || parsed.marks) {
    if (req.body.action === 'clear') req.flash('success', req.t('Score undone for {names}.', { names: (entry.names) }));
    const was = entry.score === null ? '' : `, changed from ${formatScore(entry.score)}`;
    const judges = parsed.marks ? ` (judges ${parsed.marks.map(formatScore).join(', ')})` : '';
    const summary = parsed.score === null
      ? `Cleared the poomsae score of ${entry.names} (${entry.club_name}), which was ${formatScore(entry.score)}`
      : `Poomsae score ${formatScore(parsed.score)}${judges} for ${entry.names} (${entry.club_name}) in ${poomsaeDivisionTitle(entry)}${was}`;
    req.logActivity(parsed.score === null ? 'poomsae.score_cleared' : 'poomsae.scored', summary, req.competition.id);
  }
  return res.redirect(poomsaeMatReturn(req) || sharedPageReturn(req, `result-entry-${entry.id}`));
});

// One final score (judge_1 alone, or "score"), or one mark per judge. Every
// judge's box must be filled, or all left blank to clear the score.
function readScore(body, judges) {
  if (judges === 1) return { ...parseScore(body.score ?? body.judge_1), marks: null };
  const raw = Array.from({ length: judges }, (_, i) => String(body[`judge_${i + 1}`] ?? '').trim());
  if (raw.every((value) => value === '')) return { ok: true, score: null, marks: null };
  if (raw.some((value) => value === '')) return { ok: false, error: `Enter all ${judges} judges' scores, or clear them all.` };
  const parsed = raw.map(parseScore);
  const bad = parsed.find((p) => !p.ok);
  if (bad) return bad;
  const marks = parsed.map((p) => p.score);
  return { ok: true, score: judgesScore(marks), marks };
}

const performancePath = '/competitions/:id(\\d+)/poomsae/performances/:entryId(\\d+)/:boutId(\\d+)';
function performanceName(db, req) {
  const entry = getPoomsaeEntry(db, req.competition.id, req.params.entryId);
  return entry ? entry.names : null;
}

router.post(`${performancePath}/call`, (req, res) => {
  const { db } = req.app.locals;
  const name = performanceName(db, req);
  if (!name) return notFound(res);
  const entryId = Number(req.params.entryId);
  const boutId = Number(req.params.boutId);
  const call = req.body.penalty
    ? { penalty: String(req.body.penalty), remove: req.body.remove === '1' }
    : { warning: req.body.warning === '-1' ? -1 : 1 };
  const result = recordPerformanceCall(db, req.competition, entryId, boutId, call);
  if (!result.ok) req.flash('error', req.t('{name}: {error}', { name: (name), error: (result.error) }));
  else {
    const what = call.penalty
      ? `${call.remove ? 'Took back' : 'Gave'} the penalty "${POOMSAE_PENALTIES[call.penalty].label}" (−${POOMSAE_PENALTIES[call.penalty].points})`
      : `${call.warning > 0 ? 'Gave' : 'Took back'} a warning (now ${result.state.warnings})`;
    req.logActivity('poomsae.call', `${what} for ${name}${boutId ? ` in bout id ${boutId}` : ''}`, req.competition.id);
    if (result.state.disqualified && call.warning > 0) req.flash('success', req.t('{name} has {WARNINGS_TO_DISQUALIFY} warnings and is disqualified.', { name: (name), WARNINGS_TO_DISQUALIFY: (WARNINGS_TO_DISQUALIFY) }));
  }
  return res.redirect(poomsaeMatReturn(req) || sharedPageReturn(req, `result-entry-${entryId}`));
});

router.post(`${performancePath}/clear-judge`, (req, res) => {
  const { db } = req.app.locals;
  const name = performanceName(db, req);
  if (!name) return notFound(res);
  const judge = Number(req.body.judge);
  const result = clearJudgeSheets(db, req.competition, Number(req.params.entryId), Number(req.params.boutId), judge);
  if (!result.ok) req.flash('error', req.t('{name}: {error}', { name: (name), error: (result.error) }));
  else {
    req.logActivity('poomsae.sheet_cleared', `Cleared judge ${judge}'s sheet for ${name}, so they can send it again`, req.competition.id);
    req.flash('success', req.t('Judge {judge} can send their sheet for {name} again.', { judge: (judge), name: (name) }));
  }
  return res.redirect(poomsaeMatReturn(req) || sharedPageReturn(req));
});

// Tied entries in a score round re-perform: who won (or clear=1 to take them all back).
router.post('/competitions/:id(\\d+)/poomsae/:entryId(\\d+)/reperformance', (req, res) => {
  const { db } = req.app.locals;
  const clearing = req.body.clear === '1';
  const result = recordReperformance(db, req.competition, Number(req.params.entryId), { clear: clearing });
  if (!result.ok) req.flash('error', result.error);
  else {
    const title = poomsaeDivisionTitle(result.entry);
    req.logActivity('poomsae.reperformance', clearing ? `Took back the re-performance results in ${title}` : `${result.entry.names} won the re-performance in ${title}`, req.competition.id);
  }
  return res.redirect(poomsaeMatReturn(req) || sharedPageReturn(req, `result-entry-${req.params.entryId}`));
});

// Where to go back to when a form came from the poomsae mat page.
function poomsaeMatReturn(req) {
  const ok = req.body.back === 'mat' && /^\d+$/.test(req.body.day || '') && /^\d+$/.test(req.body.court || '');
  return ok ? `/admin/competitions/${req.competition.id}/poomsae/mat/${req.body.day}/${req.body.court}` : null;
}

module.exports = { router, resultsPath, poomsaeDrawSummary, readPoomsaeSchedule, drawReadyPoomsae, addUnitQr };
