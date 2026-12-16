// Pure poomsae logic: no database or web dependencies. Divisions are event +
// gender + age group + belt group; there are no weight classes.

const { competitionAge, findAgeGroup, findBeltGroup, beltName } = require('./divisions');
const { divisionMedalists, scheduleCourt, medalTable } = require('./bracket');

const EVENT_TYPES = { kyorugi: 'Kyorugi', poomsae: 'Poomsae', both: 'Kyorugi and poomsae' };

// family says which age groups an event uses (AGE_FAMILIES). Freestyle is scored on
// its own sheet, performed once, and always ranked by score. A WT freestyle team has five.
const POOMSAE_EVENTS = {
  individual: { label: 'Individual', size: 1, family: 'individual' },
  pair: { label: 'Pair', size: 2, family: 'team' },
  team: { label: 'Team', size: 3, family: 'team' },
  freestyle_individual: { label: 'Freestyle individual', size: 1, family: 'freestyle', freestyle: true },
  freestyle_pair: { label: 'Freestyle pair', size: 2, family: 'freestyle', freestyle: true },
  freestyle_team: { label: 'Freestyle team', size: 5, family: 'freestyle', freestyle: true },
};

// World Taekwondo uses different age groups for individuals, for pairs and teams,
// and for freestyle.
const AGE_FAMILIES = { individual: 'Recognized individual', team: 'Recognized pair and team', freestyle: 'Freestyle' };

// The age groups an event uses: its family's, or the individual ones when the
// competition has none for that family (competitions made before families).
function ageGroupsFor(ageGroups, event) {
  const family = POOMSAE_EVENTS[event] ? POOMSAE_EVENTS[event].family : 'individual';
  const own = ageGroups.filter((g) => (g.family || 'individual') === family);
  return own.length > 0 ? own : ageGroups.filter((g) => (g.family || 'individual') === 'individual');
}

// Pairs and teams of boys and girls together are "Mixed".
const POOMSAE_GENDERS = { M: 'Male', F: 'Female', X: 'Mixed' };

const MAX_SCORE = 10;

// Poomsae has its own age groups, by age and then belt, with no weight. The
// adult brackets follow World Taekwondo poomsae: Under 30, Under 40 and so on.
// Admins can edit them per competition in Division setup.
// WT 2024: individuals and pairs/teams have different adult groups, freestyle
// two. Kids (U12) is a local addition for recognized poomsae.
const DEFAULT_POOMSAE_AGE_GROUPS = [
  { name: 'Kids (U12)', min_age: 6, max_age: 11, family: 'individual' },
  { name: 'Cadet (U15)', min_age: 12, max_age: 14, family: 'individual' },
  { name: 'Junior (U18)', min_age: 15, max_age: 17, family: 'individual' },
  { name: 'Senior (U30)', min_age: 18, max_age: 30, family: 'individual' },
  { name: 'U40', min_age: 31, max_age: 40, family: 'individual' },
  { name: 'U50', min_age: 41, max_age: 50, family: 'individual' },
  { name: 'U60', min_age: 51, max_age: 60, family: 'individual' },
  { name: 'U65', min_age: 61, max_age: 65, family: 'individual' },
  { name: 'Over 65', min_age: 66, max_age: 99, family: 'individual' },
  { name: 'Kids (U12)', min_age: 6, max_age: 11, family: 'team' },
  { name: 'Cadet (U15)', min_age: 12, max_age: 14, family: 'team' },
  { name: 'Junior (U18)', min_age: 15, max_age: 17, family: 'team' },
  { name: 'Senior (U30)', min_age: 18, max_age: 30, family: 'team' },
  { name: 'U50', min_age: 31, max_age: 50, family: 'team' },
  { name: 'U60', min_age: 51, max_age: 60, family: 'team' },
  { name: 'Over 60', min_age: 61, max_age: 99, family: 'team' },
  { name: 'Under 17', min_age: 12, max_age: 17, family: 'freestyle' },
  { name: 'Over 17', min_age: 18, max_age: 99, family: 'freestyle' },
];

