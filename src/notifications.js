// Emails sent by the system. `ctx` is { db, mailer, publicUrl }. Each person gets
// their own message, so recipients never see each other's addresses.

const { formatEventDates } = require('./divisions');
const { getEventDates, addNotifications, clubBarred, adminIds, clubAdmins, calledByClub, ONE_TIME_PASSWORD_DAYS } = require('./services');
const { pushToUsers } = require('./push');
const { loadSettings } = require('./settings');
const { translator, localeOf } = require('./i18n');
const { deviceText, CONFIRM_DAYS } = require('./logins');

const DAY_MS = 24 * 3600000;

// Emails people can turn off on their account page, by kind. Security emails
// (password resets, account changes, club approvals) always go.
const EMAIL_KINDS = {
  decisions: { label: 'Registration and entry decisions', roles: ['coach'] },
  reminders: { label: 'Registration deadline reminders', roles: ['coach'] },
  invites: { label: 'Invitations to competitions', roles: ['coach'] },
  published: { label: 'Bout lists and poomsae orders published', roles: ['coach'] },
  divisions: { label: 'Athletes moved to another division', roles: ['coach'] },
  news: { label: 'News posts', roles: ['coach'] },
  applications: { label: 'Coach applications to review', roles: ['admin'] },
};

// SQL that drops people who turned off this kind of email (users table aliased u).
const wants = (kind) => `NOT EXISTS (SELECT 1 FROM json_each(u.email_opt_out) WHERE value = '${kind}')`;

function deadlineText(competition, t = translator('en')) {
  return t('{date} at {time}', { date: competition.registration_deadline, time: competition.registration_deadline_time });
}

// A club's coaches who want this kind of email, with their language.
function clubCoaches(db, clubId, kind) {
  return db.prepare(`SELECT u.email, u.language FROM users u WHERE u.role = 'coach' AND u.club_id = ? AND ${wants(kind)}`).all(clubId);
}

// One email per person in their own language: compose(t, locale) gives { subject, text }.
function sendEach(ctx, people, compose) {
  return Promise.all(people.map((p) => ctx.mailer.send({ to: p.email, ...compose(translator(p.language), localeOf(p.language)) })));
}
const personByEmail = (db, email) => db.prepare('SELECT email, language FROM users WHERE email = ?').get(email) || { email, language: null };

// Every coach of the club, for in-app notices (email choices don't apply).
const clubCoachIds = (db, clubId) => db.prepare("SELECT id FROM users WHERE role = 'coach' AND club_id = ?").all(clubId).map((u) => u.id);

// Bouts and poomsae categories were called to the warm-up area (one call, or the calls of
// one press of Call next): each club with an athlete in them gets one notice for its coaches,
// listing them, and a push to every device they turned notifications on for. No email: calls
// come minutes apart.
function notifyCalled(ctx, competition, calls) {
  const { db } = ctx;
  const link = `/competitions/${competition.id}/bouts?club=mine`;
  const jobs = [];
  const byClub = new Map();
  [].concat(calls).forEach((call) => calledByClub(db, competition, call).forEach((items, clubId) => {
    byClub.set(clubId, [...(byClub.get(clubId) || []), ...items]);
  }));
  byClub.forEach((items, clubId) => {
    const ids = clubCoachIds(db, clubId);
    if (ids.length === 0) return;
    const list = (t) => items.map((i) => {
      if (i.division) return t('{name}: {division}, court {court}', i);
      return i.court ? t('{name}, bout {number}, court {court}', i) : t('{name}, bout {number}', i);
    }).join('; ');
    addNotifications(db, ids, (t) => `${t('Called to the warm-up area')}: ${list(t)}`, link);
    jobs.push(pushToUsers(db, ctx.push, ids, (t) => ({ title: t('Called to the warm-up area'), body: list(t), url: link })));
  });
  return Promise.all(jobs);
}

function sendAll(ctx, emails, subject, text) {
  return Promise.all(emails.map((to) => ctx.mailer.send({ to, subject, text })));
}

