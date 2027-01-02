// Database operations shared by routes, the seed script and tests.

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { passwordError } = require('./passwords');
const { clearAttempts } = require('./logins');

// bcrypt cost for every password hash. The login page's stand-in hash for unknown
// emails uses it too, so a wrong email takes as long to check as a wrong password.
const PASSWORD_COST = 12;
const {
  DEFAULT_BELT_GROUPS,
  findBeltGroup,
  GENDERS,
  assignDivision,
  checkWeight,
  parseWeightLimits,
  formatDay,
} = require('./divisions');
const { entryBar } = require('./entryRule');
const { buildBracket, roundsFromSlots, seededSlots, slotsAreValid, assignCourts, scheduleCourt, formatTime, layoutBracket, computeMedals, medalTable, bracketPlacings, clubAthleteSummary } = require('./bracket');
const {
  placeEntry, POOMSAE_EVENTS, POOMSAE_GENDERS, poomsaeDivisionTitle, rankEntries, divisionMode, bracketEntrants, poomsaeMedalists, schedulePoomsae, hasKyorugi, hasPoomsae,
  defaultDesignated, pickPoomsae, entryResult, sheetFor, performanceScore, compareResults, POOMSAE_PENALTIES, POOMSAE_WIN_TYPES, WARNINGS_TO_DISQUALIFY,
} = require('./poomsae');
const { logActivity } = require('./activity');
const { signalUsers } = require('./live');
const { cached } = require('./cache');
const { documentLabel, documentTypeFor } = require('./documents');
const { loadSettings } = require('./settings');

const RESET_LIFETIME_MS = 3600000;
const RESET_COOLDOWN_MS = 5 * 60000;

function today() {
  return new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD in the server's TZ
}

// "YYYY-MM-DD HH:MM" in the server's time zone, which sorts as text.
function localNow() {
  const now = new Date();
  const time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  return `${today()} ${time}`;
}

function deadlinePassed(competition) {
  return localNow() > `${competition.registration_deadline} ${competition.registration_deadline_time}`;
}

function isRegistrationOpen(competition) {
  return competition.status === 'open' && !deadlinePassed(competition);
}

// Runs on each request, so a competition closes by itself when its deadline passes.
// In-app notices, shown on the Notifications page. They go to everyone named,
// whatever their email choices, and are kept for 90 days.
// text is a string, or (t) => string to write it in each person's own language.
function addNotifications(db, userIds, text, link = null) {
  const insert = db.prepare('INSERT INTO notifications (user_id, text, link) VALUES (?, ?, ?)');
  const languageOf = db.prepare('SELECT language FROM users WHERE id = ?');
  const { translator } = require('./i18n');
  db.transaction(() => {
    [...new Set(userIds)].forEach((id) => insert.run(id, typeof text === 'function' ? text(translator((languageOf.get(id) || {}).language)) : text, link));
    db.prepare("DELETE FROM notifications WHERE at < datetime('now', '-90 days')").run();
  })();
  signalUsers(db, userIds);
}

const adminIds = (db) => db.prepare("SELECT id FROM users WHERE role = 'admin'").all().map((u) => u.id);

// Organisers: people from outside who run the competitions they're given and see no others.
// Access to each ends ORGANISER_DAYS after its last day, or later when an admin extends it.
const ORGANISER_DAYS = 30;
const ORGANISER_UNTIL = `MAX(COALESCE(o.access_until, ''), date(COALESCE(
  (SELECT MAX(d.event_date) FROM competition_dates d WHERE d.competition_id = o.competition_id),
  (SELECT c.event_date FROM competitions c WHERE c.id = o.competition_id)), '+${ORGANISER_DAYS} days'))`;

// The ids of the competitions an organiser can work on today.
const organisedIds = (db, userId) => new Set(
  db.prepare(`SELECT o.competition_id AS id FROM competition_organisers o WHERE o.user_id = ? AND ${ORGANISER_UNTIL} >= ?`).all(userId, today()).map((r) => r.id)
);

// A competition's organisers, with the last day each has access ("until").
const listOrganisers = (db, competitionId) => db.prepare(
  `SELECT u.id, u.full_name, u.email, u.must_change_password, ${ORGANISER_UNTIL} AS until, ${ORGANISER_UNTIL} < ? AS ended
   FROM competition_organisers o JOIN users u ON u.id = o.user_id WHERE o.competition_id = ? ORDER BY u.full_name, u.id`
).all(today(), competitionId);

// Who hears about one competition: every admin, and its organisers while they have access.
const managerIds = (db, competitionId) => [...adminIds(db), ...listOrganisers(db, competitionId).filter((o) => !o.ended).map((o) => o.id)];

// Gives a competition an organiser by email, making the account when there's none. Returns
// { ok, error } or { ok, id, name, password }: the one-time password only for a new account.
async function assignOrganiser(db, competitionId, { full_name, email }) {
  const existing = db.prepare('SELECT id, role, full_name FROM users WHERE email = ?').get(email);
  if (existing && existing.role !== 'organiser') return { ok: false, error: 'That email already has another kind of account. Use a different email for the organiser.' };
  if (!existing && !full_name) return { ok: false, error: 'Enter the organiser\'s name.' };
  const made = existing || await createSubAdmin(db, { full_name, email, role: 'organiser' });
  const added = db.prepare('INSERT OR IGNORE INTO competition_organisers (competition_id, user_id) VALUES (?, ?)').run(competitionId, made.id).changes;
  if (added === 0) return { ok: false, error: 'They already organise this competition.' };
  return { ok: true, id: made.id, name: existing ? existing.full_name : full_name, password: made.password || null };
}

const unassignOrganiser = (db, competitionId, userId) => db.prepare('DELETE FROM competition_organisers WHERE competition_id = ? AND user_id = ?').run(competitionId, userId).changes > 0;

// Keeps an organiser's access to a competition until a date. An earlier date than the usual
// end changes nothing: removing them is how access ends early.
const extendOrganiser = (db, competitionId, userId, until) => db.prepare('UPDATE competition_organisers SET access_until = ? WHERE competition_id = ? AND user_id = ?').run(until, competitionId, userId).changes > 0;

// Deletes an organiser's account. Their competitions stay as they are.
function removeOrganiser(db, userId) {
  const organiser = db.prepare("SELECT id, full_name, email FROM users WHERE id = ? AND role = 'organiser'").get(userId);
  if (organiser) db.prepare('DELETE FROM users WHERE id = ?').run(organiser.id);
  return organiser || null;
}

// The station logins an organiser manages: those made only for competitions they run.
function organiserStations(db, competitionIds) {
  return db.prepare("SELECT * FROM users WHERE role = 'official' AND official_competitions IS NOT NULL ORDER BY account_name, id").all()
    .filter((row) => {
      const { competitions } = officialAccess(row);
      return competitions && competitions.size > 0 && [...competitions].every((id) => competitionIds.has(id));
    });
}

// Entry numbers for a competition's Stats page. Totals count every entry; the
// breakdowns count entries still in (pending or approved), each as
// [{ label, count }] in the competition's own group order.
function competitionStats(db, competitionId) {
  const id = competitionId;
  const status = (table) =>
    db.prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(status = 'pending'), 0) AS pending,
      COALESCE(SUM(status = 'approved'), 0) AS approved, COALESCE(SUM(status = 'rejected'), 0) AS rejected
      FROM ${table} WHERE competition_id = ?`).get(id);
  // Athletes still entered in either event, with their club.
  const athletes = `SELECT fighter_id, club_id FROM registrations WHERE competition_id = ? AND status != 'rejected'
    UNION SELECT m.fighter_id, e.club_id FROM poomsae_members m JOIN poomsae_entries e ON e.id = m.entry_id
    WHERE e.competition_id = ? AND e.status != 'rejected'`;
  const rows = (sql, ...params) => db.prepare(sql).all(...params).map((r) => ({ label: r.label, count: r.count }));
  // Rows grouped by a code (gender, event), named from the same lists the rest of the site uses.
  const named = (names, sql, ...params) => db.prepare(sql).all(...params).map((r) => ({ label: names[r.code], count: r.count }));

  const byClub = db
    .prepare(
      `SELECT * FROM (
         SELECT c.name AS label,
           (SELECT COUNT(*) FROM registrations r WHERE r.competition_id = ? AND r.club_id = c.id AND r.status != 'rejected') AS kyorugi,
           (SELECT COUNT(*) FROM poomsae_entries e WHERE e.competition_id = ? AND e.club_id = c.id AND e.status != 'rejected') AS poomsae,
           (SELECT COUNT(*) FROM (${athletes}) a WHERE a.club_id = c.id) AS athletes
         FROM clubs c
       ) WHERE kyorugi + poomsae > 0 ORDER BY athletes DESC, label`
    )
    .all(id, id, id, id);

  return {
    kyorugi: status('registrations'),
    poomsae: status('poomsae_entries'),
    athletes: db.prepare(`SELECT COUNT(DISTINCT fighter_id) AS n FROM (${athletes})`).get(id, id).n,
    clubs: byClub.length,
    byClub,
    kyorugiBy: {
      gender: named(
        GENDERS,
        `SELECT f.gender AS code, COUNT(*) AS count
         FROM registrations r JOIN fighters f ON f.id = r.fighter_id
         WHERE r.competition_id = ? AND r.status != 'rejected' GROUP BY f.gender ORDER BY f.gender DESC`,
        id
      ),
      age: rows(
        `SELECT g.name AS label, COUNT(r.id) AS count FROM age_groups g
         LEFT JOIN registrations r ON r.age_group_id = g.id AND r.status != 'rejected'
         WHERE g.competition_id = ? GROUP BY g.id ORDER BY g.min_age`,
        id
      ),
      belt: rows(
        `SELECT g.name AS label, COUNT(r.id) AS count FROM belt_groups g
         LEFT JOIN registrations r ON r.belt_group_id = g.id AND r.status != 'rejected'
         WHERE g.competition_id = ? GROUP BY g.id ORDER BY g.min_rank`,
        id
      ),
    },
    poomsaeBy: {
      event: named(
        Object.fromEntries(Object.entries(POOMSAE_EVENTS).map(([code, e]) => [code, e.label])),
        `SELECT event AS code, COUNT(*) AS count
         FROM poomsae_entries WHERE competition_id = ? AND status != 'rejected'
         GROUP BY event ORDER BY CASE event WHEN 'individual' THEN 1 WHEN 'pair' THEN 2 ELSE 3 END`,
        id
      ),
      gender: named(
        POOMSAE_GENDERS,
        `SELECT gender AS code, COUNT(*) AS count
         FROM poomsae_entries WHERE competition_id = ? AND status != 'rejected'
         GROUP BY gender ORDER BY CASE gender WHEN 'M' THEN 1 WHEN 'F' THEN 2 ELSE 3 END`,
        id
      ),
      age: rows(
        `SELECT g.name AS label, COUNT(e.id) AS count FROM poomsae_age_groups g
         LEFT JOIN poomsae_entries e ON e.age_group_id = g.id AND e.status != 'rejected'
         WHERE g.competition_id = ? GROUP BY g.id ORDER BY g.min_age`,
        id
      ),
      belt: rows(
        `SELECT g.name AS label, COUNT(e.id) AS count FROM belt_groups g
         LEFT JOIN poomsae_entries e ON e.belt_group_id = g.id AND e.status != 'rejected'
         WHERE g.competition_id = ? GROUP BY g.id ORDER BY g.min_rank`,
        id
      ),
    },
    // Every entry made, by the day it came in (the server's time zone).
    perDay: rows(
      `SELECT day AS label, COUNT(*) AS count FROM (
         SELECT date(created_at, 'localtime') AS day FROM registrations WHERE competition_id = ?
         UNION ALL SELECT date(created_at, 'localtime') FROM poomsae_entries WHERE competition_id = ?
       ) GROUP BY day ORDER BY day`,
      id,
      id
    ),
  };
}

function closeExpiredCompetitions(db) {
  const expired = db
    .prepare(
      `SELECT id, name FROM competitions
       WHERE status = 'open' AND registration_deadline || ' ' || registration_deadline_time < ?`
    )
    .all(localNow());
  expired.forEach((competition) => {
    db.prepare("UPDATE competitions SET status = 'closed' WHERE id = ?").run(competition.id);
    logActivity(db, {
      action: 'competition.auto_closed',
      summary: `Registration closed at the deadline: ${competition.name}`,
      competitionId: competition.id,
    });
    const pending = db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM registrations WHERE competition_id = ? AND status = 'pending')
           + (SELECT COUNT(*) FROM poomsae_entries WHERE competition_id = ? AND status = 'pending') AS n`
      )
      .get(competition.id, competition.id).n;
    addNotifications(
      db,
      managerIds(db, competition.id),
      `Registration closed for ${competition.name}${pending ? `: ${pending} entr${pending === 1 ? 'y' : 'ies'} to review` : ''}.`,
      `/admin/competitions/${competition.id}/registrations`
    );
  });
}

// t: the page's translator (English when left out).
function timeLeft(competition, t = require('./i18n').translator('en')) {
  const closesAt = new Date(`${competition.registration_deadline}T${competition.registration_deadline_time}:59`);
  const hours = Math.floor((closesAt.getTime() - Date.now()) / 3600000);
  if (hours >= 48) return t('{n} days left', { n: Math.floor(hours / 24) });
  if (hours >= 2) return t('{n} hours left', { n: hours });
  return t('Closing soon');
}

function loadDivisionSetup(db, competitionId) {
  return {
    ageGroups: db.prepare('SELECT * FROM age_groups WHERE competition_id = ? ORDER BY min_age').all(competitionId),
    beltGroups: db.prepare('SELECT * FROM belt_groups WHERE competition_id = ? ORDER BY min_rank').all(competitionId),
    weightClasses: db
      .prepare('SELECT * FROM weight_classes WHERE competition_id = ? ORDER BY max_kg IS NULL, max_kg')
      .all(competitionId),
    poomsaeAgeGroups: db.prepare("SELECT * FROM poomsae_age_groups WHERE competition_id = ? ORDER BY CASE family WHEN 'individual' THEN 0 WHEN 'team' THEN 1 ELSE 2 END, min_age").all(competitionId),
  };
}

// Kyorugi registrations and poomsae entries together: either locks the setup.
function countRegistrations(db, competitionId) {
  return db
    .prepare('SELECT (SELECT COUNT(*) FROM registrations WHERE competition_id = ?) + (SELECT COUNT(*) FROM poomsae_entries WHERE competition_id = ?) AS n')
    .get(competitionId, competitionId).n;
}

// Replaces a competition's setup. Callers must validate first and must not call
// this once registrations exist, because registrations point at these rows.
function saveDivisionSetup(db, competitionId, { ageGroups, beltGroups }) {
  const insertAge = db.prepare('INSERT INTO age_groups (competition_id, name, min_age, max_age) VALUES (?, ?, ?, ?)');
  const insertBelt = db.prepare('INSERT INTO belt_groups (competition_id, name, min_rank, max_rank, no_kyorugi, no_poomsae) VALUES (?, ?, ?, ?, ?, ?)');
  const insertWeight = db.prepare(
    'INSERT INTO weight_classes (competition_id, age_group_id, gender, label, max_kg) VALUES (?, ?, ?, ?, ?)'
  );

  db.transaction(() => {
    if (countRegistrations(db, competitionId) > 0) {
      throw new Error('Division setup is locked once registrations exist.');
    }
    // Hit levels and PSS sizes stay with classes that are still there after the save.
    const kept = pssValues(db, competitionId);
    db.prepare('DELETE FROM weight_classes WHERE competition_id = ?').run(competitionId);
    db.prepare('DELETE FROM age_groups WHERE competition_id = ?').run(competitionId);
    db.prepare('DELETE FROM belt_groups WHERE competition_id = ?').run(competitionId);

    ageGroups.forEach((group) => {
      const ageGroupId = insertAge.run(competitionId, group.name, group.min_age, group.max_age).lastInsertRowid;
      [['M', group.male], ['F', group.female]].forEach(([gender, limits]) => {
        parseWeightLimits(limits).classes.forEach((c) => {
          insertWeight.run(competitionId, ageGroupId, gender, c.label, c.max_kg);
        });
      });
    });
    beltGroups.forEach((group) => {
      insertBelt.run(competitionId, group.name, group.min_rank, group.max_rank, group.no_kyorugi, group.no_poomsae);
    });
    applyPssValues(db, competitionId, kept);
  })();
}

// Which events each belt can enter: groups with no_kyorugi and no_poomsae, matched by belt.
// Locked, like the rest of the setup, once entries exist.
function saveBeltEvents(db, competitionId, beltGroups) {
  if (countRegistrations(db, competitionId) > 0) throw new Error('Division setup is locked once registrations exist.');
  const update = db.prepare('UPDATE belt_groups SET no_kyorugi = ?, no_poomsae = ? WHERE competition_id = ? AND min_rank = ?');
  beltGroups.forEach((g) => update.run(g.no_kyorugi, g.no_poomsae, competitionId, g.min_rank));
}

// Each weight class's hit level and PSS size, by age group name, gender and label, so they
// survive a setup save (classes are made afresh) and a copy into a new draft.
function pssValues(db, competitionId) {
  return new Map(db.prepare(
    `SELECT a.name AS age_group, w.gender, w.label, w.hit_level, w.pss_size FROM weight_classes w JOIN age_groups a ON a.id = w.age_group_id
     WHERE w.competition_id = ? AND (w.hit_level != '' OR w.pss_size != '')`
  ).all(competitionId).map((w) => [`${w.age_group}|${w.gender}|${w.label}`, w]));
}
function applyPssValues(db, competitionId, values) {
  if (values.size === 0) return;
  const update = db.prepare('UPDATE weight_classes SET hit_level = ?, pss_size = ? WHERE id = ?');
  db.prepare('SELECT w.id, a.name AS age_group, w.gender, w.label FROM weight_classes w JOIN age_groups a ON a.id = w.age_group_id WHERE w.competition_id = ?')
    .all(competitionId).forEach((w) => {
      const found = values.get(`${w.age_group}|${w.gender}|${w.label}`);
      if (found) update.run(found.hit_level, found.pss_size, w.id);
    });
}

// Saves hit levels and PSS sizes: { [weightClassId]: { hitLevel, size } }, this
// competition's classes only. Allowed at any time: entries don't depend on them.
function savePssSettings(db, competitionId, values) {
  const update = db.prepare('UPDATE weight_classes SET hit_level = ?, pss_size = ? WHERE id = ? AND competition_id = ?');
  db.transaction(() => Object.entries(values).forEach(([id, v]) => update.run(v.hitLevel, v.size, Number(id), competitionId)))();
}

// What a new draft takes from a past competition besides its form: the schedule settings.
// Rest isn't copied: times aren't shown or asked for any more, so new competitions keep none.
const COPIED_SETTINGS = ['bout_courts', 'bout_start', 'bout_minutes', 'poomsae_courts', 'poomsae_start', 'poomsae_minutes', 'poomsae_judges', 'court_order', 'court_mode'];

// Starts a new draft from a past competition: its age groups and weight classes, belt
// groups, poomsae age groups (with their designated poomsae), schedule settings and,
// unless the draft has its own, its logo. Entries, draws, files and photos stay behind.
// Only for a draft without entries, as saveDivisionSetup requires.
function copyCompetitionSetup(db, fromId, toId) {
  const from = loadDivisionSetup(db, fromId);
  const limits = (ageGroupId, gender) => from.weightClasses
    .filter((w) => w.age_group_id === ageGroupId && w.gender === gender)
    .map((w) => w.label.replace(/\s*kg$/, '')).join(',');
  db.transaction(() => {
    saveDivisionSetup(db, toId, {
      ageGroups: from.ageGroups.map((g) => ({ name: g.name, min_age: g.min_age, max_age: g.max_age, male: limits(g.id, 'M'), female: limits(g.id, 'F') })),
      // Competitions from before Poom had its own group keep it with Black, so each belt looks up its own events.
      beltGroups: DEFAULT_BELT_GROUPS.map((g) => {
        const { no_kyorugi, no_poomsae } = findBeltGroup(from.beltGroups, g.min_rank) || g;
        return { ...g, no_kyorugi, no_poomsae };
      }),
    });
    applyPssValues(db, toId, pssValues(db, fromId));
    savePoomsaeAgeGroups(db, toId, from.poomsaeAgeGroups.map((g) => ({ name: g.name, min_age: g.min_age, max_age: g.max_age, family: g.family, designated: JSON.parse(g.designated || '[]') })));
    const source = db.prepare(`SELECT ${COPIED_SETTINGS.join(', ')} FROM competitions WHERE id = ?`).get(fromId);
    db.prepare(`UPDATE competitions SET ${COPIED_SETTINGS.map((c) => `${c} = @${c}`).join(', ')} WHERE id = @id`).run({ ...source, id: toId });
    db.prepare('INSERT OR IGNORE INTO competition_invites (competition_id, club_id) SELECT ?, club_id FROM competition_invites WHERE competition_id = ?').run(toId, fromId);
    const logo = getCompetitionLogo(db, fromId);
    if (logo && !getCompetitionLogo(db, toId)) saveCompetitionLogo(db, toId, { data: logo.data, contentType: logo.content_type });
  })();
}

// Replaces a competition's poomsae age groups. Validate first. Locked, like the
// kyorugi setup, once entries exist.
function savePoomsaeAgeGroups(db, competitionId, groups) {
  db.transaction(() => {
    if (countRegistrations(db, competitionId) > 0) throw new Error('Division setup is locked once registrations exist.');
    db.prepare('DELETE FROM poomsae_age_groups WHERE competition_id = ?').run(competitionId);
    const insert = db.prepare('INSERT INTO poomsae_age_groups (competition_id, name, min_age, max_age, designated, family) VALUES (?, ?, ?, ?, ?, ?)');
    groups.forEach((g) => {
      const family = g.family || 'individual';
      insert.run(competitionId, g.name, g.min_age, g.max_age, JSON.stringify(g.designated || (family === 'freestyle' ? [] : defaultDesignated(g.name))), family);
    });
  })();
}

// Each poomsae age group with its designated poomsae, as [{ id, name, designated: [names] }].
function listDesignatedPoomsae(db, competitionId) {
  return db.prepare("SELECT id, name, designated, family FROM poomsae_age_groups WHERE competition_id = ? AND family != 'freestyle' ORDER BY family, min_age").all(competitionId)
    .map((g) => ({ id: g.id, name: g.family === 'team' ? `${g.name} (pairs and teams)` : g.name, designated: JSON.parse(g.designated) }));
}

// Lists stay editable after a draw: a draw keeps the names it picked.
function saveDesignatedPoomsae(db, competitionId, ageGroupId, names) {
  return db.prepare('UPDATE poomsae_age_groups SET designated = ? WHERE id = ? AND competition_id = ?')
    .run(JSON.stringify(names), ageGroupId, competitionId).changes > 0;
}

// The drawn poomsae of one stage of a division: 'list' (the performance list or
// score round) or 'bracket'. Each stage draws once, from the division's age
// group's list, and can be drawn again or cleared until that stage has a score
// or a result. names: the two to keep, for clearing pass null.
const DRAW_COLUMNS = { list: 'list_draw', bracket: 'bracket_draw' };

function poomsaeDrawDivision(db, competition, key) {
  const entries = listPoomsaeEntries(db, competition.id);
  return poomsaeDivisions(entries, competition, loadPoomsaeBrackets(db, competition.id, entries), loadPoomsaeSettings(db, competition.id))
    .find((d) => d.key === key && d.approved > 0) || null;
}

function poomsaeDrawProblem(division, stage) {
  if (!division) return 'That division has no approved entries.';
  if (division.freestyle) return 'Freestyle has no drawn poomsae.';
  if (stage === 'list' && !['score', 'cut'].includes(division.mode)) return 'This division has no performance list: it goes straight to a bracket.';
  if (stage === 'bracket' && !['bracket', 'cut'].includes(division.mode)) return 'This division is ranked by score, so it has no bracket.';
  if (stage === 'list' && division.scored > 0) return 'Scoring has started, so the poomsae stay as drawn.';
  if (stage === 'bracket' && division.bouts && division.bouts.some((b) => b.winner)) return 'The bracket has results, so the poomsae stay as drawn.';
  return null;
}

function drawDivisionPoomsae(db, competition, key, stage, { clear = false, randomInt = crypto.randomInt } = {}) {
  if (!DRAW_COLUMNS[stage]) return { ok: false, error: 'Choose the performance list or the bracket.' };
  const division = poomsaeDrawDivision(db, competition, key);
  const problem = poomsaeDrawProblem(division, stage);
  if (problem) return { ok: false, error: problem };
  let names = null;
  if (!clear) {
    const group = db.prepare('SELECT name, designated FROM poomsae_age_groups WHERE id = ? AND competition_id = ?').get(division.ageGroupId, competition.id);
    const list = group ? JSON.parse(group.designated) : [];
    names = pickPoomsae(list, randomInt);
    if (!names) return { ok: false, error: `Add at least two designated poomsae for ${group ? group.name : 'this age group'} on the Divisions page first.`, list };
  }
  const column = DRAW_COLUMNS[stage];
  db.prepare(
    `INSERT INTO poomsae_divisions (competition_id, division_key, ${column}) VALUES (?, ?, ?)
     ON CONFLICT (competition_id, division_key) DO UPDATE SET ${column} = excluded.${column}`
  ).run(competition.id, key, names ? JSON.stringify(names) : null);
  return { ok: true, names, title: division.title, list: names ? JSON.parse(db.prepare('SELECT designated FROM poomsae_age_groups WHERE id = ?').get(division.ageGroupId).designated) : null };
}

function getEventDates(db, competitionId) {
  return cached(db, `dates:${competitionId}`, () => db
    .prepare('SELECT event_date FROM competition_dates WHERE competition_id = ? ORDER BY event_date')
    .all(competitionId)
    .map((row) => row.event_date));
}

// Expects sorted, unique dates. The first becomes the competition's event_date.
function saveEventDates(db, competitionId, dates) {
  db.transaction(() => {
    db.prepare('DELETE FROM competition_dates WHERE competition_id = ?').run(competitionId);
    const insert = db.prepare('INSERT INTO competition_dates (competition_id, event_date) VALUES (?, ?)');
    dates.forEach((date) => insert.run(competitionId, date));
    db.prepare('UPDATE competitions SET event_date = ? WHERE id = ?').run(dates[0], competitionId);
  })();
}

// A new competition's description starts as these headings, to fill in or delete. Only
// the headings, or nothing, doesn't count as a description (opening needs one).
const DESCRIPTION_TEMPLATE = [
  'About the competition:', '', '',
  'Schedule (weigh-in and start times):', '', '',
  'Rules and eligibility:', '', '',
  'What to bring:', '', '',
  'Contact:', '',
].join('\n');
const TEMPLATE_HEADINGS = new Set(DESCRIPTION_TEMPLATE.split('\n').filter(Boolean));
const describedCompetition = (text) => String(text || '').split('\n').some((line) => line.trim() && !TEMPLATE_HEADINGS.has(line.trim()));

// Anything the form leaves out comes from the Settings page's competition defaults.
function createCompetition(db, { event_dates: eventDates, ...fields }) {
  const { defaults } = loadSettings(db);
  return db.transaction(() => {
    const id = db
      .prepare(
        `INSERT INTO competitions (name, event_date, registration_deadline, registration_deadline_time, venue, description, age_basis, status, max_per_club_division, events, poomsae_format, poomsae_cut, map_query, entry_fee, open_to, school_levels,
           bout_courts, bout_start, bout_minutes, bout_rest_minutes, poomsae_courts, poomsae_start, poomsae_minutes, poomsae_rest_minutes, poomsae_judges)
         VALUES (@name, @event_date, @registration_deadline, @registration_deadline_time, @venue, @description, @age_basis, @status, @max_per_club_division, @events, @poomsae_format, @poomsae_cut, @map_query, @entry_fee, @open_to, @school_levels,
           @bout_courts, @bout_start, @bout_minutes, @bout_rest_minutes, @poomsae_courts, @poomsae_start, @poomsae_minutes, @poomsae_rest_minutes, @poomsae_judges)`
      )
      .run({ description: '', status: 'draft', registration_deadline_time: '23:59', events: 'kyorugi', map_query: '', entry_fee: '', open_to: 'international', school_levels: '', ...defaults.competition, ...fields }).lastInsertRowid;
    saveEventDates(db, id, eventDates || [fields.event_date]);
    saveDivisionSetup(db, id, { ageGroups: defaults.kyorugiAgeGroups, beltGroups: DEFAULT_BELT_GROUPS });
    savePoomsaeAgeGroups(db, id, defaults.poomsaeAgeGroups);
    return Number(id);
  })();
}