// The designated poomsae each age group draws from, after World Taekwondo's
// recognised poomsae (Kids is a local list). Each competition keeps its own
// copy, which the admin can edit on the Divisions page; a group whose name
// isn't here starts with an empty list.
const DESIGNATED_POOMSAE = {
  'Kids (U12)': ['Taegeuk 1', 'Taegeuk 2', 'Taegeuk 3', 'Taegeuk 4', 'Taegeuk 5', 'Taegeuk 6', 'Taegeuk 7', 'Taegeuk 8'],
  'Cadet (U15)': ['Taegeuk 4', 'Taegeuk 5', 'Taegeuk 6', 'Taegeuk 7', 'Taegeuk 8', 'Koryo', 'Keumgang', 'Taebaek'],
  'Junior (U18)': ['Taegeuk 4', 'Taegeuk 5', 'Taegeuk 6', 'Taegeuk 7', 'Taegeuk 8', 'Koryo', 'Keumgang', 'Taebaek', 'Pyongwon', 'Sipjin'],
  'Senior (U30)': ['Taegeuk 6', 'Taegeuk 7', 'Taegeuk 8', 'Koryo', 'Keumgang', 'Taebaek', 'Pyongwon', 'Sipjin', 'Jitae'],
  U40: ['Taegeuk 6', 'Taegeuk 7', 'Taegeuk 8', 'Koryo', 'Keumgang', 'Taebaek', 'Pyongwon', 'Sipjin', 'Jitae', 'Chonkwon'],
  U50: ['Taegeuk 8', 'Koryo', 'Keumgang', 'Taebaek', 'Pyongwon', 'Sipjin', 'Jitae', 'Chonkwon', 'Hansu'],
  U60: ['Koryo', 'Keumgang', 'Taebaek', 'Pyongwon', 'Sipjin', 'Jitae', 'Chonkwon', 'Hansu'],
  U65: ['Koryo', 'Keumgang', 'Taebaek', 'Pyongwon', 'Sipjin', 'Jitae', 'Chonkwon', 'Hansu'],
  'Over 65': ['Koryo', 'Keumgang', 'Taebaek', 'Pyongwon', 'Sipjin', 'Jitae', 'Chonkwon', 'Hansu'],
  'Over 60': ['Koryo', 'Keumgang', 'Taebaek', 'Pyongwon', 'Sipjin', 'Jitae', 'Chonkwon', 'Hansu'],
};
const MAX_DESIGNATED = 30;
const POOMSAE_PER_DRAW = 2;

const defaultDesignated = (name) => [...(DESIGNATED_POOMSAE[name] || [])];

// A typed list (one per line, or separated by commas) to clean names: trimmed,
// each at most 40 characters, no repeats (ignoring case), at most 30.
function parseDesignated(text) {
  const seen = new Set();
  return String(text || '')
    .split(/[\n,]/)
    .map((name) => name.trim().replace(/\s+/g, ' ').slice(0, 40))
    .filter((name) => name && !seen.has(name.toLowerCase()) && seen.add(name.toLowerCase()))
    .slice(0, MAX_DESIGNATED);
}

// Two different poomsae from the list at random, kept in the list's order so the
// easier one comes first. randomInt(n) gives 0..n-1 (crypto.randomInt in use).
function pickPoomsae(list, randomInt) {
  if (list.length < POOMSAE_PER_DRAW) return null;
  const pool = list.map((name, i) => ({ name, i }));
  const picked = [];
  while (picked.length < POOMSAE_PER_DRAW) picked.push(...pool.splice(randomInt(pool.length), 1));
  return picked.sort((a, b) => a.i - b.i).map((p) => p.name);
}

