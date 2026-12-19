// Screens for TVs and phones at the venue. Public, like the bout list: the bout
// screen (every court of a day), a court screen per court (kyorugi and poomsae in
// the court's running order) and the call screen. Visitors and coaches see only
// what has been published (the kyorugi bout list, each poomsae stage), with short
// names when the organiser chose them, and photos are for staff only. The scores
// screen (judges' sheets per poomsae court) is for admins and officials only.
const express = require('express');
const { listBouts, getEventDates, poomsaeCourtItems, poomsaeCourtQueue, listCallBatches, calledBouts, calledDivision, callTime, callText, courtList, itemPerformances, performanceState, freePoomsaeDays, poomsaeCourtCount } = require('../services');
const { formatDay } = require('../divisions');
const { hasPoomsae, sheetTotals } = require('../poomsae');
const { forVisitor } = require('../settings');
const { eventStream, sharedCopies } = require('../live');
const { notFound } = require('./helpers');

const router = express.Router();
const REFRESH_SECONDS = 15;

// Visitors (no account) see screens like coaches: published stages only, never photos.
// Someone working this competition. An official or organiser of another sees it as a coach does.
const isStaff = (user, competition) => Boolean(user) && user.staffAt(competition.id);

// Every visitor sees the same screen, and each change makes every open screen ask
// for it again at once: so a visitor's screen is built once per change, per
// language, and shared. It's dropped when the competition changes (the same signal
// the screens follow), and kept at most VISITOR_CACHE_MS for changes no signal
// covers, like the clock or a Settings change. Logged-in viewers are built as before.
const VISITOR_CACHE_MS = 10000;
function visitorCache(req, res, next) {
  if (req.user) return next();
  const html = sharedCopies(req.app, req.competition.id, VISITOR_CACHE_MS).get(`screen|${req.lang}|${req.path}`, (keep) => {
    const render = res.render.bind(res);
    res.render = (view, locals) => render(view, locals, (error, page) => {
      if (error) return next(error);
      // Only a real screen is kept, never a "not found".
      if (res.statusCode === 200) keep(page);
      return res.send(page);
    });
    return next();
  });
  if (typeof html === 'string') res.type('html').send(html);
}
const kyorugiVisible = (user, c) => isStaff(user, c) || Boolean(c.bouts_published_at);
const poomsaeVisible = (user, c) => hasPoomsae(c) && (isStaff(user, c) || Boolean(c.poomsae_published_at || c.poomsae_brackets_published_at));

// kind: 'any' for the screens list, or the event a screen belongs to.
function screenCompetition(kind) {
  return (req, res, next) => {
    const competition = req.app.locals.db.prepare('SELECT * FROM competitions WHERE id = ?').get(req.params.id);
    const allowed = competition && competition.status === 'closed' && (
      kind === 'kyorugi' ? kyorugiVisible(req.user, competition)
        : kind === 'poomsae' ? poomsaeVisible(req.user, competition)
          : kyorugiVisible(req.user, competition) || poomsaeVisible(req.user, competition)
    );
    if (!allowed) return notFound(res);
    req.competition = competition;
    return next();
  };
}

// Photos of the athletes on now, as { url, name } (url null: no photo yet). Staff
// screens only: coaches can open screens too, and must not see other clubs'
// athletes' photos. Kyorugi sides are registrations; poomsae sides are entries,
// with one photo per athlete in a pair or team.
function sidePhotos(db, competitionId, kind, id) {
  if (!id) return null;
  const sql = kind === 'kyorugi'
    ? 'SELECT f.id, f.first_name, f.last_name, p.uploaded_at FROM registrations r JOIN fighters f ON f.id = r.fighter_id LEFT JOIN fighter_photos p ON p.fighter_id = f.id WHERE r.id = ?'
    : 'SELECT f.id, f.first_name, f.last_name, p.uploaded_at FROM poomsae_members m JOIN fighters f ON f.id = m.fighter_id LEFT JOIN fighter_photos p ON p.fighter_id = f.id WHERE m.entry_id = ? ORDER BY f.last_name, f.first_name';
  return db.prepare(sql).all(id).map((f) => ({
    name: `${f.first_name} ${f.last_name}`,
    url: f.uploaded_at ? `/admin/competitions/${competitionId}/athletes/${f.id}/photo?v=${encodeURIComponent(f.uploaded_at)}` : null,
  }));
}