function sendPasswordReset(ctx, email, token) {
  return sendEach(ctx, [personByEmail(ctx.db, email)], (t) => ({
    subject: t('Reset your password'),
    text: `${t('Use this link to choose a new password. It works once and expires in 1 hour:')}\n\n${ctx.publicUrl}/reset-password/${token}\n\n${t("If you didn't ask for this, you can ignore this email and your password won't change.")}`,
  })).then(([sent]) => sent);
}

function sendEmailConfirmation(ctx, email, token) {
  return sendEach(ctx, [personByEmail(ctx.db, email)], (t) => ({
    subject: t('Confirm your email'),
    text: `${t('Open this link to confirm your email. It works for {n} days:', { n: CONFIRM_DAYS })}\n\n${ctx.publicUrl}/confirm-email/${token}\n\n${t("If you didn't create an account, you can ignore this email.")}`,
  })).then(([sent]) => sent);
}

// Someone signed up with an email that already has an account. Sign-up answers alike either
// way, so it can't be used to find out who has one; the owner hears about it here instead.
function notifyAccountExists(ctx, email) {
  return sendEach(ctx, [personByEmail(ctx.db, email)], (t) => ({
    subject: t('You already have an account'),
    text: `${t('Someone tried to make a new account with this email, but you already have one. Log in at {login}, or choose a new password at {reset}.', { login: `${ctx.publicUrl}/login`, reset: `${ctx.publicUrl}/forgot-password` })}\n\n${t("If you didn't create an account, you can ignore this email.")}`,
  })).then(([sent]) => sent);
}

// An admin logged in from a browser their account hasn't used before.
function notifyNewDevice(ctx, email, device) {
  return sendEach(ctx, [personByEmail(ctx.db, email)], (t, locale) => ({
    subject: t('New login to your admin account'),
    text: `${t('Your admin account was logged in to from a new device: {device}, {time}.', { device: deviceText(device, t), time: new Date().toLocaleString(locale) })}\n\n${t("If this was you, there's nothing to do. If not, reset your password straight away at {link}, which logs out every device.", { link: `${ctx.publicUrl}/forgot-password` })}`,
  })).then(([sent]) => sent);
}

// A coach applied to a club. A club with its own account reviews them itself, so that
// account is told (always: approving coaches is its job); otherwise the admins are, as before.
function notifyAdminsOfApplication(ctx, userId, clubId) {
  const { db } = ctx;
  const coach = db
    .prepare('SELECT u.full_name, u.email, c.name AS current FROM users u LEFT JOIN clubs c ON c.id = u.club_id WHERE u.id = ?')
    .get(userId);
  const club = db.prepare('SELECT name FROM clubs WHERE id = ?').get(clubId);
  const managers = clubAdmins(db, clubId);
  if (managers.length > 0) {
    const values = { name: coach.full_name, email: coach.email, club: club.name, from: coach.current };
    const request = (t) => (coach.current
      ? t('{name} ({email}) has asked to move from {from} to {club}.', values)
      : t('{name} ({email}) has applied to join {club}.', values));
    addNotifications(db, managers.map((m) => m.id), request, '/club/coaches');
    return sendEach(ctx, managers, (t) => ({
      subject: t('Coach application: {club}', { club: club.name }),
      text: `${request(t)}\n\n${t('Review it here: {link}', { link: `${ctx.publicUrl}/club/coaches` })}`,
    }));
  }
  const admins = db.prepare(`SELECT u.email FROM users u WHERE u.role = 'admin' AND ${wants('applications')}`).all().map((u) => u.email);
  const request = coach.current ? `has asked to move from ${coach.current} to ${club.name}` : `has applied to join ${club.name}`;
  addNotifications(db, adminIds(db), `${coach.full_name} ${request}.`, '/admin/clubs');
  return sendAll(
    ctx,
    admins,
    `Coach application: ${club.name}`,
    `${coach.full_name} (${coach.email}) ${request}.\n\nReview it here: ${ctx.publicUrl}/admin/clubs`
  );
}