// Every group needs a name and a valid range, and no age may fit two groups.
function validatePoomsaeAgeGroups(groups) {
  const errors = [];
  if (groups.length === 0) errors.push('Add at least one poomsae age group.');
  groups.forEach((g) => {
    if (!g.name) errors.push('Every poomsae age group needs a name.');
    if (!Number.isInteger(g.min_age) || !Number.isInteger(g.max_age) || g.min_age < 0 || g.min_age > g.max_age) {
      errors.push(`Poomsae ${g.name || 'age group'}: enter a valid age range.`);
    }
  });
  Object.keys(AGE_FAMILIES).forEach((family) => {
    const sorted = groups.filter((g) => (g.family || 'individual') === family).sort((a, b) => a.min_age - b.min_age);
    for (let i = 1; i < sorted.length; i += 1) {
      if (sorted[i].min_age <= sorted[i - 1].max_age) errors.push(`Poomsae age groups ${sorted[i - 1].name} and ${sorted[i].name}${family === 'individual' ? '' : ` (${AGE_FAMILIES[family]})`} overlap.`);
    }
  });
  if (!groups.some((g) => (g.family || 'individual') === 'individual')) errors.push('Add at least one recognized individual age group.');
  return errors;
}

// How poomsae divisions are decided. 'cut': a score round first when a
// division has more entries than poomsae_cut, then the top ones go into a
// bracket; smaller divisions go straight to the bracket.
const POOMSAE_FORMATS = {
  score: 'Ranked by score',
  elimination: 'Single elimination',
  cut: 'Score round, then single elimination',
};
const MAX_CUT = 64;

// What a division runs, from the format and its number of approved entries.
// 'score': ranked only. 'bracket': straight to the bracket. 'cut': a score round, then the bracket.
function divisionMode(competition, approvedCount, event = null) {
  if (event && POOMSAE_EVENTS[event] && POOMSAE_EVENTS[event].freestyle) return 'score';
  if (competition.poomsae_format === 'elimination') return 'bracket';
  if (competition.poomsae_format === 'cut') return approvedCount > competition.poomsae_cut ? 'cut' : 'bracket';
  return 'score';
}

// Who goes into a division's bracket. `ranked` are its approved entries from
// rankEntries. A cut needs every entry scored and no tie across the cut line.
// Returns { ok, error?, entrants, seeded }: seeded entrants keep their rank as seed.
function bracketEntrants(competition, ranked) {
  const mode = divisionMode(competition, ranked.length);
  if (mode === 'score') return { ok: false, error: 'This competition ranks poomsae by score only.' };
  if (ranked.length === 0) return { ok: false, error: 'There are no approved entries in this division.' };
  if (mode === 'bracket') return { ok: true, entrants: ranked, seeded: false };
  const cut = competition.poomsae_cut;
  const unscored = ranked.filter((e) => e.score === null && !e.disqualified).length;
  if (unscored > 0) return { ok: false, error: `Score every entry first: ${unscored} still need a score.` };
  if (ranked[cut].place !== null && ranked[cut - 1].place === ranked[cut].place) {
    return { ok: false, error: `Entries tied on ${formatScore(ranked[cut].score)} at the cut line for the top ${cut}. Record who won their re-performance on Results.` };
  }
  return { ok: true, entrants: ranked.slice(0, cut), seeded: true };
}

// Medal winners' entry ids. Ranked divisions give places 1, 2 and 3 (ties
// share). Bracket divisions follow kyorugi: final for gold and silver, and both
// losing semifinalists get bronze; an entry alone in a bracket gets none.
function poomsaeMedalists(mode, ranked, bouts) {
  if (mode === 'score') {
    const at = (place) => ranked.filter((e) => e.place === place).map((e) => e.id);
    return { gold: at(1), silver: at(2), bronze: at(3) };
  }
  if (!bouts) return { gold: [], silver: [], bronze: [] };
  const m = divisionMedalists({ bouts });
  const ids = (list) => list.filter(Boolean).map((s) => s.registrationId);
  return { gold: ids([m.gold]), silver: ids([m.silver]), bronze: ids(m.bronze) };
}

// Club medal table across divisions, with the club text the bout list uses
// (club_label), the same as kyorugi's.
function poomsaeMedalTable(divisions) {
  return medalTable(divisions.flatMap((d) => {
    const byId = new Map(d.entries.map((e) => [e.id, e]));
    return ['gold', 'silver', 'bronze'].flatMap((medal) => d.medalists[medal].map((id) => {
      const entry = byId.get(id);
      return { clubId: entry.club_id, club: entry.club_label || entry.club_name, medal };
    }));
  }));
}

