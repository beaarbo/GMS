// Pure kyorugi division logic: no database or web dependencies.

// The Singapore Taekwondo Federation's belts, lowest first. Poom is the black belt for juniors.
const BELTS = ['White', 'Yellow', 'Green', 'Blue', 'Red', 'Poom', 'Black'].map((name, i) => ({ rank: i + 1, name }));

const GENDERS = { M: 'Male', F: 'Female' };

// World Taekwondo's kyorugi age categories and weight classes, offered as a
// dropdown on each age group row. WT lets 17-year-olds choose Senior; here each
// age belongs to one group, so Senior starts at 18.
const WT_KYORUGI_GROUPS = [
  { key: 'wt_cadet', label: 'WT Cadet (12–14)', name: 'Cadet', min_age: 12, max_age: 14, male: '-33,-37,-41,-45,-49,-53,-57,-61,-65,+65', female: '-29,-33,-37,-41,-44,-47,-51,-55,-59,+59' },
  { key: 'wt_junior', label: 'WT Junior (15–17)', name: 'Junior', min_age: 15, max_age: 17, male: '-45,-48,-51,-55,-59,-63,-68,-73,-78,+78', female: '-42,-44,-46,-49,-52,-55,-59,-63,-68,+68' },
  { key: 'wt_senior', label: 'WT Senior (18+)', name: 'Senior', min_age: 18, max_age: 99, male: '-54,-58,-63,-68,-74,-80,-87,+87', female: '-46,-49,-53,-57,-62,-67,-73,+73' },
  { key: 'wt_olympic', label: 'WT Senior, Olympic weights (18+)', name: 'Senior', min_age: 18, max_age: 99, male: '-58,-68,-80,+80', female: '-49,-57,-67,+67' },
];

// The WT category a row matches exactly, if any, so the dropdown shows it.
function wtGroupFor(row) {
  return WT_KYORUGI_GROUPS.find((g) => g.name === row.name && String(g.min_age) === String(row.min_age)
    && String(g.max_age) === String(row.max_age) && g.male === row.male && g.female === row.female) || null;
}