function nowPhotos(req, kind, now) {
  if (!now || !isStaff(req.user, req.competition)) return null;
  const { db } = req.app.locals;
  if (now.kind === 'perform') return { performer: sidePhotos(db, req.competition.id, 'poomsae', now.id) };
  return {
    blue: sidePhotos(db, req.competition.id, kind, now.blue && now.blue.registrationId),
    red: sidePhotos(db, req.competition.id, kind, now.red && now.red.registrationId),
  };
}

// A call as a screen shows it: its text and time, and the bouts or, for a poomsae
// division, the people it names. Those stay hidden from coaches and visitors
// until that poomsae stage is published.
function callForScreen(req, call) {
  if (!call) return null;
  const { db } = req.app.locals;
  const competition = req.competition;
  const shown = { ...call, at: callTime(call), text: callText(call), bouts: calledBouts(db, competition, call), division: null };
  if (call.division_key) {
    const published = call.stage === 'list' ? competition.poomsae_published_at : competition.poomsae_brackets_published_at;
    if (isStaff(req.user, req.competition) || published) shown.division = calledDivision(db, competition, call);
  }
  if (!isStaff(req.user, req.competition) && !competition.bouts_published_at) shown.bouts = shown.bouts.filter((b) => b.event !== 'Kyorugi');
  if (!isStaff(req.user, req.competition) && !competition.poomsae_brackets_published_at) shown.bouts = shown.bouts.filter((b) => b.event !== 'Poomsae');
  return shown;
}

// One press of Call next as screens show it: every call made together, as one. Its bouts
// (by court, then number) and each poomsae category with the people it names.
function batchForScreen(req, batch) {
  if (!batch || batch.length === 0) return null;
  const calls = batch.map((call) => callForScreen(req, call));
  const bouts = calls.flatMap((call) => call.bouts).sort((a, b) => a.court - b.court || a.number - b.number);
  return {
    at: calls[0].at,
    texts: calls.map((call) => call.text),
    text: calls.map((call) => call.text).join('; '),
    division_key: calls.some((call) => call.division_key) ? calls.find((call) => call.division_key).division_key : null,
    hasBouts: calls.some((call) => !call.division_key),
    bouts,
    divisions: calls.filter((call) => call.division).map((call) => ({ ...call.division, court: call.court })),
  };
}

const dayLabelOf = (dates, day) => (dates[day - 1] ? `Day ${day} · ${formatDay(dates[day - 1])}` : `Day ${day}`);
const updatedAt = () => new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

router.get('/:id(\\d+)', screenCompetition('any'), (req, res) => {
  const { db } = req.app.locals;
  const competition = req.competition;
  const days = courtList(db, competition, {
    kyorugi: kyorugiVisible(req.user, competition),
    poomsae: poomsaeVisible(req.user, competition),
    published: !isStaff(req.user, req.competition),
  });
  res.render('screens/index', { title: 'Live screens', competition, days });
});

// The old kyorugi and poomsae court screens are one court screen now.
const courtPath = (req) => `/screens/${req.params.id}/court/${req.params.day}/${req.params.court}`;
router.get('/:id(\\d+)/:day(\\d+)/:court(\\d+)', (req, res) => res.redirect(301, courtPath(req)));
router.get('/:id(\\d+)/poomsae/:day(\\d+)/:court(\\d+)', (req, res) => res.redirect(301, courtPath(req)));

// What a court is doing: the first unfinished item that can start (a bout once
// both sides are known, a performer any time) and the one after it. done: a
// winner, no contest, or a score.
function courtState(items) {
  const isDone = (i) => (i.kind === 'perform' ? i.done : Boolean(i.winner || i.noContest));
  const waiting = items.filter((i) => !isDone(i));
  const now = waiting.find((i) => i.kind === 'perform' || (i.blue && i.red)) || null;
  return {
    now,
    next: waiting.find((i) => i !== now) || null,
    upcoming: waiting.filter((i) => i !== now).slice(0, 3),
    recent: items.filter(isDone).slice(-3).reverse(),
    done: items.length - waiting.length,
    total: items.length,
  };
}