// How an entry stands, in a few words, for its coach.
function entryResult(entry, division) {
  if (entry.status !== 'approved') return '';
  const medal = ['gold', 'silver', 'bronze'].find((m) => division.medalists[m].includes(entry.id));
  if (medal) return `${medal[0].toUpperCase()}${medal.slice(1)}`;
  const scoreText = entry.score === null ? '' : `${placeText(entry.place)} · ${formatScore(entry.score)}`;
  if (division.mode === 'score') return scoreText;
  if (division.bouts) {
    const inBracket = division.bouts.some((b) => [b.blue, b.red].some((s) => s && s.registrationId === entry.id));
    if (!inBracket) return `Not in the top ${division.cut}${scoreText ? ` (${scoreText})` : ''}`;
    const lost = division.bouts.find((b) => b.winner && b.winner.registrationId !== entry.id && [b.blue, b.red].some((s) => s && s.registrationId === entry.id));
    if (lost) return `Out in Bout ${lost.number}`;
    const lone = division.bouts.length === 1 && division.bouts[0].isBye;
    return lone ? 'No opponent' : 'In the bracket';
  }
  return division.mode === 'cut' ? (scoreText ? `Score round: ${scoreText}` : 'Score round') : 'Waiting for the draw';
}

// Gives each bracket or performance list a day and court and times it. `units`
// are in the order they were made, each { key, day (pinned, or null), and
// either bouts (a bracket) or list (performer ids in order, one slot each) }.
// Each goes after what is already on the court that's free soonest on its day,
// so a later one never moves times already given out. Unpinned units take the
// day with the least poomsae so far. Bout numbering runs on per court and day,
// as in kyorugi; performers aren't numbered. Returns { places: key → { day,
// court }, slots: id → { number, start } } with start in minutes after midnight.
// startAt(day, court), when given, is when a court shared with kyorugi is free
// that day, { end (minutes), count (its last bout number) }, or undefined.
// A unit's own court (d.court, up to maxCourt, e.g. a shared kyorugi court) is kept;
// the others go to whichever of the poomsae courts is free soonest.
function schedulePoomsae(units, { days, courts, start, minutes, rest, startAt = () => undefined, maxCourt = courts }) {
  const courtsAt = new Map();
  const dayLoad = Array(days + 1).fill(0);
  const places = new Map();
  const slots = new Map();
  units.forEach((d) => {
    const fights = d.list ? d.list.length : d.bouts.filter((b) => !b.isBye).length;
    let day = Number.isInteger(d.day) && d.day >= 1 && d.day <= days ? d.day : null;
    if (!day) {
      day = 1;
      for (let i = 2; i <= days; i += 1) if (dayLoad[i] < dayLoad[day]) day = i;
    }
    if (fights === 0) {
      places.set(d.key, { day, court: null });
      return;
    }
    const at = (court) => {
      const taken = startAt(day, court);
      return courtsAt.get(`${day}:${court}`) || { clock: Math.max(start, taken ? taken.end : start), count: taken ? taken.count : 0 };
    };
    let court = 1;
    for (let c = 2; c <= courts; c += 1) if (at(c).clock < at(court).clock) court = c;
    if (Number.isInteger(d.court) && d.court >= 1 && d.court <= maxCourt) court = d.court;
    const free = at(court);
    if (d.list) {
      d.list.forEach((id, i) => slots.set(id, { number: null, start: free.clock + i * minutes }));
      courtsAt.set(`${day}:${court}`, { clock: free.clock + d.list.length * minutes, count: free.count });
      dayLoad[day] += fights * minutes;
      places.set(d.key, { day, court });
      return;
    }
    const times = scheduleCourt([d.bouts], { start: free.clock, minutes, rest });
    let end = free.clock;
    times.forEach((slot, id) => {
      slots.set(id, { number: free.count + slot.number, start: slot.start });
      end = Math.max(end, slot.start + minutes);
    });
    courtsAt.set(`${day}:${court}`, { clock: end, count: free.count + times.size });
    dayLoad[day] += fights * minutes;
    places.set(d.key, { day, court });
  });
  return { places, slots };
}