// A new sub-admin's invite, with their one-time password. Sent to them alone;
// the password works until they replace it, which the site makes them do first.
function sendAdminInvite(ctx, { email, name, password, invitedBy }) {
  const site = loadSettings(ctx.db).siteName;
  return ctx.mailer.send({
    to: email,
    subject: `You've been made an admin of ${site}`,
    text: `Hello ${name},\n\n${invitedBy} has made you an admin of ${site}.\n\nLog in at ${ctx.publicUrl}/login with:\n\nEmail: ${email}\nOne-time password: ${password}\n\nWhen you log in, you'll be asked to choose your own password straight away. Until you do, the one-time password is the only way in, so don't share this email. It stops working after ${ONE_TIME_PASSWORD_DAYS} days.\n\nIf you weren't expecting this, ignore it and tell ${invitedBy}.`,
  });
}

// An organiser was given a competition: with their one-time password when the account is new.
function sendOrganiserInvite(ctx, { email, name, competition, password, invitedBy }) {
  const site = loadSettings(ctx.db).siteName;
  const login = password
    ? `Log in at ${ctx.publicUrl}/login with:\n\nEmail: ${email}\nOne-time password: ${password}\n\nWhen you log in, you'll be asked to choose your own password straight away. Until you do, the one-time password is the only way in, so don't share this email. It stops working after ${ONE_TIME_PASSWORD_DAYS} days.`
    : `It's on your list when you log in: ${ctx.publicUrl}/admin/competitions`;
  return ctx.mailer.send({
    to: email,
    subject: `You're an organiser of ${competition.name}`,
    text: `Hello ${name},\n\n${invitedBy} has made you an organiser of ${competition.name} on ${site}. You can run everything for it: registration, entries, bout lists, the weigh-in, results and the station logins for your officials.\n\n${login}\n\nIf you weren't expecting this, ignore it and tell ${invitedBy}.`,
  });
}

// A club's own account, made by an admin: its one-time password, sent to the club's
// affiliate email alone. It must choose its own password when it first logs in.
// Resolves false when it couldn't be sent, like the other invites.
function sendClubAccountInvite(ctx, { email, name, club, password }) {
  const site = loadSettings(ctx.db).siteName;
  return sendEach(ctx, [personByEmail(ctx.db, email)], (t) => ({
    subject: t('Your club account for {club}', { club }),
    text: [
      t('Hello {name},', { name }),
      t("{club} now has its own account on {site}. It can enter the club's athletes and approve the coaches who apply to join the club.", { club, site }),
      `${t('Log in at {link} with:', { link: `${ctx.publicUrl}/login` })}\n\n${t('Email')}: ${email}\n${t('One-time password')}: ${password}`,
      t("When you log in, you'll be asked to choose your own password straight away. Until you do, the one-time password is the only way in, so don't share this email."),
      t('The one-time password stops working after {n} days.', { n: ONE_TIME_PASSWORD_DAYS }),
    ].join('\n\n'),
  })).then(([sent]) => sent);
}

// A security notice for changes the account holder should know about. what is a
// sentence, or (t) => sentence when it carries values.
function notifyAccountChange(ctx, email, what) {
  return sendEach(ctx, [personByEmail(ctx.db, email)], (t) => ({
    subject: t('Your account was changed'),
    text: `${typeof what === 'function' ? what(t) : t(what)}\n\n${t("If this wasn't you, reset your password straight away at {link} and contact the organiser.", { link: `${ctx.publicUrl}/forgot-password` })}`,
  })).then(([sent]) => sent);
}

// A coach deleted their own account: one last email, in their language, read before
// the account went (personByEmail), so it can't say to reset a password.
function notifyAccountDeleted(ctx, person) {
  return sendEach(ctx, [person], (t) => ({
    subject: t('Your account was deleted'),
    text: t("Your account and your personal details were deleted. Your club keeps its athletes and their entries. If this wasn't you, contact the organiser."),
  })).then(([sent]) => sent);
}

