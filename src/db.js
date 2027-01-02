const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { watchWrites } = require('./cache');
const { DEFAULT_POOMSAE_AGE_GROUPS, defaultDesignated } = require('./poomsae');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS clubs (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL COLLATE NOCASE UNIQUE,
  city TEXT NOT NULL,
  -- Three-letter code from src/countries.js (SGP, MAS…), shown with its athletes. Blank: none.
  country TEXT NOT NULL DEFAULT '',
  -- Who to reach about the club (v38): the club account logs in with affiliate_email, and
  -- whatsapp ("+6591234567") is for admins only. Blank on clubs made before v38.
  affiliate_email TEXT NOT NULL DEFAULT '',
  whatsapp TEXT NOT NULL DEFAULT '',
  -- For a school, its levels ("secondary,tertiary", see src/entryRule.js). Blank: not a school.
  school_levels TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  -- Everyone but a station official account (which logs in by account_name) has one.
  email TEXT COLLATE NOCASE UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'coach', 'official', 'organiser')),
  full_name TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  club_id INTEGER REFERENCES clubs(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  -- My settings: 'auto', 'dark' or 'light', and which emails they want (JSON of opt-outs).
  theme TEXT NOT NULL DEFAULT 'auto',
  language TEXT,
  email_opt_out TEXT NOT NULL DEFAULT '[]',
  -- Two-step login: the authenticator secret, and hashes of one-time recovery codes.
  totp_secret TEXT,
  totp_recovery TEXT NOT NULL DEFAULT '[]',
  totp_last_step INTEGER,
  -- The one main admin: only they add or remove other admins, and no one else can remove them.
  owner INTEGER NOT NULL DEFAULT 0,
  -- Set for a new sub-admin, whose emailed one-time password must be replaced at first login.
  must_change_password INTEGER NOT NULL DEFAULT 0,
  -- A club's own account (v38): a coach of its club who also approves, rejects and removes
  -- that club's coaches. It can't leave the club or be removed from it.
  club_admin INTEGER NOT NULL DEFAULT 0,
  -- When a club account's one-time password was last sent, and when it was reminded to log in (v39).
  invited_at TEXT,
  invite_reminded_at TEXT,
  -- When they last logged in (v46); when an emailed one-time password stops working (ms,
  -- NULL: never); and 1 while a coach who signed up hasn't confirmed their email.
  last_login_at TEXT,
  temp_password_expires_at INTEGER,
  email_unconfirmed INTEGER NOT NULL DEFAULT 0,
  -- Officials: a shared station account's login name ("Weigh-in station"), unique ignoring
  -- case; what it may do (JSON list of OFFICIAL_PERMISSIONS keys); which competitions (JSON
  -- list of ids, NULL for all); where it lands (a station, see officialStations); and the
  -- hash of its login QR's secret, with when the QR was made.
  account_name TEXT,
  official_permissions TEXT NOT NULL DEFAULT '["weigh_in","results","poomsae_scoring","poomsae_judge","calls"]',
  official_competitions TEXT,
  official_station TEXT NOT NULL DEFAULT 'home',
  login_qr_hash TEXT,
  login_qr_at TEXT
);

CREATE TABLE IF NOT EXISTS club_applications (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  club_id INTEGER NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'removed')),
  review_note TEXT NOT NULL DEFAULT '',
  reviewed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_one_pending_application ON club_applications(user_id) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS fighters (
  id INTEGER PRIMARY KEY,
  club_id INTEGER NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  gender TEXT NOT NULL CHECK (gender IN ('M', 'F')),
  date_of_birth TEXT NOT NULL,
  belt_rank INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_fighters_club ON fighters(club_id);

CREATE TABLE IF NOT EXISTS competitions (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  event_date TEXT NOT NULL,
  registration_deadline TEXT NOT NULL,
  registration_deadline_time TEXT NOT NULL DEFAULT '23:59',
  venue TEXT NOT NULL,
  -- Where Google Maps finds the venue (address, place name or "lat,lng"). Blank: no map.
  map_query TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  age_basis TEXT NOT NULL DEFAULT 'year' CHECK (age_basis IN ('year', 'date')),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'open', 'closed')),
  bout_courts INTEGER NOT NULL DEFAULT 2,
  bout_start TEXT NOT NULL DEFAULT '09:00',
  bout_minutes INTEGER NOT NULL DEFAULT 10,
  bout_rest_minutes INTEGER NOT NULL DEFAULT 0,
  -- Most entries one club may have in a single division. NULL: no limit.
  max_per_club_division INTEGER,
  -- Which clubs may enter (src/entryRule.js): schools use school_levels, invite uses competition_invites.
  open_to TEXT NOT NULL DEFAULT 'international',
  school_levels TEXT NOT NULL DEFAULT '',
  -- Which events clubs can enter. Fixed once entries exist.
  events TEXT NOT NULL DEFAULT 'kyorugi' CHECK (events IN ('kyorugi', 'poomsae', 'both')),
  -- How poomsae divisions are decided, and how many go from a score round into the bracket.
  poomsae_format TEXT NOT NULL DEFAULT 'score' CHECK (poomsae_format IN ('score', 'elimination', 'cut')),
  poomsae_cut INTEGER NOT NULL DEFAULT 16,
  -- Poomsae shares the kyorugi courts (Court 1 and up); poomsae_courts is how many it uses.
  poomsae_courts INTEGER NOT NULL DEFAULT 1,
  poomsae_start TEXT NOT NULL DEFAULT '09:00',
  poomsae_minutes INTEGER NOT NULL DEFAULT 5,
  poomsae_rest_minutes INTEGER NOT NULL DEFAULT 0,
  -- Judges scoring each poomsae performance. One: the official enters the final score.
  poomsae_judges INTEGER NOT NULL DEFAULT 1,
  -- Kyorugi and poomsae share the courts: which runs first on a court each day.
  court_order TEXT NOT NULL DEFAULT 'kyorugi' CHECK (court_order IN ('kyorugi', 'poomsae')),
  -- When the poomsae performance lists, and separately the brackets, were published.
  poomsae_published_at TEXT,
  poomsae_brackets_published_at TEXT,
  bouts_published_at TEXT,
  reminder_sent_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Each athlete's belt proof. Kept in the database so one backup covers everything.