const hasKyorugi = (competition) => competition.events !== 'poomsae';
const hasPoomsae = (competition) => competition.events === 'poomsae' || competition.events === 'both';

// Places an entry of one to three athletes. A pair or team goes by its oldest
// member's age and highest belt, so nobody competes below their level.
function placeEntry({ event, members, competition, ageGroups, beltGroups, checkSize = true }) {
  const spec = POOMSAE_EVENTS[event];
  if (!spec) return { ok: false, error: 'Choose individual, pair or team.' };
  if (checkSize && (members.length !== spec.size || new Set(members.map((m) => m.id)).size !== spec.size)) {
    return { ok: false, error: spec.size === 1 ? 'Choose an athlete.' : `Choose ${spec.size} different athletes.` };
  }
  const ages = members.map((m) => competitionAge(m.date_of_birth, competition.event_date, competition.age_basis));
  const age = Math.max(...ages);
  const ageGroup = findAgeGroup(ageGroupsFor(ageGroups, event), age);
  if (!ageGroup) return { ok: false, error: `No age group for age ${age}.` };
  const rank = Math.max(...members.map((m) => m.belt_rank));
  const beltGroup = findBeltGroup(beltGroups, rank);
  if (!beltGroup) return { ok: false, error: `No belt group for ${beltName(rank)} belt.` };
  // Every member's own belt, not only the highest one that places the entry.
  const barred = members.find((m) => (findBeltGroup(beltGroups, m.belt_rank) || {}).no_poomsae);
  if (barred) return { ok: false, error: `${beltName(barred.belt_rank)} belts can't enter poomsae in this competition.` };
  const genders = new Set(members.map((m) => m.gender));
  const gender = genders.size === 1 ? members[0].gender : 'X';
  return { ok: true, ages, ageGroup, beltGroup, gender };
}

// "Pair · Mixed · Junior · Black Belt"
function poomsaeDivisionTitle(entry) {
  return [POOMSAE_EVENTS[entry.event].label, POOMSAE_GENDERS[entry.gender], entry.age_group, entry.belt_group].join(' · ');
}

// A judges' average such as "7.85". Blank clears the score. Up to three decimals.
function parseScore(text) {
  const value = String(text ?? '').trim().replace(',', '.');
  if (value === '') return { ok: true, score: null };
  if (!/^\d{1,2}(\.\d{1,3})?$/.test(value) || Number(value) > MAX_SCORE) {
    return { ok: false, error: `Enter a score from 0 to ${MAX_SCORE}, such as 7.85.` };
  }
  return { ok: true, score: Number(value) };
}

// How many judges score each performance. One means the official enters the final score.
const JUDGE_COUNTS = [1, 3, 5, 7];


// 7.85 → "7.85", 8 → "8.00", 7.855 → "7.855".
function formatScore(score) {
  const long = score.toFixed(3);
  return long.endsWith('0') ? score.toFixed(2) : long;
}

// 1 → "1st", 3 → "3rd", 11 → "11th".
function placeText(place) {
  const teen = place % 100 >= 11 && place % 100 <= 13;
  return `${place}${(!teen && ['st', 'nd', 'rd'][(place % 10) - 1]) || 'th'}`;
}