// Why a club can't enter a competition (competitions.open_to), or null when it can.
function clubBarred(db, competition, clubId) {
  const club = db.prepare('SELECT country, school_levels FROM clubs WHERE id = ?').get(clubId);
  const invited = competition.open_to === 'invite' && db.prepare('SELECT 1 FROM competition_invites WHERE competition_id = ? AND club_id = ?').get(competition.id, clubId);
  return entryBar(competition, club, Boolean(invited));
}

// Every club by name and country, with the invited ones marked: all an organiser sees of clubs not entered.
function listInvites(db, competitionId) {
  return db.prepare(
    `SELECT c.id, c.name, c.country, EXISTS (SELECT 1 FROM competition_invites i WHERE i.competition_id = ? AND i.club_id = c.id) AS invited
     FROM clubs c ORDER BY c.name`
  ).all(competitionId);
}

// Clubs that stay invited keep their row, so they aren't told twice.
function saveInvites(db, competitionId, clubIds) {
  db.transaction(() => {
    db.prepare('DELETE FROM competition_invites WHERE competition_id = ? AND club_id NOT IN (SELECT value FROM json_each(?))').run(competitionId, JSON.stringify(clubIds.map((id) => Number(id) || 0)));
    const invite = db.prepare('INSERT OR IGNORE INTO competition_invites (competition_id, club_id) SELECT ?, id FROM clubs WHERE id = ?');
    clubIds.forEach((id) => invite.run(competitionId, Number(id) || 0));
  })();
}

// Enters a fighter, or re-enters one who was rejected. Returns { ok, error? }.
// The competition may cap one club's entries in a division. Rejected entries and the
// athlete's own don't count. Returns what's wrong, or null.
function clubLimitError(db, competition, fighter, placement) {
  const limit = competition.max_per_club_division;
  if (!limit) return null;
  const { n } = db
    .prepare(
      `SELECT COUNT(*) AS n FROM registrations
       WHERE competition_id = ? AND club_id = ? AND status != 'rejected' AND age_group_id = ? AND belt_group_id = ? AND weight_class_id = ? AND fighter_id != ?`
    )
    .get(competition.id, fighter.club_id, placement.ageGroup.id, placement.beltGroup.id, placement.weightClass.id, fighter.id);
  return n < limit ? null : `Your club already has ${n} athlete${n === 1 ? '' : 's'} in ${placement.weightClass.label} for this age and belt group, the most this competition allows per club.`;
}

// A coach moves their athlete's pending entry to another weight class. An entry the
// organiser moved to another division (merged_from) stays where they put it.
function changeWeightClass(db, competition, fighter, weightClassId) {
  const placement = assignDivision({ fighter, weightClassId, competition, ...loadDivisionSetup(db, competition.id) });
  if (!placement.ok) return placement;
  const full = clubLimitError(db, competition, fighter, placement);
  if (full) return { ok: false, error: full };
  const { changes } = db
    .prepare("UPDATE registrations SET weight_class_id = ? WHERE competition_id = ? AND fighter_id = ? AND status = 'pending' AND merged_from IS NULL")
    .run(placement.weightClass.id, competition.id, fighter.id);
  return changes > 0 ? { ok: true, placement } : { ok: false, error: 'Only an entry still waiting for approval can change weight class.' };
}

function enterFighter(db, competition, fighter, weightClassId) {
  const barred = clubBarred(db, competition, fighter.club_id);
  if (barred) return { ok: false, error: barred };
  const placement = assignDivision({
    fighter,
    weightClassId,
    competition,
    ...loadDivisionSetup(db, competition.id),
  });
  if (!placement.ok) return placement;

  if (loadSettings(db).requireDocument && !db.prepare('SELECT 1 FROM fighter_documents WHERE fighter_id = ?').get(fighter.id)) {
    return { ok: false, error: `Upload their ${documentLabel(documentTypeFor(fighter.belt_rank))} first.` };
  }

  const existing = db
    .prepare('SELECT id, status FROM registrations WHERE competition_id = ? AND fighter_id = ?')
    .get(competition.id, fighter.id);
  if (existing && existing.status !== 'rejected') {
    return { ok: false, error: 'Already registered for this competition.' };
  }

  const full = clubLimitError(db, competition, fighter, placement);
  if (full) return { ok: false, error: full };

  const values = {
    competition_id: competition.id,
    fighter_id: fighter.id,
    club_id: fighter.club_id,
    age: placement.age,
    age_group_id: placement.ageGroup.id,
    belt_group_id: placement.beltGroup.id,
    weight_class_id: placement.weightClass.id,
  };

  if (existing) {
    db.prepare(
      `UPDATE registrations
       SET age_at_event = @age, age_group_id = @age_group_id,
           belt_group_id = @belt_group_id, weight_class_id = @weight_class_id,
           status = 'pending', review_note = '', reviewed_at = NULL
       WHERE competition_id = @competition_id AND fighter_id = @fighter_id`
    ).run(values);
  } else {
    db.prepare(
      `INSERT INTO registrations
         (competition_id, fighter_id, club_id, age_at_event, age_group_id, belt_group_id, weight_class_id)
       VALUES (@competition_id, @fighter_id, @club_id, @age, @age_group_id, @belt_group_id, @weight_class_id)`
    ).run(values);
  }
  return { ok: true, placement };
}

// A new card is unchecked, whatever the old one was.
function saveFighterDocument(db, fighter, { data, contentType, userId = null }) {
  db.prepare(
    `INSERT INTO fighter_documents (fighter_id, doc_type, content_type, data, uploaded_by, sha256)
     VALUES (@fighterId, @docType, @contentType, @data, @userId, @sha256)
     ON CONFLICT(fighter_id) DO UPDATE SET doc_type = excluded.doc_type, content_type = excluded.content_type,
       data = excluded.data, uploaded_by = excluded.uploaded_by, uploaded_at = datetime('now'),
       checked_at = NULL, checked_by = NULL, sha256 = excluded.sha256`
  ).run({ fighterId: fighter.id, docType: documentTypeFor(fighter.belt_rank), contentType, data, userId, sha256: crypto.createHash('sha256').update(data).digest('hex') });
}

// Other athletes whose card is the very same file, by fighter id: { fighterId: [{ name, club }] }.
// Not proof of anything (an athlete who moved club has two records), so it's only flagged.
function sameCards(db, fighterIds) {
  const ids = [...new Set(fighterIds.map(Number))];
  if (ids.length === 0) return {};
  const result = {};
  db.prepare(
    `SELECT d.fighter_id AS id, f.id AS other_id, f.first_name, f.last_name, c.name AS club
     FROM fighter_documents d JOIN fighter_documents o ON o.sha256 = d.sha256 AND o.fighter_id != d.fighter_id
     JOIN fighters f ON f.id = o.fighter_id JOIN clubs c ON c.id = f.club_id
     WHERE d.fighter_id IN (${ids.map(() => '?').join(',')}) ORDER BY f.last_name, f.first_name`
  ).all(...ids).forEach((r) => { (result[r.id] = result[r.id] || []).push({ id: r.other_id, name: `${r.first_name} ${r.last_name}`, club: r.club }); });
  return result;
}

// Card checks: the reasons an admin refuses a card, in the order the Check cards page offers them.
const CARD_REASONS = {
  unreadable: 'The card can\'t be read',
  name: 'The name doesn\'t match the card',
  birth: 'The date of birth doesn\'t match the card',
  belt: 'The belt doesn\'t match the card',
  wrong: 'This isn\'t a grading card or black belt certificate',
};

// The athletes (of fighterIds) whose card hasn't been checked, or who have none.
function uncheckedCards(db, fighterIds) {
  const ids = [...new Set(fighterIds.map(Number))];
  if (ids.length === 0) return new Set();
  const checked = new Set(db.prepare(`SELECT fighter_id FROM fighter_documents WHERE checked_at IS NOT NULL AND fighter_id IN (${ids.map(() => '?').join(',')})`).all(...ids).map((r) => r.fighter_id));
  return new Set(ids.filter((id) => !checked.has(id)));
}

function markCardChecked(db, fighterId, userId) {
  return db.prepare("UPDATE fighter_documents SET checked_at = datetime('now'), checked_by = ? WHERE fighter_id = ?").run(userId, fighterId).changes > 0;
}

function clearCardCheck(db, fighterId) {
  db.prepare('UPDATE fighter_documents SET checked_at = NULL, checked_by = NULL WHERE fighter_id = ?').run(fighterId);
}

// A coach replaced a refused card: that athlete's entries refused over the card, in
// competitions still to come, go back to waiting for review. Kyorugi stays as it is
// once its bout list is drawn, as approvals are locked then. Returns the competitions
// reopened ({ id, name, count }), and locked: names of competitions whose drawn bout
// list keeps a card rejection as it is.
// A new login email: reset links sent to the old address stop working.
function setUserEmail(db, userId, email) {
  db.prepare('UPDATE users SET email = ? WHERE id = ?').run(email, userId);
  db.prepare('DELETE FROM password_resets WHERE user_id = ?').run(userId);
}

function reopenCardRejections(db, fighterId) {
  const upcoming = `c.status != 'draft' AND (SELECT MAX(event_date) FROM competition_dates d WHERE d.competition_id = c.id) >= date('now', 'localtime')`;
  const kyorugi = db.prepare(
    `SELECT r.id, c.id AS competition_id, c.name FROM registrations r JOIN competitions c ON c.id = r.competition_id
     WHERE r.fighter_id = ? AND r.status = 'rejected' AND r.card_problem = 1 AND ${upcoming}
       AND NOT EXISTS (SELECT 1 FROM bouts b WHERE b.competition_id = c.id)`
  ).all(fighterId);
  // Like kyorugi once drawn, a poomsae division with a list, a score or a bracket stays as it is.
  const poomsaeLocked = (e) => hasPoomsaeBracket(db, e.competition_id, poomsaeKey(e))
    || db.prepare('SELECT * FROM poomsae_entries WHERE competition_id = ? AND (score IS NOT NULL OR perform_order IS NOT NULL)').all(e.competition_id)
      .some((other) => poomsaeKey(other) === poomsaeKey(e));
  const [poomsae, poomsaeHeld] = db.prepare(
    `SELECT e.*, c.name FROM poomsae_entries e JOIN competitions c ON c.id = e.competition_id
     WHERE e.status = 'rejected' AND e.card_problem = 1 AND ${upcoming}
       AND e.id IN (SELECT entry_id FROM poomsae_members WHERE fighter_id = ?)`
  ).all(fighterId).reduce(([open, held], e) => (poomsaeLocked(e) ? [open, [...held, e]] : [[...open, e], held]), [[], []]);
  const reopened = new Map();
  db.transaction(() => {
    kyorugi.forEach((r) => db.prepare("UPDATE registrations SET status = 'pending', review_note = '', reviewed_at = NULL, card_problem = 0 WHERE id = ?").run(r.id));
    poomsae.forEach((e) => db.prepare("UPDATE poomsae_entries SET status = 'pending', review_note = '', reviewed_at = NULL, card_problem = 0 WHERE id = ?").run(e.id));
  })();
  [...kyorugi, ...poomsae].forEach((r) => {
    const entry = reopened.get(r.competition_id) || { id: r.competition_id, name: r.name, count: 0 };
    entry.count += 1;
    reopened.set(r.competition_id, entry);
  });
  const locked = db.prepare(
    `SELECT DISTINCT c.name FROM registrations r JOIN competitions c ON c.id = r.competition_id
     WHERE r.fighter_id = ? AND r.status = 'rejected' AND r.card_problem = 1 AND ${upcoming}
       AND EXISTS (SELECT 1 FROM bouts b WHERE b.competition_id = c.id)`
  ).all(fighterId).map((c) => c.name);
  poomsaeHeld.forEach((e) => { if (!locked.includes(e.name)) locked.push(e.name); });
  return { reopened: [...reopened.values()], locked };
}

// Everything one athlete is waiting on in a competition, for the Check cards page:
// their pending kyorugi entry and pending poomsae entries.
function pendingEntriesOf(db, competitionId, fighterId) {
  return {
    registration: db.prepare(`${REGISTRATION_SELECT} WHERE r.competition_id = ? AND r.fighter_id = ? AND r.status = 'pending'`).get(competitionId, fighterId) || null,
    poomsae: listPoomsaeEntries(db, competitionId).filter((e) => e.status === 'pending' && e.athletes.some((a) => a.id === fighterId)),
  };
}

// The Check cards queue: athletes with a pending entry (either event) whose card is
// uploaded but not checked, by club then name. Athletes with no card wait apart (missing).
function cardQueue(db, competitionId) {
  const rows = db.prepare(
    `SELECT f.id, f.first_name, f.last_name, c.name AS club_name, d.doc_type, d.checked_at
     FROM fighters f JOIN clubs c ON c.id = f.club_id LEFT JOIN fighter_documents d ON d.fighter_id = f.id
     WHERE f.id IN (SELECT fighter_id FROM registrations WHERE competition_id = ? AND status = 'pending')
        OR f.id IN (SELECT m.fighter_id FROM poomsae_members m JOIN poomsae_entries e ON e.id = m.entry_id WHERE e.competition_id = ? AND e.status = 'pending')
     ORDER BY c.name, f.last_name, f.first_name`
  ).all(competitionId, competitionId);
  return {
    all: rows,
    waiting: rows.filter((r) => r.doc_type && !r.checked_at),
    missing: rows.filter((r) => !r.doc_type),
    checked: rows.filter((r) => r.checked_at),
  };
}

function saveCompetitionLogo(db, competitionId, { data, contentType }) {
  db.prepare(
    `INSERT INTO competition_logos (competition_id, content_type, data) VALUES (?, ?, ?)
     ON CONFLICT(competition_id) DO UPDATE SET content_type = excluded.content_type, data = excluded.data, uploaded_at = datetime('now')`
  ).run(competitionId, contentType, data);
}

function getCompetitionLogo(db, competitionId) {
  return db.prepare('SELECT * FROM competition_logos WHERE competition_id = ?').get(competitionId) || null;
}

function hasCompetitionLogo(db, competitionId) {
  return Boolean(db.prepare('SELECT 1 FROM competition_logos WHERE competition_id = ?').get(competitionId));
}

// When each competition's logo last changed, by competition id, for cache-safe links.
function competitionLogoVersions(db) {
  return cached(db, 'competition_logos', () => new Map(db.prepare('SELECT competition_id, uploaded_at FROM competition_logos').all().map((r) => [r.competition_id, r.uploaded_at])));
}

function listCompetitionPhotos(db, competitionId) {
  return db.prepare('SELECT id, uploaded_at FROM competition_photos WHERE competition_id = ? ORDER BY id').all(competitionId);
}

function getCompetitionPhoto(db, competitionId, photoId) {
  return db.prepare('SELECT id, content_type, data FROM competition_photos WHERE competition_id = ? AND id = ?').get(competitionId, photoId) || null;
}

function addCompetitionPhoto(db, competitionId, { data, contentType, userId = null }) {
  db.prepare('INSERT INTO competition_photos (competition_id, content_type, data, uploaded_by) VALUES (?, ?, ?, ?)').run(competitionId, contentType, data, userId);
}

function deleteCompetitionPhoto(db, competitionId, photoId) {
  return db.prepare('DELETE FROM competition_photos WHERE competition_id = ? AND id = ?').run(competitionId, photoId).changes > 0;
}

function listCompetitionFiles(db, competitionId) {
  return db
    .prepare('SELECT id, competition_id, title, filename, content_type, size, uploaded_at FROM competition_files WHERE competition_id = ? ORDER BY id')
    .all(competitionId);
}

function getCompetitionFile(db, competitionId, fileId) {
  return db.prepare('SELECT * FROM competition_files WHERE competition_id = ? AND id = ?').get(competitionId, fileId) || null;
}