-- Select the data column only when serving a file.
CREATE TABLE IF NOT EXISTS fighter_documents (
  fighter_id INTEGER PRIMARY KEY REFERENCES fighters(id) ON DELETE CASCADE,
  doc_type TEXT NOT NULL,
  content_type TEXT NOT NULL,
  data BLOB NOT NULL,
  uploaded_by INTEGER,
  uploaded_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Plain ids, not foreign keys, so entries outlive whatever they describe.
CREATE TABLE IF NOT EXISTS activity_log (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  user_id INTEGER,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  summary TEXT NOT NULL,
  competition_id INTEGER
);
CREATE INDEX IF NOT EXISTS idx_activity_competition ON activity_log(competition_id);

-- Only a hash of each token is stored, so a database leak can't reset passwords.
CREATE TABLE IF NOT EXISTS password_resets (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

-- Wrong passwords in a row (src/logins.js), by account ('user:12') or, for names nobody
-- has, a hash of what was typed. Gone after a day, or once they log in.
CREATE TABLE IF NOT EXISTS login_attempts (
  key TEXT PRIMARY KEY,
  fails INTEGER NOT NULL,
  wait_until INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Browsers each account has logged in from, by a hash of their device cookie.
CREATE TABLE IF NOT EXISTS known_devices (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL,
  used_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, token_hash)
);

-- The link emailed to a coach to confirm their address: only its hash, the newest one.
CREATE TABLE IF NOT EXISTS email_confirmations (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

-- Every day of a competition. competitions.event_date stays as the first day,
-- which ages are calculated from.
-- Who organises a competition (users with the role "organiser"). Their access ends
-- ORGANISER_DAYS after its last day, or on access_until when an admin set a later date.
CREATE TABLE IF NOT EXISTS competition_organisers (
  competition_id INTEGER NOT NULL REFERENCES competitions(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  access_until TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (competition_id, user_id)
);

-- The clubs an invite-only competition lets in.
CREATE TABLE IF NOT EXISTS competition_invites (
  competition_id INTEGER NOT NULL REFERENCES competitions(id) ON DELETE CASCADE,
  club_id INTEGER NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
  notified_at TEXT, -- when its coaches were told (notifyInvitedClubs)
  PRIMARY KEY (competition_id, club_id)
);

CREATE TABLE IF NOT EXISTS competition_dates (
  competition_id INTEGER NOT NULL REFERENCES competitions(id) ON DELETE CASCADE,
  event_date TEXT NOT NULL,
  PRIMARY KEY (competition_id, event_date)
);

CREATE TABLE IF NOT EXISTS age_groups (
  id INTEGER PRIMARY KEY,
  competition_id INTEGER NOT NULL REFERENCES competitions(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  min_age INTEGER NOT NULL,
  max_age INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS belt_groups (
  id INTEGER PRIMARY KEY,
  competition_id INTEGER NOT NULL REFERENCES competitions(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  min_rank INTEGER NOT NULL,
  max_rank INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS weight_classes (
  id INTEGER PRIMARY KEY,
  competition_id INTEGER NOT NULL REFERENCES competitions(id) ON DELETE CASCADE,
  age_group_id INTEGER NOT NULL REFERENCES age_groups(id) ON DELETE CASCADE,
  gender TEXT NOT NULL CHECK (gender IN ('M', 'F')),
  label TEXT NOT NULL,
  max_kg REAL
);

CREATE TABLE IF NOT EXISTS registrations (
  id INTEGER PRIMARY KEY,
  competition_id INTEGER NOT NULL REFERENCES competitions(id) ON DELETE CASCADE,
  fighter_id INTEGER NOT NULL REFERENCES fighters(id) ON DELETE RESTRICT,
  club_id INTEGER NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
  age_at_event INTEGER NOT NULL,
  age_group_id INTEGER NOT NULL REFERENCES age_groups(id),
  belt_group_id INTEGER NOT NULL REFERENCES belt_groups(id),
  weight_class_id INTEGER NOT NULL REFERENCES weight_classes(id),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  review_note TEXT NOT NULL DEFAULT '',
  reviewed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  -- Weigh-in result. Only the outcome is kept, never the weight itself.
  weigh_status TEXT CHECK (weigh_status IN ('passed', 'no_show', 'disqualified')),
  weighed_at TEXT,
  -- The class the coach entered, kept when the athlete is moved at weigh-in.
  entered_weight_class_id INTEGER REFERENCES weight_classes(id),
  -- The division (gender-age-belt-weight ids) an admin moved this entry out of,
  -- to give a lone athlete an opponent. Undo restores it.
  merged_from TEXT,
  -- Taken out of a drawn bout list by an admin, for example after an injury.
  withdrawn_at TEXT,
  -- When an admin or official ticked that the athlete passed inspection (kit,
  -- protectors, nails) at the weigh-in. NULL until then.
  inspected_at TEXT,
  withdrawal_note TEXT NOT NULL DEFAULT '',
  UNIQUE (competition_id, fighter_id)
);
CREATE INDEX IF NOT EXISTS idx_registrations_club ON registrations(club_id);

CREATE TABLE IF NOT EXISTS bouts (
  id INTEGER PRIMARY KEY,
  competition_id INTEGER NOT NULL REFERENCES competitions(id) ON DELETE CASCADE,
  gender TEXT NOT NULL,
  age_group_id INTEGER NOT NULL REFERENCES age_groups(id),
  belt_group_id INTEGER NOT NULL REFERENCES belt_groups(id),
  weight_class_id INTEGER NOT NULL REFERENCES weight_classes(id),
  round INTEGER NOT NULL,
  total_rounds INTEGER NOT NULL,
  position INTEGER NOT NULL,
  bout_number INTEGER,
  blue_registration_id INTEGER REFERENCES registrations(id),
  red_registration_id INTEGER REFERENCES registrations(id),
  is_bye INTEGER NOT NULL DEFAULT 0,
  blue_seed INTEGER,
  red_seed INTEGER,
  day INTEGER,
  court INTEGER,
  start_time TEXT,
  winner_registration_id INTEGER REFERENCES registrations(id),
  -- Won without a fight, because the other athlete failed or missed the weigh-in.
  walkover INTEGER NOT NULL DEFAULT 0,
  -- How the bout was won (a WIN_TYPES code) and its score, such as "2-1". Optional.
  win_type TEXT,
  score TEXT,
  -- Neither athlete could fight (both out at the weigh-in): decided with no winner.
  no_contest INTEGER NOT NULL DEFAULT 0,
  -- When the bout's TA sheet (the officials' scoring sheet) was last printed.
  ta_printed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_bouts_competition ON bouts(competition_id);

-- Admin news posts. "public" posts show to everyone, "members" posts only to
-- logged-in coaches and admins. Bodies are plain text, shown escaped.
CREATE TABLE IF NOT EXISTS news_posts (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  audience TEXT NOT NULL DEFAULT 'public' CHECK (audience IN ('public', 'members')),
  pinned INTEGER NOT NULL DEFAULT 0,
  author_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_news_created ON news_posts(created_at);

-- Documents attached to a news post (PDF, Word, Excel or pictures), always sent as downloads.
CREATE TABLE IF NOT EXISTS news_files (
  id INTEGER PRIMARY KEY,
  news_id INTEGER NOT NULL REFERENCES news_posts(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  data BLOB NOT NULL,
  uploaded_by INTEGER,
  uploaded_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_news_files ON news_files(news_id);

-- Each competition's logo, required before it opens for registration.
CREATE TABLE IF NOT EXISTS competition_logos (
  competition_id INTEGER PRIMARY KEY REFERENCES competitions(id) ON DELETE CASCADE,
  content_type TEXT NOT NULL,
  data BLOB NOT NULL,
  uploaded_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Files the admin attaches to a competition (prospectus, rules, forms). Anyone who
-- can see the competition can download them. Never SELECT data in lists.
-- Pictures shown on a competition's page, up to MAX_COMPETITION_PHOTOS each.
-- They follow the competition's visibility, like its logo and files.
CREATE TABLE IF NOT EXISTS competition_photos (
  id INTEGER PRIMARY KEY,
  competition_id INTEGER NOT NULL REFERENCES competitions(id) ON DELETE CASCADE,
  content_type TEXT NOT NULL,
  data BLOB NOT NULL,
  uploaded_by INTEGER,
  uploaded_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS competition_files (
  id INTEGER PRIMARY KEY,
  competition_id INTEGER NOT NULL REFERENCES competitions(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  data BLOB NOT NULL,
  uploaded_by INTEGER,
  uploaded_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_competition_files ON competition_files(competition_id);

-- Each club's icon, set by its coaches. Select the data column only when serving it.
-- An athlete's photo, for the club's list, the officials' athlete page and the
-- printed athlete card. Never shown on public pages: many athletes are minors.
CREATE TABLE IF NOT EXISTS fighter_photos (
  fighter_id INTEGER PRIMARY KEY REFERENCES fighters(id) ON DELETE CASCADE,
  content_type TEXT NOT NULL,
  data BLOB NOT NULL,
  uploaded_by INTEGER,
  uploaded_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS club_icons (
  club_id INTEGER PRIMARY KEY REFERENCES clubs(id) ON DELETE CASCADE,
  content_type TEXT NOT NULL,
  data BLOB NOT NULL,
  uploaded_by INTEGER,
  uploaded_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Divisions the admin pinned to an event day. The rest are placed automatically.
-- Kept apart from bouts so a redraw keeps the choice. Day is a position in the
-- sorted competition_dates list, like bouts.day.
CREATE TABLE IF NOT EXISTS division_days (
  competition_id INTEGER NOT NULL REFERENCES competitions(id) ON DELETE CASCADE,
  gender TEXT NOT NULL,
  age_group_id INTEGER NOT NULL REFERENCES age_groups(id) ON DELETE CASCADE,
  belt_group_id INTEGER NOT NULL REFERENCES belt_groups(id) ON DELETE CASCADE,
  weight_class_id INTEGER NOT NULL REFERENCES weight_classes(id) ON DELETE CASCADE,
  day INTEGER NOT NULL,
  PRIMARY KEY (competition_id, gender, age_group_id, belt_group_id, weight_class_id)
);

-- A kyorugi division the admin put on a chosen court (Auto otherwise), like division_days.
CREATE TABLE IF NOT EXISTS division_courts (
  competition_id INTEGER NOT NULL REFERENCES competitions(id) ON DELETE CASCADE,
  gender TEXT NOT NULL,
  age_group_id INTEGER NOT NULL REFERENCES age_groups(id) ON DELETE CASCADE,
  belt_group_id INTEGER NOT NULL REFERENCES belt_groups(id) ON DELETE CASCADE,
  weight_class_id INTEGER NOT NULL REFERENCES weight_classes(id) ON DELETE CASCADE,
  court INTEGER NOT NULL,
  PRIMARY KEY (competition_id, gender, age_group_id, belt_group_id, weight_class_id)
);

-- Poomsae has its own age groups (Under 30, Under 40...), apart from kyorugi's.
CREATE TABLE IF NOT EXISTS poomsae_age_groups (
  id INTEGER PRIMARY KEY,
  competition_id INTEGER NOT NULL REFERENCES competitions(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  min_age INTEGER NOT NULL,
  max_age INTEGER NOT NULL,
  -- The designated poomsae this age group draws from, a JSON list of names.
  designated TEXT NOT NULL DEFAULT '[]',
  -- Which events use it: individual, team (pairs and teams) or freestyle (AGE_FAMILIES).
  family TEXT NOT NULL DEFAULT 'individual'
);

-- Poomsae entries: one athlete (individual), two (pair) or three (team) from
-- one club. Divisions are event + gender (X: mixed) + age group + belt group,
-- stored at entry time like registrations. score is the final judged score.
CREATE TABLE IF NOT EXISTS poomsae_entries (
  id INTEGER PRIMARY KEY,
  competition_id INTEGER NOT NULL REFERENCES competitions(id) ON DELETE CASCADE,
  club_id INTEGER NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
  event TEXT NOT NULL,
  gender TEXT NOT NULL CHECK (gender IN ('M', 'F', 'X')),
  age_group_id INTEGER NOT NULL REFERENCES poomsae_age_groups(id),
  belt_group_id INTEGER NOT NULL REFERENCES belt_groups(id),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  review_note TEXT NOT NULL DEFAULT '',
  reviewed_at TEXT,
  score REAL,
  scored_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  -- Place in its division's random performance order, and when it performs.
  perform_order INTEGER,
  perform_time TEXT,
  -- Raised for the winner of a re-performance between tied entries (higher placed).
  tie_break INTEGER
);
CREATE INDEX IF NOT EXISTS idx_poomsae_entries_competition ON poomsae_entries(competition_id);

-- WT score sheets: one per judge, per poomsae (form 1 or 2; freestyle has 1), per
-- performance. A performance is an entry in a score round (bout_id 0) or one side of
-- a bracket bout. minor and major are recognized accuracy's mistakes; parts are the
-- other marks in SCORE_SHEETS order, a JSON list.
CREATE TABLE IF NOT EXISTS poomsae_sheets (
  entry_id INTEGER NOT NULL REFERENCES poomsae_entries(id) ON DELETE CASCADE,
  bout_id INTEGER NOT NULL DEFAULT 0,
  form INTEGER NOT NULL,
  judge INTEGER NOT NULL,
  minor INTEGER NOT NULL DEFAULT 0,
  major INTEGER NOT NULL DEFAULT 0,
  parts TEXT NOT NULL,
  sent_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (entry_id, bout_id, form, judge)
);

-- A performance's referee calls (penalty codes, warnings) and, once every sheet is
-- in, its result: the two halves (accuracy or technical, and presentation), the
-- total with every mark (all_total, for tie-breaks) and the score after penalties.
CREATE TABLE IF NOT EXISTS poomsae_performances (
  entry_id INTEGER NOT NULL REFERENCES poomsae_entries(id) ON DELETE CASCADE,
  bout_id INTEGER NOT NULL DEFAULT 0,
  penalties TEXT NOT NULL DEFAULT '[]',
  warnings INTEGER NOT NULL DEFAULT 0,
  first_score REAL,
  second_score REAL,
  all_total REAL,
  score REAL,
  PRIMARY KEY (entry_id, bout_id)
);

-- Each judge's mark for a poomsae entry. The entry's score is worked out from them.
CREATE TABLE IF NOT EXISTS poomsae_judge_scores (
  entry_id INTEGER NOT NULL REFERENCES poomsae_entries(id) ON DELETE CASCADE,
  judge INTEGER NOT NULL,
  score REAL NOT NULL,
  PRIMARY KEY (entry_id, judge)
);

CREATE TABLE IF NOT EXISTS poomsae_members (
  entry_id INTEGER NOT NULL REFERENCES poomsae_entries(id) ON DELETE CASCADE,
  fighter_id INTEGER NOT NULL REFERENCES fighters(id) ON DELETE RESTRICT,
  age_at_event INTEGER NOT NULL,
  PRIMARY KEY (entry_id, fighter_id)
);
CREATE INDEX IF NOT EXISTS idx_poomsae_members_fighter ON poomsae_members(fighter_id);

-- Single-elimination poomsae brackets, one per division (division_key is
-- event-gender-age-belt ids). Winners fill the next bout's slot, as in kyorugi.
CREATE TABLE IF NOT EXISTS poomsae_bouts (
  id INTEGER PRIMARY KEY,
  competition_id INTEGER NOT NULL REFERENCES competitions(id) ON DELETE CASCADE,
  division_key TEXT NOT NULL,
  round INTEGER NOT NULL,
  total_rounds INTEGER NOT NULL,
  position INTEGER NOT NULL,
  bout_number INTEGER,
  blue_entry_id INTEGER REFERENCES poomsae_entries(id),
  red_entry_id INTEGER REFERENCES poomsae_entries(id),
  is_bye INTEGER NOT NULL DEFAULT 0,
  blue_seed INTEGER,
  red_seed INTEGER,
  winner_entry_id INTEGER REFERENCES poomsae_entries(id),
  -- How it was won (POOMSAE_WIN_TYPES).
  win_type TEXT,
  day INTEGER,
  court INTEGER,
  start_time TEXT
);
CREATE INDEX IF NOT EXISTS idx_poomsae_bouts_division ON poomsae_bouts(competition_id, division_key);

-- A poomsae division's own choices. NULL keeps the competition's format and cut,
-- and an automatic day.
-- Bout calling: each call of a range of kyorugi bout numbers on one day, on
-- every court (court 0) or one court, newest last. The call screen shows the latest.
CREATE TABLE IF NOT EXISTS bout_calls (
  id INTEGER PRIMARY KEY,
  competition_id INTEGER NOT NULL REFERENCES competitions(id) ON DELETE CASCADE,
  day INTEGER NOT NULL,
  court INTEGER NOT NULL DEFAULT 0,
  from_number INTEGER NOT NULL,
  to_number INTEGER NOT NULL,
  called_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  called_at TEXT NOT NULL DEFAULT (datetime('now')),
  -- A poomsae division called instead: its key, 'list' or 'bracket', and its title then.
  division_key TEXT,
  stage TEXT,
  label TEXT,
  -- Calls made with one press share a batch (the first call's id); NULL is a call on its own.
  batch_id INTEGER
);

-- In-app notices for coaches and admins, shown on /notifications.
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  text TEXT NOT NULL,
  link TEXT,
  read_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, id);

-- A browser or phone someone turned notifications on for (src/push.js): its push
-- service address and keys. Deleted with the person, or when the service says it ended.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions(user_id);

CREATE TABLE IF NOT EXISTS poomsae_divisions (
  competition_id INTEGER NOT NULL REFERENCES competitions(id) ON DELETE CASCADE,
  division_key TEXT NOT NULL,
  format TEXT CHECK (format IN ('score', 'elimination', 'cut')),
  cut INTEGER,
  day INTEGER,
  -- Scheduling: the order lists and brackets were made in, and where the list runs.
  list_seq INTEGER,
  bracket_seq INTEGER,
  list_day INTEGER,
  list_court INTEGER,
  -- The two poomsae drawn for the performance list and for the bracket (JSON lists).
  list_draw TEXT,
  bracket_draw TEXT,
  -- The court the admin chose for this division (NULL: any court).
  court_pin INTEGER,
  PRIMARY KEY (competition_id, division_key)
);

-- The Settings page. Keys are listed with their defaults in src/settings.js.
CREATE TABLE IF NOT EXISTS site_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- The organiser's logo for the top bar, set on the Settings page.
CREATE TABLE IF NOT EXISTS site_logo (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  content_type TEXT NOT NULL,
  data BLOB NOT NULL,
  uploaded_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  sid TEXT PRIMARY KEY,
  sess TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
`;

// Version 1: nine belts become Blue, Red and Black. White to Blue become Blue,
// Purple to Red become Red. Registrations move to the matching new belt group.
function migrateBelts(db) {
  db.transaction(() => {
    db.exec('UPDATE fighters SET belt_rank = CASE WHEN belt_rank <= 5 THEN 1 WHEN belt_rank <= 8 THEN 2 ELSE 3 END');

    const insertGroup = db.prepare('INSERT INTO belt_groups (competition_id, name, min_rank, max_rank) VALUES (?, ?, ?, ?)');
    const moveRegistrations = db.prepare(
      `UPDATE registrations SET belt_group_id = ?
       WHERE competition_id = ? AND fighter_id IN (SELECT id FROM fighters WHERE belt_rank = ?)`
    );
    db.prepare('SELECT id FROM competitions').all().forEach(({ id }) => {
      const oldIds = db.prepare('SELECT id FROM belt_groups WHERE competition_id = ?').all(id).map((g) => g.id);
      [['Blue Belt', 1], ['Red Belt', 2], ['Black Belt', 3]].map(([name, rank]) => ({ name, min_rank: rank, max_rank: rank })).forEach((group) => {
        const newId = insertGroup.run(id, group.name, group.min_rank, group.max_rank).lastInsertRowid;
        moveRegistrations.run(newId, id, group.min_rank);
      });
      oldIds.forEach((oldId) => db.prepare('DELETE FROM belt_groups WHERE id = ?').run(oldId));
    });
    db.pragma('user_version = 1');
  })();
}

function addColumnIfMissing(db, table, column, definition) {
  const exists = db.pragma(`table_info(${table})`).some((c) => c.name === column);
  if (!exists) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

// Version 2: bracket-style bout lists need seeds and a schedule. Draws made before
// this have neither, so they are cleared and must be generated again.
function migrateSchedule(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'competitions', 'bout_courts', 'INTEGER NOT NULL DEFAULT 2');
    addColumnIfMissing(db, 'competitions', 'bout_days', 'INTEGER NOT NULL DEFAULT 1');
    addColumnIfMissing(db, 'competitions', 'bout_start', "TEXT NOT NULL DEFAULT '09:00'");
    addColumnIfMissing(db, 'competitions', 'bout_minutes', 'INTEGER NOT NULL DEFAULT 10');
    ['blue_seed INTEGER', 'red_seed INTEGER', 'day INTEGER', 'court INTEGER', 'start_time TEXT'].forEach((column) => {
      const [name, type] = column.split(' ');
      addColumnIfMissing(db, 'bouts', name, type);
    });
    db.exec('DELETE FROM bouts');
    db.pragma('user_version = 2');
  })();
}

// Version 3: club accounts become coach accounts, each approved for their club.
// Clubs keep their fighters. Contact details move from the club to the coach.
function migrateCoaches(db) {
  db.transaction(() => {
    const userColumns = db.pragma('table_info(users)').map((c) => c.name);
    const clubColumns = db.pragma('table_info(clubs)').map((c) => c.name);

    if (!userColumns.includes('full_name')) {
      const hasContact = clubColumns.includes('coach_name');
      db.exec(`
        CREATE TABLE users_new (
          id INTEGER PRIMARY KEY,
          email TEXT NOT NULL COLLATE NOCASE UNIQUE,
          password_hash TEXT NOT NULL,
          role TEXT NOT NULL CHECK (role IN ('admin', 'coach')),
          full_name TEXT NOT NULL DEFAULT '',
          phone TEXT NOT NULL DEFAULT '',
          club_id INTEGER REFERENCES clubs(id) ON DELETE SET NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        INSERT INTO users_new (id, email, password_hash, role, full_name, phone, club_id, created_at)
          SELECT u.id, u.email, u.password_hash, CASE u.role WHEN 'club' THEN 'coach' ELSE u.role END,
                 ${hasContact ? "COALESCE(c.coach_name, '')" : "''"}, ${hasContact ? "COALESCE(c.phone, '')" : "''"},
                 u.club_id, u.created_at
          FROM users u LEFT JOIN clubs c ON c.id = u.club_id;
        DROP TABLE users;
        ALTER TABLE users_new RENAME TO users;
        INSERT INTO club_applications (user_id, club_id, status, reviewed_at)
          SELECT id, club_id, 'approved', datetime('now') FROM users WHERE club_id IS NOT NULL;
      `);
    }
    if (clubColumns.includes('coach_name')) db.exec('ALTER TABLE clubs DROP COLUMN coach_name');
    if (clubColumns.includes('phone')) db.exec('ALTER TABLE clubs DROP COLUMN phone');
    addColumnIfMissing(db, 'competitions', 'registration_deadline_time', "TEXT NOT NULL DEFAULT '23:59'");
    db.pragma('user_version = 3');
  })();
}

// Version 4: competitions list their actual dates, replacing a count of days.
// A count of N becomes N consecutive dates from the event date.
function migrateEventDates(db) {
  db.transaction(() => {
    const insert = db.prepare('INSERT OR IGNORE INTO competition_dates (competition_id, event_date) VALUES (?, ?)');
    db.prepare('SELECT * FROM competitions').all().forEach((competition) => {
      const start = new Date(`${competition.event_date}T00:00:00Z`);
      for (let i = 0; i < (competition.bout_days || 1); i += 1) {
        const day = new Date(start.getTime() + i * 86400000);
        insert.run(competition.id, day.toISOString().slice(0, 10));
      }
    });
    if (db.pragma('table_info(competitions)').some((c) => c.name === 'bout_days')) {
      db.exec('ALTER TABLE competitions DROP COLUMN bout_days');
    }
    db.pragma('user_version = 4');
  })();
}

// Version 5: coaches pick a weight class instead of declaring a weight, bouts
// record winners, and bout lists can be published to coaches.
function migrateResults(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'competitions', 'bouts_published_at', 'TEXT');
    addColumnIfMissing(db, 'competitions', 'reminder_sent_at', 'TEXT');
    addColumnIfMissing(db, 'bouts', 'winner_registration_id', 'INTEGER REFERENCES registrations(id)');
    if (db.pragma('table_info(registrations)').some((c) => c.name === 'declared_weight_kg')) {
      db.exec('ALTER TABLE registrations DROP COLUMN declared_weight_kg');
    }
    db.pragma('user_version = 5');
  })();
}

// Version 6: a minimum rest between a fighter's bouts. Existing competitions get
// none, so their schedules stay as they are until the admin sets one.
function migrateRest(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'competitions', 'bout_rest_minutes', 'INTEGER NOT NULL DEFAULT 0');
    db.pragma('user_version = 6');
  })();
}

// Version 7: weigh-in results on registrations. Nobody has been weighed yet, so
// existing registrations start empty and still go into the draw.
function migrateWeighIn(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'registrations', 'weigh_status', "TEXT CHECK (weigh_status IN ('passed', 'no_show', 'disqualified'))");
    addColumnIfMissing(db, 'registrations', 'weighed_at', 'TEXT');
    addColumnIfMissing(db, 'registrations', 'entered_weight_class_id', 'INTEGER REFERENCES weight_classes(id)');
    db.pragma('user_version = 7');
  })();
}

// Version 8: an "official" role. SQLite can't change a CHECK constraint, so the
// users table is rebuilt the way SQLite documents: with foreign keys off, so the
// tables pointing at users (applications, resets, news) keep their rows.
function migrateOfficialRole(db) {
  const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'").get();
  if (!sql.includes("'official'")) {
    db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        db.exec(`
          CREATE TABLE users_new (
            id INTEGER PRIMARY KEY,
            email TEXT NOT NULL COLLATE NOCASE UNIQUE,
            password_hash TEXT NOT NULL,
            role TEXT NOT NULL CHECK (role IN ('admin', 'coach', 'official')),
            full_name TEXT NOT NULL DEFAULT '',
            phone TEXT NOT NULL DEFAULT '',
            club_id INTEGER REFERENCES clubs(id) ON DELETE SET NULL,
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
          );
          INSERT INTO users_new (id, email, password_hash, role, full_name, phone, club_id, created_at)
            SELECT id, email, password_hash, role, full_name, phone, club_id, created_at FROM users;
          DROP TABLE users;
          ALTER TABLE users_new RENAME TO users;
        `);
        const broken = db.pragma('foreign_key_check');
        if (broken.length > 0) throw new Error(`Rebuilding users broke ${broken.length} foreign key(s).`);
      })();
    } finally {
      db.pragma('foreign_keys = ON');
    }
  }
  db.pragma('user_version = 8');
}

// Version 9: athletes can be withdrawn from a drawn bout list. Nobody is yet.
function migrateWithdrawals(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'registrations', 'withdrawn_at', 'TEXT');
    addColumnIfMissing(db, 'registrations', 'withdrawal_note', "TEXT NOT NULL DEFAULT ''");
    db.pragma('user_version = 9');
  })();
}

// Version 10: entries can be moved into another division to give a lone athlete
// an opponent. None have been yet.
function migrateMerges(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'registrations', 'merged_from', 'TEXT');
    db.pragma('user_version = 10');
  })();
}

// Version 11: an optional cap on entries per club in each division. Existing
// competitions get none, so nothing they already accept changes.
function migrateClubLimit(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'competitions', 'max_per_club_division', 'INTEGER');
    db.pragma('user_version = 11');
  })();
}

// Version 12: competitions can hold poomsae. Existing ones are kyorugi only, as
// before. The poomsae tables are new, so the schema above creates them.
function migrateEvents(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'competitions', 'events', "TEXT NOT NULL DEFAULT 'kyorugi' CHECK (events IN ('kyorugi', 'poomsae', 'both'))");
    db.pragma('user_version = 12');
  })();
}

// Version 13: poomsae gets its own age groups. Each competition gets the
// default brackets, and entries made under version 12 (which used the kyorugi
// age groups) move to the bracket of their oldest athlete, or the nearest one.
// The entries table is rebuilt to point at the new groups, with foreign keys off
// so poomsae_members keeps its rows, as in version 8.
function migratePoomsaeAges(db) {
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      const insert = db.prepare('INSERT INTO poomsae_age_groups (competition_id, name, min_age, max_age) VALUES (?, ?, ?, ?)');
      db.prepare('SELECT id FROM competitions WHERE id NOT IN (SELECT competition_id FROM poomsae_age_groups)').all().forEach(({ id }) => {
        DEFAULT_POOMSAE_AGE_GROUPS.forEach((g) => insert.run(id, g.name, g.min_age, g.max_age));
      });
      const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'poomsae_entries'").get();
      if (!sql.includes('poomsae_age_groups')) {
        db.exec(`
          CREATE TABLE poomsae_entries_new (
            id INTEGER PRIMARY KEY,
            competition_id INTEGER NOT NULL REFERENCES competitions(id) ON DELETE CASCADE,
            club_id INTEGER NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
            event TEXT NOT NULL CHECK (event IN ('individual', 'pair', 'team')),
            gender TEXT NOT NULL CHECK (gender IN ('M', 'F', 'X')),
            age_group_id INTEGER NOT NULL REFERENCES poomsae_age_groups(id),
            belt_group_id INTEGER NOT NULL REFERENCES belt_groups(id),
            status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
            review_note TEXT NOT NULL DEFAULT '',
            reviewed_at TEXT,
            score REAL,
            scored_at TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
          );
          INSERT INTO poomsae_entries_new SELECT id, competition_id, club_id, event, gender, age_group_id, belt_group_id,
            status, review_note, reviewed_at, score, scored_at, created_at FROM poomsae_entries;
          DROP TABLE poomsae_entries;
          ALTER TABLE poomsae_entries_new RENAME TO poomsae_entries;
          CREATE INDEX IF NOT EXISTS idx_poomsae_entries_competition ON poomsae_entries(competition_id);
        `);
        const groups = db.prepare('SELECT * FROM poomsae_age_groups WHERE competition_id = ?');
        const move = db.prepare('UPDATE poomsae_entries SET age_group_id = ? WHERE id = ?');
        db.prepare(
          'SELECT e.id, e.competition_id, MAX(m.age_at_event) AS age FROM poomsae_entries e JOIN poomsae_members m ON m.entry_id = e.id GROUP BY e.id'
        ).all().forEach((entry) => {
          const gap = (g) => (entry.age < g.min_age ? g.min_age - entry.age : entry.age > g.max_age ? entry.age - g.max_age : 0);
          const [best] = groups.all(entry.competition_id).sort((a, b) => gap(a) - gap(b));
          move.run(best.id, entry.id);
        });
      }
      const broken = db.pragma('foreign_key_check');
      if (broken.length > 0) throw new Error(`Moving poomsae entries broke ${broken.length} foreign key(s).`);
      db.pragma('user_version = 13');
    })();
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

// Version 14: poomsae can be single elimination, or a score round then a
// bracket. Existing competitions keep ranking by score.
function migratePoomsaeFormat(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'competitions', 'poomsae_format', "TEXT NOT NULL DEFAULT 'score' CHECK (poomsae_format IN ('score', 'elimination', 'cut'))");
    addColumnIfMissing(db, 'competitions', 'poomsae_cut', 'INTEGER NOT NULL DEFAULT 16');
    db.pragma('user_version = 14');
  })();
}

// Version 15: poomsae brackets get a day, court and time, and each division can
// choose its own format, cut and day. Brackets drawn before have no times yet;
// the admin's next draw or schedule save gives them one.
function migratePoomsaeSchedule(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'competitions', 'poomsae_courts', 'INTEGER NOT NULL DEFAULT 1');
    addColumnIfMissing(db, 'competitions', 'poomsae_start', "TEXT NOT NULL DEFAULT '09:00'");
    addColumnIfMissing(db, 'competitions', 'poomsae_minutes', 'INTEGER NOT NULL DEFAULT 5');
    addColumnIfMissing(db, 'competitions', 'poomsae_rest_minutes', 'INTEGER NOT NULL DEFAULT 0');
    ['day INTEGER', 'court INTEGER', 'start_time TEXT'].forEach((column) => {
      const [name, type] = column.split(' ');
      addColumnIfMissing(db, 'poomsae_bouts', name, type);
    });
    db.pragma('user_version = 15');
  })();
}

// Version 16: random performance orders for ranked poomsae and score rounds,
// timed on the poomsae courts with the brackets, and published to coaches.
function migratePoomsaeOrder(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'competitions', 'poomsae_published_at', 'TEXT');
    addColumnIfMissing(db, 'poomsae_entries', 'perform_order', 'INTEGER');
    addColumnIfMissing(db, 'poomsae_entries', 'perform_time', 'TEXT');
    ['list_seq', 'bracket_seq', 'list_day', 'list_court'].forEach((column) => addColumnIfMissing(db, 'poomsae_divisions', column, 'INTEGER'));
    db.pragma('user_version = 16');
  })();
}

// Version 17: poomsae brackets are published apart from the performance lists,
// since brackets come later. Lists already published keep their brackets shown.
function migratePoomsaeStages(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'competitions', 'poomsae_brackets_published_at', 'TEXT');
    db.exec('UPDATE competitions SET poomsae_brackets_published_at = poomsae_published_at WHERE poomsae_brackets_published_at IS NULL');
    db.pragma('user_version = 17');
  })();
}

// Version 18: the weigh-in can run after the draw, and an athlete who fails it
// gives their opponent a walkover. No bout has been won that way yet.
function migrateWalkovers(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'bouts', 'walkover', 'INTEGER NOT NULL DEFAULT 0');
    db.pragma('user_version = 18');
  })();
}

// Version 19: poomsae can be scored by several judges. Existing competitions keep
// one final score per performance; the judges' marks table is new.
function migrateJudges(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'competitions', 'poomsae_judges', 'INTEGER NOT NULL DEFAULT 1');
    db.pragma('user_version = 19');
  })();
}

// Version 20: competitions can show their venue on a map. None has one yet.
function migrateMapLocation(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'competitions', 'map_query', "TEXT NOT NULL DEFAULT ''");
    db.pragma('user_version = 20');
  })();
}

// Version 21: kyorugi results can record how a bout was won and its score, and
// a bout with both athletes out at the weigh-in becomes a no contest. None yet.
function migrateWinsAndJudgeLinks(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'bouts', 'win_type', 'TEXT');
    addColumnIfMissing(db, 'bouts', 'score', 'TEXT');
    addColumnIfMissing(db, 'bouts', 'no_contest', 'INTEGER NOT NULL DEFAULT 0');
    db.pragma('user_version = 21');
  })();
}

// Version 22: poomsae judges score through official accounts, so the private
// judges' links from version 21 go. The links table only ever held those links.
function migrateDropJudgeLinks(db) {
  db.transaction(() => {
    db.exec('DROP TABLE IF EXISTS poomsae_judge_links');
    db.pragma('user_version = 22');
  })();
}

// Version 23: site settings and each user's own settings (theme, emails,
// two-step login). Nothing is set yet, so everything keeps working as before.
function migrateSettings(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'users', 'theme', "TEXT NOT NULL DEFAULT 'auto'");
    addColumnIfMissing(db, 'users', 'email_opt_out', "TEXT NOT NULL DEFAULT '[]'");
    addColumnIfMissing(db, 'users', 'totp_secret', 'TEXT');
    addColumnIfMissing(db, 'users', 'totp_recovery', "TEXT NOT NULL DEFAULT '[]'");
    db.pragma('user_version = 23');
  })();
}

// Version 24: each club's country. Existing clubs have none until an admin sets it.
function migrateClubCountry(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'clubs', 'country', "TEXT NOT NULL DEFAULT ''");
    db.pragma('user_version = 24');
  })();
}

// Version 25: the first admin becomes the owner; any other admins become sub-admins.
function migrateOwner(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'users', 'owner', 'INTEGER NOT NULL DEFAULT 0');
    addColumnIfMissing(db, 'users', 'must_change_password', 'INTEGER NOT NULL DEFAULT 0');
    db.prepare("UPDATE users SET owner = 1 WHERE id = (SELECT MIN(id) FROM users WHERE role = 'admin') AND NOT EXISTS (SELECT 1 FROM users WHERE owner = 1)").run();
    db.pragma('user_version = 25');
  })();
}

// Version 26: designated poomsae per age group (filled from the World Taekwondo
// lists by name) and the poomsae drawn for each division. Nothing is drawn yet.
function migrateDesignatedPoomsae(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'poomsae_age_groups', 'designated', "TEXT NOT NULL DEFAULT '[]'");
    addColumnIfMissing(db, 'poomsae_divisions', 'list_draw', 'TEXT');
    addColumnIfMissing(db, 'poomsae_divisions', 'bracket_draw', 'TEXT');
    const fill = db.prepare('UPDATE poomsae_age_groups SET designated = ? WHERE id = ?');
    db.prepare("SELECT id, name FROM poomsae_age_groups WHERE designated = '[]'").all()
      .forEach((g) => fill.run(JSON.stringify(defaultDesignated(g.name)), g.id));
    db.pragma('user_version = 26');
  })();
}

// Version 27: kyorugi and poomsae share the courts. Each competition chooses
// which runs first on a court; existing ones keep kyorugi first.
function migrateCourtOrder(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'competitions', 'court_order', "TEXT NOT NULL DEFAULT 'kyorugi'");
    db.pragma('user_version = 27');
  })();
}

// Version 28: a call can name a poomsae division (its list or bracket) instead
// of bout numbers. Existing calls are all bout calls.
function migratePoomsaeCalls(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'bout_calls', 'division_key', 'TEXT');
    addColumnIfMissing(db, 'bout_calls', 'stage', 'TEXT');
    addColumnIfMissing(db, 'bout_calls', 'label', 'TEXT');
    db.pragma('user_version = 28');
  })();
}

// Version 29: the admin can put a division on a chosen court. Kyorugi choices go
// in the new division_courts table; poomsae's in poomsae_divisions.court_pin.
function migrateCourtPins(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'poomsae_divisions', 'court_pin', 'INTEGER');
    db.pragma('user_version = 29');
  })();
}

function migrateInspection(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'registrations', 'inspected_at', 'TEXT');
    db.pragma('user_version = 30');
  })();
}

function migrateTaSheets(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'bouts', 'ta_printed_at', 'TEXT');
    db.pragma('user_version = 31');
  })();
}

// Version 32: station accounts for officials. Email becomes optional (a station logs in by
// its account name), which SQLite can only do by rebuilding the table: done from the
// table's own current definition, with every column copied and foreign keys off, as in
// version 8. Then the official columns, and a unique index on account names.
// Rebuilds a table to change a column's definition (SQLite can't alter one): its
// own CREATE statement with `pattern` replaced by `replacement`, every row copied,
// foreign keys checked. Does nothing when the pattern isn't there. Indexes on the
// table go with it, so callers create them again.
function rebuildTable(db, table, pattern, replacement) {
  const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  if (!pattern.test(sql)) return;
  const columns = db.pragma(`table_info(${table})`).map((c) => c.name).join(', ');
  const rebuilt = sql
    .replace(new RegExp(`CREATE TABLE\\s+(?:IF NOT EXISTS\\s+)?"?${table}"?`, 'i'), `CREATE TABLE ${table}_new`)
    .replace(pattern, replacement);
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      db.exec(rebuilt);
      db.exec(`INSERT INTO ${table}_new (${columns}) SELECT ${columns} FROM ${table}`);
      db.exec(`DROP TABLE ${table}`);
      db.exec(`ALTER TABLE ${table}_new RENAME TO ${table}`);
      const broken = db.pragma('foreign_key_check');
      if (broken.length > 0) throw new Error(`Rebuilding ${table} broke ${broken.length} foreign key(s).`);
    })();
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

function migrateOfficialStations(db) {
  rebuildTable(db, 'users', /email\s+TEXT\s+NOT\s+NULL/i, 'email TEXT');
  db.transaction(() => {
    addColumnIfMissing(db, 'users', 'account_name', 'TEXT');
    addColumnIfMissing(db, 'users', 'official_permissions', `TEXT NOT NULL DEFAULT '["weigh_in","results","poomsae_scoring","poomsae_judge","calls"]'`);
    addColumnIfMissing(db, 'users', 'official_competitions', 'TEXT');
    addColumnIfMissing(db, 'users', 'official_station', "TEXT NOT NULL DEFAULT 'home'");
    addColumnIfMissing(db, 'users', 'login_qr_hash', 'TEXT');
    addColumnIfMissing(db, 'users', 'login_qr_at', 'TEXT');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_account_name ON users (account_name COLLATE NOCASE)');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_login_qr ON users (login_qr_hash)');
    db.pragma('user_version = 32');
  })();
}

// v33: World Taekwondo poomsae scoring. Freestyle events (the event CHECK goes,
// code checks POOMSAE_EVENTS), age groups per family, score sheets, performances
// with penalties and warnings, re-performance tie-breaks and bout win types.
function migrateWtPoomsae(db) {
  rebuildTable(db, 'poomsae_entries', /event\s+TEXT\s+NOT\s+NULL\s+CHECK\s*\(\s*event\s+IN\s*\([^)]*\)\s*\)/i, 'event TEXT NOT NULL');
  db.transaction(() => {
    db.exec('CREATE INDEX IF NOT EXISTS idx_poomsae_entries_competition ON poomsae_entries(competition_id)');
    addColumnIfMissing(db, 'poomsae_entries', 'tie_break', 'INTEGER');
    addColumnIfMissing(db, 'poomsae_age_groups', 'family', "TEXT NOT NULL DEFAULT 'individual'");
    addColumnIfMissing(db, 'poomsae_bouts', 'win_type', 'TEXT');
    db.pragma('user_version = 33');
  })();
}

// v34: courts as they free up. competitions.court_mode is 'fixed' (the draw gives
// each bout a court) or 'free' (bouts wait in one running order per day and a mat
// loads the next; bouts.loaded_at is when one was loaded onto its court).
function migrateCourtMode(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'competitions', 'court_mode', "TEXT NOT NULL DEFAULT 'fixed'");
    addColumnIfMissing(db, 'bouts', 'loaded_at', 'TEXT');
    // A poomsae division's performance list or bracket loaded onto a court as a whole.
    addColumnIfMissing(db, 'poomsae_divisions', 'list_loaded_at', 'TEXT');
    addColumnIfMissing(db, 'poomsae_divisions', 'bracket_loaded_at', 'TEXT');
    db.pragma('user_version = 34');
  })();
}

// Card checks (v35): an athlete's grading card or black belt certificate is checked
// once (checked_at, checked_by) and stays checked until it's replaced or the athlete's
// name, birth date or belt change. Entries refused over the card are flagged so a new
// upload puts them back for review. Cards behind entries approved before this are
// taken as checked, as an admin approved them.
function migrateCardChecks(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'fighter_documents', 'checked_at', 'TEXT');
    addColumnIfMissing(db, 'fighter_documents', 'checked_by', 'INTEGER');
    addColumnIfMissing(db, 'registrations', 'card_problem', 'INTEGER NOT NULL DEFAULT 0');
    addColumnIfMissing(db, 'poomsae_entries', 'card_problem', 'INTEGER NOT NULL DEFAULT 0');
    db.prepare(
      `UPDATE fighter_documents SET checked_at = datetime('now') WHERE checked_at IS NULL AND (
         fighter_id IN (SELECT fighter_id FROM registrations WHERE status = 'approved')
         OR fighter_id IN (SELECT m.fighter_id FROM poomsae_members m JOIN poomsae_entries e ON e.id = m.entry_id WHERE e.status = 'approved'))`
    ).run();
    db.pragma('user_version = 35');
  })();
}

// Card fingerprints (v36): each card's SHA-256, so the same file on two athletes is
// flagged on Check cards. Cards already stored get theirs here.
function migrateCardHashes(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'fighter_documents', 'sha256', 'TEXT');
    db.exec('CREATE INDEX IF NOT EXISTS idx_fighter_documents_sha256 ON fighter_documents(sha256)');
    const update = db.prepare('UPDATE fighter_documents SET sha256 = ? WHERE fighter_id = ?');
    db.prepare('SELECT fighter_id, data FROM fighter_documents WHERE sha256 IS NULL').all()
      .forEach((d) => update.run(require('crypto').createHash('sha256').update(d.data).digest('hex'), d.fighter_id));
    db.pragma('user_version = 36');
  })();
}

// v37: each user's chosen language (NULL follows the browser), for pages and emails.
function migrateLanguage(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'users', 'language', 'TEXT');
    db.pragma('user_version = 37');
  })();
}

// v38: clubs' affiliate email and WhatsApp number, and each club's own account.
function migrateClubAccounts(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'clubs', 'affiliate_email', "TEXT NOT NULL DEFAULT ''");
    addColumnIfMissing(db, 'clubs', 'whatsapp', "TEXT NOT NULL DEFAULT ''");
    addColumnIfMissing(db, 'users', 'club_admin', 'INTEGER NOT NULL DEFAULT 0');
    db.pragma('user_version = 38');
  })();
}

// v39: when each club account was invited and reminded, for the "still hasn't logged in" reminder.
// Club accounts still on their one-time password count from when they were made.
function migrateClubInvites(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'users', 'invited_at', 'TEXT');
    addColumnIfMissing(db, 'users', 'invite_reminded_at', 'TEXT');
    db.prepare('UPDATE users SET invited_at = created_at WHERE club_admin = 1 AND must_change_password = 1 AND invited_at IS NULL').run();
    db.pragma('user_version = 39');
  })();
}

// v40: each weight class's PSS hit level and trunk protector (PSS) size, for the TA sheet.
// Text, as events write sizes like "4/5". Blank prints blank.
function migratePssSettings(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'weight_classes', 'hit_level', "TEXT NOT NULL DEFAULT ''");
    addColumnIfMissing(db, 'weight_classes', 'pss_size', "TEXT NOT NULL DEFAULT ''");
    db.pragma('user_version = 40');
  })();
}

// v41: one day for a whole event (Bout list › Draw and schedule). NULL spreads its
// divisions across the days; a division's own day (division_days, poomsae_divisions.day) wins.
function migrateEventDays(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'competitions', 'kyorugi_day', 'INTEGER');
    addColumnIfMissing(db, 'competitions', 'poomsae_day', 'INTEGER');
    db.pragma('user_version = 41');
  })();
}

// Entry fees (v42): free text shown on the competition page, such as "SGD 30 per event".
function migrateEntryFee(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'competitions', 'entry_fee', "TEXT NOT NULL DEFAULT ''");
    db.pragma('user_version = 42');
  })();
}

// Announced drafts (v43): shown to everyone before registration opens. Still drafts,
// so nobody can enter; announced_at is when an admin announced it (NULL: hidden).
function migrateAnnounced(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'competitions', 'announced_at', 'TEXT');
    db.pragma('user_version = 43');
  })();
}

function migrateArchivedAthletes(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'fighters', 'archived_at', 'TEXT');
    db.pragma('user_version = 44');
  })();
}

// Athletes are now added with their birth year only, so the exact-age rule goes: every
// competition without entries counts age by year. Ones with entries keep what they had.
function migrateYearOfBirth(db) {
  db.transaction(() => {
    db.prepare(`UPDATE competitions SET age_basis = 'year' WHERE age_basis = 'date'
      AND NOT EXISTS (SELECT 1 FROM registrations r WHERE r.competition_id = competitions.id)
      AND NOT EXISTS (SELECT 1 FROM poomsae_entries e WHERE e.competition_id = competitions.id)`).run();
    db.prepare("DELETE FROM site_settings WHERE key = 'default_age_basis'").run();
    db.pragma('user_version = 45');
  })();
}

// v46: safer logins. One-time passwords already sent get a week from now, and everyone with
// an account counts as having confirmed their email.
// Which events a belt group can't enter, per competition.
function migrateBeltEvents(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'belt_groups', 'no_kyorugi', 'INTEGER NOT NULL DEFAULT 0');
    addColumnIfMissing(db, 'belt_groups', 'no_poomsae', 'INTEGER NOT NULL DEFAULT 0');
    db.pragma('user_version = 47');
  })();
}

// Blue, Red and Black (ranks 1 to 3) become the federation's seven belts (ranks 1 to 7).
// Who can enter existing competitions stays the same: the new lower belts start unticked,
// and Poom, until now registered as Black, follows Black. Where clubs have already entered
// the two share Black's group, so nobody's division changes.
function migrateAllBelts(db) {
  db.transaction(() => {
    db.exec(`UPDATE fighters SET belt_rank = CASE belt_rank WHEN 1 THEN 4 WHEN 2 THEN 5 ELSE 7 END;
      UPDATE belt_groups SET min_rank = CASE min_rank WHEN 1 THEN 4 WHEN 2 THEN 5 ELSE 7 END, max_rank = CASE max_rank WHEN 1 THEN 4 WHEN 2 THEN 5 ELSE 7 END;`);
    const insert = db.prepare('INSERT INTO belt_groups (competition_id, name, min_rank, max_rank, no_kyorugi, no_poomsae) VALUES (?, ?, ?, ?, ?, ?)');
    db.prepare('SELECT * FROM belt_groups WHERE max_rank = 7').all().forEach((black) => {
      ['White Belt', 'Yellow Belt', 'Green Belt'].forEach((name, i) => insert.run(black.competition_id, name, i + 1, i + 1, 1, 1));
      const entered = db.prepare('SELECT EXISTS (SELECT 1 FROM registrations WHERE competition_id = @id) OR EXISTS (SELECT 1 FROM poomsae_entries WHERE competition_id = @id) AS n').get({ id: black.competition_id }).n;
      if (entered) db.prepare('UPDATE belt_groups SET min_rank = 6 WHERE id = ?').run(black.id);
      else insert.run(black.competition_id, 'Poom Belt', 6, 6, black.no_kyorugi, black.no_poomsae);
    });
    db.pragma('user_version = 48');
  })();
}

function migrateLogins(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'users', 'last_login_at', 'TEXT');
    addColumnIfMissing(db, 'users', 'temp_password_expires_at', 'INTEGER');
    addColumnIfMissing(db, 'users', 'email_unconfirmed', 'INTEGER NOT NULL DEFAULT 0');
    db.prepare('UPDATE users SET temp_password_expires_at = ? WHERE must_change_password = 1').run(Date.now() + 7 * 24 * 3600 * 1000);
    db.pragma('user_version = 46');
  })();
}

function migrate(db) {
  if (db.pragma('user_version', { simple: true }) < 1) migrateBelts(db);
  if (db.pragma('user_version', { simple: true }) < 2) migrateSchedule(db);
  if (db.pragma('user_version', { simple: true }) < 3) migrateCoaches(db);
  if (db.pragma('user_version', { simple: true }) < 4) migrateEventDates(db);
  if (db.pragma('user_version', { simple: true }) < 5) migrateResults(db);
  if (db.pragma('user_version', { simple: true }) < 6) migrateRest(db);
  if (db.pragma('user_version', { simple: true }) < 7) migrateWeighIn(db);
  if (db.pragma('user_version', { simple: true }) < 8) migrateOfficialRole(db);
  if (db.pragma('user_version', { simple: true }) < 9) migrateWithdrawals(db);
  if (db.pragma('user_version', { simple: true }) < 10) migrateMerges(db);
  if (db.pragma('user_version', { simple: true }) < 11) migrateClubLimit(db);
  if (db.pragma('user_version', { simple: true }) < 12) migrateEvents(db);
  if (db.pragma('user_version', { simple: true }) < 13) migratePoomsaeAges(db);
  if (db.pragma('user_version', { simple: true }) < 14) migratePoomsaeFormat(db);
  if (db.pragma('user_version', { simple: true }) < 15) migratePoomsaeSchedule(db);
  if (db.pragma('user_version', { simple: true }) < 16) migratePoomsaeOrder(db);
  if (db.pragma('user_version', { simple: true }) < 17) migratePoomsaeStages(db);
  if (db.pragma('user_version', { simple: true }) < 18) migrateWalkovers(db);
  if (db.pragma('user_version', { simple: true }) < 19) migrateJudges(db);
  if (db.pragma('user_version', { simple: true }) < 20) migrateMapLocation(db);
  if (db.pragma('user_version', { simple: true }) < 21) migrateWinsAndJudgeLinks(db);
  if (db.pragma('user_version', { simple: true }) < 22) migrateDropJudgeLinks(db);
  if (db.pragma('user_version', { simple: true }) < 23) migrateSettings(db);
  if (db.pragma('user_version', { simple: true }) < 24) migrateClubCountry(db);
  if (db.pragma('user_version', { simple: true }) < 25) migrateOwner(db);
  if (db.pragma('user_version', { simple: true }) < 26) migrateDesignatedPoomsae(db);
  if (db.pragma('user_version', { simple: true }) < 27) migrateCourtOrder(db);
  if (db.pragma('user_version', { simple: true }) < 28) migratePoomsaeCalls(db);
  if (db.pragma('user_version', { simple: true }) < 29) migrateCourtPins(db);
  if (db.pragma('user_version', { simple: true }) < 30) migrateInspection(db);
  if (db.pragma('user_version', { simple: true }) < 31) migrateTaSheets(db);
  if (db.pragma('user_version', { simple: true }) < 32) migrateOfficialStations(db);
  if (db.pragma('user_version', { simple: true }) < 33) migrateWtPoomsae(db);
  if (db.pragma('user_version', { simple: true }) < 34) migrateCourtMode(db);
  if (db.pragma('user_version', { simple: true }) < 35) migrateCardChecks(db);
  if (db.pragma('user_version', { simple: true }) < 36) migrateCardHashes(db);
  if (db.pragma('user_version', { simple: true }) < 37) migrateLanguage(db);
  if (db.pragma('user_version', { simple: true }) < 38) migrateClubAccounts(db);
  if (db.pragma('user_version', { simple: true }) < 39) migrateClubInvites(db);
  if (db.pragma('user_version', { simple: true }) < 40) migratePssSettings(db);
  if (db.pragma('user_version', { simple: true }) < 41) migrateEventDays(db);
  if (db.pragma('user_version', { simple: true }) < 42) migrateEntryFee(db);
  if (db.pragma('user_version', { simple: true }) < 43) migrateAnnounced(db);
  if (db.pragma('user_version', { simple: true }) < 44) migrateArchivedAthletes(db);
  if (db.pragma('user_version', { simple: true }) < 45) migrateYearOfBirth(db);
  if (db.pragma('user_version', { simple: true }) < 46) migrateLogins(db);
  if (db.pragma('user_version', { simple: true }) < 47) migrateBeltEvents(db);
  if (db.pragma('user_version', { simple: true }) < 48) migrateAllBelts(db);
  if (db.pragma('user_version', { simple: true }) < 49) migrateOrganiserRole(db);
  if (db.pragma('user_version', { simple: true }) < 50) migrateOpenTo(db);
  if (db.pragma('user_version', { simple: true }) < 51) migrateInviteNotices(db);
  if (db.pragma('user_version', { simple: true }) < 52) migrateClassesChecked(db);
  if (db.pragma('user_version', { simple: true }) < 53) migrateLessPersonalData(db);
  if (db.pragma('user_version', { simple: true }) < 54) migrateTotpLastStep(db);
  if (db.pragma('user_version', { simple: true }) < 55) migrateNoRest(db);
  if (db.pragma('user_version', { simple: true }) < 56) migrateCallBatches(db);
  if (db.pragma('user_version', { simple: true }) < 57) migrateNewsDrafts(db);
}

// v57: a news post can be kept as a draft, which only admins see, until it's published.
function migrateNewsDrafts(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'news_posts', 'draft', 'INTEGER NOT NULL DEFAULT 0');
    db.pragma('user_version = 57');
  })();
}

// v56: one press of Call next can call a bout range and several poomsae categories together;
// they share `bout_calls.batch_id`, so the screens show them as one call. Older calls stand alone.
function migrateCallBatches(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'bout_calls', 'batch_id', 'INTEGER');
    db.pragma('user_version = 56');
  })();
}

// v55: bout times are no longer shown or asked for, so the minimum rest between bouts goes.
// Competitions with nothing drawn yet drop to no rest; drawn ones keep theirs, so their running
// order can't move during an event. The stored Settings defaults go too.
function migrateNoRest(db) {
  db.transaction(() => {
    db.prepare(
      `UPDATE competitions SET bout_rest_minutes = 0, poomsae_rest_minutes = 0
       WHERE id NOT IN (SELECT competition_id FROM bouts) AND id NOT IN (SELECT competition_id FROM poomsae_bouts)
         AND id NOT IN (SELECT competition_id FROM poomsae_entries WHERE perform_order IS NOT NULL)`
    ).run();
    db.prepare("DELETE FROM site_settings WHERE key IN ('default_bout_rest', 'default_poomsae_rest')").run();
    db.pragma('user_version = 55');
  })();
}

// v54: the last two-step code step each account used, so a code works only once.
function migrateTotpLastStep(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'users', 'totp_last_step', 'INTEGER');
    db.pragma('user_version = 54');
  })();
}

// v50: which clubs may enter each competition. Existing ones stay open to every club.
function migrateOpenTo(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'competitions', 'open_to', "TEXT NOT NULL DEFAULT 'international'");
    addColumnIfMissing(db, 'competitions', 'school_levels', "TEXT NOT NULL DEFAULT ''");
    addColumnIfMissing(db, 'clubs', 'school_levels', "TEXT NOT NULL DEFAULT ''");
    db.pragma('user_version = 50');
  })();
}

// v51: when each invited club was told it can enter.
function migrateInviteNotices(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'competition_invites', 'notified_at', 'TEXT');
    db.pragma('user_version = 51');
  })();
}

// v52: when the organiser said the age and weight classes are right.
function migrateClassesChecked(db) {
  db.transaction(() => {
    addColumnIfMissing(db, 'competitions', 'classes_checked_at', 'TEXT');
    db.pragma('user_version = 52');
  })();
}

// v53 (PDPA): only the year of birth is kept, so older athletes' whole dates become 1 January
// of their year (the same age under either age rule), and new athletes record
// who confirmed the athlete's or a parent's consent, and when.
function migrateLessPersonalData(db) {
  db.transaction(() => {
    db.prepare("UPDATE fighters SET date_of_birth = substr(date_of_birth, 1, 4) || '-01-01' WHERE date_of_birth != substr(date_of_birth, 1, 4) || '-01-01'").run();
    addColumnIfMissing(db, 'fighters', 'consent_at', 'TEXT');
    addColumnIfMissing(db, 'fighters', 'consent_by', 'INTEGER');
    db.pragma('user_version = 53');
  })();
}

// v49: the "organiser" role. As in v8, changing the role CHECK means rebuilding users, here
// from the table's own definition so every column and index is kept as it is.
function migrateOrganiserRole(db) {
  const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'").get();
  if (!sql.includes("'organiser'")) {
    const rebuilt = sql.replace(/^CREATE TABLE\s+"?users"?/i, 'CREATE TABLE users_new').replace(/CHECK \(role IN \([^)]*\)\)/, "CHECK (role IN ('admin', 'coach', 'official', 'organiser'))");
    if (!rebuilt.startsWith('CREATE TABLE users_new') || !rebuilt.includes("'organiser'")) throw new Error('The users table could not be prepared for organisers.');
    const indexes = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'users' AND sql IS NOT NULL").all();
    db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        db.exec(`${rebuilt}; INSERT INTO users_new SELECT * FROM users; DROP TABLE users; ALTER TABLE users_new RENAME TO users;`);
        indexes.forEach((index) => db.exec(index.sql));
        const broken = db.pragma('foreign_key_check');
        if (broken.length > 0) throw new Error(`Rebuilding users broke ${broken.length} foreign key(s).`);
      })();
    } finally {
      db.pragma('foreign_keys = ON');
    }
  }
  db.pragma('user_version = 49');
}

// Safe on old databases: only tables that don't exist yet are created.
// Indexes for the lookups pages make by competition, athlete, club and day. Made after the
// migrations, since some columns come from them; IF NOT EXISTS makes this a no-op once built.
const INDEXES = `
CREATE INDEX IF NOT EXISTS idx_registrations_fighter ON registrations(fighter_id);
CREATE INDEX IF NOT EXISTS idx_bout_calls_day ON bout_calls(competition_id, day);
CREATE INDEX IF NOT EXISTS idx_age_groups_competition ON age_groups(competition_id);
CREATE INDEX IF NOT EXISTS idx_belt_groups_competition ON belt_groups(competition_id);
CREATE INDEX IF NOT EXISTS idx_weight_classes_competition ON weight_classes(competition_id);
CREATE INDEX IF NOT EXISTS idx_poomsae_age_groups_competition ON poomsae_age_groups(competition_id);
CREATE INDEX IF NOT EXISTS idx_competition_photos ON competition_photos(competition_id);
CREATE INDEX IF NOT EXISTS idx_users_club ON users(club_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_club_applications_club ON club_applications(club_id, status);
CREATE INDEX IF NOT EXISTS idx_fighters_club_name ON fighters(club_id, last_name, first_name);
`;

function initialise(db) {
  db.exec(SCHEMA);
  migrate(db);
  db.exec(INDEXES);
}

function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  // With WAL, NORMAL still survives the app crashing (only a power cut can lose the
  // last moments), and saves a disk flush on every write.
  db.pragma('synchronous = NORMAL');
  // A write that meets another waits up to 5 s instead of failing at once.
  db.pragma('busy_timeout = 5000');
  db.pragma('foreign_keys = ON');
  // Counts writes, so cache.js can keep rarely changing reads between them.
  watchWrites(db);
  initialise(db);
  return db;
}

module.exports = { openDb, migrate, initialise };