function notifyApplicationApproved(ctx, applicationId) {
  const row = ctx.db
    .prepare(
      `SELECT u.id, u.email, u.language, c.name AS club FROM club_applications a
       JOIN users u ON u.id = a.user_id JOIN clubs c ON c.id = a.club_id WHERE a.id = ?`
    )
    .get(applicationId);
  addNotifications(ctx.db, [row.id], (t) => t("You're approved as a coach for {club}. You can now add its athletes and enter them into competitions.", { club: row.club }), '/club');
  return sendEach(ctx, [row], (t) => ({
    subject: t("You're approved for {club}", { club: row.club }),
    text: `${t('An admin approved you as a coach for {club}. You can now add its athletes and enter them into competitions:', { club: row.club })}\n\n${ctx.publicUrl}/club`,
  })).then(([sent]) => sent);
}

function notifyApplicationRejected(ctx, applicationId, note) {
  const row = ctx.db
    .prepare(
      `SELECT u.id, u.email, u.language, c.name AS club FROM club_applications a
       JOIN users u ON u.id = a.user_id JOIN clubs c ON c.id = a.club_id WHERE a.id = ?`
    )
    .get(applicationId);
  addNotifications(ctx.db, [row.id], (t) => t('Your application to join {club} was rejected: {reason}', { club: row.club, reason: note }), '/coach');
  return sendEach(ctx, [row], (t) => ({
    subject: t('Your application to {club} was rejected', { club: row.club }),
    text: `${t('Your application to join {club} was rejected.', { club: row.club })}\n\n${t('Reason: {reason}', { reason: note })}\n\n${t('You can apply again here:')} ${ctx.publicUrl}/coach`,
  })).then(([sent]) => sent);
}

function notifyCoachRemoved(ctx, email, clubName) {
  const coach = ctx.db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (coach) addNotifications(ctx.db, [coach.id], (t) => t('You were removed as a coach for {club}.', { club: clubName }), '/coach');
  return sendEach(ctx, [personByEmail(ctx.db, email)], (t) => ({
    subject: t('You were removed from {club}', { club: clubName }),
    text: `${t('You were removed as a coach for {club}, so you can no longer enter its athletes.', { club: clubName })}\n\n${t('You can apply to a club here:')} ${ctx.publicUrl}/coach`,
  })).then(([sent]) => sent);
}

// Sends each club one summary of the decisions in a single review action.
function notifyRegistrationDecisions(ctx, competition, registrationIds, decision) {
  if (registrationIds.length === 0 || decision === 'pending') return Promise.resolve();
  const { db } = ctx;
  const rows = registrationIds.map((id) =>
    db
      .prepare(
        `SELECT r.club_id, r.review_note, f.first_name, f.last_name FROM registrations r
         JOIN fighters f ON f.id = r.fighter_id WHERE r.id = ?`
      )
      .get(id)
  );
  const clubs = new Map();
  rows.forEach((row) => clubs.set(row.club_id, [...(clubs.get(row.club_id) || []), row]));

  const sends = [...clubs.entries()].map(([clubId, list]) => {
    const lines = list.map((r) => `- ${r.first_name} ${r.last_name}${decision === 'rejected' ? `: ${r.review_note}` : ''}`);
    const values = { competition: competition.name, n: list.length, names: list.map((r) => `${r.first_name} ${r.last_name}`).join(', ') };
    const approved = decision === 'approved';
    addNotifications(db, clubCoachIds(db, clubId), (t) => (list.length === 1
      ? t(approved ? '1 registration for {competition} approved: {names}.' : '1 registration for {competition} rejected: {names}.', values)
      : t(approved ? '{n} registrations for {competition} approved: {names}.' : '{n} registrations for {competition} rejected: {names}.', values)), `/club/competitions/${competition.id}`);
    return sendEach(ctx, clubCoaches(db, clubId, 'decisions'), (t) => ({
      subject: t(approved ? 'Registrations approved: {competition}' : 'Registrations rejected: {competition}', values),
      text: `${t(approved ? 'These registrations for {competition} were approved:' : 'These registrations for {competition} were rejected:', values)}\n\n${lines.join('\n')}\n\n${t('Details:')} ${ctx.publicUrl}/club/competitions/${competition.id}`,
    }));
  });
  return Promise.all(sends);
}