// World Taekwondo's published PSS hit level and chest protector size chart: the only
// official one found, for the London 2012 Olympic categories (WTF, June 27, 2012). Shown
// as a reference beside senior weight classes with the same limit; each event sets its
// own values, as hit levels depend on the scoring system and its generation.
const WT_PSS_REFERENCE = {
  source: 'WT PSS Hit Level & Chest Protector Size Chart, London 2012 Olympic Games',
  M: { '-58': ['30', '3'], '-68': ['32', '3'], '-80': ['34', '4'], '+80': ['36', '4/5'] },
  F: { '-49': ['25', '2'], '-57': ['27', '3'], '-67': ['30', '3'], '+67': ['32', '3/4'] },
};
// The reference for one weight class, { hitLevel, size }, or null: senior groups only.
function wtPssReference(ageGroup, gender, label) {
  if (!ageGroup || ageGroup.min_age < 17) return null;
  const found = (WT_PSS_REFERENCE[gender] || {})[String(label).replace(/\s*kg$/i, '').trim()];
  return found ? { hitLevel: found[0], size: found[1] } : null;
}
// A size as events write it: "3", "4/5", "#3" (the # dropped). null when it isn't one.
function readPssSize(value) {
  const size = String(value || '').trim().replace(/^#\s*/, '');
  return size === '' || /^\d{1,2}(\/\d{1,2})?$/.test(size) ? size : null;
}
// A hit level: a whole number from 1 to 99, or blank. null when it isn't one.
function readHitLevel(value) {
  const level = String(value || '').trim();
  return level === '' || (/^\d{1,2}$/.test(level) && Number(level) > 0) ? level : null;
}

// Default template applied to each new competition. Admins can edit it per
// competition, except belt groups, which are fixed. WT has no kids categories,
// so the Kids limits are placeholders.
const DEFAULT_AGE_GROUPS = [
  { name: 'Kids', min_age: 6, max_age: 11, male: '-22,-26,-30,-34,-38,-42,+42', female: '-22,-26,-30,-34,-38,-42,+42' },
  ...WT_KYORUGI_GROUPS.slice(0, 3).map(({ name, min_age, max_age, male, female }) => ({ name, min_age, max_age, male, female })),
];

// One group per belt. Kyorugi starts at Blue and poomsae at Yellow, as in the federation's
// Pesta Sukan rules; each competition can change that.
const DEFAULT_BELT_GROUPS = BELTS.map(({ rank, name }) => ({
  name: `${name} Belt`, min_rank: rank, max_rank: rank, no_kyorugi: rank < 4 ? 1 : 0, no_poomsae: rank < 2 ? 1 : 0,
}));

function beltName(rank) {
  const belt = BELTS.find((b) => b.rank === Number(rank));
  return belt ? belt.name : 'Unknown';
}

function isValidDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function utcDate(value) {
  return new Date(`${value}T00:00:00Z`);
}

// "Sat 13 Feb", for labelling one day of a competition.
function formatDay(value) {
  const date = utcDate(value);
  const part = (options) => date.toLocaleDateString('en-GB', { ...options, timeZone: 'UTC' });
  return `${part({ weekday: 'short' })} ${date.getUTCDate()} ${part({ month: 'short' })}`;
}

// Summarises sorted dates, for example "6-7 & 13-14 Feb 2027" for two weekends.
// Other languages: each run of days as a date range in that language. Node's ranges
// for Chinese and Japanese turn numeric (2026/3/14), so those join two full dates.
function formatEventDates(dates, locale = 'en-GB') {
  if (locale !== 'en-GB') {
    const runs = [];
    dates.forEach((value) => {
      const run = runs[runs.length - 1];
      if (run && utcDate(value) - utcDate(run.last) === 86400000) run.last = value;
      else runs.push({ first: value, last: value });
    });
    const format = new Intl.DateTimeFormat(locale, { day: 'numeric', month: /^(zh|ja|ko)/.test(locale) ? 'long' : 'short', year: 'numeric', timeZone: 'UTC' });
    return runs.map((r) => (r.first === r.last ? format.format(utcDate(r.first)) : (/^(zh|ja)/.test(locale) ? `${format.format(utcDate(r.first))}–${format.format(utcDate(r.last))}` : format.formatRange(utcDate(r.first), utcDate(r.last))))).join(', ');
  }
  const months = [];
  dates.forEach((value) => {
    const date = utcDate(value);
    const key = value.slice(0, 7);
    let month = months[months.length - 1];
    if (!month || month.key !== key) {
      month = { key, year: date.getUTCFullYear(), name: date.toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' }), runs: [] };
      months.push(month);
    }
    const run = month.runs[month.runs.length - 1];
    const day = date.getUTCDate();
    if (run && run.last === day - 1) run.last = day;
    else month.runs.push({ first: day, last: day });
  });

  const joinParts = (parts) => (parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} & ${parts[parts.length - 1]}`);
  return joinParts(
    months.map((month, i) => {
      const days = joinParts(month.runs.map((r) => (r.first === r.last ? `${r.first}` : `${r.first}-${r.last}`)));
      const showYear = i === months.length - 1 || months[i + 1].year !== month.year;
      return `${days} ${month.name}${showYear ? ` ${month.year}` : ''}`;
    })
  );
}

// Athletes are added with their year of birth only, stored as 1 January of it, since ages
// count by year (competition year minus birth year). Takes a year ("2012", 2012) or a whole
// date and gives that ISO date, or null outside the last 100 years.
function readBirthYear(value, thisYear = new Date().getFullYear()) {
  const year = Number(String(value ?? '').trim().slice(0, 4));
  if (!/^\d{4}/.test(String(value ?? '').trim()) || year > thisYear || year < thisYear - 100) return null;
  return `${year}-01-01`;
}

// basis 'year': competition year minus birth year (the World Taekwondo method).
// basis 'date': exact age in completed years on the first day of the event.
function competitionAge(dateOfBirth, eventDate, basis = 'year') {
  const birthYear = Number(dateOfBirth.slice(0, 4));
  const eventYear = Number(eventDate.slice(0, 4));
  const age = eventYear - birthYear;
  if (basis === 'year') return age;
  return eventDate.slice(5) < dateOfBirth.slice(5) ? age - 1 : age;
}

// Who an age group takes: the first and last birth dates (ISO) that give an age from
// min_age to max_age on the event date, by the same rule as competitionAge. A date
// that doesn't exist that year (29 Feb) counts as the month's last day.
function bornRange(group, eventDate, basis = 'year') {
  const year = Number(eventDate.slice(0, 4));
  if (basis === 'year') return { from: `${year - group.max_age}-01-01`, to: `${year - group.min_age}-12-31` };
  const month = Number(eventDate.slice(5, 7));
  const on = (y) => new Date(Date.UTC(y, month - 1, Math.min(Number(eventDate.slice(8, 10)), new Date(Date.UTC(y, month, 0)).getUTCDate())));
  const from = on(year - group.max_age - 1);
  from.setUTCDate(from.getUTCDate() + 1);
  return { from: from.toISOString().slice(0, 10), to: on(year - group.min_age).toISOString().slice(0, 10) };
}

// Turns "-45, -48, +48" into ordered classes. "-45" means up to and including
// 45 kg; "+48" is the open class above the last limit.
function parseWeightLimits(text) {
  const tokens = String(text || '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  const classes = [];
  const errors = [];
  let lastMax = 0;

  tokens.forEach((token, index) => {
    const match = token.match(/^([-+])\s*(\d+(?:\.\d+)?)$/);
    if (!match) {
      errors.push(`"${token}" is not a valid limit. Use a format like -45 or +78.`);
      return;
    }
    const value = Number(match[2]);
    if (match[1] === '+') {
      if (index !== tokens.length - 1) errors.push(`The open class "${token}" must come last.`);
      if (value !== lastMax) errors.push(`The open class "${token}" must match the last limit (${lastMax} kg).`);
      classes.push({ label: `+${value} kg`, max_kg: null });
    } else {
      if (value <= lastMax) errors.push(`Limits must increase: "${token}" comes after ${lastMax} kg.`);
      lastMax = value;
      classes.push({ label: `-${value} kg`, max_kg: value });
    }
  });

  return { classes, errors };
}

function formatWeightLimits(classes) {
  return classes.map((c) => c.label.replace(' kg', '')).join(',');
}

function findAgeGroup(groups, age) {
  return groups.find((g) => age >= g.min_age && age <= g.max_age) || null;
}

function findBeltGroup(groups, rank) {
  return groups.find((g) => rank >= g.min_rank && rank <= g.max_rank) || null;
}

function findWeightClass(classes, weightKg) {
  const limited = classes.filter((c) => c.max_kg !== null).sort((a, b) => a.max_kg - b.max_kg);
  return limited.find((c) => weightKg <= c.max_kg) || classes.find((c) => c.max_kg === null) || null;
}

const MIN_WEIGH_KG = 10;
const MAX_WEIGH_KG = 250;

// Checks a weigh-in reading against the class the athlete entered. `classes` are
// the weight classes of their age group and gender. Returns the class the weight
// falls into, and whether that is the entered one.
function checkWeight(classes, enteredClassId, weightKg) {
  const kg = Number(weightKg);
  if (!Number.isFinite(kg) || kg < MIN_WEIGH_KG || kg > MAX_WEIGH_KG) {
    return { ok: false, error: `Enter a weight between ${MIN_WEIGH_KG} and ${MAX_WEIGH_KG} kg.` };
  }
  const fits = findWeightClass(classes, Math.round(kg * 10) / 10);
  if (!fits) return { ok: false, error: 'No weight class fits that weight.' };
  return { ok: true, fits, made: fits.id === Number(enteredClassId) };
}

// Works out a fighter's age and belt groups and which weight classes they can
// choose from, or explains why they can't enter.
function divisionOptions({ fighter, competition, ageGroups, beltGroups, weightClasses }) {
  const age = competitionAge(fighter.date_of_birth, competition.event_date, competition.age_basis);

  const ageGroup = findAgeGroup(ageGroups, age);
  if (!ageGroup) return { ok: false, error: `No age group for age ${age}.` };

  const beltGroup = findBeltGroup(beltGroups, fighter.belt_rank);
  if (!beltGroup) return { ok: false, error: `No belt group for ${beltName(fighter.belt_rank)} belt.` };
  if (beltGroup.no_kyorugi) return { ok: false, error: `${beltName(fighter.belt_rank)} belts can't enter kyorugi in this competition.` };

  const classes = weightClasses.filter((c) => c.age_group_id === ageGroup.id && c.gender === fighter.gender);
  if (classes.length === 0) {
    return { ok: false, error: `No weight classes for ${GENDERS[fighter.gender]} ${ageGroup.name}.` };
  }
  return { ok: true, age, ageGroup, beltGroup, classes };
}

// Places a fighter into gender + age + belt + the chosen weight class. A class
// from another age group, gender or competition is refused.
function assignDivision({ weightClassId, ...details }) {
  const options = divisionOptions(details);
  if (!options.ok) return options;
  const weightClass = options.classes.find((c) => c.id === Number(weightClassId));
  if (!weightClass) return { ok: false, error: 'Select a weight class.' };
  return { ...options, weightClass };
}

function overlappingRanges(items, minKey, maxKey) {
  const sorted = [...items].sort((a, b) => a[minKey] - b[minKey]);
  const overlaps = [];
  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i][minKey] <= sorted[i - 1][maxKey]) overlaps.push([sorted[i - 1], sorted[i]]);
  }
  return overlaps;
}