// World Taekwondo score sheets. Recognized poomsae: accuracy starts at 4.0 and
// loses 0.1 per minor and 0.3 per major mistake; presentation is three parts of
// 0.5 to 2.0. Two poomsae are scored and averaged. Freestyle is performed once:
// technical skills (six parts) and presentation (four parts), each part 0 to 1.0.
// Ties go to the "tieBreak" half: presentation for recognized, technical for freestyle.
const SCORE_SHEETS = {
  recognized: {
    forms: 2,
    first: { label: 'Accuracy', start: 4 },
    second: { label: 'Presentation', parts: [['Speed and power', 0.5, 2], ['Rhythm and tempo', 0.5, 2], ['Expression of energy', 0.5, 2]] },
    tieBreak: 'second',
  },
  freestyle: {
    forms: 1,
    first: {
      label: 'Technical skills',
      parts: [['Jump side kick', 0, 1], ['Kicks in one jump', 0, 1], ['Spin kicks', 0, 1], ['Consecutive kyorugi kicks', 0, 1], ['Acrobatic kicks', 0, 1], ['Basic movements and practicality', 0, 1]],
    },
    second: { label: 'Presentation', parts: [['Creativity', 0, 1], ['Harmony', 0, 1], ['Expression of energy', 0, 1], ['Music and choreography', 0, 1]] },
    tieBreak: 'first',
  },
};
const MINOR = 0.1;
const MAJOR = 0.3;

// Taken off a performance by the referee, from the mat page. Two warnings disqualify.
const POOMSAE_PENALTIES = {
  boundary: { label: 'Crossed the boundary', points: 0.3 },
  time: { label: 'Over or under time', points: 0.3 },
  restart: { label: 'Restarted the poomsae', points: 0.6 },
};
const WARNINGS_TO_DISQUALIFY = 2;

// How a poomsae bracket bout was won.
const POOMSAE_WIN_TYPES = {
  PTS: 'Score',
  RPF: 'Re-performance',
  RSC: 'Referee stopped the contest',
  WDR: 'Withdrawal',
  DSQ: 'Disqualification',
};

const round3 = (n) => Math.round(n * 1000) / 1000;
const sheetFor = (event) => (POOMSAE_EVENTS[event] && POOMSAE_EVENTS[event].freestyle ? SCORE_SHEETS.freestyle : SCORE_SHEETS.recognized);
const sheetParts = (sheet) => [...(sheet.first.parts || []), ...sheet.second.parts];

// A part's default on a fresh sheet: the middle of its range, as judges start there.
const partStart = ([, min, max]) => round3((min + max) / 2);

// One judge's sheet from a form: minor and major (recognized accuracy) and
// part_1…part_N. Returns { ok, error?, marks: { minor, major, parts } }.
function readSheet(sheet, body) {
  const count = (value) => {
    const t = String(value ?? '0').trim();
    return /^\d{1,2}$/.test(t) ? Number(t) : NaN;
  };
  const minor = sheet.first.start ? count(body.minor) : 0;
  const major = sheet.first.start ? count(body.major) : 0;
  if (Number.isNaN(minor) || Number.isNaN(major)) return { ok: false, error: 'Enter how many minor and major mistakes, from 0 to 99.' };
  const parts = [];
  for (const [i, [label, min, max]] of sheetParts(sheet).entries()) {
    const t = String(body[`part_${i + 1}`] ?? '').trim().replace(',', '.');
    const value = Number(t);
    if (!/^\d(\.\d)?$/.test(t) || value < min || value > max) return { ok: false, error: `${label}: choose from ${min.toFixed(1)} to ${max.toFixed(1)}.` };
    parts.push(value);
  }
  return { ok: true, marks: { minor, major, parts } };
}

// A sheet's two halves: { first, second }, e.g. accuracy 3.6 and presentation 4.8.
function sheetTotals(sheet, marks) {
  const firstCount = (sheet.first.parts || []).length;
  const sum = (list) => round3(list.reduce((s, v) => s + v, 0));
  const first = sheet.first.start
    ? Math.max(0, round3(sheet.first.start - marks.minor * MINOR - marks.major * MAJOR))
    : sum(marks.parts.slice(0, firstCount));
  return { first, second: sum(marks.parts.slice(firstCount)) };
}

// The average of the judges' marks, dropping the highest and lowest with five or more.
function judgesScore(marks) {
  const sorted = [...marks].sort((a, b) => a - b);
  const counted = sorted.length >= 5 ? sorted.slice(1, -1) : sorted;
  return round3(counted.reduce((sum, m) => sum + m, 0) / counted.length);
}
const plainAverage = (marks) => round3(marks.reduce((sum, m) => sum + m, 0) / marks.length);