// The same for poomsae: entries carry club_id, names, event and review_note.
function notifyPoomsaeDecisions(ctx, competition, entries, decision) {
  if (entries.length === 0 || decision === 'pending') return Promise.resolve();
  const clubs = new Map();
  entries.forEach((e) => clubs.set(e.club_id, [...(clubs.get(e.club_id) || []), e]));
  return Promise.all(
    [...clubs.entries()].map(([clubId, list]) => {
      const lines = list.map((e) => `- ${e.names} (${e.event})${decision === 'rejected' ? `: ${e.review_note}` : ''}`);
      const values = { competition: competition.name, n: list.length, names: list.map((e) => e.names).join(', ') };
      const approved = decision === 'approved';
      addNotifications(ctx.db, clubCoachIds(ctx.db, clubId), (t) => (list.length === 1
        ? t(approved ? '1 poomsae entry for {competition} approved: {names}.' : '1 poomsae entry for {competition} rejected: {names}.', values)
        : t(approved ? '{n} poomsae entries for {competition} approved: {names}.' : '{n} poomsae entries for {competition} rejected: {names}.', values)), `/club/competitions/${competition.id}/poomsae`);
      return sendEach(ctx, clubCoaches(ctx.db, clubId, 'decisions'), (t) => ({
        subject: t(approved ? 'Poomsae entries approved: {competition}' : 'Poomsae entries rejected: {competition}', values),
        text: `${t(approved ? 'These poomsae entries for {competition} were approved:' : 'These poomsae entries for {competition} were rejected:', values)}\n\n${lines.join('\n')}\n\n${t('Details:')} ${ctx.publicUrl}/club/competitions/${competition.id}/poomsae`,
      }));
    })
  );
}

// Coaches of clubs with approved poomsae entries, once the lists and brackets are out.
// `what` is the stage published: "performance order" or "brackets".
function notifyPoomsaePublished(ctx, competition, what = 'performance order') {
  const { db } = ctx;
  const clubs = db.prepare("SELECT DISTINCT club_id FROM poomsae_entries WHERE competition_id = ? AND status = 'approved'").all(competition.id);
  const brackets = what === 'brackets';
  addNotifications(db, clubs.flatMap((club) => clubCoachIds(db, club.club_id)), (t) => t(brackets ? 'The poomsae brackets for {competition} are published.' : 'The poomsae performance order for {competition} is published.', { competition: competition.name }), `/club/competitions/${competition.id}/poomsae`);
  return sendEach(ctx, clubs.flatMap((club) => clubCoaches(db, club.club_id, 'published')), (t, locale) => {
    const values = { competition: competition.name, dates: formatEventDates(getEventDates(db, competition.id), locale) };
    return {
      subject: t(brackets ? 'Poomsae brackets published: {competition}' : 'Poomsae performance order published: {competition}', values),
      text: `${t(brackets ? 'The poomsae brackets for {competition} ({dates}) are ready.' : 'The poomsae performance order for {competition} ({dates}) is ready.', values)}\n\n${t('See when your athletes perform:')} ${ctx.publicUrl}/club/competitions/${competition.id}/poomsae`,
    };
  });
}

function notifyBoutListPublished(ctx, competition) {
  const { db } = ctx;
  const clubs = db
    .prepare(
      `SELECT DISTINCT r.club_id FROM bouts b
       JOIN registrations r ON r.id IN (b.blue_registration_id, b.red_registration_id)
       WHERE b.competition_id = ? AND b.round = 1`
    )
    .all(competition.id);
  addNotifications(db, clubs.flatMap((club) => clubCoachIds(db, club.club_id)), (t) => t('The bout list for {competition} is published.', { competition: competition.name }), `/competitions/${competition.id}/bouts?club=mine`);
  return sendEach(ctx, clubs.flatMap((club) => clubCoaches(db, club.club_id, 'published')), (t, locale) => ({
    subject: t('Bout list published: {competition}', { competition: competition.name }),
    text: `${t('The bout list for {competition} ({dates}) is ready.', { competition: competition.name, dates: formatEventDates(getEventDates(db, competition.id), locale) })}\n\n${t("See your athletes' bouts, courts and times:")} ${ctx.publicUrl}/competitions/${competition.id}/bouts?club=mine`,
  }));
}

