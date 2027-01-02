const crypto = require('crypto');
const express = require('express');
const {
  loadDivisionSetup, listNews, getNews, listNewsFiles, getNewsFile, today, listCompetitionPhotos, getCompetitionPhoto, clubCompetitors, getCompetitionLogo, listCompetitionFiles, getCompetitionFile,
  getEventDates, competitionResults, competitionProgramme, liveDayOf, eventDayChoice, clubBarred,
} = require('../services');
const { formatEventDates, formatDay } = require('../divisions');
const { hasKyorugi, hasPoomsae } = require('../poomsae');
const { writeBoutListPdf } = require('../boutlistPdf');
const { writeClubCompetitorsPdf } = require('../clubPdf');
const { forVisitor, namesMatch } = require('../settings');
const { sendAttachment } = require('../documents');
const { notFound } = require('./helpers');
const { PassThrough } = require('stream');
const { SITE, sharedCopies } = require('../live');

const router = express.Router();
// How long a visitor's shared bout list PDF is kept when nothing in the competition changes.
const SHARED_PDF_MS = 60000;
const HOME_NEWS = 5;

// Visitors get one shared copy of each busy public page per language, built again after any
// logged change and at most SHARED_PAGE_MS old for what isn't logged, like the clock. Logged-in
// people, visitors with a message to show and searches are built each time. Only these exact
// addresses are kept, so made-up ones can't fill the memory.
const SHARED_PAGE_MS = 10000;
const SHARED_PAGES = /^\/(competitions\/[1-9]\d{0,9}(\/(bouts|results)(\?event=(kyorugi|poomsae))?)?)?$/;
// Stands in the kept copy for the visitor's own form token, which is filled in as it's sent.
const CSRF_SLOT = crypto.randomBytes(32).toString('hex');
function sharedPage(req, res, next) {
  const { csrf, flash, otherLogins } = res.locals;
  if (req.user || flash.length > 0 || otherLogins.length > 0 || !SHARED_PAGES.test(req.originalUrl)) return next();
  const send = (page) => res.type('html').send(page.replaceAll(CSRF_SLOT, csrf));
  const html = sharedCopies(req.app, SITE, SHARED_PAGE_MS).get(`page|${req.lang}|${req.originalUrl}`, (keep) => {
    res.locals.csrf = CSRF_SLOT;
    const render = res.render.bind(res);
    res.render = (view, locals) => render(view, locals, (error, page) => {
      if (error) return next(error);
      // Never a "not found".
      if (res.statusCode === 200) keep(page);
      return send(page);
    });
    return next();
  });
  return typeof html === 'string' ? send(html) : undefined;
}

// A competition's published bout list, worked out once for everyone who needs it (searches
// and logged-in people included) until the competition changes. Read it, never change it.
function publishedProgramme(req, competition, { event = null, clubId = null } = {}) {
  return sharedCopies(req.app, competition.id, SHARED_PAGE_MS).get(`programme|${event || ''}|${clubId || ''}`, (keep) => {
    const parts = competitionProgramme(req.app.locals.db, competition, { published: true, event, clubId });
    keep(parts);
    return parts;
  });
}

// Everyone on it with what's next for each, for searches; shared and kept the same way.
function publishedCompetitors(req, competition) {
  return sharedCopies(req.app, competition.id, SHARED_PAGE_MS).get('competitors', (keep) => {
    const rows = clubCompetitors(req.app.locals.db, competition, null);
    keep(rows);
    return rows;
  });
}

// Why a logged-in coach's club can't enter, or null.
const barredFor = (req, competition) => (req.user && req.user.club_id ? clubBarred(req.app.locals.db, competition, req.user.club_id) : null);