// One day's courts, each with its items (kyorugi bouts without a kind, poomsae
// performers and bouts with one) in the order the court runs them: the
// competition's court_order, each event in time order. Only what this viewer may see.
function dayCourts(req, day) {
  const { db } = req.app.locals;
  const competition = req.competition;
  const kyorugi = kyorugiVisible(req.user, competition) ? listBouts(db, competition.id).filter((b) => b.day === day && b.court) : [];
  const poomsae = poomsaeVisible(req.user, competition)
    ? poomsaeCourtItems(db, competition, { published: !isStaff(req.user, req.competition) }).filter((i) => i.day === day && i.court)
    : [];
  // Courts as they free up: every court shows, loaded or not, and the bouts still
  // waiting for a court (in running order) are dayQueue.
  const free = competition.court_mode === 'free' && kyorugiVisible(req.user, competition);
  const numbers = new Set([...kyorugi, ...poomsae].map((i) => i.court));
  if (free && listBouts(db, competition.id).some((b) => b.day === day)) for (let c = 1; c <= competition.bout_courts; c += 1) numbers.add(c);
  if (poomsaeVisible(req.user, competition) && freePoomsaeDays(db, competition, { published: !isStaff(req.user, req.competition) }).has(day)) {
    for (let c = 1; c <= poomsaeCourtCount(competition); c += 1) numbers.add(c);
  }
  return [...numbers].sort((a, b) => a - b).map((court) => {
    const parts = [kyorugi.filter((b) => b.court === court), poomsae.filter((i) => i.court === court)];
    return { court, label: `Court ${court}`, items: competition.court_order === 'poomsae' ? [...parts[1], ...parts[0]] : [...parts[0], ...parts[1]] };
  });
}

// Courts as they free up: the day's kyorugi bouts not on a court yet, in running order.
function dayQueue(req, day) {
  const { db } = req.app.locals;
  if (req.competition.court_mode !== 'free' || !kyorugiVisible(req.user, req.competition)) return [];
  return listBouts(db, req.competition.id).filter((b) => b.day === day && !b.court && !b.winner && !b.noContest).sort((a, b) => a.number - b.number);
}

// The bout screen: every court of one day side by side, each with what's on
// now and next for both events, and the latest bout call along the bottom. For
// a big screen in the hall and visitors' phones; live like the court screens.
router.get('/:id(\\d+)/main/:day(\\d+)', screenCompetition('any'), visitorCache, (req, res) => {
  const { db } = req.app.locals;
  const competition = req.competition;
  const day = Number(req.params.day);
  const courts = dayCourts(req, day).map((c) => ({ ...c, ...courtState(c.items) }));
  if (courts.length === 0) return notFound(res);
  const queue = dayQueue(req, day);
  const [current] = listCallBatches(db, competition.id, day, 1);
  res.render('screens/main', forVisitor(req, {
    title: 'Bout screen',
    competition,
    day,
    dayLabel: dayLabelOf(getEventDates(db, competition.id), day),
    courts,
    queue: queue.slice(0, 6),
    free: req.competition.court_mode === 'free',
    call: batchForScreen(req, current),
    refreshSeconds: REFRESH_SECONDS,
    updatedAt: updatedAt(),
  }));
});

// The call screen: the bouts staff last called for one day, for the warm-up
// area, with the call before it. Live like the court screens.
router.get('/:id(\\d+)/calls/:day(\\d+)', screenCompetition('any'), visitorCache, (req, res) => {
  const { db } = req.app.locals;
  const day = Number(req.params.day);
  if (day < 1 || day > getEventDates(db, req.competition.id).length) return notFound(res);
  const [first, second] = listCallBatches(db, req.competition.id, day, 2);
  const current = batchForScreen(req, first);
  const previous = batchForScreen(req, second);
  const bouts = current ? current.bouts : [];
  res.render('screens/calls', forVisitor(req, {
    title: 'Now calling',
    competition: req.competition,
    day,
    dayLabel: dayLabelOf(getEventDates(db, req.competition.id), day),
    current: current || null,
    previous: previous || null,
    courts: [...new Set(bouts.map((b) => b.court))].map((court) => ({ court, bouts: bouts.filter((b) => b.court === court) })),
    refreshSeconds: REFRESH_SECONDS,
    updatedAt: updatedAt(),
  }));
});