// Tells each club invited to an invite-only competition that it can enter, once, while
// registration is open. Safe to call after any change: clubs already told are left out, and
// one with no coach yet is told the next time. Returns how many clubs were told.
function notifyInvitedClubs(ctx, competitionId) {
  const { db } = ctx;
  const competition = db.prepare("SELECT * FROM competitions WHERE id = ? AND status = 'open' AND open_to = 'invite'").get(competitionId);
  if (!competition) return 0;
  const clubs = db.prepare(
    `SELECT i.club_id FROM competition_invites i WHERE i.competition_id = ? AND i.notified_at IS NULL
       AND EXISTS (SELECT 1 FROM users u WHERE u.role = 'coach' AND u.club_id = i.club_id)`
  ).all(competitionId).map((c) => c.club_id);
  if (clubs.length === 0) return 0;
  const told = db.prepare("UPDATE competition_invites SET notified_at = datetime('now') WHERE competition_id = ? AND club_id = ?");
  const invited = (t) => t('Your club is invited to {competition}. Enter your athletes by {deadline}.', { competition: competition.name, deadline: deadlineText(competition, t) });
  db.transaction(() => {
    clubs.forEach((id) => told.run(competitionId, id));
    addNotifications(db, clubs.flatMap((id) => clubCoachIds(db, id)), invited, `/club/competitions/${competitionId}`);
  })();
  // Not waited for: send() never throws, and many clubs would hold up the page.
  sendEach(ctx, clubs.flatMap((id) => clubCoaches(db, id, 'invites')), (t, locale) => ({
    subject: t('Invitation: {competition}', { competition: competition.name }),
    text: `${invited(t)}\n\n${formatEventDates(getEventDates(db, competitionId), locale)} · ${competition.venue}\n\n${t('Register your athletes here:')} ${ctx.publicUrl}/club/competitions/${competitionId}`,
  }));
  return clubs.length;
}

// A club's athletes still held up by their card before a deadline: those with no card yet
// (they can't be entered while documents are required) and those whose entry here was
// rejected over their card. Names only, at most 30 of each.
function cardHoldUps(db, competitionId, clubId) {
  const names = (rows) => rows.map((r) => `${r.first_name} ${r.last_name}`);
  const missing = loadSettings(db).requireDocument
    ? names(db.prepare('SELECT first_name, last_name FROM fighters f WHERE f.club_id = ? AND f.archived_at IS NULL AND NOT EXISTS (SELECT 1 FROM fighter_documents d WHERE d.fighter_id = f.id) ORDER BY last_name, first_name LIMIT 30').all(clubId))
    : [];
  const refused = names(db.prepare(
    `SELECT DISTINCT f.first_name, f.last_name FROM fighters f WHERE f.club_id = ? AND f.archived_at IS NULL AND (
       f.id IN (SELECT fighter_id FROM registrations WHERE competition_id = ? AND status = 'rejected' AND card_problem = 1)
       OR f.id IN (SELECT m.fighter_id FROM poomsae_members m JOIN poomsae_entries e ON e.id = m.entry_id WHERE e.competition_id = ? AND e.status = 'rejected' AND e.card_problem = 1))
     ORDER BY f.last_name, f.first_name LIMIT 30`
  ).all(clubId, competitionId, competitionId));
  return { missing, refused };
}