router.get('/', sharedPage, (req, res) => {
  const { db } = req.app.locals;
  // Upcoming until the competition's last day has passed, as on the coach Home page.
  const lastDay = '(SELECT MAX(d.event_date) FROM competition_dates d WHERE d.competition_id = c.id)';
  const competitions = db
    .prepare(`SELECT c.* FROM competitions c WHERE (c.status != 'draft' OR c.announced_at IS NOT NULL) AND ${lastDay} >= ? ORDER BY c.event_date, c.id`)
    .all(today())
    .map((c) => ({ ...c, photos: listCompetitionPhotos(db, c.id), hasResults: competitionResults(db, c, { published: true }).divisions.length > 0, liveDay: liveDayOf(db, c), barred: barredFor(req, c) }));
  // Finished ones, newest first, each with a link to its results once any are published.
  const past = db
    .prepare(`SELECT c.* FROM competitions c WHERE (c.status != 'draft' OR c.announced_at IS NOT NULL) AND ${lastDay} < ? ORDER BY ${lastDay} DESC, c.id DESC`)
    .all(today())
    .map((c) => ({ ...c, hasResults: competitionResults(db, c, { published: true }).divisions.length > 0 }));
  // The latest news below the competitions; the News page keeps the rest.
  const news = listNews(db, { signedIn: Boolean(req.user), limit: HOME_NEWS + 1 });
  res.render('home', { title: 'Competitions', competitions, past, news: news.slice(0, HOME_NEWS), moreNews: news.length > HOME_NEWS });
});

// Members-only posts look like they don't exist to visitors.
// The PDPA notice: the organiser's text from Settings (organiser wording, so not translated).
router.get('/privacy', (req, res) => res.render('privacy', { title: 'Privacy notice' }));

router.get('/news', (req, res) => {
  res.render('news', { title: 'News', posts: listNews(req.app.locals.db, { signedIn: Boolean(req.user), limit: 100 }) });
});

// Admins can also open a draft, to see how it will look.
const readableNews = (req) => getNews(req.app.locals.db, req.params.id, { signedIn: Boolean(req.user), drafts: req.user?.role === 'admin' });

router.get('/news/:id(\\d+)', (req, res) => {
  const post = readableNews(req);
  if (!post) return notFound(res);
  return res.render('news_post', { title: post.title, post, files: listNewsFiles(req.app.locals.db, post.id) });
});

// A post's documents follow the post: one for coaches and organisers is 404 to visitors.
router.get('/news/:id(\\d+)/files/:fileId(\\d+)', (req, res) => {
  const post = readableNews(req);
  const file = post && getNewsFile(req.app.locals.db, post.id, req.params.fileId);
  if (!file) return notFound(res);
  return sendAttachment(res, file);
});

// Drafts are only visible to admins, along with their logo and files, until announced.
function visibleCompetition(req) {
  const competition = req.app.locals.db.prepare('SELECT * FROM competitions WHERE id = ?').get(req.params.id);
  if (!competition) return null;
  if (competition.status === 'draft' && !competition.announced_at && !(req.user && req.user.manages(competition.id))) return null;
  return competition;
}

// Public pages show the rules and, once the organiser publishes them, the bout
// lists: athlete names and clubs only. Ages, birth dates, documents and contact
// details stay private, because many athletes are minors.
router.get('/competitions/:id(\\d+)', sharedPage, (req, res) => {
  const { db } = req.app.locals;
  const competition = visibleCompetition(req);
  if (!competition) return notFound(res);
  // On a competition day with something published, the bout screen for that day (Live courts).
  const hasBoutList = publishedProgramme(req, competition).length > 0;
  const liveDay = liveDayOf(db, competition);
  // Over several days, the day each event is on, once the organiser has put it on one
  // (Bout list › Draw and schedule), so families can plan before the draw. An event spread
  // across the days has no one day: "to be confirmed", or the bout list once it's out.
  const dates = getEventDates(db, competition.id);
  const eventDays = dates.length < 2 ? [] : [['kyorugi', 'Kyorugi'], ['poomsae', 'Poomsae']]
    .filter(([event]) => (event === 'kyorugi' ? hasKyorugi(competition) : hasPoomsae(competition)))
    .map(([event, name]) => {
      const day = eventDayChoice(db, competition, event);
      return { name, label: Number.isInteger(day) ? `Day ${day} (${formatDay(dates[day - 1])})` : null };
    });
  return res.render('competition', {
    barred: barredFor(req, competition),
    title: competition.name,
    competition,
    liveDay,
    eventDays,
    setup: loadDivisionSetup(db, competition.id),
    files: listCompetitionFiles(db, competition.id),
    photos: listCompetitionPhotos(db, competition.id),
    hasBoutList,
    hasResults: competitionResults(db, competition, { published: true }).divisions.length > 0,
  });
});