// A court screen: what's on now on one court (a kyorugi bout, a poomsae performer
// or bout), what's next and recent results, both events in the court's running order.
router.get('/:id(\\d+)/court/:day(\\d+)/:court(\\d+)', screenCompetition('any'), visitorCache, (req, res) => {
  const { db } = req.app.locals;
  const day = Number(req.params.day);
  const court = Number(req.params.court);
  const found = dayCourts(req, day).find((c) => c.court === court);
  if (!found) return notFound(res);
  const state = courtState(found.items);
  // Courts as they free up: what's next is whichever bout this court loads, so show the queue.
  if (req.competition.court_mode === 'free') {
    const queue = dayQueue(req, day);
    if (queue.length > 0) state.upcoming = queue.slice(0, 3);
  }
  res.render('screens/court', forVisitor(req, {
    title: `Court ${court}`,
    competition: req.competition,
    court,
    day,
    dayLabel: dayLabelOf(getEventDates(db, req.competition.id), day),
    ...state,
    photos: state.now ? nowPhotos(req, state.now.kind ? 'poomsae' : 'kyorugi', state.now) : null,
    refreshSeconds: REFRESH_SECONDS,
    updatedAt: updatedAt(),
  }));
});

// The scores screen for a poomsae court, for admins and officials only: one row
// per judge for each poomsae of each side, filling in as each judge sends their
// sheet, then the averages (dropping the highest and lowest with five or more
// judges), penalties and total once every judge has. It follows what's being
// judged now, and keeps the last result up until the next one's first sheet arrives.
router.get('/:id(\\d+)/poomsae/:day(\\d+)/:court(\\d+)/scoreboard', screenCompetition('poomsae'), (req, res) => {
  if (!isStaff(req.user, req.competition)) return notFound(res);
  const { db } = req.app.locals;
  const competition = req.competition;
  const day = Number(req.params.day);
  const court = Number(req.params.court);
  const queue = poomsaeCourtQueue(db, competition, day, court);
  // With courts as they free up, a poomsae court of the day may have nothing loaded yet:
  // it still has its screen (as the Live screens list links it), waiting for the first sheet.
  const waiting = freePoomsaeDays(db, competition).has(day) && court >= 1 && court <= poomsaeCourtCount(competition);
  if (queue.items.length === 0 && !waiting) return notFound(res);
  const withState = (item) => itemPerformances(item).map((p) => ({ ...p, state: performanceState(db, competition, p.entryId, p.boutId) }));
  const nowSides = queue.now ? withState(queue.now) : [];
  const started = nowSides.some((p) => p.state.sent.some((n) => n > 0));
  const item = started || !queue.recent[0] ? queue.now : queue.recent[0];
  const sides = !item ? [] : item === queue.now ? nowSides : withState(item);
  res.render('screens/poomsae_scoreboard', {
    title: `Court ${court} · Scores`,
    competition,
    court,
    day,
    dayLabel: dayLabelOf(getEventDates(db, competition.id), day),
    item,
    live: item && item === queue.now,
    sides: sides.map((p) => ({ ...p, forms: scoreRows(p.state, competition.poomsae_judges) })),
    refreshSeconds: REFRESH_SECONDS,
  });
});

// Each poomsae's judge rows for the scores screen: { rows: [{ judge, first, second }
// or { judge, waiting }], dropped: { first, second } (the judge numbers struck out,
// once complete with five or more judges) }.
function scoreRows(state, judges) {
  return state.forms.map((form) => {
    const rows = form.map((marks, i) => (marks ? { judge: i + 1, ...sheetTotals(state.sheet, marks) } : { judge: i + 1, waiting: true }));
    const dropped = { first: [], second: [] };
    if (state.complete && judges >= 5) {
      ['first', 'second'].forEach((half) => {
        const sorted = [...rows].sort((a, b) => a[half] - b[half]);
        dropped[half] = [sorted[0].judge, sorted[sorted.length - 1].judge];
      });
    }
    return { rows, dropped };
  });
}

// A server-sent event stream for one screen: "change" whenever the competition
// changes (a result and the bout it fills become one), and the page then fetches
// its new content.
function changeStream(req, res) {
  const { live } = req.app.locals;
  eventStream(req, res, (onChange) => live.subscribe(req.competition.id, onChange), () => res.write(`event: change\ndata: ${Date.now()}\n\n`));
}

router.get('/:id(\\d+)/court/:day(\\d+)/:court(\\d+)/events', screenCompetition('any'), changeStream);
// The mat pages and judges' phones follow these.
router.get('/:id(\\d+)/:day(\\d+)/:court(\\d+)/events', screenCompetition('kyorugi'), changeStream);
router.get('/:id(\\d+)/poomsae/:day(\\d+)/:court(\\d+)/events', screenCompetition('poomsae'), changeStream);
router.get('/:id(\\d+)/calls/:day(\\d+)/events', screenCompetition('any'), changeStream);
router.get('/:id(\\d+)/main/:day(\\d+)/events', screenCompetition('any'), changeStream);

module.exports = router;