// Reminds every approved coach once, when a deadline is within the days set on
// the Settings page (3 unless changed). Each coach's email also names their own club's
// athletes still held up by a card (cardHoldUps).
async function sendDeadlineReminders(ctx, now = Date.now()) {
  const { db } = ctx;
  const window = loadSettings(db).reminderDays * DAY_MS;
  const open = db.prepare("SELECT * FROM competitions WHERE status = 'open' AND reminder_sent_at IS NULL").all();
  const due = open.filter((c) => {
    const closesAt = new Date(`${c.registration_deadline}T${c.registration_deadline_time}:59`).getTime();
    return closesAt > now && closesAt - now <= window;
  });
  if (due.length === 0) return 0;
  const everyCoach = db.prepare("SELECT id, club_id FROM users WHERE role = 'coach' AND club_id IS NOT NULL").all();

  const coaches = db.prepare(`SELECT u.email, u.language, u.club_id FROM users u WHERE u.role = 'coach' AND u.club_id IS NOT NULL AND ${wants('reminders')}`).all();
  await Promise.all(
    due.map((competition) => {
      db.prepare("UPDATE competitions SET reminder_sent_at = datetime('now') WHERE id = ?").run(competition.id);
      const closes = (t) => t('Registration for {competition} closes on {deadline}.', { competition: competition.name, deadline: deadlineText(competition, t) });
      // Clubs that can't enter this competition aren't reminded about it.
      const canEnter = (coach) => !clubBarred(db, competition, coach.club_id);
      addNotifications(db, everyCoach.filter(canEnter).map((u) => u.id), closes, `/club/competitions/${competition.id}`);
      const holdUps = new Map();
      const holdUpsOf = (clubId) => (holdUps.has(clubId) ? holdUps.get(clubId) : holdUps.set(clubId, cardHoldUps(db, competition.id, clubId)).get(clubId));
      return Promise.all(coaches.filter(canEnter).map((coach) => sendEach(ctx, [coach], (t) => {
        const { missing, refused } = holdUpsOf(coach.club_id);
        const list = (names) => names.map((n) => `- ${n}`).join('\n');
        const cards = [
          missing.length > 0 ? `${t("These athletes have no card yet, so they can't be entered until it's uploaded:")}\n${list(missing)}` : '',
          refused.length > 0 ? `${t("These athletes' entries were rejected over their card. A new card puts them back for review:")}\n${list(refused)}` : '',
          missing.length + refused.length > 0 ? `${t('Upload cards here:')} ${ctx.publicUrl}/club/fighters/upload` : '',
        ].filter(Boolean);
        return {
          subject: t('Registration closes soon: {competition}', { competition: competition.name }),
          text: [`${closes(t)}\n\n${t('Register your athletes here:')} ${ctx.publicUrl}/club/competitions/${competition.id}`, ...cards].join('\n\n'),
        };
      })));
    })
  );
  return due.length;
}

// A club account still on its one-time password a few days after it was sent gets one
// reminder. The password itself can't be sent again (only its hash is kept), so the email
// points to Forgot password. A new password from an admin starts the wait again.
const CLUB_INVITE_REMINDER_DAYS = 3;
async function sendClubAccountReminders(ctx) {
  const { db } = ctx;
  const due = db.prepare(
    `SELECT u.id, u.email, u.language, u.full_name, u.invited_at, c.name AS club FROM users u JOIN clubs c ON c.id = u.club_id
     WHERE u.club_admin = 1 AND u.must_change_password = 1 AND u.invite_reminded_at IS NULL AND u.invited_at <= datetime('now', ?)`
  ).all(`-${CLUB_INVITE_REMINDER_DAYS} days`);
  for (const account of due) {
    db.prepare("UPDATE users SET invite_reminded_at = datetime('now') WHERE id = ?").run(account.id);
    await sendEach(ctx, [account], (t) => ({
      subject: t('Your club account for {club} is waiting', { club: account.club }),
      text: [
        t("{name}, the club account for {club}, hasn't been used yet.", { name: account.full_name, club: account.club }),
        t('Log in at {link} with this email and the one-time password sent on {date}.', { link: `${ctx.publicUrl}/login`, date: account.invited_at.slice(0, 10) }),
        t("Can't find it? Choose a new password here: {link}", { link: `${ctx.publicUrl}/forgot-password` }),
      ].join('\n\n'),
    }));
  }
  return due.length;
}

// A news post, emailed to every coach who asked for it on publishing. Returns how many.
async function notifyNewsPosted(ctx, post) {
  const coaches = ctx.db.prepare(`SELECT u.email, u.language FROM users u WHERE u.role = 'coach' AND ${wants('news')}`).all();
  addNotifications(ctx.db, ctx.db.prepare("SELECT id FROM users WHERE role = 'coach'").all().map((u) => u.id), (t) => t('News: {title}', { title: post.title }), `/news/${post.id}`);
  await sendEach(ctx, coaches, (t) => ({
    subject: t('News: {title}', { title: post.title }),
    text: `${post.title}\n\n${post.body}\n\n${t('Read it on the site:')} ${ctx.publicUrl}/news/${post.id}\n`,
  }));
  return coaches.length;
}