const dateLabel = (db, competition) => formatEventDates(getEventDates(db, competition.id));

function pdfHeaders(res, name, competition) {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${name}-competition-${competition.id}.pdf"`);
}

// The bout list and results share their filters: one event (?event=kyorugi or
// poomsae), for a coach only their club's divisions (?club=mine), and a search for
// an athlete or club by name (?q=), matched on the names as shown (see namesMatch).
function programmeFilters(req, competition) {
  const event = ['kyorugi', 'poomsae'].includes(req.query.event) && hasKyorugi(competition) && hasPoomsae(competition) ? req.query.event : null;
  const clubId = req.query.club === 'mine' && req.user && req.user.club_id ? req.user.club_id : null;
  const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 60) : '';
  return { event, clubId, q };
}

// The parts (or divisions) with someone matching the search, or all of them without one.
const searched = (list, q) => (q ? list.filter((item) => namesMatch(item, q.toLowerCase())) : list);

function programmeLocals(req, competition, filters, page) {
  return {
    competition,
    filters,
    page,
    bothEvents: hasKyorugi(competition) && hasPoomsae(competition),
    ownClubId: (req.user && req.user.club_id) || null,
    highlightClubId: (req.user && req.user.club_id) || null,
  };
}

// Final results: each division's medallists and one club medal table for both
// events. Visitors and coaches see only published events; admins and officials see all.
router.get('/competitions/:id(\\d+)/results', sharedPage, (req, res) => {
  const competition = visibleCompetition(req);
  if (!competition) return notFound(res);
  const { db } = req.app.locals;
  const staff = Boolean(req.user && req.user.staffAt(competition.id));
  const filters = programmeFilters(req, competition);
  if (!staff && competitionResults(db, competition, { published: true }).divisions.length === 0) return notFound(res);
  const results = forVisitor(req, competitionResults(db, competition, { published: !staff, event: filters.event }));
  const mine = (d) => ['gold', 'silver', 'bronze'].some((medal) => d[medal].some((m) => m.clubId === filters.clubId));
  return res.render('results_public', {
    title: `${competition.name}: results`,
    ...programmeLocals(req, competition, filters, 'results'),
    table: results.table,
    divisions: searched(filters.clubId ? results.divisions.filter(mine) : results.divisions, filters.q),
    staff,
  });
});

// The bout list: kyorugi divisions and poomsae lists and brackets together, in
// running order, once each is published. Anyone can see it; a coach's club is highlighted.
router.get('/competitions/:id(\\d+)/bouts', sharedPage, (req, res) => {
  const competition = visibleCompetition(req);
  if (!competition) return notFound(res);
  const { db } = req.app.locals;
  if (publishedProgramme(req, competition).length === 0) return notFound(res);
  const filters = programmeFilters(req, competition);
  // A search answers first: when and where each match competes next.
  const eventName = { kyorugi: 'Kyorugi', poomsae: 'Poomsae' }[filters.event];
  const answers = filters.q
    ? searched(forVisitor(req, filters.clubId ? clubCompetitors(db, competition, filters.clubId) : publishedCompetitors(req, competition)), filters.q)
      .filter((c) => !eventName || c.event === eventName)
    : null;
  return res.render('programme', {
    title: `${competition.name}: bout list`,
    ...programmeLocals(req, competition, filters, 'bouts'),
    parts: searched(forVisitor(req, publishedProgramme(req, competition, filters)), filters.q),
    // My club: the coach's own competitors, listed first.
    competitors: filters.clubId && !answers ? clubCompetitors(db, competition, filters.clubId, { event: filters.event }) : null,
    answers,
  });
});