function addCompetitionFile(db, competitionId, { title, filename, contentType, data, userId = null }) {
  return Number(
    db
      .prepare('INSERT INTO competition_files (competition_id, title, filename, content_type, size, data, uploaded_by) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(competitionId, title, filename, contentType, data.length, data, userId).lastInsertRowid
  );
}

function deleteCompetitionFile(db, competitionId, fileId) {
  return db.prepare('DELETE FROM competition_files WHERE competition_id = ? AND id = ?').run(competitionId, fileId).changes > 0;
}

const NEWS_SELECT =`SELECT n.*, u.full_name AS author FROM news_posts n LEFT JOIN users u ON u.id = n.author_id`;

// Pinned posts first, then newest. Visitors only see public posts. Drafts (first) are left
// out unless asked for, which only admins' pages do.
function listNews(db, { signedIn, drafts = false, limit = 50 }) {
  return db
    .prepare(`${NEWS_SELECT} WHERE ${drafts ? '1' : 'n.draft = 0'} ${signedIn ? '' : "AND n.audience = 'public'"} ORDER BY n.draft DESC, n.pinned DESC, n.created_at DESC, n.id DESC LIMIT ?`)
    .all(limit);
}

function getNews(db, id, { signedIn = true, drafts = false } = {}) {
  const post = db.prepare(`${NEWS_SELECT} WHERE n.id = ?`).get(id);
  if (!post || (post.draft && !drafts) || (!signedIn && post.audience !== 'public')) return null;
  return post;
}

function createNews(db, values, authorId) {
  return Number(
    db
      .prepare('INSERT INTO news_posts (title, body, audience, pinned, draft, author_id) VALUES (@title, @body, @audience, @pinned, @draft, @authorId)')
      .run({ draft: 0, ...values, authorId }).lastInsertRowid
  );
}

// A draft's date is when it was last saved, then when it's published, so a post that waited
// as a draft isn't listed as old or marked as edited.
function updateNews(db, id, values) {
  return (
    db
      .prepare("UPDATE news_posts SET title = @title, body = @body, audience = @audience, pinned = @pinned, draft = @draft, created_at = CASE WHEN draft = 1 THEN datetime('now') ELSE created_at END, updated_at = CASE WHEN draft = 1 THEN NULL ELSE datetime('now') END WHERE id = @id")
      .run({ draft: 0, ...values, id }).changes > 0
  );
}

// A news post's documents. Never select data in a list.
function listNewsFiles(db, newsId) {
  return db.prepare('SELECT id, news_id, filename, content_type, size FROM news_files WHERE news_id = ? ORDER BY id').all(newsId);
}

function getNewsFile(db, newsId, fileId) {
  return db.prepare('SELECT * FROM news_files WHERE news_id = ? AND id = ?').get(newsId, fileId) || null;
}

function addNewsFile(db, newsId, { filename, contentType, data, userId = null }) {
  db.prepare('INSERT INTO news_files (news_id, filename, content_type, size, data, uploaded_by) VALUES (?, ?, ?, ?, ?, ?)')
    .run(newsId, filename, contentType, data.length, data, userId);
}

function deleteNewsFile(db, newsId, fileId) {
  return db.prepare('DELETE FROM news_files WHERE news_id = ? AND id = ?').run(newsId, fileId).changes > 0;
}

function deleteNews(db, id) {
  return db.prepare('DELETE FROM news_posts WHERE id = ?').run(id).changes > 0;
}

function saveClubIcon(db, clubId, { data, contentType, userId = null }) {
  db.prepare(
    `INSERT INTO club_icons (club_id, content_type, data, uploaded_by) VALUES (?, ?, ?, ?)
     ON CONFLICT(club_id) DO UPDATE SET content_type = excluded.content_type, data = excluded.data,
       uploaded_by = excluded.uploaded_by, uploaded_at = datetime('now')`
  ).run(clubId, contentType, data, userId);
}

function getClubIcon(db, clubId) {
  return db.prepare('SELECT club_id, content_type, data, uploaded_at FROM club_icons WHERE club_id = ?').get(clubId) || null;
}

function deleteClubIcon(db, clubId) {
  return db.prepare('DELETE FROM club_icons WHERE club_id = ?').run(clubId).changes > 0;
}

// When each club's icon last changed, by club id. Used in icon links so a new
// icon gets a new address and browsers don't show a cached old one.
function clubIconVersions(db) {
  return cached(db, 'club_icons', () => new Map(db.prepare('SELECT club_id, uploaded_at FROM club_icons').all().map((r) => [r.club_id, r.uploaded_at])));
}

function saveFighterPhoto(db, fighterId, { data, contentType, userId = null }) {
  db.prepare(
    `INSERT INTO fighter_photos (fighter_id, content_type, data, uploaded_by) VALUES (?, ?, ?, ?)
     ON CONFLICT(fighter_id) DO UPDATE SET content_type = excluded.content_type, data = excluded.data,
       uploaded_by = excluded.uploaded_by, uploaded_at = datetime('now')`
  ).run(fighterId, contentType, data, userId);
}

function getFighterPhoto(db, fighterId) {
  return db.prepare('SELECT fighter_id, content_type, data, uploaded_at FROM fighter_photos WHERE fighter_id = ?').get(fighterId) || null;
}

function deleteFighterPhoto(db, fighterId) {
  return db.prepare('DELETE FROM fighter_photos WHERE fighter_id = ?').run(fighterId).changes > 0;
}

function getFighterDocument(db, fighterId) {
  return db.prepare('SELECT * FROM fighter_documents WHERE fighter_id = ?').get(fighterId) || null;
}

// An approved registration was checked against this document, so it stays as is.
// Kyorugi registrations or poomsae entries in the given states.
function hasEntryIn(db, fighterId, statuses) {
  const list = statuses.map(() => '?').join(', ');
  return Boolean(
    db
      .prepare(
        `SELECT 1 FROM registrations WHERE fighter_id = ? AND status IN (${list})
         UNION ALL
         SELECT 1 FROM poomsae_members m JOIN poomsae_entries e ON e.id = m.entry_id WHERE m.fighter_id = ? AND e.status IN (${list})
         LIMIT 1`
      )
      .get(fighterId, ...statuses, fighterId, ...statuses)
  );
}

// The entry statuses of every athlete of a club, kyorugi and poomsae, in one query:
// fighter id -> Set of statuses. For lists, where hasEntryIn per athlete would be N+1.
function entryStatusesByFighter(db, clubId) {
  const map = new Map();
  db.prepare(
    `SELECT DISTINCT r.fighter_id AS id, r.status FROM registrations r JOIN fighters f ON f.id = r.fighter_id WHERE f.club_id = ?
     UNION
     SELECT DISTINCT m.fighter_id, e.status FROM poomsae_members m JOIN poomsae_entries e ON e.id = m.entry_id
       JOIN fighters f ON f.id = m.fighter_id WHERE f.club_id = ?`
  ).all(clubId, clubId).forEach(({ id, status }) => {
    if (!map.has(id)) map.set(id, new Set());
    map.get(id).add(status);
  });
  return map;
}

function hasApprovedRegistration(db, fighterId) {
  return hasEntryIn(db, fighterId, ['approved']);
}

function hasActiveRegistration(db, fighterId) {
  return hasEntryIn(db, fighterId, ['pending', 'approved']);
}

// Any kyorugi or poomsae entry ever, which keeps the athlete from being deleted.
function hasEntryHistory(db, fighterId) {
  return hasEntryIn(db, fighterId, ['pending', 'approved', 'rejected']);
}

// Saves the athlete form. Returns true when the new belt needs the other kind of
// document, so the old one was deleted.
function updateFighter(db, fighter, saved) {
  const values = saved;
  db.prepare(
    `UPDATE fighters SET first_name = @first_name, last_name = @last_name, gender = @gender,
       date_of_birth = @date_of_birth, belt_rank = @belt_rank WHERE id = @id`
  ).run({ ...values, id: fighter.id });
  // The card was checked against the old name, birth date and belt.
  if (['first_name', 'last_name', 'date_of_birth', 'belt_rank'].some((k) => String(values[k]) !== String(fighter[k]))) clearCardCheck(db, fighter.id);
  // A grading card can't prove a black belt, or the other way round.
  if (documentTypeFor(values.belt_rank) === documentTypeFor(fighter.belt_rank)) return false;
  db.prepare('DELETE FROM fighter_documents WHERE fighter_id = ?').run(fighter.id);
  return true;
}

// Removes an athlete from their club. One with entries still pending or approved stays
// ('active'); one with past entries is archived, keeping results and bout lists whole, and
// loses their card and photo; anyone else is deleted.
function removeFighter(db, fighterId) {
  if (hasActiveRegistration(db, fighterId)) return 'active';
  if (!hasEntryHistory(db, fighterId)) {
    db.prepare('DELETE FROM fighters WHERE id = ?').run(fighterId);
    return 'deleted';
  }
  db.transaction(() => {
    db.prepare("UPDATE fighters SET archived_at = datetime('now') WHERE id = ?").run(fighterId);
    db.prepare('DELETE FROM fighter_documents WHERE fighter_id = ?').run(fighterId);
    db.prepare('DELETE FROM fighter_photos WHERE fighter_id = ?').run(fighterId);
  })();
  return 'archived';
}

// How a club appears beside its athletes on bout lists, results and screens:
// its country code first when it has one, as in "SGP · Tigers Taekwondo Club".
const clubLabel = (alias) => `CASE WHEN ${alias}.country != '' THEN ${alias}.country || ' · ' || ${alias}.name ELSE ${alias}.name END`;

const POOMSAE_SELECT = `
  SELECT e.*, c.name AS club_name, ${clubLabel('c')} AS club_label, a.name AS age_group, a.min_age, b.name AS belt_group, b.min_rank,
         pf.first_score, pf.second_score, pf.all_total, COALESCE(pf.warnings, 0) AS warnings, COALESCE(pf.penalties, '[]') AS penalties
  FROM poomsae_entries e
  JOIN clubs c ON c.id = e.club_id
  JOIN poomsae_age_groups a ON a.id = e.age_group_id
  JOIN belt_groups b ON b.id = e.belt_group_id
  LEFT JOIN poomsae_performances pf ON pf.entry_id = e.id AND pf.bout_id = 0`;

const EVENT_ORDER = "CASE e.event WHEN 'individual' THEN 0 WHEN 'pair' THEN 1 WHEN 'team' THEN 2 WHEN 'freestyle_individual' THEN 3 WHEN 'freestyle_pair' THEN 4 ELSE 5 END";

// A competition's poomsae entries in division order, each with its athletes.
// clubId limits it to one club's entries.
function listPoomsaeEntries(db, competitionId, { clubId = null } = {}) {
  const entries = db
    .prepare(
      `${POOMSAE_SELECT} WHERE e.competition_id = ? ${clubId ? 'AND e.club_id = ?' : ''}
       ORDER BY ${EVENT_ORDER}, a.min_age, e.gender DESC, b.min_rank, e.id`
    )
    .all(...[competitionId, clubId].filter(Boolean));
  // Every entry's athletes in one query, grouped by entry below.
  const byEntry = new Map();
  db.prepare(
    `SELECT m.entry_id, m.age_at_event, f.id, f.first_name, f.last_name, f.gender, f.belt_rank,
            d.doc_type AS document_type, d.checked_at AS card_checked_at, p.uploaded_at AS photo_at
     FROM poomsae_members m
     JOIN poomsae_entries e ON e.id = m.entry_id
     JOIN fighters f ON f.id = m.fighter_id
     LEFT JOIN fighter_documents d ON d.fighter_id = f.id
     LEFT JOIN fighter_photos p ON p.fighter_id = f.id
     WHERE e.competition_id = ? ${clubId ? 'AND e.club_id = ?' : ''}
     ORDER BY f.last_name, f.first_name`
  ).all(...[competitionId, clubId].filter(Boolean)).forEach((a) => {
    if (!byEntry.has(a.entry_id)) byEntry.set(a.entry_id, []);
    byEntry.get(a.entry_id).push(a);
  });
  return entries.map((entry) => {
    const athletes = byEntry.get(entry.id) || [];
    return { ...entry, athletes, names: athletes.map((a) => `${a.first_name} ${a.last_name}`).join(', ') };
  });
}

function getPoomsaeEntry(db, competitionId, entryId) {
  return listPoomsaeEntries(db, competitionId).find((e) => e.id === Number(entryId)) || null;
}

// Enters one athlete (individual), two (pair) or three (team) from a club.
// Each athlete can be in one entry per event. Returns { ok, error?, placement }.
function enterPoomsae(db, competition, clubId, event, fighters) {
  const barred = clubBarred(db, competition, clubId);
  if (barred) return { ok: false, error: barred };
  const { poomsaeAgeGroups, beltGroups } = loadDivisionSetup(db, competition.id);
  const placement = placeEntry({ event, members: fighters, competition, ageGroups: poomsaeAgeGroups, beltGroups });
  if (!placement.ok) return placement;
  const label = POOMSAE_EVENTS[event].label.toLowerCase();

  const missingDocument = loadSettings(db).requireDocument && fighters.find((f) => !db.prepare('SELECT 1 FROM fighter_documents WHERE fighter_id = ?').get(f.id));
  if (missingDocument) {
    return { ok: false, error: `Upload the ${documentLabel(documentTypeFor(missingDocument.belt_rank))} of ${missingDocument.first_name} ${missingDocument.last_name} first.` };
  }
  const inEvent = db.prepare(
    `SELECT 1 FROM poomsae_members m JOIN poomsae_entries e ON e.id = m.entry_id
     WHERE m.fighter_id = ? AND e.competition_id = ? AND e.event = ? AND e.status != 'rejected'`
  );
  const taken = fighters.find((f) => inEvent.get(f.id, competition.id, event));
  if (taken) return { ok: false, error: `${taken.first_name} ${taken.last_name} is already in a ${label} entry.` };

  const limit = competition.max_per_club_division;
  if (limit) {
    const { n } = db
      .prepare(
        `SELECT COUNT(*) AS n FROM poomsae_entries
         WHERE competition_id = ? AND club_id = ? AND status != 'rejected' AND event = ? AND gender = ? AND age_group_id = ? AND belt_group_id = ?`
      )
      .get(competition.id, clubId, event, placement.gender, placement.ageGroup.id, placement.beltGroup.id);
    if (n >= limit) {
      return { ok: false, error: `Your club already has ${n} ${label} entr${n === 1 ? 'y' : 'ies'} in this division, the most this competition allows per club.` };
    }
  }

  const id = db.transaction(() => {
    const entryId = db
      .prepare('INSERT INTO poomsae_entries (competition_id, club_id, event, gender, age_group_id, belt_group_id) VALUES (?, ?, ?, ?, ?, ?)')
      .run(competition.id, clubId, event, placement.gender, placement.ageGroup.id, placement.beltGroup.id).lastInsertRowid;
    const insertMember = db.prepare('INSERT INTO poomsae_members (entry_id, fighter_id, age_at_event) VALUES (?, ?, ?)');
    fighters.forEach((f, i) => insertMember.run(entryId, f.id, placement.ages[i]));
    return Number(entryId);
  })();
  return { ok: true, id, placement };
}

// A club takes back an entry that isn't approved yet.
function withdrawPoomsae(db, competitionId, clubId, entryId) {
  return db.prepare("DELETE FROM poomsae_entries WHERE id = ? AND competition_id = ? AND club_id = ? AND status != 'approved'").run(entryId, competitionId, clubId).changes > 0;
}

const poomsaeKey = (e) => [e.event, e.gender, e.age_group_id, e.belt_group_id].join('-');

// Each division's own choices (format, cut, day), by division key.
function loadPoomsaeSettings(db, competitionId) {
  return new Map(db.prepare('SELECT * FROM poomsae_divisions WHERE competition_id = ?').all(competitionId).map((row) => [row.division_key, row]));
}

// The competition with one division's own format and cut in place of its defaults.
function divisionRules(competition, setting) {
  return {
    ...competition,
    poomsae_format: (setting && setting.format) || competition.poomsae_format,
    poomsae_cut: (setting && setting.cut) || competition.poomsae_cut,
  };
}

function hasPoomsaeBracket(db, competitionId, key) {
  return Boolean(db.prepare('SELECT 1 FROM poomsae_bouts WHERE competition_id = ? AND division_key = ? LIMIT 1').get(competitionId, key));
}

// Approve, reject or move back to pending. A scored entry, or one in a division
// with a bracket, stays as it is, so placings and the draw never change behind
// the judges' backs. Returns { ok, error? }.
function reviewPoomsae(db, competitionId, entryId, decision, note = '') {
  const entry = db.prepare('SELECT * FROM poomsae_entries WHERE id = ? AND competition_id = ?').get(entryId, competitionId);
  if (!entry) return { ok: false, error: 'That entry no longer exists.' };
  if (entry.score !== null) return { ok: false, error: 'This entry has a score. Clear the score first.' };
  if (hasPoomsaeBracket(db, competitionId, poomsaeKey(entry))) return { ok: false, error: 'This division has a bracket. Delete the bracket first.' };
  if (entry.perform_order !== null) return { ok: false, error: 'This entry is in a performance list. Clear the list first.' };
  if (decision === 'rejected' && !note) return { ok: false, error: 'Add a reason when rejecting, so the club knows what to fix.' };
  if (entry.status === decision) return { ok: true, changed: false };
  db.prepare("UPDATE poomsae_entries SET status = ?, review_note = ?, reviewed_at = datetime('now'), card_problem = 0 WHERE id = ?")
    .run(decision, decision === 'rejected' ? note : '', entry.id);
  return { ok: true, changed: true };
}

// Records (or clears, with null) the score of an approved entry once registration has closed.
// Scores count in a ranked division or a score round, never once its bracket is drawn.
// With several judges, marks are each judge's score and score is worked out from them.
function recordPoomsaeScore(db, competition, entryId, score, marks = null) {
  const entry = db.prepare('SELECT * FROM poomsae_entries WHERE id = ? AND competition_id = ?').get(entryId, competition.id);
  const problem = scoreRoundProblem(db, competition, entry);
  if (problem) return { ok: false, error: problem };
  db.transaction(() => {
    db.prepare("UPDATE poomsae_entries SET score = ?, scored_at = CASE WHEN ? IS NULL THEN NULL ELSE datetime('now') END, tie_break = NULL WHERE id = ?").run(score, score, entry.id);
    db.prepare('DELETE FROM poomsae_judge_scores WHERE entry_id = ?').run(entry.id);
    // A typed score (or clearing one) starts the performance over: no sheets or calls.
    db.prepare('DELETE FROM poomsae_sheets WHERE entry_id = ? AND bout_id = 0').run(entry.id);
    db.prepare('DELETE FROM poomsae_performances WHERE entry_id = ? AND bout_id = 0').run(entry.id);
    const insert = db.prepare('INSERT INTO poomsae_judge_scores (entry_id, judge, score) VALUES (?, ?, ?)');
    if (score !== null && marks) marks.forEach((mark, i) => insert.run(entry.id, i + 1, mark));
  })();
  return { ok: true };
}

// Why a score-round entry can't be scored now, or null.
function scoreRoundProblem(db, competition, entry) {
  if (competition.status !== 'closed') return 'Scores can be recorded once registration closes.';
  if (!entry || entry.competition_id !== competition.id || entry.status !== 'approved') return 'Only approved entries can be scored.';
  const key = poomsaeKey(entry);
  if (hasPoomsaeBracket(db, competition.id, key)) return 'The bracket is drawn from these scores. Delete the bracket to change them.';
  const { n } = db
    .prepare("SELECT COUNT(*) AS n FROM poomsae_entries WHERE competition_id = ? AND status = 'approved' AND event = ? AND gender = ? AND age_group_id = ? AND belt_group_id = ?")
    .get(competition.id, entry.event, entry.gender, entry.age_group_id, entry.belt_group_id);
  if (divisionMode(divisionRules(competition, loadPoomsaeSettings(db, competition.id).get(key)), n, entry.event) === 'bracket') return 'This division goes straight to single elimination, so it has no scores.';
  return null;
}

// ---- World Taekwondo score sheets ----
// A performance is an entry in a score round (boutId 0) or one side of a bracket
// bout. Judges send a sheet per poomsae; once all are in, its result is saved and
// carried on: the entry's score (score round) or the bout's winner (by score).

// Runs fn in a transaction that is undone when fn returns { ok: false }.
function attempt(db, fn) {
  const refused = {};
  try {
    return db.transaction(() => {
      const result = fn();
      if (!result.ok) {
        refused.result = result;
        throw refused;
      }
      return result;
    })();
  } catch (error) {
    if (error === refused) return refused.result;
    throw error;
  }
}

function performanceRow(db, entryId, boutId) {
  return db.prepare('SELECT * FROM poomsae_performances WHERE entry_id = ? AND bout_id = ?').get(entryId, boutId)
    || { penalties: '[]', warnings: 0, first_score: null, second_score: null, all_total: null, score: null };
}

// A performance as the judges, mat and scoreboard see it: each poomsae's sheets
// (forms[form - 1][judge - 1], undefined until sent), the referee's calls and,
// once every sheet is in, the result overall and per poomsae.
function performanceState(db, competition, entryId, boutId = 0) {
  const { event } = db.prepare('SELECT event FROM poomsae_entries WHERE id = ?').get(entryId);
  const sheet = sheetFor(event);
  const judges = competition.poomsae_judges;
  const forms = Array.from({ length: sheet.forms }, () => Array(judges).fill(undefined));
  db.prepare('SELECT * FROM poomsae_sheets WHERE entry_id = ? AND bout_id = ?').all(entryId, boutId).forEach((r) => {
    if (r.form <= sheet.forms && r.judge <= judges) forms[r.form - 1][r.judge - 1] = { minor: r.minor, major: r.major, parts: JSON.parse(r.parts) };
  });
  const row = performanceRow(db, entryId, boutId);
  const penalties = JSON.parse(row.penalties);
  const complete = forms.every((f) => f.every(Boolean));
  return {
    entryId, boutId, event, sheet, forms, complete,
    sent: forms.map((f) => f.filter(Boolean).length),
    penalties, warnings: row.warnings, disqualified: row.warnings >= WARNINGS_TO_DISQUALIFY,
    result: complete ? performanceScore(sheet, forms, penalties) : null,
    perForm: complete ? forms.map((f) => performanceScore(sheet, [f])) : null,
  };
}

// The performances an item on a court holds: one performer, or a bout's two sides.
function itemPerformances(item) {
  if (item.kind === 'perform') return [{ entryId: item.id, boutId: 0, side: null, name: item.name, club: item.club }];
  return ['blue', 'red'].filter((side) => item[side]).map((side) => ({ entryId: item[side].registrationId, boutId: item.id, side, name: item[side].name, club: item[side].club }));
}

// Why a performance's sheets or calls can't change now, or null.
function performanceProblem(db, competition, entryId, boutId) {
  if (competition.status !== 'closed') return 'Scoring opens once registration closes.';
  if (boutId === 0) return scoreRoundProblem(db, competition, db.prepare('SELECT * FROM poomsae_entries WHERE id = ? AND competition_id = ?').get(entryId, competition.id));
  const bout = db.prepare('SELECT * FROM poomsae_bouts WHERE id = ? AND competition_id = ?').get(boutId, competition.id);
  if (!bout || bout.is_bye || ![bout.blue_entry_id, bout.red_entry_id].includes(entryId)) return 'That performance was not found.';
  if (!bout.blue_entry_id || !bout.red_entry_id) return 'Both sides must be known first.';
  return null;
}

// Saves a performance's result from its sheets (or clears it while one is
// missing) and carries it on. Call inside attempt().
function settlePerformance(db, competition, entryId, boutId) {
  const state = performanceState(db, competition, entryId, boutId);
  const r = state.result;
  db.prepare(
    `INSERT INTO poomsae_performances (entry_id, bout_id, first_score, second_score, all_total, score) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(entry_id, bout_id) DO UPDATE SET first_score = excluded.first_score, second_score = excluded.second_score,
       all_total = excluded.all_total, score = excluded.score`
  ).run(entryId, boutId, r ? r.first : null, r ? r.second : null, r ? r.allTotal : null, r ? r.score : null);
  if (boutId === 0) {
    const score = r ? r.score : null;
    db.prepare("UPDATE poomsae_entries SET score = ?, scored_at = CASE WHEN ? IS NULL THEN NULL ELSE datetime('now') END, tie_break = NULL WHERE id = ?").run(score, score, entryId);
    return { ok: true, state };
  }
  const decided = settleBout(db, competition, boutId);
  return decided.ok ? { ...decided, state } : decided;
}

// A bout decides itself: by disqualification (two warnings), or by score once both
// sides are complete (compareResults). A tie waits for the mat's re-performance
// result, and a winner the mat chose another way (RSC, withdrawal, re-performance) stays.
function settleBout(db, competition, boutId) {
  const bout = db.prepare('SELECT * FROM poomsae_bouts WHERE id = ?').get(boutId);
  if (bout.win_type && !['PTS', 'DSQ'].includes(bout.win_type)) return { ok: true };
  const blue = performanceState(db, competition, bout.blue_entry_id, boutId);
  const red = performanceState(db, competition, bout.red_entry_id, boutId);
  let winner = null;
  let winType = null;
  if (blue.disqualified !== red.disqualified) {
    winner = blue.disqualified ? 'red' : 'blue';
    winType = 'DSQ';
  } else if (!blue.disqualified && blue.result && red.result) {
    const asRow = (s) => ({ score: s.result.score, first_score: s.result.first, second_score: s.result.second, all_total: s.result.allTotal });
    const order = compareResults(blue.sheet, asRow(blue), asRow(red));
    if (order !== 0) {
      winner = order < 0 ? 'blue' : 'red';
      winType = 'PTS';
    }
  }
  const current = bout.winner_entry_id === null ? null : bout.winner_entry_id === bout.blue_entry_id ? 'blue' : 'red';
  if (current === winner && (bout.win_type || null) === winType) return { ok: true };
  if (current) {
    const undone = recordPoomsaeBout(db, competition.id, boutId, null);
    if (!undone.ok) return undone;
  }
  return winner ? recordPoomsaeBout(db, competition.id, boutId, winner, winType) : { ok: true };
}

// One judge's sheet for one poomsae (form) of a performance on their court, from
// their phone. seat is { day, court, judge }. It can be sent again until every
// judge has sent theirs; then the result is saved. Returns { ok, error?, state, name }.
function submitSheet(db, competition, seat, { entryId, boutId, form }, marks) {
  const item = poomsaeCourtItems(db, competition)
    .find((i) => i.day === seat.day && i.court === seat.court && !i.done && (boutId === 0 ? i.kind === 'perform' && i.id === entryId : i.kind === 'bout' && i.id === boutId));
  const performance = item && itemPerformances(item).find((p) => p.entryId === entryId);
  if (!performance) return { ok: false, error: 'That performance is not on your court now.' };
  return attempt(db, () => {
    const problem = performanceProblem(db, competition, entryId, boutId);
    if (problem) return { ok: false, error: problem };
    const before = performanceState(db, competition, entryId, boutId);
    if (!Number.isInteger(form) || form < 1 || form > before.sheet.forms) return { ok: false, error: 'Choose which poomsae you scored.' };
    if (before.complete) return { ok: false, error: `Every judge has scored ${performance.name}. Ask the official on the mat to clear your sheet to change it.` };
    db.prepare(
      `INSERT INTO poomsae_sheets (entry_id, bout_id, form, judge, minor, major, parts) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(entry_id, bout_id, form, judge) DO UPDATE SET minor = excluded.minor, major = excluded.major, parts = excluded.parts, sent_at = datetime('now')`
    ).run(entryId, boutId, form, seat.judge, marks.minor, marks.major, JSON.stringify(marks.parts));
    const settled = settlePerformance(db, competition, entryId, boutId);
    return settled.ok ? { ...settled, name: performance.name } : settled;
  });
}

// The mat takes back one judge's sheets for a performance (both poomsae), so they
// can send them again. The result is cleared until they do.
function clearJudgeSheets(db, competition, entryId, boutId, judge) {
  return attempt(db, () => {
    const problem = performanceProblem(db, competition, entryId, boutId);
    if (problem) return { ok: false, error: problem };
    const removed = db.prepare('DELETE FROM poomsae_sheets WHERE entry_id = ? AND bout_id = ? AND judge = ?').run(entryId, boutId, judge).changes;
    if (removed === 0) return { ok: false, error: `Judge ${judge} hasn't sent a sheet for this performance.` };
    return settlePerformance(db, competition, entryId, boutId);
  });
}

// The referee's calls on a performance, from the mat: a penalty code added (or
// taken back with remove), or a warning added (warning: 1) or taken back (-1).
// The result is worked out again; two warnings disqualify.
function recordPerformanceCall(db, competition, entryId, boutId, { penalty = null, remove = false, warning = 0 }) {
  return attempt(db, () => {
    const problem = performanceProblem(db, competition, entryId, boutId);
    if (problem) return { ok: false, error: problem };
    const row = performanceRow(db, entryId, boutId);
    const penalties = JSON.parse(row.penalties);
    let { warnings } = row;
    if (penalty) {
      if (!POOMSAE_PENALTIES[penalty]) return { ok: false, error: 'Choose a penalty.' };
      if (!remove) penalties.push(penalty);
      else if (penalties.includes(penalty)) penalties.splice(penalties.indexOf(penalty), 1);
      else return { ok: false, error: 'There is no such penalty to take back.' };
    } else if (warning > 0) warnings += 1;
    else if (warnings > 0) warnings -= 1;
    else return { ok: false, error: 'There is no warning to take back.' };
    db.prepare(
      `INSERT INTO poomsae_performances (entry_id, bout_id, penalties, warnings) VALUES (?, ?, ?, ?)
       ON CONFLICT(entry_id, bout_id) DO UPDATE SET penalties = excluded.penalties, warnings = excluded.warnings`
    ).run(entryId, boutId, JSON.stringify(penalties), warnings);
    return settlePerformance(db, competition, entryId, boutId);
  });
}

// Entries still tied after WT's tie-breaks re-perform; the mat records who won,
// which places them above the others still tied (tie_break). clear takes back
// every re-performance result in the division.
function recordReperformance(db, competition, entryId, { clear = false } = {}) {
  const entry = getPoomsaeEntry(db, competition.id, entryId);
  const problem = scoreRoundProblem(db, competition, entry);
  if (problem) return { ok: false, error: problem };
  const key = poomsaeKey(entry);
  const division = poomsaeDivisions(listPoomsaeEntries(db, competition.id), competition, new Map(), loadPoomsaeSettings(db, competition.id)).find((d) => d.key === key);
  const others = division.entries.filter((e) => e.status === 'approved');
  if (clear) {
    others.forEach((e) => db.prepare('UPDATE poomsae_entries SET tie_break = NULL WHERE id = ?').run(e.id));
    return { ok: true, entry };
  }
  const ranked = others.find((e) => e.id === entry.id);
  if (!ranked || !ranked.tied) return { ok: false, error: `${entry.names} isn't tied with anyone.` };
  const top = Math.max(0, ...others.map((e) => e.tie_break || 0));
  db.prepare('UPDATE poomsae_entries SET tie_break = ? WHERE id = ?').run(top + 1, entry.id);
  return { ok: true, entry };
}

// Each entry's judges' marks, by entry id: an array with judge N's mark at N - 1,
// and gaps for judges who haven't scored yet (from their phones).
function loadJudgeMarks(db, competitionId) {
  const marks = new Map();
  db.prepare(
    `SELECT j.entry_id, j.judge, j.score FROM poomsae_judge_scores j JOIN poomsae_entries e ON e.id = j.entry_id
     WHERE e.competition_id = ? ORDER BY j.entry_id, j.judge`
  ).all(competitionId).forEach((row) => {
    if (!marks.has(row.entry_id)) marks.set(row.entry_id, []);
    marks.get(row.entry_id)[row.judge - 1] = row.score;
  });
  return marks;
}

function hasPoomsaeScores(db, competitionId) {
  return Boolean(db.prepare('SELECT 1 FROM poomsae_entries WHERE competition_id = ? AND score IS NOT NULL LIMIT 1').get(competitionId));
}

// Scores or brackets: either keeps registration closed and the format fixed.
function hasPoomsaeResults(db, competitionId) {
  return hasPoomsaeScores(db, competitionId)
    || Boolean(db.prepare('SELECT 1 FROM poomsae_bouts WHERE competition_id = ? LIMIT 1').get(competitionId))
    || Boolean(db.prepare('SELECT 1 FROM poomsae_entries WHERE competition_id = ? AND perform_order IS NOT NULL LIMIT 1').get(competitionId));
}

// Each competition day's courts, with how many bouts or performances each holds
// and how many are done: [{ day, label, courts: [{ kind, day, court, total, done, next }] }],
// next being the first one not done yet (missing or null when there's none).
// kyorugi / poomsae say which events to count; published counts only published
// poomsae stages (for coaches and visitors on the screens page).
// Courts as they free up: the days with a poomsae performance list or bracket
// (published ones only, with published), which every poomsae court may take.
function freePoomsaeDays(db, competition, { published = false } = {}) {
  if (competition.court_mode !== 'free' || !hasPoomsae(competition)) return new Set();
  const shown = { list: competition.poomsae_published_at, bracket: competition.poomsae_brackets_published_at };
  return new Set(poomsaeUnits(db, competition).filter((u) => u.day && (!published || shown[u.stage])).map((u) => u.day));
}

function courtList(db, competition, { kyorugi = true, poomsae = true, published = false } = {}) {
  const dates = getEventDates(db, competition.id);
  const courts = new Map();
  const count = (kind, item) => {
    const key = `${item.day}:${kind}:${item.court}`;
    const entry = courts.get(key) || { kind, day: item.day, court: item.court, total: 0, done: 0, next: null };
    entry.total += 1;
    if (item.kind === 'perform' ? item.done : item.winner || item.noContest) entry.done += 1;
    else if (!entry.next) entry.next = item;
    courts.set(key, entry);
  };
  if (kyorugi && hasKyorugi(competition)) {
    const bouts = listBouts(db, competition.id);
    bouts.filter((b) => b.court).forEach((b) => count('kyorugi', b));
    // Courts as they free up: every court of a day with bouts, loaded or not yet.
    if (competition.court_mode === 'free') {
      new Set(bouts.map((b) => b.day)).forEach((day) => {
        for (let court = 1; court <= competition.bout_courts; court += 1) {
          const key = `${day}:kyorugi:${court}`;
          if (!courts.has(key)) courts.set(key, { kind: 'kyorugi', day, court, total: 0, done: 0 });
        }
      });
    }
  }
  if (poomsae && hasPoomsae(competition)) {
    poomsaeCourtItems(db, competition, { published }).forEach((item) => count('poomsae', item));
    // Courts as they free up: divisions have no court until loaded, so every court of their days.
    freePoomsaeDays(db, competition, { published }).forEach((day) => {
      for (let court = 1; court <= poomsaeCourtCount(competition); court += 1) {
        const key = `${day}:poomsae:${court}`;
        if (!courts.has(key)) courts.set(key, { kind: 'poomsae', day, court, total: 0, done: 0 });
      }
    });
  }
  return [...new Set([...courts.values()].map((c) => c.day))].sort((a, b) => a - b).map((day) => ({
    day,
    label: dates[day - 1] ? `Day ${day} (${formatDay(dates[day - 1])})` : `Day ${day}`,
    courts: [...courts.values()].filter((c) => c.day === day && c.court).sort((a, b) => a.kind.localeCompare(b.kind) || a.court - b.court),
  }));
}

// Where a competition is, and the one thing to do next: the next-step bar on its
// pages and the admin dashboard read it. stage is draft, open, closed (weigh-in
// and draw), drawn (not published yet), running or finished (its days are over).
// next is { href, label, staff } or null; staff marks a page officials reach too.
function competitionStage(db, competition) {
  const id = competition.id;
  const base = `/admin/competitions/${id}`;
  const n = (sql) => db.prepare(sql).get(id).n;
  const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;
  const at = (stage, label, note, next = null) => ({ stage, label, note, next });
  const go = (href, label, staff = false) => ({ href, label, staff });

  if (competition.status === 'draft') {
    if (!hasCompetitionLogo(db, id) || !describedCompetition(competition.description)) {
      return at('draft', 'Draft', 'It needs a logo and a description before registration can open.', go(`${base}/files`, 'Add logo and description'));
    }
    if (competition.announced_at) return at('draft', 'Announced', 'Clubs and visitors can see it, but not enter yet. Open registration when you are ready.', go(`${base}/edit#open-registration`, 'Open registration'));
    return at('draft', 'Draft', 'Check the age and weight classes, then open registration (or announce it first). Classes lock at the first entry.', go(`${base}/edit#open-registration`, 'Open registration'));
  }

  const pending = n("SELECT COUNT(*) AS n FROM registrations WHERE competition_id = ? AND status = 'pending'")
    + n("SELECT COUNT(*) AS n FROM poomsae_entries WHERE competition_id = ? AND status = 'pending'");
  // Approving needs checked cards when documents are required, so checking them comes first.
  const cards = pending > 0 && loadSettings(db).requireDocument ? cardQueue(db, id).waiting.length : 0;
  const review = cards > 0 ? go(`${base}/cards`, `Check ${plural(cards, 'card', 'cards')}`)
    : pending > 0 ? go(`${base}/registrations?status=pending`, `Review ${plural(pending, 'entry', 'entries')}`) : null;
  if (competition.status === 'open') {
    return at('open', 'Registration open', `Clubs can enter until ${formatDay(competition.registration_deadline)}.`, review);
  }
  if (review) return at('closed', 'Registration closed', `${plural(pending, 'entry is', 'entries are')} still waiting for review.`, review);

  const kyorugi = hasKyorugi(competition) && n("SELECT COUNT(*) AS n FROM registrations WHERE competition_id = ? AND status = 'approved'") > 0;
  const drawn = hasBoutList(db, id);
  if (kyorugi && !drawn) {
    const waiting = weighInCounts(db, id).waiting;
    return waiting > 0
      ? at('closed', 'Registration closed', `${plural(waiting, 'athlete is', 'athletes are')} not weighed yet.`, go(`${base}/weigh-in`, 'Weigh-in', true))
      : at('closed', 'Registration closed', 'The weigh-in is done. Draw the bout list next.', go(`${base}/bouts`, 'Draw the bout list'));
  }
  if (kyorugi && !competition.bouts_published_at) {
    return at('drawn', 'Bout list drawn', 'Coaches and visitors can\'t see it until it\'s published.', go(`${base}/bouts`, 'Publish the bout list'));
  }
  const poomsae = hasPoomsae(competition) && n("SELECT COUNT(*) AS n FROM poomsae_entries WHERE competition_id = ? AND status = 'approved'") > 0;
  if (poomsae && !hasPoomsaeResults(db, id)) {
    return at('closed', 'Registration closed', 'Poomsae needs its performance lists or brackets.', go(`${base}/bouts?event=poomsae#poomsae`, 'Make the poomsae lists'));
  }
  if (poomsae && !competition.poomsae_published_at && !competition.poomsae_brackets_published_at) {
    return at('drawn', 'Poomsae lists made', 'Coaches and visitors can\'t see them until they\'re published.', go(`${base}/bouts?event=poomsae#poomsae`, 'Publish the poomsae lists'));
  }

  const lastDay = getEventDates(db, id).slice(-1)[0] || competition.event_date;
  if (lastDay < today()) {
    return at('finished', 'Finished', 'Results are on the public results page.', go(`/competitions/${id}/results`, 'See the results', true));
  }
  const open = n('SELECT COUNT(*) AS n FROM bouts WHERE competition_id = ? AND is_bye = 0 AND winner_registration_id IS NULL AND no_contest = 0');
  // A bout list drawn before the weigh-in: weigh in first, until the first result is in.
  const waiting = kyorugi ? weighInCounts(db, id).waiting : 0;
  if (waiting > 0 && !n('SELECT COUNT(*) AS n FROM bouts WHERE competition_id = ? AND is_bye = 0 AND winner_registration_id IS NOT NULL AND walkover = 0')) {
    return at('running', 'Bout list published', `${plural(waiting, 'athlete is', 'athletes are')} not weighed yet.`, go(`${base}/weigh-in`, 'Weigh-in', true));
  }
  return at('running', 'Bout list published', open > 0
    ? `${plural(open, 'bout is', 'bouts are')} still to fight. Results go public as soon as they're recorded.`
    : 'Results go public as soon as they\'re recorded.', go(`${base}/results`, 'Record results', true));
}

// Every drawn poomsae bracket, by division key, in the shape bracket.js expects:
// sides carry registrationId (here the entry id), name, club, clubId and seed.
function loadPoomsaeBrackets(db, competitionId, entries) {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const brackets = new Map();
  db.prepare('SELECT * FROM poomsae_bouts WHERE competition_id = ? ORDER BY division_key, round, position').all(competitionId).forEach((row) => {
    const side = (color) => {
      const entry = byId.get(row[`${color}_entry_id`]);
      return entry ? { registrationId: entry.id, name: entry.names, club: entry.club_label, clubId: entry.club_id, seed: row[`${color}_seed`] } : null;
    };
    const blue = side('blue');
    const red = side('red');
    if (!brackets.has(row.division_key)) brackets.set(row.division_key, []);
    brackets.get(row.division_key).push({
      id: row.id, round: row.round, totalRounds: row.total_rounds, position: row.position, number: row.bout_number,
      time: row.start_time || '', day: row.day, court: row.court,
      isBye: row.is_bye === 1, blue, red, winner: [blue, red].find((s) => s && s.registrationId === row.winner_entry_id) || null, winType: row.win_type,
    });
  });
  brackets.forEach((bouts) => bouts.forEach((bout) => {
    const feeder = (position) => bouts.find((b) => b.round === bout.round - 1 && b.position === position);
    bout.bluePlaceholder = bout.blue ? '' : `Winner of Bout ${(feeder(bout.position * 2) || {}).number}`;
    bout.redPlaceholder = bout.red ? '' : `Winner of Bout ${(feeder(bout.position * 2 + 1) || {}).number}`;
  }));
  return brackets;
}

// Entries grouped into divisions, each ranked by score, with its mode (score,
// bracket, or a score round then a bracket), its bracket once drawn, and medals.
// Rejected entries are left out.
function poomsaeDivisions(entries, competition, brackets = new Map(), settings = new Map()) {
  const divisions = new Map();
  entries.filter((e) => e.status !== 'rejected').forEach((e) => {
    const key = poomsaeKey(e);
    if (!divisions.has(key)) divisions.set(key, { key, title: poomsaeDivisionTitle(e), entries: [] });
    divisions.get(key).entries.push(e);
  });
  return [...divisions.values()].map((d) => {
    const approved = rankEntries(d.entries.filter((e) => e.status === 'approved'));
    const bouts = brackets.get(d.key) || null;
    const setting = settings.get(d.key) || null;
    const rules = divisionRules(competition, setting);
    const mode = divisionMode(rules, approved.length, d.entries[0].event);
    const freestyle = Boolean(POOMSAE_EVENTS[d.entries[0].event].freestyle);
    const draw = mode === 'score' || bouts ? null : bracketEntrants(rules, approved);
    const place = bouts && bouts.find((b) => b.day);
    const order = approved.filter((e) => e.perform_order !== null).sort((a, b) => a.perform_order - b.perform_order);
    return {
      ...d,
      mode,
      freestyle,
      entries: [...approved, ...d.entries.filter((e) => e.status === 'pending')],
      scored: approved.filter((e) => e.score !== null).length,
      approved: approved.length,
      pending: d.entries.filter((e) => e.status === 'pending').length,
      bouts,
      rules,
      format: rules.poomsae_format,
      cut: rules.poomsae_cut,
      // Whether this division chose its own format, or uses the competition's.
      ownFormat: Boolean(setting && setting.format),
      ownCut: setting ? setting.cut : null,
      pinnedDay: setting ? setting.day : null,
      pinnedCourt: setting ? setting.court_pin : null,
      day: place ? place.day : null,
      court: place ? place.court : null,
      locked: Boolean(bouts) || approved.some((e) => e.score !== null) || order.length > 0,
      // The random order entries perform in, for a ranked division or a score round.
      order,
      listDay: setting ? setting.list_day : null,
      listCourt: setting ? setting.list_court : null,
      listLoaded: Boolean(setting && setting.list_loaded_at),
      bracketLoaded: Boolean(setting && setting.bracket_loaded_at),
      // The two poomsae drawn for each stage (null until drawn), and the age group they're drawn from.
      listPoomsae: setting && setting.list_draw ? JSON.parse(setting.list_draw) : null,
      bracketPoomsae: setting && setting.bracket_draw ? JSON.parse(setting.bracket_draw) : null,
      ageGroupId: d.entries[0].age_group_id,
      canOrder: mode !== 'score' && mode !== 'cut' ? false : !approved.some((e) => e.score !== null) && d.entries.every((e) => e.status !== 'pending') && approved.length > 0,
      layout: bouts ? layoutBracket(bouts, { slotHeight: 30, top: 4 }) : null,
      drawProblem: draw && !draw.ok ? draw.error : null,
      medalists: poomsaeMedalists(mode, approved, bouts),
    };
  });
}

// Draws one division's bracket: at random with clubs kept apart, or seeded by
// the score round's ranking. Returns { ok, error? }.
function drawPoomsaeBracket(db, competition, key, rng = secureRandom) {
  return db.transaction(() => {
    const division = poomsaeDivisions(listPoomsaeEntries(db, competition.id), competition, new Map(), loadPoomsaeSettings(db, competition.id)).find((d) => d.key === key);
    if (!division) return { ok: false, error: 'That division was not found.' };
    if (hasPoomsaeBracket(db, competition.id, key)) return { ok: false, error: 'This division already has a bracket.' };
    if (division.pending > 0) return { ok: false, error: 'Approve or reject the pending entries in this division first.' };
    const ranked = division.entries.filter((e) => e.status === 'approved');
    const draw = bracketEntrants(division.rules, ranked);
    if (!draw.ok) return draw;
    const sides = draw.entrants.map((e) => ({ registrationId: e.id, clubId: e.club_id }));
    const rounds = draw.seeded ? roundsFromSlots(seededSlots(sides)) : buildBracket(sides, rng);
    const insert = db.prepare(
      `INSERT INTO poomsae_bouts (competition_id, division_key, round, total_rounds, position, bout_number, blue_entry_id, red_entry_id, is_bye, blue_seed, red_seed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    let number = 0;
    rounds.forEach((bouts, r) => bouts.forEach((bout, position) => {
      insert.run(
        competition.id, key, r + 1, rounds.length, position, bout.isBye ? null : (number += 1),
        bout.blue ? bout.blue.registrationId : null, bout.red ? bout.red.registrationId : null, bout.isBye ? 1 : 0,
        bout.blue && draw.seeded ? bout.blue.seed : null, bout.red && draw.seeded ? bout.red.seed : null
      );
    }));
    db.prepare(
      `INSERT INTO poomsae_divisions (competition_id, division_key, bracket_seq) VALUES (?, ?, ?)
       ON CONFLICT(competition_id, division_key) DO UPDATE SET bracket_seq = excluded.bracket_seq`
    ).run(competition.id, key, nextPoomsaeSeq(db, competition.id));
    applyAllSchedules(db, competition.id);
    return { ok: true, entrants: draw.entrants.length, title: division.title };
  })();
}

// A bracket can be drawn again only while nobody has won a bout in it.
function deletePoomsaeBracket(db, competitionId, key) {
  if (db.prepare('SELECT 1 FROM poomsae_bouts WHERE competition_id = ? AND division_key = ? AND winner_entry_id IS NOT NULL').get(competitionId, key)) {
    return { ok: false, error: 'Clear the bracket results first.' };
  }
  const bouts = 'SELECT id FROM poomsae_bouts WHERE competition_id = ? AND division_key = ?';
  db.prepare(`DELETE FROM poomsae_sheets WHERE bout_id IN (${bouts})`).run(competitionId, key);
  db.prepare(`DELETE FROM poomsae_performances WHERE bout_id IN (${bouts})`).run(competitionId, key);
  const removed = db.prepare('DELETE FROM poomsae_bouts WHERE competition_id = ? AND division_key = ?').run(competitionId, key).changes;
  if (removed === 0) return { ok: false, error: 'That division has no bracket.' };
  applyAllSchedules(db, competitionId);
  return { ok: true };
}

// Gives every drawn bracket its day, court, bout numbers and times, in the order
// the brackets were drawn (see schedulePoomsae). Who meets whom doesn't change.
function nextPoomsaeSeq(db, competitionId) {
  return db.prepare('SELECT COALESCE(MAX(MAX(COALESCE(list_seq, 0), COALESCE(bracket_seq, 0))), 0) + 1 AS n FROM poomsae_divisions WHERE competition_id = ?').get(competitionId).n;
}

// Kyorugi and poomsae share Court 1 and up. On each court each day, the event
// named by competitions.court_order runs first, and the other starts once it has
// finished there, its bout numbers carrying on. These give when each court is
// free of one event: `day:court` to { end (minutes after midnight), count (last bout number) }.
const toMinutes = (time) => { const [hours, mins] = String(time).split(':').map(Number); return hours * 60 + mins; };
// How many courts a poomsae division can be put on: the poomsae courts, or all the shared courts.
const poomsaeCourtCount = (competition) => Math.max(competition.poomsae_courts, hasKyorugi(competition) ? competition.bout_courts : 0);
const sharesCourts = (competition) => hasKyorugi(competition) && hasPoomsae(competition);

function kyorugiCourtEnds(db, competition) {
  return new Map(db.prepare('SELECT day, court, MAX(start_time) AS last, MAX(bout_number) AS count FROM bouts WHERE competition_id = ? AND start_time IS NOT NULL GROUP BY day, court').all(competition.id)
    .map((row) => [`${row.day}:${row.court}`, { end: toMinutes(row.last) + competition.bout_minutes, count: row.count || 0 }]));
}

function poomsaeCourtEnds(db, competition) {
  const rows = [
    ...db.prepare('SELECT day, court, MAX(start_time) AS last, MAX(bout_number) AS count FROM poomsae_bouts WHERE competition_id = ? AND start_time IS NOT NULL GROUP BY day, court').all(competition.id),
    ...db.prepare(
      `SELECT d.list_day AS day, d.list_court AS court, MAX(e.perform_time) AS last FROM poomsae_entries e
       JOIN poomsae_divisions d ON d.competition_id = e.competition_id AND d.division_key = e.event || '-' || e.gender || '-' || e.age_group_id || '-' || e.belt_group_id
       WHERE e.competition_id = ? AND e.perform_time IS NOT NULL AND d.list_court IS NOT NULL GROUP BY d.list_day, d.list_court`
    ).all(competition.id),
  ];
  const ends = new Map();
  rows.forEach((row) => {
    const key = `${row.day}:${row.court}`;
    const was = ends.get(key) || { end: 0, count: 0 };
    ends.set(key, { end: Math.max(was.end, toMinutes(row.last) + competition.poomsae_minutes), count: Math.max(was.count, row.count || 0) });
  });
  return ends;
}

// Times both events again, the one that goes first on the courts before the
// other: on shared courts the second starts where the first ends, its numbers
// carrying on. Each part only rewrites days, courts, numbers and times, so it's
// safe to call after any change to either event.
function applyAllSchedules(db, competitionId) {
  const { court_order: first } = db.prepare('SELECT court_order FROM competitions WHERE id = ?').get(competitionId);
  const kyorugi = () => { if (hasBoutList(db, competitionId)) timeKyorugi(db, competitionId); };
  const poomsae = () => timePoomsae(db, competitionId);
  if (first === 'poomsae') { poomsae(); kyorugi(); } else { kyorugi(); poomsae(); }
}

// Poomsae's part of applyAllSchedules: each bracket and performance list's day,
// court, numbers and times.
function timePoomsae(db, competitionId) {
  const competition = db.prepare('SELECT * FROM competitions WHERE id = ?').get(competitionId);
  const settings = loadPoomsaeSettings(db, competitionId);
  const wholeDay = eventDay(db, competition, 'poomsae');
  // A division's own day, else the whole event's.
  const setting = (key) => { const own = settings.get(key) || {}; return { ...own, day: own.day ?? wholeDay }; };
  const rows = db.prepare('SELECT id, division_key, round, position, is_bye, court FROM poomsae_bouts WHERE competition_id = ? ORDER BY id').all(competitionId);
  const free = competition.court_mode === 'free';
  const units = new Map();
  rows.forEach((row) => {
    if (!units.has(row.division_key)) {
      // Brackets drawn before sequence numbers existed go after the rest, in draw order.
      units.set(row.division_key, { key: row.division_key, seq: setting(row.division_key).bracket_seq ?? 1e9 + row.id, day: setting(row.division_key).day ?? null, court: setting(row.division_key).court_pin ?? null, bouts: [] });
    }
    units.get(row.division_key).bouts.push({ ...row, isBye: row.is_bye === 1 });
  });
  const performers = db
    .prepare("SELECT id, event, gender, age_group_id, belt_group_id FROM poomsae_entries WHERE competition_id = ? AND status = 'approved' AND perform_order IS NOT NULL ORDER BY perform_order")
    .all(competitionId);
  performers.forEach((entry) => {
    const key = poomsaeKey(entry);
    const unit = `list:${key}`;
    if (!units.has(unit)) units.set(unit, { key: unit, division: key, seq: setting(key).list_seq ?? 0, day: setting(key).day ?? null, court: setting(key).court_pin ?? null, list: [] });
    units.get(unit).list.push(`e${entry.id}`);
  });
  const [hours, mins] = competition.poomsae_start.split(':').map(Number);
  const { places, slots } = schedulePoomsae([...units.values()].sort((a, b) => a.seq - b.seq), {
    days: getEventDates(db, competitionId).length,
    courts: competition.poomsae_courts,
    // A chosen court can be any of the shared courts, even past the ones poomsae fills by itself.
    maxCourt: poomsaeCourtCount(competition),
    start: hours * 60 + mins,
    minutes: competition.poomsae_minutes,
    rest: competition.poomsae_rest_minutes,
    startAt: !free && sharesCourts(competition) && competition.court_order === 'kyorugi' ? ((ends) => (day, court) => ends.get(`${day}:${court}`))(kyorugiCourtEnds(db, competition)) : undefined,
  });
  const update = db.prepare('UPDATE poomsae_bouts SET day = ?, court = ?, bout_number = ?, start_time = ? WHERE id = ?');
  const time = db.prepare('UPDATE poomsae_entries SET perform_time = ? WHERE id = ?');
  const listPlace = db.prepare('UPDATE poomsae_divisions SET list_day = ?, list_court = ? WHERE competition_id = ? AND division_key = ?');
  db.transaction(() => {
    rows.forEach((row) => {
      const place = places.get(row.division_key);
      const slot = slots.get(row.id);
      // Courts as they free up: no court until a mat loads the bracket (loadPoomsaeUnit).
      const court = free ? (setting(row.division_key).bracket_loaded_at ? row.court : null) : place.court;
      update.run(place.day, court, slot ? slot.number : null, slot ? formatTime(slot.start) : null, row.id);
    });
    performers.forEach((entry) => time.run(formatTime(slots.get(`e${entry.id}`).start), entry.id));
    units.forEach((unit) => {
      if (!unit.list) return;
      const loaded = setting(unit.division).list_loaded_at;
      listPlace.run(places.get(unit.key).day, free ? (loaded ? setting(unit.division).list_court : null) : places.get(unit.key).court, competitionId, unit.division);
    });
  })();
}

// A random performance order for ranked divisions and score rounds: key, or
// "all" for every division that's ready. Only while a division has no scores.
// A division ordered again keeps its place in the schedule. Returns { ok, error?, titles }.
function generatePoomsaeOrder(db, competition, key, rng = secureRandom) {
  if (competition.status !== 'closed') return { ok: false, error: 'Close registration before making performance lists.' };
  return db.transaction(() => {
    const entries = listPoomsaeEntries(db, competition.id);
    const settings = loadPoomsaeSettings(db, competition.id);
    const divisions = poomsaeDivisions(entries, competition, loadPoomsaeBrackets(db, competition.id, entries), settings);
    const targets = key === 'all' ? divisions.filter((d) => d.canOrder && d.order.length === 0) : divisions.filter((d) => d.key === key);
    if (targets.length === 0) return { ok: false, error: key === 'all' ? 'No divisions are waiting for a performance list.' : 'That division was not found.' };
    const refused = targets.find((d) => !d.canOrder);
    if (refused) {
      return { ok: false, error: refused.mode === 'bracket' ? `${refused.title} goes straight to a bracket.` : `${refused.title} has scores or pending entries, so its order stays.` };
    }
    const order = db.prepare('UPDATE poomsae_entries SET perform_order = ? WHERE id = ?');
    const seq = db.prepare(
      `INSERT INTO poomsae_divisions (competition_id, division_key, list_seq) VALUES (?, ?, ?)
       ON CONFLICT(competition_id, division_key) DO UPDATE SET list_seq = COALESCE(poomsae_divisions.list_seq, excluded.list_seq)`
    );
    targets.forEach((d) => {
      const ids = d.entries.filter((e) => e.status === 'approved').map((e) => e.id);
      for (let i = ids.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rng() * (i + 1));
        [ids[i], ids[j]] = [ids[j], ids[i]];
      }
      ids.forEach((id, i) => order.run(i + 1, id));
      seq.run(competition.id, d.key, nextPoomsaeSeq(db, competition.id));
    });
    applyAllSchedules(db, competition.id);
    return { ok: true, titles: targets.map((d) => d.title) };
  })();
}

// Titled like the kyorugi bout list: "POOMSAE INDIVIDUAL BLACK BELT, Junior (U18), Female".
function boutListTitle(d) {
  const e = d.entries[0];
  return `POOMSAE ${POOMSAE_EVENTS[e.event].label.toUpperCase()} ${e.belt_group.toUpperCase()}, ${e.age_group}, ${POOMSAE_GENDERS[e.gender]}`;
}

// The poomsae "bout list": each performance order and bracket as its own page,
// in running order (day, court, start). clubId keeps only divisions where that
// club has an entry; published keeps only the stages published so far (lists,
// brackets). Pages carry what the PDF and web page both draw.
function poomsaeBoutList(db, competition, { clubId = null, published = false } = {}) {
  const show = published
    ? { list: Boolean(competition.poomsae_published_at), bracket: Boolean(competition.poomsae_brackets_published_at) }
    : { list: true, bracket: true };
  const entries = listPoomsaeEntries(db, competition.id);
  const divisions = poomsaeDivisions(entries, competition, loadPoomsaeBrackets(db, competition.id, entries), loadPoomsaeSettings(db, competition.id));
  const dates = getEventDates(db, competition.id);
  const dayLabel = (day) => (day && dates[day - 1] ? `${day} (${formatDay(dates[day - 1])})` : day ? String(day) : '-');
  const pages = [];
  divisions
    .filter((d) => !clubId || d.entries.some((e) => e.club_id === clubId && e.status === 'approved'))
    .forEach((d) => {
      if (d.order.length > 0) {
        pages.push({
          kind: 'list', key: d.key, title: boutListTitle(d), day: d.listDay, court: d.listCourt, start: d.order[0].perform_time || '',
          meta: [`Day: ${dayLabel(d.listDay)}`, `Court: ${d.listCourt || '-'}`, `Entries: ${d.order.length}`,...(d.listPoomsae ? [`Poomsae: ${d.listPoomsae.join(' · ')}`] : [])],
          performers: d.order.map((e) => ({ id: e.id, name: e.names, club: e.club_label, clubId: e.club_id, time: e.perform_time })),
          dayLabel: dayLabel(d.listDay),
        });
      }
      if (d.bouts) {
        const matches = d.bouts.filter((b) => !b.isBye).length;
        const times = d.bouts.map((b) => b.time).filter(Boolean).sort();
        pages.push({
          kind: 'bracket', key: d.key, title: `${boutListTitle(d)}${d.mode === 'cut' ? ' - FINAL ROUND' : ''}`, day: d.day, court: d.court, start: times[0] || '',
          meta: [`Day: ${dayLabel(d.day)}`, `Court: ${d.court || '-'}`, `Entries: ${d.bouts.filter((b) => b.round === 1).reduce((n, b) => n + (b.blue ? 1 : 0) + (b.red ? 1 : 0), 0)}`, `Bouts: ${matches}`, ...(d.bracketPoomsae ? [`Poomsae: ${d.bracketPoomsae.join(' · ')}`] : [])],
          bouts: d.bouts, matches, layout: d.layout, dayLabel: dayLabel(d.day),
        });
      }
    });
  return pages.filter((p) => show[p.kind]).sort((a, b) => (a.day || 99) - (b.day || 99) || (a.court || 99) - (b.court || 99) || String(a.start).localeCompare(String(b.start)));
}

// Everything on the poomsae courts, in time order: each performer of a
// performance list, and each bracket bout (byes left out). done: scored, or a
// winner recorded. published keeps only the stages coaches can see.
function poomsaeCourtItems(db, competition, { published = false } = {}) {
  const entries = listPoomsaeEntries(db, competition.id);
  const divisions = poomsaeDivisions(entries, competition, loadPoomsaeBrackets(db, competition.id, entries), loadPoomsaeSettings(db, competition.id));
  const showLists = !published || Boolean(competition.poomsae_published_at);
  const showBrackets = !published || Boolean(competition.poomsae_brackets_published_at);
  const items = [];
  divisions.forEach((d) => {
    if (showLists && d.listCourt) {
      d.order.forEach((e) => items.push({
        kind: 'perform', id: e.id, day: d.listDay, court: d.listCourt, time: e.perform_time || '', title: d.title, event: e.event,
        name: e.names, club: e.club_label, clubId: e.club_id, score: e.score, disqualified: e.warnings >= WARNINGS_TO_DISQUALIFY,
        done: e.score !== null || e.warnings >= WARNINGS_TO_DISQUALIFY, place: e.perform_order, of: d.order.length, poomsae: d.listPoomsae,
      }));
    }
    if (showBrackets && d.bouts && d.court) {
      d.bouts.filter((b) => !b.isBye).forEach((b) => items.push({ ...b, kind: 'bout', day: d.day, court: d.court, title: d.title, event: d.entries[0].event, done: Boolean(b.winner), poomsae: d.bracketPoomsae }));
    }
  });
  return items.sort((a, b) => a.day - b.day || a.court - b.court || a.time.localeCompare(b.time) || (a.number || 0) - (b.number || 0));
}

// One poomsae court on one day: what's on now (the first unfinished item that
// can start: a performer always can, a bout once both sides are known), what's
// next, and what finished last.
function poomsaeCourtQueue(db, competition, day, court, options = {}) {
  const items = poomsaeCourtItems(db, competition, options).filter((i) => i.day === day && i.court === court);
  const waiting = items.filter((i) => !i.done);
  const now = waiting.find((i) => i.kind === 'perform' || (i.blue && i.red)) || null;
  return {
    items,
    now,
    blockedBy: !now && waiting.length > 0 ? waiting[0] : null,
    next: waiting.filter((i) => i !== now).slice(0, 3),
    recent: items.filter((i) => i.done).slice(-3).reverse(),
    done: items.length - waiting.length,
  };
}

// The whole bout list as one running order: each kyorugi division and each
// poomsae performance list or bracket, sorted by day, then court (kyorugi courts
// first), then start time. published keeps only what visitors may see; event
// ('kyorugi' or 'poomsae') and clubId (divisions that club is in) narrow it.
// Each part has what its card and the PDF draw, plus anchor and courtLabel.
// The day number of today when it's a day of this competition and something is published,
// for Live courts (the bout screen of that day); 0 otherwise. Cheap when it isn't a competition day.
function liveDayOf(db, competition) {
  if (competition.status !== 'closed') return 0;
  const day = getEventDates(db, competition.id).indexOf(today()) + 1;
  return day > 0 && competitionProgramme(db, competition, { published: true }).length > 0 ? day : 0;
}

function competitionProgramme(db, competition, { published = false, event = null, clubId = null } = {}) {
  const parts = [];
  if (event !== 'poomsae' && hasKyorugi(competition) && (!published || competition.bouts_published_at)) {
    loadBoutList(db, competition.id)
      .filter((d) => !clubId || d.bouts.some((b) => [b.blue, b.red].some((s) => s && s.clubId === clubId)))
      .forEach((d) => {
        const times = d.bouts.map((b) => b.time).filter(Boolean).sort();
        parts.push({
          ...d, kind: 'kyorugi', event: 'Kyorugi', anchor: `kyorugi-${d.key}`, courtOrder: 0,
          courtLabel: competition.court_mode === 'free' ? 'Any court' : d.court ? `Court ${d.court}` : 'No court', start: times[0] || '',
          layout: layoutBracket(d.bouts, { slotHeight: 30, top: 4 }),
        });
      });
  }
  if (event !== 'kyorugi' && hasPoomsae(competition)) {
    poomsaeBoutList(db, competition, { published, clubId }).forEach((p) => parts.push({
      ...p, event: 'Poomsae', anchor: `poomsae-${p.kind}-${p.key}`, courtOrder: 1,
      courtLabel: p.court ? `Court ${p.court}` : 'No court',
    }));
  }
  // Both events share the courts, so a court's kyorugi and poomsae sort by start time.
  return parts.sort((a, b) => (a.day || 99) - (b.day || 99) || (a.court || 99) - (b.court || 99)
    || String(a.start).localeCompare(String(b.start)) || a.courtOrder - b.courtOrder);
}

// Bout calling. A call names bout numbers fromNumber..toNumber on one day, on
// every court (court 0) or one. Bout numbers restart on each court each day, so
// "6 to 10" on every court calls Court 1's 6 to 10, Court 2's 6 to 10 and so on.
const MAX_CALLED = 50;

// Why a bout range can't be called, or null.
function rangeProblem(db, competition, { day, court = 0, fromNumber, toNumber }) {
  if (![day, court, fromNumber, toNumber].every(Number.isInteger) || fromNumber < 1 || toNumber < fromNumber) {
    return 'Enter the first and last bout numbers to call, the last no lower than the first.';
  }
  if (toNumber - fromNumber + 1 > MAX_CALLED) return `Call at most ${MAX_CALLED} bout numbers at once.`;
  if (calledBouts(db, competition, { day, court, from_number: fromNumber, to_number: toNumber }).length === 0) {
    return `There are no bouts numbered ${fromNumber} to ${toNumber} on day ${day}${court ? `, court ${court}` : ''}.`;
  }
  return null;
}

// One press of Call next: a bout range (range: { court, fromNumber, toNumber }), any number of
// poomsae categories (divisions: [{ key, stage }]), or both. Everything is checked first, so it's
// all called or nothing; the calls share one batch (the first call's id), shown as one call.
function recordCalls(db, competition, { day, range = null, divisions = [], userId = null }) {
  if (!range && divisions.length === 0) return { ok: false, error: 'Tick the bouts or at least one poomsae category to call.' };
  if (range) {
    const problem = rangeProblem(db, competition, { day, ...range });
    if (problem) return { ok: false, error: problem };
  }
  const options = divisions.length > 0 ? callablePoomsae(db, competition, day) : [];
  const chosen = [];
  for (const { key, stage } of divisions) {
    const option = options.find((o) => o.key === key && o.stage === stage);
    if (!option) return { ok: false, error: 'Choose a poomsae division on this day.' };
    if (!chosen.includes(option)) chosen.push(option);
  }
  const insert = db.prepare(
    'INSERT INTO bout_calls (competition_id, day, court, from_number, to_number, called_by, division_key, stage, label, batch_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  const calls = [];
  db.transaction(() => {
    let batch = null;
    const add = (court, from, to, key = null, stage = null, label = null) => {
      const id = Number(insert.run(competition.id, day, court, from, to, userId, key, stage, label, batch).lastInsertRowid);
      if (batch === null) {
        batch = id;
        db.prepare('UPDATE bout_calls SET batch_id = ? WHERE id = ?').run(id, id);
      }
      calls.push(db.prepare('SELECT * FROM bout_calls WHERE id = ?').get(id));
    };
    if (range) add(range.court || 0, range.fromNumber, range.toNumber);
    chosen.forEach((o) => add(o.court, 0, 0, o.key, o.stage, o.label));
  })();
  return { ok: true, calls };
}

function recordBoutCall(db, competition, { day, court = 0, fromNumber, toNumber, userId = null }) {
  const result = recordCalls(db, competition, { day, range: { court, fromNumber, toNumber }, userId });
  return result.ok ? { ok: true } : result;
}

// called_at is UTC, as SQLite's datetime('now') gives; shown in the site's time zone.
const callTime = (call) => new Date(`${call.called_at.replace(' ', 'T')}Z`).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
// "bouts 1-4", "bout 3", or with one court "bouts 1-4 on court 2"; no court means
// every court. A poomsae division call reads as its title and stage, with its court.
const callText = (call) => (call.division_key
  ? `poomsae: ${call.label} on court ${call.court}`
  : (call.to_number !== call.from_number ? `bouts ${call.from_number}-${call.to_number}` : `bout ${call.from_number}`) + (call.court ? ` on court ${call.court}` : ''));

// Every numbered bout on the shared courts, kyorugi and poomsae brackets alike,
// so a range call covers both (their numbers carry on from each other on a court).
function numberedBouts(db, competition) {
  const kyorugi = hasKyorugi(competition) ? listBouts(db, competition.id).map((b) => ({ ...b, event: 'Kyorugi' })) : [];
  const poomsae = hasPoomsae(competition)
    ? poomsaeCourtItems(db, competition).filter((i) => i.kind === 'bout' && i.number).map((b) => ({ ...b, event: 'Poomsae' }))
    : [];
  return [...kyorugi, ...poomsae];
}

// The poomsae divisions that can be called on a day: each performance list or
// bracket placed on that day, with its court and first time, in court order.
function callablePoomsae(db, competition, day) {
  if (!hasPoomsae(competition)) return [];
  const entries = listPoomsaeEntries(db, competition.id);
  const options = [];
  poomsaeDivisions(entries, competition, loadPoomsaeBrackets(db, competition.id, entries), loadPoomsaeSettings(db, competition.id))
    .forEach((d) => {
      if (d.order.length > 0 && d.listDay === day && d.listCourt) {
        options.push({ key: d.key, stage: 'list', title: d.title, label: `${d.title} · ${d.mode === 'cut' ? 'score round' : 'performance list'}`, court: d.listCourt, time: d.order[0].perform_time || '' });
      }
      if (d.bouts && d.day === day && d.court) {
        const times = d.bouts.map((b) => b.time).filter(Boolean).sort();
        options.push({ key: d.key, stage: 'bracket', title: d.title, label: `${d.title} · bracket`, court: d.court, time: times[0] || '' });
      }
    });
  return options.sort((a, b) => a.court - b.court || a.time.localeCompare(b.time));
}

// Calls one poomsae division's list or bracket to the warm-up area.
function recordPoomsaeCall(db, competition, { day, key, stage, userId = null }) {
  const result = recordCalls(db, competition, { day, divisions: [{ key, stage }], userId });
  return result.ok ? { ok: true, label: result.calls[0].label, court: result.calls[0].court } : result;
}

// The poomsae categories already called on a day, as "key|stage".
function calledCategories(db, competitionId, day) {
  return new Set(db.prepare('SELECT DISTINCT division_key, stage FROM bout_calls WHERE competition_id = ? AND day = ? AND division_key IS NOT NULL')
    .all(competitionId, day).map((c) => `${c.division_key}|${c.stage}`));
}

// Who a poomsae division call names: its performers in order with their times,
// or the entrants still in its bracket. Null when the division has gone.
function calledDivision(db, competition, call) {
  const entries = listPoomsaeEntries(db, competition.id);
  const d = poomsaeDivisions(entries, competition, loadPoomsaeBrackets(db, competition.id, entries), loadPoomsaeSettings(db, competition.id))
    .find((x) => x.key === call.division_key);
  if (!d) return null;
  if (call.stage === 'list') {
    return { title: d.title, stage: 'list', poomsae: d.listPoomsae, people: d.order.map((e) => ({ order: e.perform_order, name: e.names, club: e.club_label, time: e.perform_time || '', done: e.score !== null })) };
  }
  const sides = (d.bouts || []).filter((b) => b.round === 1).flatMap((b) => [b.blue, b.red]).filter(Boolean);
  return { title: d.title, stage: 'bracket', poomsae: d.bracketPoomsae, people: sides.map((side) => ({ order: null, name: side.name, club: side.club, time: '', done: false })) };
}

// Who a call names, by club: clubId -> [{ name, number, court } or { name, division, court }].
// Only what coaches can already see: kyorugi bouts once the bout list is published,
// poomsae once that stage (performance lists or brackets) is.
function calledByClub(db, competition, call) {
  const clubs = new Map();
  const add = (clubId, item) => { if (clubId) clubs.set(clubId, [...(clubs.get(clubId) || []), item]); };
  if (call.division_key) {
    if (!(call.stage === 'list' ? competition.poomsae_published_at : competition.poomsae_brackets_published_at)) return clubs;
    const entries = listPoomsaeEntries(db, competition.id);
    const d = poomsaeDivisions(entries, competition, loadPoomsaeBrackets(db, competition.id, entries), loadPoomsaeSettings(db, competition.id))
      .find((x) => x.key === call.division_key);
    if (!d) return clubs;
    const people = call.stage === 'list'
      ? d.order.map((e) => ({ name: e.names, clubId: e.club_id }))
      : (d.bouts || []).filter((b) => b.round === 1).flatMap((b) => [b.blue, b.red]).filter(Boolean);
    people.forEach((p) => add(p.clubId, { name: p.name, division: d.title, court: call.court }));
    return clubs;
  }
  calledBouts(db, competition, call).forEach((b) => {
    if (!(b.event === 'Kyorugi' ? competition.bouts_published_at : competition.poomsae_brackets_published_at)) return;
    [b.blue, b.red].filter(Boolean).forEach((side) => add(side.clubId, { name: side.name, number: b.number, court: b.court }));
  });
  return clubs;
}

// The latest calls of one day, newest first.
function listBoutCalls(db, competitionId, day, limit = 10) {
  return db.prepare('SELECT * FROM bout_calls WHERE competition_id = ? AND day = ? ORDER BY id DESC LIMIT ?').all(competitionId, day, limit);
}

// The latest presses of Call next on one day, newest first: each a list of the calls made
// together (a bout range first, then poomsae categories). A call without a batch stands alone.
function listCallBatches(db, competitionId, day, limit = 10) {
  const keys = db.prepare('SELECT COALESCE(batch_id, id) AS k FROM bout_calls WHERE competition_id = ? AND day = ? GROUP BY k ORDER BY k DESC LIMIT ?')
    .all(competitionId, day, limit).map((r) => r.k);
  if (keys.length === 0) return [];
  const rows = db.prepare(`SELECT * FROM bout_calls WHERE competition_id = ? AND day = ? AND COALESCE(batch_id, id) IN (${keys.map(() => '?').join(', ')}) ORDER BY id`)
    .all(competitionId, day, ...keys);
  return keys.map((k) => rows.filter((r) => (r.batch_id || r.id) === k));
}

// The bouts a call names, kyorugi and poomsae, by court then number (byes have
// no number, so never appear). A poomsae division call names no bouts.
function calledBouts(db, competition, call) {
  if (call.division_key) return [];
  return numberedBouts(db, competition)
    .filter((b) => b.day === call.day && (!call.court || b.court === call.court) && b.number >= call.from_number && b.number <= call.to_number)
    .sort((a, b) => a.court - b.court || a.number - b.number);
}

// One club's competitors on the published bout list, for the coach's My club
// view: one row per kyorugi athlete or poomsae entry with its division, day,
// court, what's next (a bout, or a place in the performance order), the drawn
// poomsae and how they stand. Only published stages appear, as on the bout list.
// clubId null gives every club's, for a search by name.
function clubCompetitors(db, competition, clubId, { event = null } = {}) {
  const rows = [];
  if (event !== 'poomsae' && hasKyorugi(competition) && competition.bouts_published_at) {
    clubAthleteSummary(loadBoutList(db, competition.id), clubId).forEach((a) => rows.push({
      name: a.name, club: a.club, event: 'Kyorugi', division: a.title, day: a.day, dayLabel: a.dayLabel,
      court: a.court ? `Court ${a.court}` : '–', next: a.nextNumber ? `Bout ${a.nextNumber}` : '–', time: a.nextTime || '', poomsae: null, status: a.status,
    }));
  }
  const lists = Boolean(competition.poomsae_published_at);
  const brackets = Boolean(competition.poomsae_brackets_published_at);
  if (event !== 'kyorugi' && hasPoomsae(competition) && (lists || brackets)) {
    const entries = listPoomsaeEntries(db, competition.id);
    const dates = getEventDates(db, competition.id);
    const dayLabel = (day) => (day && dates[day - 1] ? `${day} (${formatDay(dates[day - 1])})` : '–');
    poomsaeDivisions(entries, competition, loadPoomsaeBrackets(db, competition.id, entries), loadPoomsaeSettings(db, competition.id)).forEach((d) => {
      d.entries.filter((e) => (clubId === null || e.club_id === clubId) && e.status === 'approved').forEach((e) => {
        const inBracket = brackets && d.bouts && d.bouts.some((b) => [b.blue, b.red].some((side) => side && side.registrationId === e.id));
        const status = entryResult(e, d) || 'Waiting';
        if (inBracket) {
          const next = d.bouts.find((b) => !b.isBye && !b.winner && [b.blue, b.red].some((side) => side && side.registrationId === e.id));
          rows.push({
            name: e.names, club: e.club_label, event: 'Poomsae', division: d.title, day: d.day, dayLabel: dayLabel(d.day),
            court: d.court ? `Court ${d.court}` : '–', next: next ? `Bout ${next.number}` : '–', time: next ? next.time : '', poomsae: d.bracketPoomsae, status,
          });
        } else if (lists && e.perform_order !== null) {
          rows.push({
            name: e.names, club: e.club_label, event: 'Poomsae', division: d.title, day: d.listDay, dayLabel: dayLabel(d.listDay),
            court: d.listCourt ? `Court ${d.listCourt}` : '–', next: e.score === null ? `Performs ${e.perform_order} of ${d.order.length}` : '–',
            time: e.score === null ? e.perform_time || '' : '', poomsae: d.listPoomsae, status,
          });
        }
      });
    });
  }
  return rows.sort((a, b) => (a.day || 99) - (b.day || 99) || String(a.time || '99').localeCompare(String(b.time || '99')) || a.name.localeCompare(b.name));
}

// The competition's final results: every division with its medallists (gold
// decided), and one club medal table for kyorugi and poomsae together.
// published keeps only what visitors may see: the kyorugi bout list once
// published, ranked poomsae once its order is published, poomsae brackets once
// the brackets are. Medallists carry name, club and clubId only.
function competitionResults(db, competition, { published = false, event = null } = {}) {
  const divisions = [];
  if (event !== 'poomsae' && hasKyorugi(competition) && (!published || competition.bouts_published_at)) {
    computeMedals(loadBoutList(db, competition.id)).divisions.forEach((d) => {
      if (!d.gold) return;
      const side = (f) => ({ name: f.name, club: f.club, clubId: f.clubId });
      divisions.push({ event: 'Kyorugi', title: d.title, gold: [side(d.gold)], silver: d.silver ? [side(d.silver)] : [], bronze: d.bronze.map(side) });
    });
  }
  if (event !== 'kyorugi' && hasPoomsae(competition)) {
    const entries = listPoomsaeEntries(db, competition.id);
    const byId = new Map(entries.map((e) => [e.id, { name: e.names, club: e.club_label, clubId: e.club_id }]));
    poomsaeDivisions(entries, competition, loadPoomsaeBrackets(db, competition.id, entries), loadPoomsaeSettings(db, competition.id)).forEach((d) => {
      const visible = d.mode === 'score' ? competition.poomsae_published_at : competition.poomsae_brackets_published_at;
      if ((published && !visible) || d.medalists.gold.length === 0) return;
      const people = (ids) => ids.map((id) => byId.get(id));
      divisions.push({ event: 'Poomsae', title: boutListTitle(d), gold: people(d.medalists.gold), silver: people(d.medalists.silver), bronze: people(d.medalists.bronze) });
    });
  }
  const table = medalTable(divisions.flatMap((d) => ['gold', 'silver', 'bronze'].flatMap((medal) => d[medal].map((m) => ({ clubId: m.clubId, club: m.club, medal })))));
  return { divisions, table };
}

// One competition as a whole, for its Overview page: how far each job has got
// (progress: [{ page, label, done, total }], only the jobs that have started), every
// court's count, what people outside can see, and the medal table.
function competitionOverview(db, competition) {
  const id = competition.id;
  const stats = competitionStats(db, id);
  const closed = competition.status === 'closed';
  const entries = stats.kyorugi.total + stats.poomsae.total;
  const progress = [{ page: 'registrations', label: 'Entries reviewed', done: entries - stats.kyorugi.pending - stats.poomsae.pending, total: entries }];
  if (loadSettings(db).requireDocument) {
    const cards = db.prepare(
      `SELECT COUNT(*) AS total, COUNT(d.checked_at) AS done FROM (
         SELECT fighter_id FROM registrations WHERE competition_id = ? AND status != 'rejected'
         UNION SELECT m.fighter_id FROM poomsae_members m JOIN poomsae_entries e ON e.id = m.entry_id WHERE e.competition_id = ? AND e.status != 'rejected'
       ) a LEFT JOIN fighter_documents d ON d.fighter_id = a.fighter_id`
    ).get(id, id);
    progress.push({ page: 'cards', label: 'Athlete cards checked', ...cards });
  }
  const visible = [];
  const state = (label, made, published) => visible.push({ label, state: published ? 'Published' : made ? 'Hidden' : 'Not made yet', on: Boolean(published) });
  if (hasKyorugi(competition)) {
    const bouts = listBouts(db, id);
    if (closed) {
      const weighed = weighInCounts(db, id);
      progress.push({ page: 'weigh-in', label: 'Athletes weighed in', done: weighed.total - weighed.waiting, total: weighed.total });
      progress.push({ page: 'weigh-in', label: 'Athletes inspected', done: weighed.inspected, total: weighed.total });
      progress.push({ page: 'results', label: 'Kyorugi bouts finished', done: bouts.filter((b) => b.winner || b.noContest).length, total: bouts.length });
    }
    state('Kyorugi bout list', bouts.length > 0, competition.bouts_published_at);
  }
  if (hasPoomsae(competition)) {
    const all = listPoomsaeEntries(db, id);
    const divisions = poomsaeDivisions(all, competition, loadPoomsaeBrackets(db, id, all), loadPoomsaeSettings(db, id)).filter((d) => d.approved > 0);
    if (closed) progress.push({ page: 'results', label: 'Poomsae divisions decided', done: divisions.filter((d) => d.medalists.gold.length > 0).length, total: divisions.length });
    state('Poomsae performance lists', divisions.some((d) => d.order.length > 0), competition.poomsae_published_at);
    state('Poomsae brackets', divisions.some((d) => d.bouts), competition.poomsae_brackets_published_at);
  }
  return {
    stats,
    progress: progress.filter((p) => p.total > 0),
    visible,
    days: closed ? courtList(db, competition) : [],
    medals: { table: closed ? competitionResults(db, competition).table : [] },
  };
}

// Every placing of every decided division, kyorugi and poomsae, for a federation's
// ranking: one row per athlete (a pair or team gives a row each), in division order.
// Rows: { event, division, place, note, first, last, birthYear, gender, club, country }.
// Admin-only: it carries birth years. Undecided divisions are left out.
function competitionPlacings(db, competition) {
  const rows = [];
  const person = db.prepare(
    `SELECT f.first_name, f.last_name, f.gender, f.date_of_birth, c.name AS club, c.country
     FROM fighters f JOIN clubs c ON c.id = f.club_id WHERE f.id = ?`
  );
  const row = (event, division, place, note, fighterId) => {
    const p = person.get(fighterId);
    rows.push({ event, division, place, note, first: p.first_name, last: p.last_name, birthYear: Number(String(p.date_of_birth).slice(0, 4)), gender: p.gender, club: p.club, country: p.country || '' });
  };
  if (hasKyorugi(competition)) {
    const fighterOf = new Map(db.prepare('SELECT id, fighter_id FROM registrations WHERE competition_id = ?').all(competition.id).map((r) => [r.id, r.fighter_id]));
    loadBoutList(db, competition.id).forEach((d) => {
      const placings = bracketPlacings(d);
      if (!placings) return;
      placings.sort(byPlace).forEach((p) => row('Kyorugi', d.title, p.place, p.note, fighterOf.get(p.side.registrationId)));
    });
  }
  if (hasPoomsae(competition)) {
    const entries = listPoomsaeEntries(db, competition.id);
    const byId = new Map(entries.map((e) => [e.id, e]));
    const each = (division, entry, place, note) => entry.athletes.forEach((a) => row('Poomsae', division, place, note, a.id));
    poomsaeDivisions(entries, competition, loadPoomsaeBrackets(db, competition.id, entries), loadPoomsaeSettings(db, competition.id)).forEach((d) => {
      const title = boutListTitle(d);
      const ranked = d.entries.filter((e) => e.status === 'approved');
      if (d.bouts) {
        const placings = bracketPlacings({ bouts: d.bouts });
        if (!placings) return;
        const inBracket = new Set(placings.map((p) => p.side.registrationId));
        placings.sort(byPlace).forEach((p) => each(title, byId.get(p.side.registrationId), p.place, p.note));
        // A score round's entries who didn't make the bracket keep their place in it.
        ranked.filter((e) => !inBracket.has(e.id)).forEach((e) => each(title, e, e.place, e.disqualified ? 'Disqualified' : 'Score round'));
      } else if (d.mode === 'score' && ranked.length > 0 && ranked.every((e) => e.score !== null || e.disqualified)) {
        ranked.forEach((e) => each(title, e, e.place, e.disqualified ? 'Disqualified' : (e.tied ? 'Tied' : '')));
      }
    });
  }
  return rows;
}
const byPlace = (a, b) => (a.place ?? 999) - (b.place ?? 999);

// Removes a division's performance list, while it has no scores.
function clearPoomsaeOrder(db, competition, key) {
  return db.transaction(() => {
    const entries = listPoomsaeEntries(db, competition.id).filter((e) => poomsaeKey(e) === key);
    if (!entries.some((e) => e.perform_order !== null)) return { ok: false, error: 'That division has no performance list.' };
    if (entries.some((e) => e.score !== null)) return { ok: false, error: 'Clear the scores first.' };
    entries.forEach((e) => db.prepare('UPDATE poomsae_entries SET perform_order = NULL, perform_time = NULL WHERE id = ?').run(e.id));
    db.prepare('UPDATE poomsae_divisions SET list_seq = NULL, list_day = NULL, list_court = NULL WHERE competition_id = ? AND division_key = ?').run(competition.id, key);
    applyAllSchedules(db, competition.id);
    return { ok: true, title: poomsaeDivisionTitle(entries[0]) };
  })();
}

// The poomsae courts and timings. Callers validate first. Reschedules every bracket.
function savePoomsaeSchedule(db, competitionId, { courts, start, minutes, rest, judges, courtOrder = null }) {
  db.transaction(() => {
    db.prepare('UPDATE competitions SET poomsae_courts = ?, poomsae_start = ?, poomsae_minutes = ?, poomsae_rest_minutes = ?, poomsae_judges = ?, court_order = COALESCE(?, court_order) WHERE id = ?')
      .run(courts, start, minutes, rest, judges, courtOrder, competitionId);
    applyAllSchedules(db, competitionId);
  })();
}

// The day each poomsae division competes on, from the Bout list's Division
// days: key -> day number, or null for any day. Only divisions with entries are
// changed, and everything is timed again. Returns how many changed.
// courts: key -> court number or null for any court, set the same way (optional).
function savePoomsaeDays(db, competition, days, courts = new Map()) {
  const keys = new Set(listPoomsaeEntries(db, competition.id).filter((e) => e.status !== 'rejected').map(poomsaeKey));
  const count = getEventDates(db, competition.id).length;
  const now = loadPoomsaeSettings(db, competition.id);
  let changed = 0;
  const save = db.prepare(
    `INSERT INTO poomsae_divisions (competition_id, division_key, day) VALUES (?, ?, ?)
     ON CONFLICT (competition_id, division_key) DO UPDATE SET day = excluded.day`
  );
  const courtLimit = poomsaeCourtCount(competition);
  const saveCourt = db.prepare(
    `INSERT INTO poomsae_divisions (competition_id, division_key, court_pin) VALUES (?, ?, ?)
     ON CONFLICT (competition_id, division_key) DO UPDATE SET court_pin = excluded.court_pin`
  );
  db.transaction(() => {
    days.forEach((day, key) => {
      if (!keys.has(key) || (day !== null && !(Number.isInteger(day) && day >= 1 && day <= count))) return;
      if (((now.get(key) || {}).day ?? null) === day) return;
      save.run(competition.id, key, day);
      changed += 1;
    });
    courts.forEach((court, key) => {
      if (!keys.has(key) || (court !== null && !(Number.isInteger(court) && court >= 1 && court <= courtLimit))) return;
      if (((now.get(key) || {}).court_pin ?? null) === court) return;
      saveCourt.run(competition.id, key, court);
      changed += 1;
    });
    if (changed > 0) applyAllSchedules(db, competition.id);
  })();
  return changed;
}

// The day a whole event is on (competitions.kyorugi_day / poomsae_day), or null to
// spread its divisions across the days. A day past the competition's last is ignored.
function eventDay(db, competition, event) {
  const day = competition[`${event}_day`];
  return Number.isInteger(day) && day >= 1 && day <= getEventDates(db, competition.id).length ? day : null;
}

// What the Draw and schedule card's day choice shows: 'custom' once any division
// has its own day, else the event's day, or '' for spread across the days.
function eventDayChoice(db, competition, event) {
  const own = event === 'kyorugi'
    ? db.prepare('SELECT 1 FROM division_days WHERE competition_id = ? LIMIT 1').get(competition.id)
    : db.prepare('SELECT 1 FROM poomsae_divisions WHERE competition_id = ? AND day IS NOT NULL LIMIT 1').get(competition.id);
  return own ? 'custom' : eventDay(db, competition, event) || '';
}

// The day choice from a form: { keep } for 'custom' or a form without one,
// { day } (null = spread across the days), or { error }.
function readEventDay(db, competition, value) {
  if (value === undefined || value === 'custom') return { keep: true };
  if (value === '') return { day: null };
  const day = Number(value);
  return Number.isInteger(day) && day >= 1 && day <= getEventDates(db, competition.id).length
    ? { day } : { error: 'Choose one of the competition days.' };
}

// Puts a whole event on one day (or spreads it, with null): every division's own day
// is cleared. The caller times everything again.
function saveEventDay(db, competitionId, event, day) {
  db.transaction(() => {
    if (event === 'kyorugi') {
      db.prepare('UPDATE competitions SET kyorugi_day = ? WHERE id = ?').run(day, competitionId);
      db.prepare('DELETE FROM division_days WHERE competition_id = ?').run(competitionId);
    } else {
      db.prepare('UPDATE competitions SET poomsae_day = ? WHERE id = ?').run(day, competitionId);
      db.prepare('UPDATE poomsae_divisions SET day = NULL WHERE competition_id = ?').run(competitionId);
    }
  })();
}

// One division's own format, cut and day (null keeps the competition's, or an
// automatic day). The format and cut stay as they are once the division has
// scores or a bracket; the day can change any time. Returns { ok, error?, kept }.
function savePoomsaeDivision(db, competition, key, choice) {
  const entries = listPoomsaeEntries(db, competition.id);
  const settings = loadPoomsaeSettings(db, competition.id);
  const division = poomsaeDivisions(entries, competition, loadPoomsaeBrackets(db, competition.id, entries), settings).find((d) => d.key === key);
  if (!division) return { ok: false, error: 'That division was not found.' };
  const current = settings.get(key) || { format: null, cut: null };
  const kept = division.locked && (choice.format !== current.format || choice.cut !== current.cut);
  const { format, cut } = division.locked ? current : choice;
  const { day } = choice;
  db.transaction(() => {
    db.prepare(
      `INSERT INTO poomsae_divisions (competition_id, division_key, format, cut, day) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(competition_id, division_key) DO UPDATE SET format = excluded.format, cut = excluded.cut, day = excluded.day`
    ).run(competition.id, key, format, cut, day);
    applyAllSchedules(db, competition.id);
  })();
  return { ok: true, title: division.title, kept, format, cut, day };
}

function nextPoomsaeBout(db, bout) {
  const next = db
    .prepare('SELECT * FROM poomsae_bouts WHERE competition_id = ? AND division_key = ? AND round = ? AND position = ?')
    .get(bout.competition_id, bout.division_key, bout.round + 1, Math.floor(bout.position / 2));
  return { next, column: bout.position % 2 === 0 ? 'blue_entry_id' : 'red_entry_id' };
}

// Records a bracket winner ('blue' or 'red', or null to clear) and moves them on,
// as kyorugi results do. A result can't change once the next bout has one.
function recordPoomsaeBout(db, competitionId, boutId, side, winType = null) {
  return db.transaction(() => {
    const bout = db.prepare('SELECT * FROM poomsae_bouts WHERE id = ? AND competition_id = ?').get(boutId, competitionId);
    if (!bout || bout.is_bye) return { ok: false, error: 'That bout was not found.' };
    const { next, column } = nextPoomsaeBout(db, bout);
    if (next && next.winner_entry_id) return { ok: false, error: `Clear the result of Bout ${next.bout_number} first, because it depends on this one.` };
    if (side === null) {
      if (!bout.winner_entry_id) return { ok: false, error: 'That bout has no result.' };
      db.prepare('UPDATE poomsae_bouts SET winner_entry_id = NULL, win_type = NULL WHERE id = ?').run(bout.id);
      if (next) db.prepare(`UPDATE poomsae_bouts SET ${column} = NULL WHERE id = ?`).run(next.id);
      return { ok: true };
    }
    if (!bout.blue_entry_id || !bout.red_entry_id) return { ok: false, error: 'Both sides must be known before recording this bout.' };
    const winner = side === 'blue' ? bout.blue_entry_id : side === 'red' ? bout.red_entry_id : null;
    if (!winner) return { ok: false, error: 'Choose a winner.' };
    db.prepare('UPDATE poomsae_bouts SET winner_entry_id = ?, win_type = ? WHERE id = ?').run(winner, POOMSAE_WIN_TYPES[winType] ? winType : null, bout.id);
    if (next) db.prepare(`UPDATE poomsae_bouts SET ${column} = ? WHERE id = ?`).run(winner, next.id);
    return { ok: true, key: bout.division_key, number: bout.bout_number };
  })();
}

const REGISTRATION_SELECT = `
  SELECT r.*, f.first_name, f.last_name, f.gender, f.date_of_birth, f.belt_rank,
         c.name AS club_name, c.country AS club_country, a.name AS age_group, a.min_age,
         b.name AS belt_group, b.min_rank, w.label AS weight_class, w.max_kg,
         ew.label AS entered_weight_class,
         (SELECT d.doc_type FROM fighter_documents d WHERE d.fighter_id = r.fighter_id) AS document_type,
         (SELECT d.checked_at FROM fighter_documents d WHERE d.fighter_id = r.fighter_id) AS card_checked_at,
         (SELECT u.full_name FROM fighter_documents d JOIN users u ON u.id = d.checked_by WHERE d.fighter_id = r.fighter_id) AS card_checked_by,
         (SELECT p.uploaded_at FROM fighter_photos p WHERE p.fighter_id = r.fighter_id) AS photo_at
  FROM registrations r
  JOIN fighters f ON f.id = r.fighter_id
  JOIN clubs c ON c.id = r.club_id
  JOIN age_groups a ON a.id = r.age_group_id
  JOIN belt_groups b ON b.id = r.belt_group_id
  JOIN weight_classes w ON w.id = r.weight_class_id
  LEFT JOIN weight_classes ew ON ew.id = r.entered_weight_class_id`;

const DIVISION_ORDER = `a.min_age, f.gender DESC, b.min_rank, w.max_kg IS NULL, w.max_kg, f.last_name, f.first_name`;

function hasBoutList(db, competitionId) {
  return Boolean(db.prepare('SELECT 1 FROM bouts WHERE competition_id = ? LIMIT 1').get(competitionId));
}

function deleteBoutList(db, competitionId) {
  db.prepare('DELETE FROM bouts WHERE competition_id = ?').run(competitionId);
  // Poomsae no longer waits for kyorugi on the shared courts.
  applyAllSchedules(db, competitionId);
}

function secureRandom() {
  return crypto.randomInt(0, 2 ** 32) / 2 ** 32;
}

function divisionKey(row) {
  return [row.gender, row.age_group_id, row.belt_group_id, row.weight_class_id].join('-');
}

// Pinned days by division key. Days beyond the competition's dates are ignored.
function loadDivisionDays(db, competitionId) {
  const days = getEventDates(db, competitionId).length;
  return new Map(
    db
      .prepare('SELECT * FROM division_days WHERE competition_id = ?')
      .all(competitionId)
      .filter((row) => row.day >= 1 && row.day <= days)
      .map((row) => [divisionKey(row), row.day])
  );
}

// Courts chosen per division, by division key. Courts beyond the competition's are ignored.
function loadDivisionCourts(db, competitionId) {
  const courts = db.prepare('SELECT bout_courts FROM competitions WHERE id = ?').get(competitionId).bout_courts;
  return new Map(db.prepare('SELECT * FROM division_courts WHERE competition_id = ?').all(competitionId)
    .filter((row) => row.court >= 1 && row.court <= courts)
    .map((row) => [divisionKey(row), row.court]));
}

// Puts divisions on chosen courts, like saveDivisionDays. `choices` maps division
// key to a court number, or to null/blank for Auto. Returns how many are chosen.
function saveDivisionCourts(db, competitionId, choices) {
  const courts = db.prepare('SELECT bout_courts FROM competitions WHERE id = ?').get(competitionId).bout_courts;
  const known = new Map(db.prepare('SELECT DISTINCT gender, age_group_id, belt_group_id, weight_class_id FROM bouts WHERE competition_id = ?')
    .all(competitionId).map((row) => [divisionKey(row), row]));
  const remove = db.prepare('DELETE FROM division_courts WHERE competition_id = ? AND gender = ? AND age_group_id = ? AND belt_group_id = ? AND weight_class_id = ?');
  const insert = db.prepare('INSERT INTO division_courts (competition_id, gender, age_group_id, belt_group_id, weight_class_id, court) VALUES (?, ?, ?, ?, ?, ?)');
  let chosen = 0;
  db.transaction(() => {
    Object.entries(choices).forEach(([key, value]) => {
      const division = known.get(key);
      if (!division) return;
      const ids = [competitionId, division.gender, division.age_group_id, division.belt_group_id, division.weight_class_id];
      remove.run(...ids);
      const court = Number(value);
      if (value !== null && value !== '' && Number.isInteger(court) && court >= 1 && court <= courts) {
        insert.run(...ids, court);
        chosen += 1;
      }
    });
  })();
  return chosen;
}

// Pins divisions to days. `choices` maps division key to a day number, or to
// null for automatic. Keys that aren't divisions in the bout list are ignored.
function saveDivisionDays(db, competitionId, choices) {
  const days = getEventDates(db, competitionId).length;
  const known = new Map(
    db
      .prepare('SELECT DISTINCT gender, age_group_id, belt_group_id, weight_class_id FROM bouts WHERE competition_id = ?')
      .all(competitionId)
      .map((row) => [divisionKey(row), row])
  );
  const remove = db.prepare(
    'DELETE FROM division_days WHERE competition_id = ? AND gender = ? AND age_group_id = ? AND belt_group_id = ? AND weight_class_id = ?'
  );
  const insert = db.prepare(
    `INSERT INTO division_days (competition_id, gender, age_group_id, belt_group_id, weight_class_id, day)
     VALUES (?, ?, ?, ?, ?, ?)`
  );
  let pinned = 0;
  db.transaction(() => {
    Object.entries(choices).forEach(([key, value]) => {
      const division = known.get(key);
      if (!division) return;
      const ids = [competitionId, division.gender, division.age_group_id, division.belt_group_id, division.weight_class_id];
      remove.run(...ids);
      const day = Number(value);
      if (value !== null && value !== '' && Number.isInteger(day) && day >= 1 && day <= days) {
        insert.run(...ids, day);
        pinned += 1;
      }
    });
  })();
  return pinned;
}

// Sets each division's day and court, then numbers and times its bouts, keeping
// each fighter's rest between bouts. Numbering restarts for each court on each
// day. Doesn't change who fights whom. Kyorugi's part of applyAllSchedules.
function timeKyorugi(db, competitionId) {
  const competition = db.prepare('SELECT * FROM competitions WHERE id = ?').get(competitionId);
  const rows = db
    .prepare(
      `SELECT bt.id, bt.gender, bt.age_group_id, bt.belt_group_id, bt.weight_class_id, bt.is_bye, bt.round, bt.position
       FROM bouts bt
       JOIN age_groups a ON a.id = bt.age_group_id
       JOIN belt_groups bg ON bg.id = bt.belt_group_id
       JOIN weight_classes w ON w.id = bt.weight_class_id
       WHERE bt.competition_id = ?
       ORDER BY a.min_age, bt.gender DESC, bg.min_rank, w.max_kg IS NULL, w.max_kg, bt.round, bt.position`
    )
    .all(competitionId);

  const divisions = new Map();
  rows.forEach((row) => {
    const key = divisionKey(row);
    divisions.set(key, [...(divisions.get(key) || []), { ...row, isBye: row.is_bye === 1 }]);
  });

  const keys = [...divisions.keys()];
  const list = [...divisions.values()];
  const pinned = loadDivisionDays(db, competitionId);
  // Divisions without their own day follow the whole event's, if it has one.
  const wholeDay = eventDay(db, competition, 'kyorugi');
  const chosenCourts = loadDivisionCourts(db, competitionId);
  const places = assignCourts(
    list.map((bouts) => bouts.filter((b) => !b.isBye).length),
    {
      courts: competition.bout_courts,
      days: getEventDates(db, competitionId).length,
      fixedDays: keys.map((key) => pinned.get(key) ?? wholeDay),
      fixedCourts: keys.map((key) => chosenCourts.get(key) ?? null),
    }
  );
  const [startHours, startMinutes] = competition.bout_start.split(':').map(Number);
  const options = { start: startHours * 60 + startMinutes, minutes: competition.bout_minutes, rest: competition.bout_rest_minutes };

  const courts = new Map();
  list.forEach((bouts, i) => {
    const { day, court } = places[i];
    if (court === null) return;
    const key = `${day}:${court}`;
    courts.set(key, [...(courts.get(key) || []), bouts]);
  });
  const times = new Map();
  const free = competition.court_mode === 'free';
  if (free) {
    // Courts as they free up: one running order per day, numbered from 1, with an
    // estimated time as if every court works through it side by side. No court until
    // a mat loads the bout (loadBout).
    const days = new Map();
    list.forEach((bouts, i) => days.set(places[i].day, [...(days.get(places[i].day) || []), bouts]));
    days.forEach((dayDivisions) => {
      scheduleCourt(dayDivisions, options).forEach((slot, id) => times.set(id, {
        number: slot.number,
        start: options.start + Math.floor((slot.number - 1) / Math.max(1, competition.bout_courts)) * competition.bout_minutes,
      }));
    });
  } else {
    // Poomsae first on shared courts: each court's kyorugi starts when its poomsae ends, numbers carrying on.
    const taken = sharesCourts(competition) && competition.court_order === 'poomsae' ? poomsaeCourtEnds(db, competition) : new Map();
    courts.forEach((courtDivisions, key) => {
      const before = taken.get(key);
      const start = before ? Math.max(options.start, before.end) : options.start;
      scheduleCourt(courtDivisions, { ...options, start }).forEach((slot, id) => times.set(id, before ? { ...slot, number: slot.number + before.count } : slot));
    });
  }

  // A bout a mat has loaded keeps its court.
  const update = db.prepare('UPDATE bouts SET day = ?, court = CASE WHEN loaded_at IS NULL THEN ? ELSE court END, bout_number = ?, start_time = ? WHERE id = ?');
  db.transaction(() => {
    list.forEach((bouts, i) => {
      const { day, court } = places[i];
      bouts.forEach((bout) => {
        const slot = times.get(bout.id);
        update.run(day, free ? null : court, slot ? slot.number : null, slot ? formatTime(slot.start) : null, bout.id);
      });
    });
  })();
}

// Courts as they free up: a mat loads a kyorugi bout onto its court, the bout from a
// scanned TA sheet (boutId) or, without one, the first ready bout of the day in running
// order. Ready is the TA sheet rule (taSheetBouts): both athletes known, made weight and
// inspected, not yet fought. A court runs one bout at a time, and a bout one court.
// Returns { ok, error?, bout }.
function loadBout(db, competition, { day, court, boutId = null }) {
  if (competition.court_mode !== 'free') return { ok: false, error: 'This competition gives each bout its court in the draw.' };
  if (competition.status !== 'closed') return { ok: false, error: 'Close registration first.' };
  if (!Number.isInteger(court) || court < 1 || court > competition.bout_courts) return { ok: false, error: 'There is no such court.' };
  return db.transaction(() => {
    const busy = courtBusyWith(db, competition, day, court);
    if (busy) return { ok: false, error: `Court ${court} is still running ${busy}. Record its result or put it back first.` };
    if (boutId !== null) {
      const bout = db.prepare('SELECT * FROM bouts WHERE id = ? AND competition_id = ?').get(boutId, competition.id);
      if (!bout) return { ok: false, error: 'That TA sheet isn\'t for a bout in this competition.' };
      if (bout.winner_registration_id || bout.no_contest) return { ok: false, error: `Bout ${bout.bout_number} already has a result.` };
      if (bout.loaded_at) return { ok: false, error: `Bout ${bout.bout_number} is already on Court ${bout.court}.` };
      if (bout.day !== day) return { ok: false, error: `Bout ${bout.bout_number} is on day ${bout.day}, not today's mat.` };
    }
    const ready = taSheetBouts(db, competition).filter((b) => b.day === day && !b.loaded && (boutId === null || b.id === boutId))
      .sort((a, b) => a.bout_number - b.bout_number);
    if (ready.length === 0) {
      return { ok: false, error: boutId === null ? 'No bout is ready yet: both athletes must have made weight and passed inspection.' : 'That bout isn\'t ready: both athletes must be known, have made weight and passed inspection.' };
    }
    db.prepare("UPDATE bouts SET court = ?, loaded_at = datetime('now') WHERE id = ?").run(court, ready[0].id);
    return { ok: true, bout: ready[0] };
  })();
}

// Courts as they free up, poomsae: each division's performance list and bracket is a
// unit ('list:KEY' or 'bracket:KEY') loaded onto a court as a whole. In estimated time
// order: { id, stage, key, title, day, court, loaded, started, done, time, poomsae,
// order (performers) or bouts }.
function poomsaeUnits(db, competition) {
  const entries = listPoomsaeEntries(db, competition.id);
  const divisions = poomsaeDivisions(entries, competition, loadPoomsaeBrackets(db, competition.id, entries), loadPoomsaeSettings(db, competition.id));
  const units = [];
  divisions.forEach((d) => {
    if (d.order.length > 0) {
      units.push({
        id: `list:${d.key}`, stage: 'list', key: d.key, title: d.title, day: d.listDay, court: d.listLoaded ? d.listCourt : null, loaded: d.listLoaded,
        started: d.order.some((e) => e.score !== null), done: d.order.every((e) => e.score !== null || e.disqualified),
        time: d.order[0].perform_time || '', poomsae: d.listPoomsae, order: d.order,
      });
    }
    if (d.bouts) {
      const real = d.bouts.filter((b) => !b.isBye);
      units.push({
        id: `bracket:${d.key}`, stage: 'bracket', key: d.key, title: d.title, day: d.day, court: d.bracketLoaded ? d.court : null, loaded: d.bracketLoaded,
        started: real.some((b) => b.winner), done: real.every((b) => b.winner),
        time: (real.find((b) => b.time) || {}).time || '', poomsae: d.bracketPoomsae, bouts: real,
      });
    }
  });
  return units.sort((a, b) => (a.day || 0) - (b.day || 0) || a.time.localeCompare(b.time));
}

// Whether a court is running something on a day: a loaded kyorugi bout without a
// result, or a loaded poomsae unit not finished. Returns its name, or null.
function courtBusyWith(db, competition, day, court) {
  const bout = db.prepare(
    'SELECT bout_number FROM bouts WHERE competition_id = ? AND day = ? AND court = ? AND loaded_at IS NOT NULL AND winner_registration_id IS NULL AND no_contest = 0'
  ).get(competition.id, day, court);
  if (bout) return `Bout ${bout.bout_number}`;
  if (!hasPoomsae(competition)) return null;
  const unit = poomsaeUnits(db, competition).find((u) => u.loaded && u.day === day && u.court === court && !u.done);
  return unit ? `${unit.title} (${unit.stage === 'list' ? 'performance list' : 'bracket'})` : null;
}

// Loads a poomsae unit onto a court: the one named (a scanned division sheet), the
// one an athlete is in (a scanned athlete card, fighterId), or the next waiting.
// Returns { ok, error?, unit }.
function loadPoomsaeUnit(db, competition, { day, court, unitId = null, fighterId = null }) {
  if (competition.court_mode !== 'free') return { ok: false, error: 'This competition gives each division its court in the draw.' };
  if (competition.status !== 'closed') return { ok: false, error: 'Close registration first.' };
  if (!Number.isInteger(court) || court < 1 || court > poomsaeCourtCount(competition)) return { ok: false, error: 'There is no such court.' };
  return db.transaction(() => {
    const busy = courtBusyWith(db, competition, day, court);
    if (busy) return { ok: false, error: `Court ${court} is still running ${busy}. Finish it or put it back first.` };
    const units = poomsaeUnits(db, competition).filter((u) => u.day === day || u.day === null);
    let unit;
    if (unitId) {
      unit = units.find((u) => u.id === unitId);
      if (!unit) return { ok: false, error: 'That division sheet isn\'t for a division running today.' };
    } else if (fighterId) {
      const keys = new Set(db.prepare('SELECT e.event, e.gender, e.age_group_id, e.belt_group_id FROM poomsae_members m JOIN poomsae_entries e ON e.id = m.entry_id WHERE m.fighter_id = ? AND e.competition_id = ?')
        .all(fighterId, competition.id).map(poomsaeKey));
      unit = units.find((u) => keys.has(u.key) && !u.done && !u.loaded);
      if (!unit) return { ok: false, error: 'That athlete has no poomsae division waiting for a court today.' };
    } else {
      unit = units.find((u) => !u.done && !u.loaded);
      if (!unit) return { ok: false, error: 'No poomsae division is waiting for a court.' };
    }
    if (unit.done) return { ok: false, error: `${unit.title} is finished.` };
    if (unit.loaded) return { ok: false, error: `${unit.title} is already on Court ${unit.court}.` };
    db.prepare(
      `INSERT INTO poomsae_divisions (competition_id, division_key, ${unit.stage}_loaded_at) VALUES (?, ?, datetime('now'))
       ON CONFLICT (competition_id, division_key) DO UPDATE SET ${unit.stage}_loaded_at = excluded.${unit.stage}_loaded_at`
    ).run(competition.id, unit.key);
    if (unit.stage === 'list') db.prepare('UPDATE poomsae_divisions SET list_court = ? WHERE competition_id = ? AND division_key = ?').run(court, competition.id, unit.key);
    else db.prepare('UPDATE poomsae_bouts SET court = ? WHERE competition_id = ? AND division_key = ?').run(court, competition.id, unit.key);
    return { ok: true, unit: { ...unit, court } };
  })();
}

// Puts a loaded poomsae unit back to wait for any court, while nothing in it is scored.
function unloadPoomsaeUnit(db, competition, unitId) {
  const unit = poomsaeUnits(db, competition).find((u) => u.id === unitId);
  if (!unit || !unit.loaded) return { ok: false, error: 'That division isn\'t on a court.' };
  if (unit.started) return { ok: false, error: `${unit.title} has scores or results already.` };
  db.transaction(() => {
    db.prepare(`UPDATE poomsae_divisions SET ${unit.stage}_loaded_at = NULL${unit.stage === 'list' ? ', list_court = NULL' : ''} WHERE competition_id = ? AND division_key = ?`).run(competition.id, unit.key);
    if (unit.stage === 'bracket') db.prepare('UPDATE poomsae_bouts SET court = NULL WHERE competition_id = ? AND division_key = ?').run(competition.id, unit.key);
  })();
  return { ok: true, unit };
}

// Puts a loaded bout back to wait for any court, while it has no result.
function unloadBout(db, competition, boutId) {
  const bout = db.prepare('SELECT * FROM bouts WHERE id = ? AND competition_id = ?').get(boutId, competition.id);
  if (!bout || !bout.loaded_at) return { ok: false, error: 'That bout isn\'t on a court.' };
  if (bout.winner_registration_id || bout.no_contest) return { ok: false, error: `Bout ${bout.bout_number} already has a result.` };
  db.prepare('UPDATE bouts SET court = NULL, loaded_at = NULL WHERE id = ?').run(bout.id);
  return { ok: true, bout };
}

// Athletes who didn't turn up or were disqualified at weigh-in aren't drawn.
const DRAWN = "r.status = 'approved' AND (r.weigh_status IS NULL OR r.weigh_status = 'passed') AND r.withdrawn_at IS NULL";

// Approved athletes and their weigh-in result, in division order.
// The weigh-in after the draw: each athlete's first bout (a bye counts), so everyone
// is on one row beside their first opponent. In running order; a bye sorts by the bout
// its athlete waits for (next). { id, number, time, court, day, blue, red, bye, next }.
function weighInBouts(db, competitionId) {
  const pairs = [];
  loadBoutList(db, competitionId).forEach((division) => {
    const seen = new Set();
    [...division.bouts].sort((a, b) => a.round - b.round || a.position - b.position).forEach((b) => {
      const fresh = [b.blue, b.red].filter((s) => s && !seen.has(s.registrationId));
      if (fresh.length === 0) return;
      fresh.forEach((s) => seen.add(s.registrationId));
      const next = b.isBye ? division.bouts.find((n) => n.round === b.round + 1 && n.position === Math.ceil(b.position / 2)) : null;
      pairs.push({
        // A bye goes by the court of the bout it leads to.
        id: b.id, number: b.number, time: b.time, court: (next || b).court, day: division.day, bye: b.isBye, next: next ? next.number : null,
        blue: b.blue ? b.blue.registrationId : null, red: b.red ? b.red.registrationId : null,
      });
    });
  });
  const order = (p) => (p.bye ? p.next : p.number) || 1e9;
  return pairs.sort((a, b) => a.day - b.day || order(a) - order(b) || a.bye - b.bye);
}

function listWeighIns(db, competitionId) {
  return db
    .prepare(
      `${REGISTRATION_SELECT} WHERE r.competition_id = ? AND r.status = 'approved' ORDER BY ${DIVISION_ORDER}`
    )
    .all(competitionId);
}

// Kyorugi bouts whose TA sheet (the officials' scoring sheet) can be printed: both
// athletes known, both made weight and passed inspection, neither withdrawn, and the
// bout still to fight (not a bye, walkover or no contest). Later rounds become ready
// once earlier results decide who fights, as their athletes were weighed already.
// In running order, each with what the sheet needs.
function taSheetBouts(db, competition, { boutIds = null } = {}) {
  const dates = getEventDates(db, competition.id);
  const ready = (alias) => `${alias}.weigh_status = 'passed' AND ${alias}.inspected_at IS NOT NULL AND ${alias}.withdrawn_at IS NULL`;
  return db
    .prepare(
      `SELECT b.id, b.day, b.court, b.bout_number, b.start_time, b.ta_printed_at, b.gender, b.loaded_at IS NOT NULL AS loaded,
         a.name AS age_group, w.label AS weight_class, w.hit_level, w.pss_size,
         fb.first_name AS blue_first, fb.last_name AS blue_last, cb.name AS blue_club, cb.country AS blue_country,
         fr.first_name AS red_first, fr.last_name AS red_last, cr.name AS red_club, cr.country AS red_country,
         b.blue_registration_id, b.red_registration_id
       FROM bouts b
       JOIN age_groups a ON a.id = b.age_group_id
       JOIN weight_classes w ON w.id = b.weight_class_id
       JOIN registrations rb ON rb.id = b.blue_registration_id AND ${ready('rb')}
       JOIN registrations rr ON rr.id = b.red_registration_id AND ${ready('rr')}
       JOIN fighters fb ON fb.id = rb.fighter_id JOIN clubs cb ON cb.id = rb.club_id
       JOIN fighters fr ON fr.id = rr.fighter_id JOIN clubs cr ON cr.id = rr.club_id
       WHERE b.competition_id = ? AND b.is_bye = 0 AND b.walkover = 0 AND b.no_contest = 0
         AND b.winner_registration_id IS NULL AND b.bout_number IS NOT NULL
       ORDER BY b.day, b.court, b.bout_number`
    )
    .all(competition.id)
    .filter((b) => !boutIds || boutIds.includes(b.id))
    .map((b) => ({
      ...b,
      date: dates[b.day - 1] || null,
      division: `${b.age_group} · ${GENDERS[b.gender]}`,
      // WT style: surname in capitals, then the first name.
      blue: `${String(b.blue_last).toUpperCase()} ${b.blue_first}`,
      red: `${String(b.red_last).toUpperCase()} ${b.red_first}`,
      // The sheet's NOC box: the club, with its country code when it has one.
      blueNoc: b.blue_country ? `${b.blue_club} (${b.blue_country})` : b.blue_club,
      redNoc: b.red_country ? `${b.red_club} (${b.red_country})` : b.red_club,
    }));
}

// Marks bouts' TA sheets printed now (a reprint moves the time on).
function markTaSheetsPrinted(db, competitionId, boutIds) {
  const mark = db.prepare("UPDATE bouts SET ta_printed_at = datetime('now') WHERE id = ? AND competition_id = ?");
  db.transaction(() => boutIds.forEach((id) => mark.run(id, competitionId)))();
}

// Ticks (or, with inspected false, clears) that an approved athlete passed
// inspection at the weigh-in. Like the weigh-in, only once registration has closed.
function recordInspection(db, competition, registrationId, inspected) {
  if (competition.status !== 'closed') return { ok: false, error: 'Close registration before the inspection.' };
  const result = db
    .prepare(`UPDATE registrations SET inspected_at = ${inspected ? "datetime('now')" : 'NULL'}
              WHERE id = ? AND competition_id = ? AND status = 'approved'`)
    .run(registrationId, competition.id);
  return result.changes > 0 ? { ok: true } : { ok: false, error: 'That athlete is not on this weigh-in.' };
}

function weighInCounts(db, competitionId) {
  const counts = { waiting: 0, passed: 0, moved: 0, no_show: 0, disqualified: 0, total: 0, inspected: 0 };
  db.prepare("SELECT weigh_status, entered_weight_class_id, inspected_at FROM registrations WHERE competition_id = ? AND status = 'approved'")
    .all(competitionId)
    .forEach((r) => {
      counts.total += 1;
      if (!r.weigh_status) counts.waiting += 1;
      else counts[r.weigh_status] += 1;
      if (r.entered_weight_class_id) counts.moved += 1;
      if (r.inspected_at) counts.inspected += 1;
    });
  return counts;
}

// The weight classes an approved registration could move between: same
// competition, age group and gender.
function classesForRegistration(db, registration) {
  return db
    .prepare(
      `SELECT w.* FROM weight_classes w
       WHERE w.competition_id = ? AND w.age_group_id = ? AND w.gender = (SELECT gender FROM fighters WHERE id = ?)
       ORDER BY w.max_kg IS NULL, w.max_kg`
    )
    .all(registration.competition_id, registration.age_group_id, registration.fighter_id);
}

// Records one weigh-in step for an approved registration. Actions:
// check (weightKg): marks it passed if the weight makes the entered class,
//   otherwise changes nothing and returns the class it fits instead.
// move (weightClassId): moves to another class of the same age group and gender, passed.
// no_show, disqualify: leave the athlete out of the draw.
// reset: back to not weighed, and back to the entered class if they were moved.
// The weigh-in can also run after the bout list is drawn. Then nobody changes
// class, and a no-show or disqualified athlete gives their opponent a walkover
// (returned as walkovers: bout ids). Undoing it takes the walkovers back.
function recordWeighIn(db, competition, registrationId, { action, weightKg, weightClassId }) {
  if (competition.status !== 'closed') return { ok: false, error: 'Close registration before the weigh-in.' };
  const registration = db
    .prepare("SELECT * FROM registrations WHERE id = ? AND competition_id = ? AND status = 'approved'")
    .get(registrationId, competition.id);
  if (!registration) return { ok: false, error: 'That athlete is not an approved entry in this competition.' };
  const drawn = hasBoutList(db, competition.id);
  if (drawn && action === 'move') {
    return { ok: false, error: 'The bout list is drawn, so nobody can change weight class. Keep them in their class if they are lighter, or disqualify them to give their opponent a walkover.' };
  }

  const classes = classesForRegistration(db, registration);
  const labelOf = (id) => (classes.find((c) => c.id === id) || {}).label;
  const save = db.prepare(
    `UPDATE registrations SET weigh_status = @status, weighed_at = @at, weight_class_id = @classId,
       entered_weight_class_id = @enteredId WHERE id = @id`
  );
  const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
  const base = { id: registration.id, classId: registration.weight_class_id, enteredId: registration.entered_weight_class_id, at: now };

  if (action === 'check') {
    const result = checkWeight(classes, registration.weight_class_id, weightKg);
    if (!result.ok) return result;
    if (!result.made) {
      const enteredClass = classes.find((c) => c.id === registration.weight_class_id);
      // Under the class rather than over it: many events let them fight up.
      const lighter = result.fits.max_kg !== null && (enteredClass.max_kg === null || result.fits.max_kg < enteredClass.max_kg);
      return { ok: true, outcome: 'out_of_class', fits: result.fits, entered: enteredClass.label, lighter };
    }
    save.run({ ...base, status: 'passed' });
    return { ok: true, outcome: 'passed', weightClass: labelOf(registration.weight_class_id) };
  }
  // Only after a check found them lighter than their class; the route enforces that.
  if (action === 'keep') {
    save.run({ ...base, status: 'passed' });
    return { ok: true, outcome: 'kept', weightClass: labelOf(registration.weight_class_id) };
  }
  if (action === 'move') {
    const target = classes.find((c) => c.id === Number(weightClassId));
    if (!target) return { ok: false, error: 'Choose a weight class for their age group and gender.' };
    const enteredId = registration.entered_weight_class_id || registration.weight_class_id;
    save.run({ ...base, status: 'passed', classId: target.id, enteredId: target.id === enteredId ? null : enteredId });
    return { ok: true, outcome: 'moved', from: labelOf(registration.weight_class_id), to: target.label };
  }
  if (action === 'no_show' || action === 'disqualify') {
    return db.transaction(() => {
      save.run({ ...base, status: action === 'no_show' ? 'no_show' : 'disqualified' });
      return { ok: true, outcome: action, drawn, walkovers: drawn ? applyWalkovers(db, competition.id) : [] };
    })();
  }
  if (action === 'reset') {
    // Undoing the weigh-in would put the old weight class back without the old age group.
    if (registration.merged_from) return { ok: false, error: 'This athlete was moved to another division. Undo that on the Divisions page first.' };
    if (drawn && registration.entered_weight_class_id) return { ok: false, error: 'The bout list is drawn, so they stay in the class they were moved to.' };
    try {
      return undoWeighIn();
    } catch (error) {
      if (error.refusal) return { ok: false, error: `${error.message} Their opponent's walkover is still in place.` };
      throw error;
    }
  }
  return { ok: false, error: 'Unknown weigh-in action.' };

  function undoWeighIn() {
    return db.transaction(() => {
      // Their opponents' walkovers go, latest first. A later result built on one blocks the undo.
      const lost = db
        .prepare('SELECT id FROM bouts WHERE competition_id = ? AND walkover = 1 AND winner_registration_id != ? AND ? IN (blue_registration_id, red_registration_id) ORDER BY round DESC')
        .all(competition.id, registration.id, registration.id);
      for (const bout of lost) {
        const cleared = clearResult(db, competition.id, bout.id);
        if (!cleared.ok) throw Object.assign(new Error(cleared.error), { refusal: true });
      }
      // A no contest they were in: the walkover it gave the next bout goes first.
      const contests = db
        .prepare('SELECT * FROM bouts WHERE competition_id = ? AND no_contest = 1 AND ? IN (blue_registration_id, red_registration_id) ORDER BY round DESC')
        .all(competition.id, registration.id);
      for (const bout of contests) {
        const { next } = nextBoutOf(db, bout);
        if (next && (next.no_contest || (next.winner_registration_id && !next.walkover))) {
          throw Object.assign(new Error(`Bout ${next.bout_number} depends on this athlete's no contest.`), { refusal: true });
        }
        if (next && next.winner_registration_id) {
          const cleared = clearResult(db, competition.id, next.id);
          if (!cleared.ok) throw Object.assign(new Error(cleared.error), { refusal: true });
        }
        db.prepare('UPDATE bouts SET no_contest = 0 WHERE id = ?').run(bout.id);
      }
      const enteredId = registration.entered_weight_class_id || registration.weight_class_id;
      save.run({ ...base, status: null, at: null, classId: enteredId, enteredId: null });
      // Their opponent in an undone no contest may still be out, so this athlete now gets the walkover.
      const walkovers = drawn ? applyWalkovers(db, competition.id) : [];
      return { ok: true, outcome: 'reset', backTo: registration.entered_weight_class_id ? labelOf(enteredId) : null, walkoversUndone: lost.length + contests.length, walkovers };
    })();
  }
}

// Writes one division's rounds as bouts. `division` has its gender and group ids.
function writeDivisionBouts(db, competitionId, division, rounds) {
  const insert = db.prepare(
    `INSERT INTO bouts (competition_id, gender, age_group_id, belt_group_id, weight_class_id, round, total_rounds,
       position, blue_registration_id, red_registration_id, is_bye, blue_seed, red_seed)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  rounds.forEach((bouts, roundIndex) => {
    bouts.forEach((bout, position) => {
      insert.run(
        competitionId, division.gender, division.age_group_id, division.belt_group_id, division.weight_class_id,
        roundIndex + 1, rounds.length, position,
        bout.blue ? bout.blue.registrationId : null,
        bout.red ? bout.red.registrationId : null,
        bout.isBye ? 1 : 0,
        bout.blue ? bout.blue.seed : null,
        bout.red ? bout.red.seed : null
      );
    });
  });
}

const DIVISION_WHERE = 'competition_id = ? AND gender = ? AND age_group_id = ? AND belt_group_id = ? AND weight_class_id = ?';

function divisionFromKey(key) {
  const match = /^([MF])-(\d+)-(\d+)-(\d+)$/.exec(String(key || ''));
  if (!match) return null;
  return { gender: match[1], age_group_id: Number(match[2]), belt_group_id: Number(match[3]), weight_class_id: Number(match[4]) };
}

const divisionIds = (competitionId, d) => [competitionId, d.gender, d.age_group_id, d.belt_group_id, d.weight_class_id];

// Draws every division from the approved registrations, replacing any earlier
// draw. Returns the number of fighters drawn.
function generateBoutList(db, competitionId, rng = secureRandom) {
  const approved = db
    .prepare(`${REGISTRATION_SELECT} WHERE r.competition_id = ? AND ${DRAWN} ORDER BY ${DIVISION_ORDER}`)
    .all(competitionId);

  const divisions = new Map();
  approved.forEach((r) => {
    const key = [r.gender, r.age_group_id, r.belt_group_id, r.weight_class_id].join('-');
    divisions.set(key, [...(divisions.get(key) || []), r]);
  });

  db.transaction(() => {
    deleteBoutList(db, competitionId);
    divisions.forEach((registrations) => {
      const entries = registrations.map((r) => ({ registrationId: r.id, clubId: r.club_id }));
      writeDivisionBouts(db, competitionId, registrations[0], buildBracket(entries, rng));
    });
    applyAllSchedules(db, competitionId);
  })();
  return approved.length;
}

// Checks a manual change to one division can go ahead. Returns the division or an error.
function editableDivision(db, competition, key) {
  const division = divisionFromKey(key);
  if (!division) return { ok: false, error: 'Unknown division.' };
  const ids = divisionIds(competition.id, division);
  if (!db.prepare(`SELECT 1 FROM bouts WHERE ${DIVISION_WHERE} LIMIT 1`).get(...ids)) return { ok: false, error: 'That division has no bouts.' };
  if (db.prepare(`SELECT 1 FROM bouts WHERE ${DIVISION_WHERE} AND winner_registration_id IS NOT NULL LIMIT 1`).get(...ids)) {
    return { ok: false, error: 'This division has results. Undo them before changing its bracket.' };
  }
  return { ok: true, division, ids };
}

// The division's first-round slots, top to bottom, as { registrationId, clubId, seed } or null.
function firstRoundSlots(db, ids) {
  const rows = db.prepare(`SELECT * FROM bouts WHERE ${DIVISION_WHERE} AND round = 1 ORDER BY position`).all(...ids);
  const clubOf = (regId) => (regId ? db.prepare('SELECT club_id FROM registrations WHERE id = ?').get(regId).club_id : null);
  const slot = (regId, seed) => (regId ? { registrationId: regId, clubId: clubOf(regId), seed } : null);
  if (rows.length === 1 && rows[0].is_bye && rows[0].total_rounds === 1) return [slot(rows[0].blue_registration_id || rows[0].red_registration_id, 1)];
  return rows.flatMap((r) => [slot(r.blue_registration_id, r.blue_seed), slot(r.red_registration_id, r.red_seed)]);
}

function replaceDivision(db, competitionId, division, ids, slots) {
  db.transaction(() => {
    db.prepare(`DELETE FROM bouts WHERE ${DIVISION_WHERE}`).run(...ids);
    const real = slots.filter(Boolean);
    if (real.length > 0) writeDivisionBouts(db, competitionId, division, roundsFromSlots(slotsAreValid(slots) ? slots : seededSlots(real)));
    applyAllSchedules(db, competitionId);
  })();
}

// Swaps two athletes' places in a division's first round. Seeds belong to the
// places, so each takes the other's seed.
function swapAthletes(db, competition, key, registrationA, registrationB) {
  const check = editableDivision(db, competition, key);
  if (!check.ok) return check;
  const slots = firstRoundSlots(db, check.ids);
  const a = slots.findIndex((s) => s && s.registrationId === Number(registrationA));
  const b = slots.findIndex((s) => s && s.registrationId === Number(registrationB));
  if (a === -1 || b === -1 || a === b) return { ok: false, error: 'Choose two different athletes from this division.' };
  [slots[a], slots[b]] = [{ ...slots[b], seed: slots[a].seed }, { ...slots[a], seed: slots[b].seed }];
  replaceDivision(db, competition.id, check.division, check.ids, slots);
  return { ok: true };
}

// Takes an athlete out of a drawn division. Their first opponent gets a bye. If
// they had the bye themselves, the division is laid out again in seed order.
function withdrawAthlete(db, competition, key, registrationId, note = '') {
  const check = editableDivision(db, competition, key);
  if (!check.ok) return check;
  const slots = firstRoundSlots(db, check.ids);
  const index = slots.findIndex((s) => s && s.registrationId === Number(registrationId));
  if (index === -1) return { ok: false, error: 'That athlete is not in this division.' };
  slots[index] = null;
  const reseeded = !slotsAreValid(slots);
  db.transaction(() => {
    db.prepare("UPDATE registrations SET withdrawn_at = datetime('now'), withdrawal_note = ? WHERE id = ?").run(note, Number(registrationId));
    replaceDivision(db, competition.id, check.division, check.ids, reseeded ? seededSlots(slots.filter(Boolean).sort((x, y) => x.seed - y.seed)) : slots);
  })();
  return { ok: true, reseeded };
}

// Puts a withdrawn athlete back and redraws their division to include them,
// which only works while that division has no results.
function reinstateAthlete(db, competition, registrationId) {
  const registration = db
    .prepare(
      `SELECT r.*, f.gender FROM registrations r JOIN fighters f ON f.id = r.fighter_id
       WHERE r.id = ? AND r.competition_id = ? AND r.withdrawn_at IS NOT NULL`
    )
    .get(Number(registrationId), competition.id);
  if (!registration) return { ok: false, error: 'That athlete is not withdrawn.' };
  const key = divisionKey(registration);
  const ids = divisionIds(competition.id, divisionFromKey(key));
  if (db.prepare(`SELECT 1 FROM bouts WHERE ${DIVISION_WHERE} AND winner_registration_id IS NOT NULL LIMIT 1`).get(...ids)) {
    return { ok: false, error: 'Their division has results, so they can\'t be put back in. Undo its results first.' };
  }
  let redraw;
  db.transaction(() => {
    db.prepare("UPDATE registrations SET withdrawn_at = NULL, withdrawal_note = '' WHERE id = ?").run(registration.id);
    redraw = redrawDivision(db, competition, key);
  })();
  return { ok: true, key, athletes: redraw.athletes };
}

// Draws one division again from its current entries, leaving the others alone.
function redrawDivision(db, competition, key, rng = secureRandom) {
  const division = divisionFromKey(key);
  if (!division) return { ok: false, error: 'Unknown division.' };
  const ids = divisionIds(competition.id, division);
  if (db.prepare(`SELECT 1 FROM bouts WHERE ${DIVISION_WHERE} AND winner_registration_id IS NOT NULL LIMIT 1`).get(...ids)) {
    return { ok: false, error: 'This division has results. Undo them before redrawing it.' };
  }
  const entries = db
    .prepare(
      `SELECT r.id AS registrationId, r.club_id AS clubId FROM registrations r JOIN fighters f ON f.id = r.fighter_id
       WHERE r.competition_id = ? AND f.gender = ? AND r.age_group_id = ? AND r.belt_group_id = ? AND r.weight_class_id = ? AND ${DRAWN}`
    )
    .all(...ids);
  db.transaction(() => {
    db.prepare(`DELETE FROM bouts WHERE ${DIVISION_WHERE}`).run(...ids);
    if (entries.length > 0) writeDivisionBouts(db, competition.id, division, buildBracket(entries, rng));
    applyAllSchedules(db, competition.id);
  })();
  return { ok: true, athletes: entries.length };
}

// A division key's parts, checked against the competition: the age group, belt
// group and weight class must be its own, and the class must belong to that age
// group and gender. Returns the parts, or null.
function realDivision(db, competitionId, key) {
  const d = divisionFromKey(key);
  if (!d) return null;
  const ok = db.prepare('SELECT 1 FROM age_groups WHERE id = ? AND competition_id = ?').get(d.age_group_id, competitionId)
    && db.prepare('SELECT 1 FROM belt_groups WHERE id = ? AND competition_id = ?').get(d.belt_group_id, competitionId)
    && db.prepare('SELECT 1 FROM weight_classes WHERE id = ? AND competition_id = ? AND age_group_id = ? AND gender = ?')
      .get(d.weight_class_id, competitionId, d.age_group_id, d.gender);
  return ok ? d : null;
}

// Moves every active entry (pending or approved) of one division into another
// of the same gender, so a lone athlete gets an opponent. Each entry remembers
// where it came from, for undo. Not while a bout list exists, like approvals.
function mergeDivision(db, competition, fromKey, toKey) {
  if (hasBoutList(db, competition.id)) return { ok: false, error: 'Delete the bout list before moving athletes between divisions.' };
  const from = realDivision(db, competition.id, fromKey);
  const to = realDivision(db, competition.id, toKey);
  if (!from || !to) return { ok: false, error: 'Choose a division from this competition.' };
  if (fromKey === toKey) return { ok: false, error: 'Choose a different division to move them into.' };
  if (from.gender !== to.gender) return { ok: false, error: 'Athletes can only move to a division of the same gender.' };
  const moving = db
    .prepare(
      `SELECT r.id, r.club_id, f.first_name, f.last_name FROM registrations r JOIN fighters f ON f.id = r.fighter_id
       WHERE r.competition_id = ? AND r.status != 'rejected' AND f.gender = ? AND r.age_group_id = ? AND r.belt_group_id = ? AND r.weight_class_id = ?`
    )
    .all(competition.id, from.gender, from.age_group_id, from.belt_group_id, from.weight_class_id);
  if (moving.length === 0) return { ok: false, error: 'That division has no entries to move.' };
  const update = db.prepare(
    `UPDATE registrations SET age_group_id = ?, belt_group_id = ?, weight_class_id = ?, merged_from = COALESCE(merged_from, ?)
     WHERE id = ?`
  );
  db.transaction(() => moving.forEach((r) => update.run(to.age_group_id, to.belt_group_id, to.weight_class_id, fromKey, r.id)))();
  return { ok: true, moved: moving.map((r) => ({ id: r.id, clubId: r.club_id, name: `${r.first_name} ${r.last_name}` })) };
}

// Puts a merged entry back in the division it was moved out of.
function unmergeRegistration(db, competition, registrationId) {
  if (hasBoutList(db, competition.id)) return { ok: false, error: 'Delete the bout list before moving athletes between divisions.' };
  const registration = db
    .prepare('SELECT * FROM registrations WHERE id = ? AND competition_id = ? AND merged_from IS NOT NULL')
    .get(Number(registrationId), competition.id);
  const from = registration && realDivision(db, competition.id, registration.merged_from);
  if (!from) return { ok: false, error: 'That entry was not moved.' };
  db.prepare('UPDATE registrations SET age_group_id = ?, belt_group_id = ?, weight_class_id = ?, merged_from = NULL WHERE id = ?')
    .run(from.age_group_id, from.belt_group_id, from.weight_class_id, registration.id);
  return { ok: true, key: registration.merged_from };
}

// Withdrawn athletes per division key, for the bout list page.
function listWithdrawn(db, competitionId) {
  return db
    .prepare(
      `SELECT r.id, r.withdrawal_note, r.age_group_id, r.belt_group_id, r.weight_class_id, f.gender, f.first_name, f.last_name, c.name AS club_name
       FROM registrations r JOIN fighters f ON f.id = r.fighter_id JOIN clubs c ON c.id = r.club_id
       WHERE r.competition_id = ? AND r.withdrawn_at IS NOT NULL ORDER BY f.last_name, f.first_name`
    )
    .all(competitionId)
    .map((r) => ({ ...r, key: divisionKey(r) }));
}

function ageLabel(row, competition) {
  const year = Number(competition.event_date.slice(0, 4));
  const openEnded = row.max_age >= 90;
  if (competition.age_basis === 'year') {
    return openEnded
      ? `${row.age_group} ${year - row.min_age} & earlier`
      : `${row.age_group} ${year - row.max_age}-${year - row.min_age}`;
  }
  return openEnded ? `${row.age_group} ${row.min_age}+ yrs` : `${row.age_group} ${row.min_age}-${row.max_age} yrs`;
}

// Every real bout (no byes) with its division, day and court, in running order.
// Used by court screens and the results-by-mat page.
function listBouts(db, competitionId) {
  return loadBoutList(db, competitionId)
    .flatMap((division) => division.bouts
      .filter((b) => !b.isBye)
      .map((b) => ({ ...b, title: division.title, day: division.day })))
    .sort((a, b) => a.day - b.day || (a.court || 0) - (b.court || 0) || a.number - b.number);
}

// Shapes the stored draw for the web page and the PDF, one entry per division.
function loadBoutList(db, competitionId) {
  const competition = db.prepare('SELECT * FROM competitions WHERE id = ?').get(competitionId);
  const eventDates = getEventDates(db, competitionId);
  const rows = db
    .prepare(
      `SELECT bt.*, a.name AS age_group, a.min_age, a.max_age, bg.name AS belt_group, w.label AS weight_class,
         fb.first_name AS blue_first, fb.last_name AS blue_last, ${clubLabel('cb')} AS blue_club, cb.id AS blue_club_id,
         fr.first_name AS red_first, fr.last_name AS red_last, ${clubLabel('cr')} AS red_club, cr.id AS red_club_id
       FROM bouts bt
       JOIN age_groups a ON a.id = bt.age_group_id
       JOIN belt_groups bg ON bg.id = bt.belt_group_id
       JOIN weight_classes w ON w.id = bt.weight_class_id
       LEFT JOIN registrations rb ON rb.id = bt.blue_registration_id
       LEFT JOIN fighters fb ON fb.id = rb.fighter_id
       LEFT JOIN clubs cb ON cb.id = rb.club_id
       LEFT JOIN registrations rr ON rr.id = bt.red_registration_id
       LEFT JOIN fighters fr ON fr.id = rr.fighter_id
       LEFT JOIN clubs cr ON cr.id = rr.club_id
       WHERE bt.competition_id = ?
       ORDER BY bg.min_rank, a.min_age, bt.gender DESC, w.max_kg IS NULL, w.max_kg, bt.round, bt.position`
    )
    .all(competitionId);

  const divisions = new Map();
  rows.forEach((row) => {
    const key = divisionKey(row);
    if (!divisions.has(key)) {
      divisions.set(key, {
        key,
        title: `KYORUGI ${row.belt_group.toUpperCase()}, ${ageLabel(row, competition)}, ${GENDERS[row.gender]}, ${row.weight_class}`,
        day: row.day,
        dayLabel: eventDates[row.day - 1] ? `${row.day} (${formatDay(eventDates[row.day - 1])})` : String(row.day),
        court: row.court,
        bouts: [],
      });
    }
    const side = (color) => {
      if (!row[`${color}_registration_id`]) return null;
      return {
        seed: row[`${color}_seed`],
        registrationId: row[`${color}_registration_id`],
        name: `${row[`${color}_last`]} ${row[`${color}_first`]}`,
        club: row[`${color}_club`],
        clubId: row[`${color}_club_id`],
      };
    };
    const blue = side('blue');
    const red = side('red');
    const winnerId = row.winner_registration_id;
    divisions.get(key).bouts.push({
      id: row.id,
      round: row.round,
      totalRounds: row.total_rounds,
      position: row.position,
      number: row.bout_number,
      time: row.start_time,
      isBye: row.is_bye === 1,
      blue,
      red,
      winner: [blue, red].find((s) => s && s.registrationId === winnerId) || null,
      walkover: row.walkover === 1,
      winType: row.win_type,
      score: row.score,
      noContest: row.no_contest === 1,
      // Its own court: with courts as they free up, set when a mat loads it.
      court: row.court,
      loaded: Boolean(row.loaded_at),
    });
  });

  return [...divisions.values()].map((division) => {
    const firstRound = division.bouts.filter((b) => b.round === 1);
    const feederLabel = (bout, position) => {
      const feeder = division.bouts.find((b) => b.round === bout.round - 1 && b.position === position);
      return feeder ? `Winner of Bout ${feeder.number}` : '';
    };
    division.bouts.forEach((bout) => {
      bout.bluePlaceholder = bout.blue ? '' : feederLabel(bout, bout.position * 2);
      bout.redPlaceholder = bout.red ? '' : feederLabel(bout, bout.position * 2 + 1);
    });
    return {
      ...division,
      participants: firstRound.reduce((sum, b) => sum + (b.blue ? 1 : 0) + (b.red ? 1 : 0), 0),
      matches: division.bouts.filter((b) => !b.isBye).length,
    };
  });
}

// Settles every bout a weigh-in decides. One side out (a no-show or
// disqualified) gives the other a walkover. Both sides out makes the bout a
// no contest, decided with nobody going through, and then the athlete waiting
// in the next bout gets the walkover instead. It repeats as winners move on,
// so a walkover also follows once an opponent from an earlier bout is known.
// Returns what it settled: [{ id, noContest }].
function applyWalkovers(db, competitionId) {
  const out = new Set(
    db.prepare("SELECT id FROM registrations WHERE competition_id = ? AND weigh_status IN ('no_show', 'disqualified')").all(competitionId).map((r) => r.id)
  );
  const settled = [];
  if (out.size === 0) return settled;
  const win = db.prepare('UPDATE bouts SET winner_registration_id = ?, walkover = 1, win_type = NULL, score = NULL WHERE id = ?');
  const noContest = db.prepare('UPDATE bouts SET no_contest = 1 WHERE id = ?');
  // A walkover goes to someone who is now out too (weigh-ins happen one at a
  // time): it becomes a no contest, unless a real result already depends on it.
  // Walkovers it passed on to the next bout are taken back first.
  const unwind = (bout) => {
    const { next } = nextBoutOf(db, bout);
    if (next && next.no_contest) return false;
    if (next && next.winner_registration_id && (!next.walkover || !clearResult(db, competitionId, next.id).ok)) return false;
    return clearResult(db, competitionId, bout.id).ok;
  };
  let more = true;
  while (more) {
    more = false;
    const stale = db
      .prepare('SELECT * FROM bouts WHERE competition_id = ? AND walkover = 1 ORDER BY round DESC, position')
      .all(competitionId)
      .find((bout) => out.has(bout.winner_registration_id) && unwind(bout));
    if (stale) {
      noContest.run(stale.id);
      settled.push({ id: stale.id, noContest: true });
      more = true;
      continue;
    }
    const bouts = db.prepare('SELECT * FROM bouts WHERE competition_id = ? ORDER BY round, position').all(competitionId);
    const byPlace = new Map(bouts.map((b) => [`${divisionKey(b)}:${b.round}:${b.position}`, b]));
    // 'in', 'out', or 'waiting' for an earlier bout. A side fed by a no contest is out.
    const side = (bout, color, position) => {
      const id = bout[`${color}_registration_id`];
      if (id) return out.has(id) ? 'out' : 'in';
      const feeder = bout.round > 1 && byPlace.get(`${divisionKey(bout)}:${bout.round - 1}:${position}`);
      return feeder && feeder.no_contest ? 'out' : 'waiting';
    };
    for (const bout of bouts) {
      if (bout.is_bye || bout.winner_registration_id || bout.no_contest) continue;
      const blue = side(bout, 'blue', bout.position * 2);
      const red = side(bout, 'red', bout.position * 2 + 1);
      let winner = null;
      if (blue === 'out' && red === 'out') {
        noContest.run(bout.id);
        settled.push({ id: bout.id, noContest: true });
        more = true;
        break;
      } else if (blue === 'out' && red === 'in') winner = bout.red_registration_id;
      else if (red === 'out' && blue === 'in') winner = bout.blue_registration_id;
      if (!winner) continue;
      const { next, column } = nextBoutOf(db, bout);
      if (next && (next.winner_registration_id || next.no_contest)) continue;
      win.run(winner, bout.id);
      if (next) db.prepare(`UPDATE bouts SET ${column} = ? WHERE id = ?`).run(winner, next.id);
      settled.push({ id: bout.id, noContest: false });
      more = true;
      break;
    }
  }
  return settled;
}

// Fixed courts or courts as they free up (competitions.court_mode) can change until a
// mat has loaded something or either event has a result. Returns an error, or null.
function setCourtMode(db, competition, mode) {
  if (!['fixed', 'free'].includes(mode) || mode === competition.court_mode) return null;
  const id = competition.id;
  const started = hasResults(db, id) || hasPoomsaeScores(db, id)
    || db.prepare('SELECT 1 FROM bouts WHERE competition_id = ? AND loaded_at IS NOT NULL').get(id)
    || db.prepare('SELECT 1 FROM poomsae_bouts WHERE competition_id = ? AND winner_entry_id IS NOT NULL').get(id)
    || db.prepare('SELECT 1 FROM poomsae_divisions WHERE competition_id = ? AND (list_loaded_at IS NOT NULL OR bracket_loaded_at IS NOT NULL)').get(id);
  if (started) return 'Courts can only change between fixed and as they free up before anything is loaded onto a court or has a result.';
  db.prepare('UPDATE competitions SET court_mode = ? WHERE id = ?').run(mode, id);
  competition.court_mode = mode;
  return null;
}

function hasResults(db, competitionId) {
  return Boolean(
    db.prepare('SELECT 1 FROM bouts WHERE competition_id = ? AND winner_registration_id IS NOT NULL LIMIT 1').get(competitionId)
  );
}

function nextBoutOf(db, bout) {
  const next = db
    .prepare(
      `SELECT * FROM bouts WHERE competition_id = ? AND gender = ? AND age_group_id = ? AND belt_group_id = ?
         AND weight_class_id = ? AND round = ? AND position = ?`
    )
    .get(bout.competition_id, bout.gender, bout.age_group_id, bout.belt_group_id, bout.weight_class_id, bout.round + 1, Math.floor(bout.position / 2));
  return { next, column: bout.position % 2 === 0 ? 'blue_registration_id' : 'red_registration_id' };
}

// Records a winner and moves them into their next bout. Returns { ok, error? }.
// A result can't change once the next bout has one, or that bout would be wrong.
// details: { winType, score } (both optional, checked by the caller) for how it was won.
function recordResult(db, competitionId, boutId, side, { winType = null, score = null } = {}) {
  return db.transaction(() => {
    const bout = db.prepare('SELECT * FROM bouts WHERE id = ? AND competition_id = ?').get(boutId, competitionId);
    if (!bout || bout.is_bye) return { ok: false, error: 'That bout was not found.' };
    if (!bout.blue_registration_id || !bout.red_registration_id) {
      return { ok: false, error: 'Both athletes must be known before recording this bout.' };
    }
    const winnerId = side === 'blue' ? bout.blue_registration_id : side === 'red' ? bout.red_registration_id : null;
    if (!winnerId) return { ok: false, error: 'Choose a winner.' };

    if (bout.no_contest) return { ok: false, error: 'This bout is a no contest: both athletes were out at the weigh-in.' };
    const { next, column } = nextBoutOf(db, bout);
    if (next && (next.winner_registration_id || next.no_contest)) {
      return { ok: false, error: `Clear the result of Bout ${next.bout_number} first, because it depends on this one.` };
    }
    db.prepare('UPDATE bouts SET winner_registration_id = ?, win_type = ?, score = ? WHERE id = ?').run(winnerId, winType, score, bout.id);
    if (next) db.prepare(`UPDATE bouts SET ${column} = ? WHERE id = ?`).run(winnerId, next.id);
    return { ok: true };
  })();
}

function clearResult(db, competitionId, boutId) {
  return db.transaction(() => {
    const bout = db.prepare('SELECT * FROM bouts WHERE id = ? AND competition_id = ?').get(boutId, competitionId);
    if (!bout || !bout.winner_registration_id) return { ok: false, error: 'That bout has no result.' };
    const { next, column } = nextBoutOf(db, bout);
    if (next && (next.winner_registration_id || next.no_contest)) {
      return { ok: false, error: `Clear the result of Bout ${next.bout_number} first, because it depends on this one.` };
    }
    db.prepare('UPDATE bouts SET winner_registration_id = NULL, walkover = 0, win_type = NULL, score = NULL WHERE id = ?').run(bout.id);
    if (next) db.prepare(`UPDATE bouts SET ${column} = NULL WHERE id = ?`).run(next.id);
    return { ok: true };
  })();
}

// Clears from the last round back, so every fighter returns to where they started.
function clearAllResults(db, competitionId) {
  db.transaction(() => {
    db.prepare('UPDATE bouts SET no_contest = 0 WHERE competition_id = ?').run(competitionId);
    db.prepare('SELECT id FROM bouts WHERE competition_id = ? AND winner_registration_id IS NOT NULL ORDER BY round DESC')
      .all(competitionId)
      .forEach((bout) => clearResult(db, competitionId, bout.id));
    // Walkovers come from the weigh-in, not from a result, so they stay.
    applyWalkovers(db, competitionId);
  })();
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

// Returns a token to email, or null if one was issued moments ago, which stops
// anyone flooding a person's inbox.
function createPasswordReset(db, userId, now = Date.now()) {
  const recent = db.prepare('SELECT 1 FROM password_resets WHERE user_id = ? AND created_at > ?').get(userId, now - RESET_COOLDOWN_MS);
  if (recent) return null;
  const token = crypto.randomBytes(32).toString('hex');
  db.transaction(() => {
    db.prepare('DELETE FROM password_resets WHERE user_id = ?').run(userId);
    db.prepare('INSERT INTO password_resets (user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?)')
      .run(userId, hashToken(token), now + RESET_LIFETIME_MS, now);
  })();
  return token;
}

function findPasswordReset(db, token, now = Date.now()) {
  return db.prepare('SELECT * FROM password_resets WHERE token_hash = ? AND expires_at > ?').get(hashToken(token), now) || null;
}

// Sets the new password, uses up the token, and logs the person out everywhere.
async function completePasswordReset(db, token, password) {
  const reset = findPasswordReset(db, token);
  if (!reset) return false;
  const hash = await bcrypt.hash(password, PASSWORD_COST);
  db.transaction(() => {
    // The link came by email, so the address is theirs; and any wait after wrong passwords ends.
    db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0, temp_password_expires_at = NULL, email_unconfirmed = 0 WHERE id = ?').run(hash, reset.user_id);
    clearAttempts(db, `user:${reset.user_id}`);
    db.prepare('DELETE FROM password_resets WHERE user_id = ?').run(reset.user_id);
    db.prepare("DELETE FROM sessions WHERE json_extract(sess, '$.userId') = ?").run(reset.user_id);
  })();
  return true;
}

// The site's first admin, made at start-up, is its owner.
async function createAdmin(db, email, password) {
  const hash = await bcrypt.hash(password, PASSWORD_COST);
  const owner = db.prepare('SELECT 1 FROM users WHERE owner = 1').get() ? 0 : 1;
  db.prepare("INSERT INTO users (email, password_hash, role, owner) VALUES (?, ?, 'admin', ?)").run(email, hash, owner);
}

// A one-time password for an emailed invite: 12 letters and digits, without
// look-alikes (0/O, 1/l/I), so it can be typed from the email.
function oneTimePassword() {
  const alphabet = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from(crypto.randomBytes(12), (byte) => alphabet[byte % alphabet.length]).join('');
}

// An emailed one-time password stops working after a week, in case the email lies around.
const ONE_TIME_PASSWORD_DAYS = 7;
const oneTimeExpiry = () => Date.now() + ONE_TIME_PASSWORD_DAYS * 24 * 3600 * 1000;

// A sub-admin: the same powers as an admin, minus the owner's few. They log in
// with the emailed one-time password and must choose their own straight away.
// Returns { id, password }. An organiser's account starts the same way.
async function createSubAdmin(db, { full_name, email, role = 'admin' }) {
  const password = oneTimePassword();
  const hash = await bcrypt.hash(password, PASSWORD_COST);
  const id = Number(db.prepare("INSERT INTO users (email, password_hash, role, full_name, must_change_password, temp_password_expires_at) VALUES (?, ?, ?, ?, 1, ?)")
    .run(email, hash, role, full_name, oneTimeExpiry()).lastInsertRowid);
  return { id, password };
}

// Removes a sub-admin, never the owner. Returns them, or null.
function removeSubAdmin(db, userId) {
  const admin = db.prepare("SELECT id, full_name, email FROM users WHERE id = ? AND role = 'admin' AND owner = 0").get(userId);
  if (!admin) return null;
  db.prepare('DELETE FROM users WHERE id = ?').run(admin.id);
  return admin;
}

async function ensureAdmin(db, email, password) {
  const exists = db.prepare("SELECT 1 FROM users WHERE role = 'admin' LIMIT 1").get();
  if (exists) return false;
  await createAdmin(db, email, password);
  return true;
}

// city is no longer asked for; the column stays for clubs that have one.
function createClub(db, { name, city = '', country = '', affiliate_email = '', whatsapp = '', school_levels = '' }) {
  return Number(db.prepare('INSERT INTO clubs (name, city, country, affiliate_email, whatsapp, school_levels) VALUES (?, ?, ?, ?, ?, ?)')
    .run(name, city, country, affiliate_email, whatsapp, school_levels).lastInsertRowid);
}

// A club's own account: a coach of the club that also manages its coaches. It logs in with
// the club's affiliate email and an emailed one-time password, which it must replace at
// once. Named after the club, numbered in case a club ever has more ("Acme Admin 1").
// The first logs in with the club's affiliate email; an admin can add more, each with its own
// email (email). Returns { id, name, password }, or null when there's no email to use.
async function createClubAdmin(db, clubId, email = null) {
  const club = db.prepare('SELECT id, name, affiliate_email FROM clubs WHERE id = ?').get(clubId);
  const login = email || (club && club.affiliate_email);
  if (!club || !login) return null;
  const password = oneTimePassword();
  const hash = await bcrypt.hash(password, PASSWORD_COST);
  // Numbered past the highest so far, so a removed Admin 2 never leaves two Admin 3s.
  const number = db.prepare("SELECT full_name FROM users WHERE club_admin = 1 AND club_id = ?").all(clubId)
    .reduce((most, u) => Math.max(most, Number((u.full_name.match(/ Admin (\d+)$/) || [])[1] || 0)), 0) + 1;
  const name = `${club.name} Admin ${number}`;
  const id = Number(db.prepare(
    "INSERT INTO users (email, password_hash, role, full_name, club_id, club_admin, must_change_password, temp_password_expires_at, invited_at) VALUES (?, ?, 'coach', ?, ?, 1, 1, ?, datetime('now'))"
  ).run(login, hash, name, clubId, oneTimeExpiry()).lastInsertRowid);
  return { id, name, password };
}

// A new one-time password for a club account that has lost its own: it must choose its own
// again at its next login, and is logged out everywhere. Returns { name, email, password }, or null.
async function resetClubAdminPassword(db, userId) {
  const account = db.prepare('SELECT id, full_name, email FROM users WHERE id = ? AND club_admin = 1').get(userId);
  if (!account) return null;
  const password = oneTimePassword();
  const hash = await bcrypt.hash(password, PASSWORD_COST);
  db.transaction(() => {
    db.prepare("UPDATE users SET password_hash = ?, must_change_password = 1, temp_password_expires_at = ?, invited_at = datetime('now'), invite_reminded_at = NULL WHERE id = ?").run(hash, oneTimeExpiry(), account.id);
    clearAttempts(db, `user:${account.id}`);
    db.prepare("DELETE FROM sessions WHERE json_extract(sess, '$.userId') = ?").run(account.id);
  })();
  return { name: account.full_name, email: account.email, password };
}

// The accounts that manage a club's coaches.
function clubAdmins(db, clubId) {
  return db.prepare("SELECT id, full_name, email, language FROM users WHERE club_admin = 1 AND role = 'coach' AND club_id = ? ORDER BY id").all(clubId);
}

// emailUnconfirmed: they signed up themselves, so the address still needs confirming.
async function createCoachAccount(db, { full_name, phone, email, password, emailUnconfirmed = false }) {
  const hash = await bcrypt.hash(password, PASSWORD_COST);
  return Number(
    db
      .prepare("INSERT INTO users (email, password_hash, role, full_name, phone, email_unconfirmed) VALUES (?, ?, 'coach', ?, ?, ?)")
      .run(email, hash, full_name, phone, emailUnconfirmed ? 1 : 0).lastInsertRowid
  );
}

// Officials run the weigh-in, record results and use court screens. An admin
// creates them with a starting password, which they can change on My account.
// Officials: what a station account may do. Each competition-day page needs one of these
// (officialPermissionFor in routes/competitionDay.js); admins have them all.
const OFFICIAL_PERMISSIONS = {
  weigh_in: 'Weigh-in, inspection and TA sheets',
  results: 'Results and kyorugi mats',
  poomsae_scoring: 'Poomsae mats',
  poomsae_judge: 'Poomsae judge pages',
  calls: 'Bout calling',
};

// Where a station account lands after logging in (by password or login QR), and the
// permission each needs: home, weigh-in, results, calls, mat:<court>, poomsae-mat:<court>,
// judge:<court>:<judge>.
function readStation(value) {
  const text = String(value || 'home');
  if (['home', 'weigh-in', 'results', 'calls'].includes(text)) return text;
  if (/^(mat|poomsae-mat):([1-9]\d?)$/.test(text)) return text;
  if (/^judge:([1-9]\d?):([1-7])$/.test(text)) return text;
  return null;
}

const STATION_NEEDS = { 'weigh-in': 'weigh_in', results: 'results', calls: 'calls', mat: 'results', 'poomsae-mat': 'poomsae_scoring', judge: 'poomsae_judge' };

function stationLabel(station) {
  const [kind, court, judge] = String(station).split(':');
  return {
    home: 'Start page', 'weigh-in': 'Weigh-in', results: 'Results', calls: 'Bout calling',
    mat: `Court ${court} mat`, 'poomsae-mat': `Court ${court} poomsae mat`, judge: `Court ${court} poomsae judge ${judge}`,
  }[kind] || 'Start page';
}

// An official's access, read from the account: { permissions: Set, competitions: Set | null (all) }.
function officialAccess(user) {
  if (!user || user.role !== 'official') return { permissions: new Set(Object.keys(OFFICIAL_PERMISSIONS)), competitions: null };
  let permissions = [];
  let competitions = null;
  try { permissions = JSON.parse(user.official_permissions || '[]'); } catch (error) { permissions = []; }
  try { competitions = user.official_competitions ? JSON.parse(user.official_competitions) : null; } catch (error) { competitions = []; }
  return { permissions: new Set(permissions.filter((p) => OFFICIAL_PERMISSIONS[p])), competitions: competitions ? new Set(competitions.map(Number)) : null };
}

// An official account made for particular competitions expires the day after the last day
// of the last of them (or when none of them is left). Accounts for all competitions, and
// admins and coaches, never do. Adding a competition still to come renews it.
function officialExpired(db, user) {
  if (!user || user.role !== 'official' || !user.official_competitions) return false;
  const { competitions } = officialAccess(user);
  if (!competitions) return false;
  const ids = [...competitions];
  if (ids.length === 0) return false;
  const last = db.prepare(`SELECT MAX(event_date) AS day FROM competition_dates WHERE competition_id IN (${ids.map(() => '?').join(',')})`).get(...ids).day;
  return !last || last < today();
}

// Checks an official account's form: { values, errors }. account_name is how the station
// logs in; competitions 'all' or a list of ids; station must suit the permissions.
// within: for an organiser, the only competitions (a Set of ids) it may be given.
function readOfficialForm(db, body, { userId = null, creating = false, within = null } = {}) {
  const errors = [];
  const accountName = String(body.account_name || '').trim().replace(/\s+/g, ' ').slice(0, 60);
  if (!accountName) errors.push('Enter the account name the station logs in with, for example "Weigh-in station".');
  else if (/@/.test(accountName)) errors.push('An account name can\'t contain "@", so it can\'t be mistaken for an email.');
  else if (db.prepare('SELECT 1 FROM users WHERE (account_name = ? COLLATE NOCASE OR email = ? COLLATE NOCASE) AND id != ?').get(accountName, accountName, userId || 0)) {
    errors.push(`Another account is already called "${accountName}".`);
  }
  const permissions = (Array.isArray(body.permissions) ? body.permissions : [body.permissions]).filter((p) => OFFICIAL_PERMISSIONS[p]);
  if (permissions.length === 0) errors.push('Tick at least one thing this account can do.');
  const allCompetitions = body.all_competitions === '1' && !within;
  const picked = (Array.isArray(body.competitions) ? body.competitions : [body.competitions]).map(Number).filter((id) => Number.isInteger(id) && (!within || within.has(id)));
  const competitions = allCompetitions ? null : db.prepare(`SELECT id FROM competitions WHERE id IN (${picked.map(() => '?').join(',') || 'NULL'})`).all(...picked).map((c) => c.id);
  if (!allCompetitions && competitions.length === 0) errors.push(within ? 'Tick at least one competition this account works.' : 'Tick the competitions this account works, or All competitions.');
  const station = readStation(body.station);
  if (!station) errors.push('Choose where the account lands.');
  else if (station !== 'home' && !permissions.includes(STATION_NEEDS[station.split(':')[0]])) {
    errors.push(`"${stationLabel(station)}" needs "${OFFICIAL_PERMISSIONS[STATION_NEEDS[station.split(':')[0]]]}" ticked.`);
  }
  const password = typeof body.password === 'string' ? body.password : '';
  if (creating || password) {
    const problem = passwordError(password, [accountName]);
    if (problem) errors.push(problem);
  }
  return {
    errors,
    values: { account_name: accountName, full_name: accountName, permissions, competitions, station, password },
  };
}

// A station account (account_name, no email) or, as before, an official with an email.
// Permissions default to all, competitions to all, the station to the start page.
async function createOfficialAccount(db, { full_name, email = null, account_name = null, password, permissions = null, competitions = null, station = 'home' }) {
  const hash = await bcrypt.hash(password, PASSWORD_COST);
  return Number(
    db
      .prepare(
        `INSERT INTO users (email, account_name, password_hash, role, full_name, official_permissions, official_competitions, official_station)
         VALUES (?, ?, ?, 'official', ?, ?, ?, ?)`
      )
      .run(
        email, account_name, hash, full_name || account_name || '',
        JSON.stringify(permissions || Object.keys(OFFICIAL_PERMISSIONS)), competitions ? JSON.stringify(competitions) : null, station
      ).lastInsertRowid
  );
}

// Saves an official's name, what it may do, its competitions and station, and a new
// password when one is given (which logs the station out everywhere).
async function updateOfficialAccount(db, userId, values) {
  const official = db.prepare("SELECT id FROM users WHERE id = ? AND role = 'official'").get(userId);
  if (!official) return false;
  db.prepare(
    `UPDATE users SET account_name = ?, full_name = ?, official_permissions = ?, official_competitions = ?, official_station = ? WHERE id = ?`
  ).run(values.account_name, values.full_name, JSON.stringify(values.permissions), values.competitions ? JSON.stringify(values.competitions) : null, values.station, userId);
  if (values.password) {
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await bcrypt.hash(values.password, PASSWORD_COST), userId);
    clearAttempts(db, `user:${userId}`);
    db.prepare("DELETE FROM sessions WHERE json_extract(sess, '$.userId') = ?").run(userId);
  }
  return true;
}

// Login QR: a long random secret in a link; only its hash is kept, so the QR can be shown
// only when it's made. Making a new one replaces the old; cancelling stops it.
const qrHash = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

function makeLoginQr(db, userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const done = db.prepare("UPDATE users SET login_qr_hash = ?, login_qr_at = datetime('now') WHERE id = ? AND role = 'official'").run(qrHash(token), userId);
  return done.changes > 0 ? token : null;
}

function cancelLoginQr(db, userId) {
  return db.prepare("UPDATE users SET login_qr_hash = NULL, login_qr_at = NULL WHERE id = ? AND role = 'official' AND login_qr_hash IS NOT NULL").run(userId).changes > 0;
}

function loginQrUser(db, token) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
  return db.prepare("SELECT * FROM users WHERE login_qr_hash = ? AND role = 'official'").get(qrHash(token)) || null;
}

// Where a station account goes after logging in: its station at whichever of its
// competitions is on today (on today's day), else its start page.
function stationPath(db, user) {
  const station = readStation(user.official_station) || 'home';
  if (user.role !== 'official' || station === 'home') return '/official';
  const { competitions } = officialAccess(user);
  const todays = db
    .prepare(
      `SELECT c.id, (SELECT COUNT(*) FROM competition_dates e WHERE e.competition_id = c.id AND e.event_date <= d.event_date) AS day
       FROM competitions c JOIN competition_dates d ON d.competition_id = c.id
       WHERE c.status = 'closed' AND d.event_date = ? ORDER BY c.event_date, c.id`
    )
    .all(today())
    .find((c) => !competitions || competitions.has(c.id));
  if (!todays) return '/official';
  const base = `/admin/competitions/${todays.id}`;
  const [kind, court, judge] = station.split(':');
  return {
    'weigh-in': `${base}/weigh-in`,
    results: `${base}/results?day=${todays.day}`,
    calls: `${base}/calls?day=${todays.day}`,
    mat: `${base}/mat/${todays.day}/${court}`,
    'poomsae-mat': `${base}/poomsae/mat/${todays.day}/${court}`,
    judge: `${base}/poomsae/judge/${todays.day}/${court}/${judge}`,
  }[kind];
}

// Deletes a coach's account. Their club keeps its athletes and registrations,
// which belong to the club, and the activity log keeps their name. Their
// applications and reset links go with them. Returns the coach, or null.
function deleteCoachAccount(db, userId) {
  const coach = db
    .prepare("SELECT u.id, u.full_name, u.email, c.name AS club FROM users u LEFT JOIN clubs c ON c.id = u.club_id WHERE u.id = ? AND u.role = 'coach'")
    .get(userId);
  if (!coach) return null;
  db.prepare('DELETE FROM users WHERE id = ?').run(coach.id);
  return coach;
}

// What deleting a competition would remove, for the confirm page.
function competitionFootprint(db, competitionId) {
  const count = (sql) => db.prepare(sql).get(competitionId).n;
  return {
    registrations: count('SELECT COUNT(*) AS n FROM registrations WHERE competition_id = ?'),
    poomsae: count('SELECT COUNT(*) AS n FROM poomsae_entries WHERE competition_id = ?'),
    bouts: count('SELECT COUNT(*) AS n FROM bouts WHERE competition_id = ? AND is_bye = 0'),
    results: count('SELECT COUNT(*) AS n FROM bouts WHERE competition_id = ? AND winner_registration_id IS NOT NULL'),
    files: count('SELECT COUNT(*) AS n FROM competition_files WHERE competition_id = ?'),
  };
}

// Deletes a competition and everything in it: bouts, registrations, divisions,
// dates, logo and files. Bouts point at registrations, and registrations at
// weight classes, so they go first, in that order. Athletes stay with their
// clubs, and the activity log keeps its history.
function deleteCompetition(db, competitionId) {
  db.transaction(() => {
    db.prepare('DELETE FROM bouts WHERE competition_id = ?').run(competitionId);
    db.prepare('DELETE FROM division_days WHERE competition_id = ?').run(competitionId);
    db.prepare('DELETE FROM division_courts WHERE competition_id = ?').run(competitionId);
    db.prepare('DELETE FROM poomsae_bouts WHERE competition_id = ?').run(competitionId);
    db.prepare('DELETE FROM registrations WHERE competition_id = ?').run(competitionId);
    db.prepare('DELETE FROM poomsae_entries WHERE competition_id = ?').run(competitionId);
    db.prepare('DELETE FROM competitions WHERE id = ?').run(competitionId);
  })();
}

// Removes an official's account. Any open session ends with it, because each
// request looks the user up afresh. Activity log entries keep their name.
function removeOfficial(db, userId) {
  const official = db.prepare("SELECT id, full_name, COALESCE(email, account_name) AS email FROM users WHERE id = ? AND role = 'official'").get(userId);
  if (!official) return null;
  db.prepare('DELETE FROM users WHERE id = ?').run(official.id);
  return official;
}

// Returns { ok, error? }. A coach belongs to one club and has one open application.
// A coach already in a club can apply to another; they move only once approved.
function applyToClub(db, userId, clubId) {
  const user = db.prepare('SELECT club_id, club_admin FROM users WHERE id = ?').get(userId);
  if (user.club_admin) return { ok: false, error: "A club's own account stays with its club." };
  if (!db.prepare('SELECT 1 FROM clubs WHERE id = ?').get(clubId)) return { ok: false, error: 'Select a club.' };
  if (user.club_id === clubId) return { ok: false, error: 'You are already in that club.' };
  if (db.prepare("SELECT 1 FROM club_applications WHERE user_id = ? AND status = 'pending'").get(userId)) {
    return { ok: false, error: 'You already have an application waiting for approval.' };
  }
  db.prepare('INSERT INTO club_applications (user_id, club_id) VALUES (?, ?)').run(userId, clubId);
  return { ok: true };
}

function approveApplication(db, applicationId) {
  return db.transaction(() => {
    const application = db
      .prepare("SELECT * FROM club_applications WHERE id = ? AND status = 'pending'")
      .get(applicationId);
    if (!application) return false;
    // A coach changing clubs leaves their old one.
    db.prepare(
      "UPDATE club_applications SET status = 'removed', reviewed_at = datetime('now') WHERE user_id = ? AND status = 'approved'"
    ).run(application.user_id);
    db.prepare("UPDATE club_applications SET status = 'approved', reviewed_at = datetime('now') WHERE id = ?").run(applicationId);
    db.prepare('UPDATE users SET club_id = ? WHERE id = ?').run(application.club_id, application.user_id);
    return true;
  })();
}

function rejectApplication(db, applicationId, note) {
  return (
    db
      .prepare(
        `UPDATE club_applications SET status = 'rejected', review_note = ?, reviewed_at = datetime('now')
         WHERE id = ? AND status = 'pending'`
      )
      .run(note, applicationId).changes > 0
  );
}

// The club keeps its fighters and registrations when a coach is removed. A club's own
// account is never removed from its club.
function removeCoach(db, userId) {
  return db.transaction(() => {
    const changed = db.prepare("UPDATE users SET club_id = NULL WHERE id = ? AND role = 'coach' AND club_id IS NOT NULL AND club_admin = 0").run(userId).changes;
    if (changed > 0) {
      db.prepare(
        `UPDATE club_applications SET status = 'removed', reviewed_at = datetime('now')
         WHERE user_id = ? AND status = 'approved'`
      ).run(userId);
    }
    return changed > 0;
  })();
}

// Deletes athlete documents uploaded more than `days` ago, unless the athlete is
// entered in a competition that ended less than `days` ago or hasn't happened
// yet. Coaches upload a fresh one for their next entry. Returns how many went.
function cleanUpDocuments(db, days) {
  const cutoff = `-${Number(days)} days`;
  return db.prepare(
    `DELETE FROM fighter_documents
     WHERE uploaded_at < datetime('now', @cutoff)
       AND fighter_id NOT IN (
         SELECT x.fighter_id FROM (
           SELECT fighter_id, competition_id FROM registrations WHERE status != 'rejected'
           UNION SELECT m.fighter_id, e.competition_id FROM poomsae_members m JOIN poomsae_entries e ON e.id = m.entry_id WHERE e.status != 'rejected'
         ) x
         WHERE (SELECT MAX(d.event_date) FROM competition_dates d WHERE d.competition_id = x.competition_id) >= date('now', @cutoff)
       )`
  ).run({ cutoff }).changes;
}

// PDPA time limits, run hourly by server.js. Athletes nobody has entered for `years` (and added
// at least that long ago) go the way Remove sends them: archived with their card and photo
// deleted when they have results, else deleted. Returns how many.
function cleanUpOldAthletes(db, years) {
  const cutoff = `-${Number(years)} years`;
  const stale = db.prepare(
    `SELECT f.id FROM fighters f
     WHERE f.archived_at IS NULL AND f.created_at < datetime('now', @cutoff)
       AND f.id NOT IN (
         SELECT x.fighter_id FROM (
           SELECT fighter_id, competition_id FROM registrations
           UNION SELECT m.fighter_id, e.competition_id FROM poomsae_members m JOIN poomsae_entries e ON e.id = m.entry_id
         ) x
         WHERE COALESCE((SELECT MAX(d.event_date) FROM competition_dates d WHERE d.competition_id = x.competition_id), '9999') >= date('now', @cutoff)
       )`
  ).all({ cutoff });
  return stale.filter((f) => removeFighter(db, f.id) !== 'active').length;
}

// Activity log entries (logins included) older than `months`.
const cleanUpActivityLog = (db, months) => db.prepare("DELETE FROM activity_log WHERE at < datetime('now', ?)").run(`-${Number(months)} months`).changes;

module.exports = {
  setUserEmail,
  cleanUpOldAthletes, cleanUpActivityLog,
  DESCRIPTION_TEMPLATE,
  describedCompetition,
  savePssSettings,
  officialExpired,
  copyCompetitionSetup,
  liveDayOf,
  OFFICIAL_PERMISSIONS,
  readStation,
  stationLabel,
  officialAccess,
  readOfficialForm,
  updateOfficialAccount,
  makeLoginQr,
  cancelLoginQr,
  loginQrUser,
  stationPath,
  taSheetBouts,
  markTaSheetsPrinted,
  recordInspection,
  courtList,
  competitionStage,
  PASSWORD_COST,
  ONE_TIME_PASSWORD_DAYS,
  competitionStats,
  competitionOverview,
  addNotifications,
  adminIds,
  managerIds,
  organisedIds,
  listOrganisers,
  assignOrganiser,
  unassignOrganiser,
  extendOrganiser,
  removeOrganiser,
  organiserStations,
  listCompetitionPhotos,
  getCompetitionPhoto,
  addCompetitionPhoto,
  deleteCompetitionPhoto,
  createSubAdmin,
  removeSubAdmin,
  saveFighterPhoto,
  getFighterPhoto,
  deleteFighterPhoto,
  cleanUpDocuments,
  today,
  isRegistrationOpen,
  clubBarred,
  listInvites,
  saveInvites,
  loadDivisionSetup,
  countRegistrations,
  saveDivisionSetup,
  saveBeltEvents,
  savePoomsaeAgeGroups,
  applyAllSchedules,
  savePoomsaeDays,
  calledByClub,
  eventDayChoice,
  readEventDay,
  saveEventDay,
  listDesignatedPoomsae,
  saveDesignatedPoomsae,
  drawDivisionPoomsae,
  clubCompetitors,
  recordBoutCall,
  recordPoomsaeCall,
  callablePoomsae,
  calledDivision,
  numberedBouts,
  callTime,
  callText,
  listBoutCalls,
  listCallBatches,
  recordCalls,
  calledCategories,
  calledBouts,
  getEventDates,
  saveEventDates,
  createCompetition,
  enterFighter,
  changeWeightClass,
  saveFighterDocument,
  getFighterDocument,
  saveClubIcon,
  getClubIcon,
  deleteClubIcon,
  clubIconVersions,
  saveCompetitionLogo,
  getCompetitionLogo,
  hasCompetitionLogo,
  competitionLogoVersions,
  listCompetitionFiles,
  getCompetitionFile,
  addCompetitionFile,
  deleteCompetitionFile,
  listNews,
  getNews,
  createNews,
  updateNews,
  deleteNews,
  hasApprovedRegistration,
  hasActiveRegistration,
  hasEntryHistory,
  entryStatusesByFighter,
  removeFighter,
  listNewsFiles,
  getNewsFile,
  addNewsFile,
  deleteNewsFile,
  updateFighter,
  listPoomsaeEntries,
  getPoomsaeEntry,
  enterPoomsae,
  withdrawPoomsae,
  reviewPoomsae,
  recordPoomsaeScore,
  hasPoomsaeScores,
  hasPoomsaeResults,
  loadJudgeMarks,
  loadPoomsaeBrackets,
  loadPoomsaeSettings,
  savePoomsaeSchedule,
  savePoomsaeDivision,
  generatePoomsaeOrder,
  clearPoomsaeOrder,
  poomsaeBoutList,
  poomsaeCourtItems,
  poomsaeCourtQueue,
  competitionResults,
  competitionProgramme,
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
  poomsaeDivisions,
  hasBoutList,
  deleteBoutList,
  generateBoutList,
  swapAthletes,
  withdrawAthlete,
  reinstateAthlete,
  redrawDivision,
  listWithdrawn,
  mergeDivision,
  unmergeRegistration,
  listWeighIns,
  weighInCounts,
  recordWeighIn,
  loadDivisionDays,
  loadDivisionCourts,
  saveDivisionCourts,
  saveDivisionDays,
  loadBoutList,
  listBouts,
  hasResults,
  setCourtMode,
  freePoomsaeDays,
  weighInBouts,
  CARD_REASONS,
  uncheckedCards,
  markCardChecked,
  clearCardCheck,
  reopenCardRejections,
  pendingEntriesOf,
  cardQueue,
  sameCards,
  competitionPlacings,
  recordResult,
  clearResult,
  applyWalkovers,
  clearAllResults,
  createPasswordReset,
  findPasswordReset,
  completePasswordReset,
  REGISTRATION_SELECT,
  DIVISION_ORDER,
  ensureAdmin,
  createClub,
  createClubAdmin,
  resetClubAdminPassword,
  clubAdmins,
  createCoachAccount,
  createOfficialAccount,
  removeOfficial,
  deleteCoachAccount,
  competitionFootprint,
  deleteCompetition,
  applyToClub,
  approveApplication,
  rejectApplication,
  removeCoach,
  deadlinePassed,
  closeExpiredCompetitions,
  timeLeft,
};