// Tells each club's coaches which of their athletes moved division, and where to.
// `moves` are { clubId, name, from, to }, with division titles.
function notifyDivisionMerged(ctx, competition, moves) {
  const byClub = new Map();
  moves.forEach((m) => byClub.set(m.clubId, [...(byClub.get(m.clubId) || []), m]));
  const moved = (t, m) => t('{name} moved from {from} to {to}', m);
  byClub.forEach((clubMoves, clubId) => addNotifications(ctx.db, clubCoachIds(ctx.db, clubId), (t) => t('Division change for {competition}: {moves}.', { competition: competition.name, moves: clubMoves.map((m) => moved(t, m)).join('; ') }), `/club/competitions/${competition.id}`));
  return Promise.all([...byClub.entries()].map(([clubId, clubMoves]) => sendEach(ctx, clubCoaches(ctx.db, clubId, 'divisions'), (t) => ({
    subject: t('Division change: {competition}', { competition: competition.name }),
    text: `${t(clubMoves.length === 1 ? 'The organiser moved an athlete from your club into another division, so they have an opponent:' : 'The organiser moved athletes from your club into another division, so they have an opponent:')}\n\n${clubMoves.map((m) => `- ${t('{name}: from {from} to {to}', m)}`).join('\n')}\n\n${t('See your entries:')} ${ctx.publicUrl}/club/competitions/${competition.id}\n`,
  }))));
}

// Email services cap a message near 10 MB once encoded, so larger backups stay on the server.
const MAX_EMAILED_BACKUP_BYTES = 7 * 1024 * 1024;

// Emails a backup (an entry from listBackups) to the off-site address on the Settings page. Returns
// { sent } or { sent: false, reason }.
async function emailBackup(ctx, dir, backup) {
  const to = loadSettings(ctx.db).offsiteBackupEmail;
  if (!to) return { sent: false, reason: 'No off-site address is set.' };
  if (!ctx.mailer.configured) return { sent: false, reason: 'Email is not set up.' };
  if (backup.size > MAX_EMAILED_BACKUP_BYTES) {
    return { sent: false, reason: `The backup is ${Math.round(backup.size / 1024 / 1024)} MB, over the 7 MB an email can carry. Download it from the Backups page instead.` };
  }
  const payload = require('./offsite').offsitePayload(dir, backup);
  await ctx.mailer.send({
    to,
    subject: `Database backup ${backup.name}`,
    text: `The attached file is a full backup of the database, made ${backup.createdAt}. It holds everyone's personal data and password hashes, so keep it somewhere safe.\n\nTo restore it, see "Restore a backup" in the README.\n\nThis address was set on ${ctx.publicUrl}/admin/settings.`,
    attachments: [{ filename: payload.name, content: payload.data }],
  });
  return { sent: true, encrypted: payload.encrypted };
}

module.exports = {
  notifyAccountExists,
  notifyAccountDeleted,
  personByEmail,
  notifyCalled,
  sendAdminInvite,
  sendOrganiserInvite,
  sendClubAccountInvite,
  EMAIL_KINDS,
  MAX_EMAILED_BACKUP_BYTES,
  emailBackup,
  notifyNewsPosted,
  notifyDivisionMerged,
  sendPasswordReset,
  notifyAdminsOfApplication,
  notifyAccountChange,
  sendEmailConfirmation,
  notifyNewDevice,
  notifyApplicationApproved,
  notifyApplicationRejected,
  notifyCoachRemoved,
  notifyRegistrationDecisions,
  notifyPoomsaeDecisions,
  notifyPoomsaePublished,
  notifyBoutListPublished,
  notifyInvitedClubs,
  sendDeadlineReminders,
  sendClubAccountReminders,
  CLUB_INVITE_REMINDER_DAYS,
};