// A performance's result from every judge's sheet for every form (forms: an
// array per form of judges' marks) and the referee's penalty codes. Each half
// drops its own highest and lowest (judgesScore); forms are averaged. allTotal
// counts every mark, for the second tie-break. Returns { first, second, total,
// allTotal, penalty, score }; score never goes below 0.
function performanceScore(sheet, forms, penalties = []) {
  const halves = forms.map((sheets) => sheets.map((marks) => sheetTotals(sheet, marks)));
  const mean = (list) => round3(list.reduce((s, v) => s + v, 0) / list.length);
  const first = mean(halves.map((h) => judgesScore(h.map((t) => t.first))));
  const second = mean(halves.map((h) => judgesScore(h.map((t) => t.second))));
  const allTotal = mean(halves.map((h) => round3(plainAverage(h.map((t) => t.first)) + plainAverage(h.map((t) => t.second)))));
  const penalty = round3(penalties.reduce((s, code) => s + ((POOMSAE_PENALTIES[code] && POOMSAE_PENALTIES[code].points) || 0), 0));
  const total = round3(first + second);
  return { first, second, total, allTotal, penalty, score: Math.max(0, round3(total - penalty)) };
}

// Orders two results, best first: score, then the sheet's tie-break half, then the
// total with every mark, then a re-performance (tie_break, higher won). 0 = still tied.
function compareResults(sheet, a, b) {
  const key = sheet.tieBreak === 'first' ? 'first_score' : 'second_score';
  return (b.score - a.score)
    || ((b[key] ?? 0) - (a[key] ?? 0))
    || ((b.all_total ?? 0) - (a.all_total ?? 0))
    || ((b.tie_break ?? 0) - (a.tie_break ?? 0));
}

// Best first, with WT's tie-breaks (compareResults); entries still tied share a
// place and get tied: true, so a re-performance can split them. Entries without
// a score, or disqualified (two warnings), come last, unplaced.
function rankEntries(entries) {
  const out = (e) => e.score === null || (e.warnings || 0) >= WARNINGS_TO_DISQUALIFY;
  const scored = entries.filter((e) => !out(e)).sort((a, b) => compareResults(sheetFor(a.event), a, b));
  let place = 0;
  const ranked = scored.map((e, i) => {
    if (i === 0 || compareResults(sheetFor(e.event), scored[i - 1], e) !== 0) place = i + 1;
    return { ...e, place };
  });
  return [
    ...ranked.map((e) => ({ ...e, tied: ranked.filter((o) => o.place === e.place).length > 1, disqualified: false })),
    ...entries.filter(out).map((e) => ({ ...e, place: null, tied: false, disqualified: (e.warnings || 0) >= WARNINGS_TO_DISQUALIFY })),
  ];
}

module.exports = {
  AGE_FAMILIES,
  ageGroupsFor,
  SCORE_SHEETS,
  POOMSAE_PENALTIES,
  POOMSAE_WIN_TYPES,
  WARNINGS_TO_DISQUALIFY,
  sheetFor,
  sheetParts,
  partStart,
  readSheet,
  sheetTotals,
  performanceScore,
  compareResults,
  EVENT_TYPES,
  POOMSAE_EVENTS,
  POOMSAE_GENDERS,
  DEFAULT_POOMSAE_AGE_GROUPS,
  defaultDesignated,
  parseDesignated,
  pickPoomsae,
  validatePoomsaeAgeGroups,
  POOMSAE_FORMATS,
  MAX_CUT,
  divisionMode,
  bracketEntrants,
  poomsaeMedalists,
  poomsaeMedalTable,
  schedulePoomsae,
  entryResult,
  hasKyorugi,
  hasPoomsae,
  placeEntry,
  poomsaeDivisionTitle,
  JUDGE_COUNTS,
  judgesScore,
  parseScore,
  formatScore,
  placeText,
  rankEntries,
};