// Validates a competition's division setup. A fighter must never fit two groups.
function validateSetup({ ageGroups, beltGroups }) {
  const errors = [];

  if (ageGroups.length === 0) errors.push('Add at least one age group.');
  if (beltGroups.length === 0) errors.push('Add at least one belt group.');

  ageGroups.forEach((g) => {
    const label = g.name || 'Unnamed age group';
    if (!g.name) errors.push('Every age group needs a name.');
    if (!Number.isInteger(g.min_age) || !Number.isInteger(g.max_age) || g.min_age < 0 || g.min_age > g.max_age) {
      errors.push(`${label}: enter a valid age range.`);
    }
    ['male', 'female'].forEach((key) => {
      const parsed = parseWeightLimits(g[key]);
      parsed.errors.forEach((e) => errors.push(`${label} (${key}): ${e}`));
      if (parsed.classes.length === 0) errors.push(`${label} (${key}): enter at least one weight limit.`);
    });
  });

  beltGroups.forEach((g) => {
    if (!g.name) errors.push('Every belt group needs a name.');
    if (!(g.min_rank <= g.max_rank)) errors.push(`${g.name || 'Belt group'}: the first belt must not rank above the last.`);
  });

  overlappingRanges(ageGroups, 'min_age', 'max_age').forEach(([a, b]) => {
    errors.push(`Age groups ${a.name} and ${b.name} overlap.`);
  });
  overlappingRanges(beltGroups, 'min_rank', 'max_rank').forEach(([a, b]) => {
    errors.push(`Belt groups ${a.name} and ${b.name} overlap.`);
  });

  return errors;
}

module.exports = {
  bornRange,
  WT_PSS_REFERENCE,
  wtPssReference,
  readPssSize,
  readHitLevel,
  checkWeight,
  BELTS,
  GENDERS,
  DEFAULT_AGE_GROUPS,
  WT_KYORUGI_GROUPS,
  wtGroupFor,
  DEFAULT_BELT_GROUPS,
  beltName,
  isValidDate,
  formatDay,
  formatEventDates,
  competitionAge,
  readBirthYear,
  parseWeightLimits,
  formatWeightLimits,
  findAgeGroup,
  findBeltGroup,
  findWeightClass,
  divisionOptions,
  assignDivision,
  validateSetup,
};