router.get('/competitions/:id(\\d+)/bouts.pdf', (req, res) => {
  const competition = visibleCompetition(req);
  if (!competition) return notFound(res);
  const { db } = req.app.locals;
  const { event, clubId } = programmeFilters(req, competition);
  const build = (stream) => {
    const parts = forVisitor(req, competitionProgramme(db, competition, { published: true, event, clubId }));
    if (parts.length === 0) return false;
    pdfHeaders(res, 'bout-list', competition);
    writeBoutListPdf(stream, { competition, divisions: parts, dateLabel: dateLabel(db, competition) });
    return true;
  };
  if (req.user) return build(res) ? undefined : notFound(res);
  // Visitors all get the same PDF, so it's built once per change and shared.
  const pdf = sharedCopies(req.app, competition.id, SHARED_PDF_MS).get(`bouts.pdf|${event || ''}`, (keep) => {
    const chunks = [];
    const sink = new PassThrough();
    sink.on('data', (chunk) => chunks.push(chunk));
    sink.on('end', () => {
      const file = Buffer.concat(chunks);
      keep(file);
      res.end(file);
    });
    if (!build(sink)) notFound(res);
    return null;
  });
  if (pdf) {
    pdfHeaders(res, 'bout-list', competition);
    res.end(pdf);
  }
  return undefined;
});

// A coach's own competitors as a PDF, the My club list to print: published
// stages only, as on the page. Only for a coach of a club; never anyone else's.
router.get('/competitions/:id(\\d+)/bouts/my-club.pdf', (req, res) => {
  const competition = visibleCompetition(req);
  if (!competition || !req.user || !req.user.club_id) return notFound(res);
  const { db } = req.app.locals;
  const filters = programmeFilters(req, competition);
  const club = db.prepare('SELECT name FROM clubs WHERE id = ?').get(req.user.club_id);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="my-club-${filters.event ? `${filters.event}-` : ''}competition-${competition.id}.pdf"`);
  return writeClubCompetitorsPdf(res, {
    competition,
    clubName: club ? club.name : 'Your club',
    // Kyorugi or Poomsae, named in the title; null in a single-event competition or with both.
    event: filters.event ? `${filters.event[0].toUpperCase()}${filters.event.slice(1)}` : null,
    rows: clubCompetitors(db, competition, req.user.club_id, { event: filters.event }),
    dateLabel: dateLabel(db, competition),
    printedAt: new Date().toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }),
  });
});

// The old poomsae addresses, kept for links already shared.
router.get('/competitions/:id(\\d+)/poomsae', (req, res) => res.redirect(301, `/competitions/${req.params.id}/bouts?event=poomsae`));
router.get('/competitions/:id(\\d+)/poomsae.pdf', (req, res) => res.redirect(301, `/competitions/${req.params.id}/bouts.pdf?event=poomsae`));

router.get('/competitions/:id(\\d+)/logo', (req, res) => {
  const competition = visibleCompetition(req);
  const logo = competition && getCompetitionLogo(req.app.locals.db, competition.id);
  if (!logo) return notFound(res);
  res.setHeader('Content-Type', logo.content_type);
  res.setHeader('Cache-Control', `${competition.status === 'draft' && !competition.announced_at ? 'private' : 'public'}, max-age=31536000, immutable`);
  return res.send(logo.data);
});

// A competition's photo, shown like its logo: only while the competition is visible.
router.get('/competitions/:id(\\d+)/photos/:photoId(\\d+)', (req, res) => {
  const competition = visibleCompetition(req);
  const photo = competition && getCompetitionPhoto(req.app.locals.db, competition.id, Number(req.params.photoId));
  if (!photo) return notFound(res);
  res.setHeader('Content-Type', photo.content_type);
  res.setHeader('Cache-Control', `${competition.status === 'draft' && !competition.announced_at ? 'private' : 'public'}, max-age=31536000, immutable`);
  return res.send(photo.data);
});

router.get('/competitions/:id(\\d+)/files/:fileId(\\d+)', (req, res) => {
  const competition = visibleCompetition(req);
  const file = competition && getCompetitionFile(req.app.locals.db, competition.id, req.params.fileId);
  if (!file) return notFound(res);
  return sendAttachment(res, file);
});

module.exports = router;
